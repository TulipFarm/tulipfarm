import { z } from 'zod';
import {
  creditGate,
  creditPricing,
  creditRates,
  creditUnitsForProviderCost,
  emitHook,
  type CreditBalance,
} from '@tulipfarm/extensions';
import { observeChatDetail } from '@tulipfarm/observability';
import { qualified, workspaceIdFromSchema } from './names.ts';
import { afterCommit, type SqlClient } from './transactions.ts';
import { pipelinedAll } from './transaction-reads.ts';
import { creditActivitySchema, creditSummarySchema } from './credits-contracts.ts';
import { admitCredits, CreditLimit, type CreditAssignment } from './credit-governance.ts';
export {
  CreditLimit,
  creditPolicy,
  governanceSummary,
  saveCreditPolicy,
  creditDispatchAllowed,
  governedModelRun,
} from './credit-governance.ts';

type Transaction = { client: SqlClient; schema: string; commonVersion?: number };
export async function pinTaskCredits(
  tx: Transaction,
  taskId: string,
  flowId: string,
  agentId: string,
  assignment?: CreditAssignment,
) {
  if ((tx.commonVersion ?? 0) < 178) {
    if (assignment) throw new CreditLimit('assignment');
    return;
  }
  await lockCredits(tx);
  const admitted = await admitCredits(
    tx,
    { id: taskId, taskId, flowId, agentId, ...(assignment ? { assignment } : {}) },
    0n,
  );
  if (assignment && !admitted) throw new CreditLimit('assignment');
}
const units = z.string().regex(/^(0|[1-9]\d{0,29})$/);
const ledgerActivitySchema = creditActivitySchema.exclude(['image-generation', 'image-recognition']);
const row = z.object({
  flow_id: z.string(),
  model_id: z.string(),
  agent_id: z.string().nullable(),
  activity: ledgerActivitySchema,
  reserved: units,
  charged: units.nullable(),
});
const table = (tx: Transaction, name: string) => qualified(tx.schema, name);
const credits = (value: string) => Number(BigInt(value)) / 1_000_000_000_000;
export { creditUnitsForProviderCost };

const feeUnitsVersion = 108;
const hasFeeUnits = (tx: Transaction) => (tx.commonVersion ?? 0) >= feeUnitsVersion;

async function flowTotals(tx: Transaction, flowId: string) {
  const fees = hasFeeUnits(tx) ? ', COALESCE(sum(fee_units),0)::text AS fees' : '';
  const total = z
    .object({ cost: units, fees: units.default('0'), charged: units })
    .parse(
      (
        await tx.client.query(
          `SELECT COALESCE(sum(provider_pico_usd),0)::text AS cost, COALESCE(sum(charged),0)::text AS charged${fees} FROM ${table(tx, 'tf_credit_usage')} WHERE flow_id=$1 AND pricing_revision IS DISTINCT FROM 'units'`,
          [flowId],
        )
      ).rows[0],
    );
  return { cost: BigInt(total.cost), fees: BigInt(total.fees), charged: BigInt(total.charged) };
}

function flowUnits(cost: bigint, fees: bigint) {
  const pricing = creditPricing();
  return pricing.round(cost * pricing.unitsPerPicoUsd + fees);
}

export class CreditsExhausted extends Error {
  constructor() {
    super('credits-exhausted');
  }
}
export class CreditAttemptAlreadyDispatched extends Error {
  constructor() {
    super('credit-attempt-already-dispatched');
  }
}

export async function lockCredits(tx: Transaction) {
  return observeChatDetail('credit-account-lock', async () => {
    await tx.client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 761040))', [`${tx.schema}:credits`]);
    return creditGate().available(tx, { lock: true });
  });
}

export async function requireCredits(tx: Transaction) {
  const available = await creditGate().available(tx);
  if (available !== null && available <= 0n) throw new CreditsExhausted();
}

export async function reserveCredits(
  tx: Transaction,
  input: {
    id: string;
    flowId: string;
    taskId?: string;
    assignment?: CreditAssignment;
    modelRun?: { id: string; generation: number };
    modelId: string;
    agentId: string | null;
    activity: 'chat' | 'agent' | 'other' | 'table-search';
    providerPicoUsd: string;
    pricingRevision: string;
  },
) {
  const reserved = creditUnitsForProviderCost(BigInt(units.parse(input.providerPicoUsd))).toString();
  return reserveUsage(tx, input, reserved);
}

export async function reserveResourceCredits(
  tx: Transaction,
  input: {
    id: string;
    flowId: string;
    taskId: string;
    agentId: string;
    modelId: 'compute-runs' | 'compute-browser';
  },
  amount: bigint,
) {
  return reserveUsage(tx, { ...input, activity: 'compute', pricingRevision: 'units' }, units.parse(amount.toString()));
}

async function reserveUsage(
  tx: Transaction,
  input: {
    id: string;
    flowId: string;
    taskId?: string;
    assignment?: CreditAssignment;
    modelRun?: { id: string; generation: number };
    agentId: string | null;
    modelId: string;
    activity: 'chat' | 'agent' | 'other' | 'table-search' | 'compute';
    pricingRevision: string;
  },
  reserved: string,
) {
  const available = await lockCredits(tx);
  if ((await tx.client.query(`SELECT 1 FROM ${table(tx, 'tf_credit_usage')} WHERE id=$1`, [input.id])).rowCount)
    return false;
  const admission =
    input.activity === 'agent' || input.activity === 'compute' ? await admitCredits(tx, input, BigInt(reserved)) : null;
  if (input.activity === 'compute' && !admission) return false;
  if (admission && available !== null && BigInt(reserved) > 0n && available < BigInt(reserved))
    throw new CreditLimit('account', true);
  if (!(admission && reserved === '0') && available !== null && (available <= 0n || available < BigInt(reserved)))
    throw new CreditsExhausted();
  await creditGate().debit(tx, BigInt(reserved), { id: input.id, activity: input.activity });
  await tx.client.query(
    `INSERT INTO ${table(tx, 'tf_credit_usage')} (id,flow_id,model_id,agent_id,activity,reserved,pricing_revision) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
    [input.id, input.flowId, input.modelId, input.agentId, input.activity, reserved, input.pricingRevision],
  );
  if (admission)
    await tx.client.query(
      `INSERT INTO ${table(tx, 'tf_credit_admissions')}(id,version,root_id,lineage,scopes) VALUES($1,$2,$3,$4,$5)`,
      [input.id, admission.version, admission.root, admission.lineage, admission.scopes],
    );
  return true;
}

export async function settleResourceCredits(tx: Transaction, id: string, charged: bigint, rate: bigint) {
  await lockCredits(tx);
  const result = await tx.client.query(
    `UPDATE ${table(tx, 'tf_credit_usage')} SET charged=$2,provider_pico_usd=$3
     WHERE id=$1 AND charged IS NULL AND activity='compute' AND pricing_revision='units'
     RETURNING reserved::text`,
    [id, units.parse(charged.toString()), rate > 0n ? (charged / rate).toString() : null],
  );
  if (!result.rowCount) return false;
  const reserved = BigInt(units.parse(result.rows[0].reserved));
  const settled = await tx.client.query(
    `UPDATE ${table(tx, 'tf_credit_admissions')} SET settled_at=clock_timestamp() WHERE id=$1 AND settled_at IS NULL`,
    [id],
  );
  if (!settled.rowCount) throw new Error('resource-admission-missing');
  await creditGate().debit(tx, charged - reserved, { id, activity: 'compute' });
  return true;
}

export async function chargeCredits(
  tx: Transaction,
  input: {
    id: string;
    flowId: string;
    activity: 'app-build' | 'app-hosting' | 'storage' | 'compute';
    modelId?: string;
    units: bigint;
  },
) {
  if (input.units < 0n) throw new Error('credit-charge-negative');
  await lockCredits(tx);
  const rates = creditRates();
  const rate = input.activity === 'storage' ? rates.storage : rates.compute;
  const providerPicoUsd = rate > 0n ? (input.units / rate).toString() : null;
  const inserted = await tx.client.query(
    `INSERT INTO ${table(tx, 'tf_credit_usage')} (id,flow_id,model_id,agent_id,activity,reserved,charged,provider_pico_usd,pricing_revision) VALUES ($1,$2,$3,NULL,$4,$5,$5,$6,'units') ON CONFLICT (id) DO NOTHING`,
    [input.id, input.flowId, input.modelId ?? input.activity, input.activity, input.units.toString(), providerPicoUsd],
  );
  if (!inserted.rowCount) return false;
  await creditGate().debit(tx, input.units, { id: input.id, activity: input.activity });
  return true;
}

export async function settleCredits(tx: Transaction, id: string, providerPicoUsd: string) {
  await lockCredits(tx);
  const previous = row
    .optional()
    .parse(
      (
        await observeChatDetail('credit-usage-lock', () =>
          tx.client.query(
            `SELECT flow_id,model_id,agent_id,activity,reserved,charged FROM ${table(tx, 'tf_credit_usage')} WHERE id=$1 FOR UPDATE`,
            [id],
          ),
        )
      ).rows[0],
    );
  if (!previous || previous.charged !== null || previous.activity === 'compute') return null;
  const cost = units.parse(providerPicoUsd);
  const total = await flowTotals(tx, previous.flow_id);
  const charged = flowUnits(total.cost + BigInt(cost), total.fees) - total.charged;
  if (charged > BigInt(previous.reserved)) throw new Error('credit-reservation-exceeded');
  await tx.client.query(`UPDATE ${table(tx, 'tf_credit_usage')} SET charged=$2,provider_pico_usd=$3 WHERE id=$1`, [
    id,
    charged.toString(),
    cost,
  ]);
  if (previous.activity === 'agent' && (tx.commonVersion ?? 0) >= 178)
    await tx.client.query(`UPDATE ${table(tx, 'tf_credit_admissions')} SET settled_at=clock_timestamp() WHERE id=$1`, [
      id,
    ]);
  await creditGate().debit(tx, charged - BigInt(previous.reserved), { id, activity: previous.activity });
  afterCommit(
    tx.client,
    () =>
      void emitHook('usage.recorded', {
        workspaceId: workspaceIdFromSchema(tx.schema),
        usageId: id,
        flowId: previous.flow_id,
        modelId: previous.model_id,
        activity: previous.activity,
        providerPicoUsd: cost,
      }),
  );
  return {
    flowId: previous.flow_id,
    modelId: previous.model_id,
    agentId: previous.agent_id,
    activity: previous.activity,
    providerPicoUsd: cost,
  };
}

export async function settleCreditsAtReservation(tx: Transaction, id: string) {
  await lockCredits(tx);
  const previous = row
    .optional()
    .parse(
      (
        await observeChatDetail('credit-usage-lock', () =>
          tx.client.query(
            `SELECT flow_id,model_id,agent_id,activity,reserved,charged FROM ${table(tx, 'tf_credit_usage')} WHERE id=$1 FOR UPDATE`,
            [id],
          ),
        )
      ).rows[0],
    );
  if (!previous || previous.charged !== null) return null;
  return settleCredits(tx, id, (BigInt(previous.reserved) / creditPricing().unitsPerPicoUsd).toString());
}

export function providerCostAtUnits(units: bigint) {
  return (units / creditPricing().unitsPerPicoUsd).toString();
}

export async function holdReplyCredits(
  tx: Transaction,
  input: {
    id: string;
    flowId: string;
    modelId: string;
    activity: 'chat' | 'agent' | 'other';
    pricingRevision: string;
    minimum: bigint;
    preferred: bigint;
    planAttemptId: string | null;
  },
) {
  const available = await lockCredits(tx);
  if ((await tx.client.query(`SELECT 1 FROM ${table(tx, 'tf_credit_usage')} WHERE id=$1`, [input.id])).rowCount)
    return null;
  if (available !== null && (available <= 0n || available < input.minimum)) throw new CreditsExhausted();
  const preferred = input.preferred > input.minimum ? input.preferred : input.minimum;
  const reserved = available === null || available > preferred ? preferred : available;
  await creditGate().debit(tx, reserved, { id: input.id, activity: input.activity });
  await tx.client.query(
    `INSERT INTO ${table(tx, 'tf_credit_usage')} (id,flow_id,model_id,agent_id,activity,reserved,pricing_revision,plan_attempt_id) VALUES ($1,$2,$3,NULL,$4,$5,$6,$7)`,
    [
      input.id,
      input.flowId,
      input.modelId,
      input.activity,
      reserved.toString(),
      input.pricingRevision,
      input.planAttemptId,
    ],
  );
  return reserved;
}

export type ReplyCreditCall = {
  id: string;
  modelId: string;
  pricingRevision: string;
  providerPicoUsd: string;
  feeUnits?: bigint;
  planMilliseconds: number | null;
};

export async function settleReplyCredits(
  tx: Transaction,
  holdId: string,
  calls: readonly ReplyCreditCall[],
  committed?: () => void,
) {
  await lockCredits(tx);
  const hold = row
    .extend({ plan_attempt_id: z.string().nullable() })
    .optional()
    .parse(
      (
        await observeChatDetail('credit-usage-lock', () =>
          tx.client.query(
            `SELECT flow_id,model_id,agent_id,activity,reserved,charged,plan_attempt_id FROM ${table(tx, 'tf_credit_usage')} WHERE id=$1 FOR UPDATE`,
            [holdId],
          ),
        )
      ).rows[0],
    );
  if (!hold || hold.charged !== null) return null;
  const fees = hasFeeUnits(tx);
  let { cost, fees: feeTotal, charged } = await flowTotals(tx, hold.flow_id);
  const charges = calls.map(call => {
    const fee = fees ? (call.feeUnits ?? 0n) : 0n;
    if (fee < 0n) throw new Error('credit-fee-negative');
    cost += BigInt(units.parse(call.providerPicoUsd));
    feeTotal += fee;
    const charge = flowUnits(cost, feeTotal) - charged;
    charged += charge;
    return { ...call, feeUnits: fee, charged: charge };
  });
  const sum = charges.reduce((n, call) => n + call.charged, 0n);
  if (sum > BigInt(hold.reserved)) throw new Error('credit-reservation-exceeded');
  const first = charges[0]?.id === holdId ? charges[0] : undefined;
  const rest = first ? charges.slice(1) : charges;
  await tx.client.query(
    `UPDATE ${table(tx, 'tf_credit_usage')} SET charged=$2,provider_pico_usd=$3,plan_milliseconds=COALESCE($4,plan_milliseconds)${fees ? ',fee_units=$5' : ''} WHERE id=$1`,
    [
      holdId,
      (first?.charged ?? 0n).toString(),
      first?.providerPicoUsd ?? '0',
      first?.planMilliseconds ?? null,
      ...(fees ? [(first?.feeUnits ?? 0n).toString()] : []),
    ],
  );
  for (const call of rest)
    await tx.client.query(
      `INSERT INTO ${table(tx, 'tf_credit_usage')} (id,flow_id,model_id,agent_id,activity,reserved,charged,provider_pico_usd,pricing_revision,plan_attempt_id,plan_milliseconds${fees ? ',fee_units' : ''}) VALUES ($1,$2,$3,$4,$5,$6,$6,$7,$8,$9,$10${fees ? ',$11' : ''})`,
      [
        call.id,
        hold.flow_id,
        call.modelId,
        hold.agent_id,
        hold.activity,
        call.charged.toString(),
        call.providerPicoUsd,
        call.pricingRevision,
        hold.plan_attempt_id,
        call.planMilliseconds,
        ...(fees ? [call.feeUnits.toString()] : []),
      ],
    );
  await creditGate().debit(tx, sum - BigInt(hold.reserved), { id: holdId, activity: hold.activity });
  const workspaceId = workspaceIdFromSchema(tx.schema);
  for (const call of charges)
    afterCommit(
      tx.client,
      () =>
        void emitHook('usage.recorded', {
          workspaceId,
          usageId: call.id,
          flowId: hold.flow_id,
          modelId: call.modelId,
          activity: hold.activity,
          providerPicoUsd: call.providerPicoUsd,
        }),
    );
  if (committed) afterCommit(tx.client, committed);
  return charges.map(({ id, charged }) => ({ id, charged }));
}

export async function recoverReplyHolds(tx: Transaction, flowId: string, current: string) {
  const open = z
    .array(z.object({ id: z.string() }))
    .parse(
      (
        await tx.client.query(
          `SELECT id FROM ${table(tx, 'tf_credit_usage')} WHERE flow_id=$1 AND charged IS NULL AND activity='chat' AND id LIKE 'chat:%' AND left(id,length($2))<>$2 ORDER BY created_at,id`,
          [flowId, current],
        )
      ).rows,
    );
  for (const { id } of open) await settleCreditsAtReservation(tx, id);
  return open.length;
}

export type CreditUsageView = { kind: 'workspace' } | { kind: 'personal'; flowIds: readonly string[] };

const imageGenerationsVersion = 15;
const recognitionReceiptsVersion = 16;

function usageActivity(tx: Transaction & { commonVersion?: number }) {
  if ((tx.commonVersion ?? 0) < imageGenerationsVersion) return { activity: 'u.activity', join: '' };
  return {
    activity: `CASE WHEN g.usage_id IS NULL THEN u.activity ELSE 'image-generation' END`,
    join: `LEFT JOIN (SELECT DISTINCT usage_id FROM ${table(tx, 'tf_image_generations')} WHERE usage_id IS NOT NULL) g ON g.usage_id=u.id`,
  };
}

function knowledgeActivity(tx: Transaction & { commonVersion?: number }) {
  if ((tx.commonVersion ?? 0) < recognitionReceiptsVersion) return { activity: `'knowledge-' || a.purpose`, join: '' };
  return {
    activity: `CASE WHEN r.credit_attempt_id IS NULL THEN 'knowledge-' || a.purpose ELSE 'image-recognition' END`,
    join: `LEFT JOIN ${table(tx, 'tf_recognition_receipts')} r ON r.credit_attempt_id=a.id`,
  };
}

export async function creditBalance(tx: Transaction) {
  const gate = creditGate();
  const account: CreditBalance | null = gate.balance
    ? await gate.balance(tx)
    : await gate.available(tx).then(available => (available === null ? null : { available, granted: null }));
  return account
    ? {
        available: credits(account.available.toString()),
        granted: account.granted === null ? null : credits(account.granted.toString()),
        grace: account.grace == null ? null : credits(account.grace.toString()),
      }
    : { available: null, granted: null, grace: null };
}

export async function creditSummary(tx: Transaction & { commonVersion?: number }, view?: CreditUsageView) {
  const periodStart = `(((clock_timestamp() AT TIME ZONE 'UTC')::date-29)::timestamp AT TIME ZONE 'UTC')`;
  if (view?.kind === 'personal') {
    const flows = [...view.flowIds];
    const kind = usageActivity(tx);
    const activity = `SELECT u.model_id,u.agent_id,${kind.activity} AS activity,u.charged,u.created_at AS occurred_at FROM ${table(tx, 'tf_credit_usage')} u ${kind.join} WHERE u.created_at >= ${periodStart} AND u.flow_id = ANY($1::text[])`;
    const balance = await creditBalance(tx);
    const [ownRows, { days, breakdown, series }] = await pipelinedAll(tx.client, [
      () =>
        tx.client.query(
          `SELECT COALESCE(sum(charged),0)::text AS used, COALESCE(sum(reserved) FILTER (WHERE charged IS NULL),0)::text AS held FROM ${table(tx, 'tf_credit_usage')} WHERE flow_id = ANY($1::text[])`,
          [flows],
        ),
      () => usageRows(tx, activity, [flows]),
    ]);
    const own = z.object({ used: units, held: units }).parse(ownRows.rows[0]);
    return creditSummarySchema.parse({
      scope: 'personal',
      ...balance,
      used: credits(own.used),
      held: credits(own.held),
      days,
      breakdown,
      series,
    });
  }
  const knowledgeGroup = `SELECT known,pending,unfunded FROM ${table(tx, 'tf_knowledge_credit_group')} WHERE version=1`;
  const kind = usageActivity(tx);
  const knowledge = knowledgeActivity(tx);
  const usage = `
    SELECT u.model_id,u.agent_id,${kind.activity} AS activity,u.charged,u.created_at AS occurred_at FROM ${table(tx, 'tf_credit_usage')} u ${kind.join} WHERE u.created_at >= ${periodStart}
    UNION ALL
    SELECT a.model_id,NULL::uuid AS agent_id,${knowledge.activity} AS activity,o.charged,o.observed_at AS occurred_at
    FROM ${table(tx, 'tf_knowledge_credit_observations')} o JOIN ${table(tx, 'tf_knowledge_credit_attempts')} a ON a.id=o.attempt_id ${knowledge.join} WHERE o.observed_at >= ${periodStart}`;
  const balance = await creditBalance(tx);
  const [sumRows, { days, breakdown, series }] = await pipelinedAll(tx.client, [
    () =>
      tx.client.query(`
    SELECT legacy.used::text AS used, legacy.held::text AS held, k.known::text AS known, k.pending::text AS pending, k.unfunded::text AS unfunded
    FROM (SELECT COALESCE(sum(charged),0) AS used, COALESCE(sum(reserved) FILTER (WHERE charged IS NULL),0) AS held FROM ${table(tx, 'tf_credit_usage')}) legacy
    CROSS JOIN (${knowledgeGroup}) k`),
    () => usageRows(tx, usage, []),
  ]);
  const sums = z
    .object({ used: units, held: units, known: units, pending: units, unfunded: units })
    .parse(sumRows.rows[0]);
  const { round } = creditPricing();
  const knowledgeUsed = round(BigInt(sums.known));
  const totals = {
    used: (BigInt(sums.used) + knowledgeUsed).toString(),
    held: (BigInt(sums.held) + round(BigInt(sums.known) + BigInt(sums.pending)) - knowledgeUsed).toString(),
    unfunded: sums.unfunded,
  };
  return creditSummarySchema.parse({
    ...(view ? { scope: view.kind } : {}),
    ...balance,
    used: credits(totals.used),
    held: credits(totals.held),
    unfunded: credits(totals.unfunded),
    days,
    breakdown,
    series,
  });
}

async function usageRows(tx: Transaction, activity: string, values: unknown[]) {
  const [dayRows, breakdownRows, seriesRows] = await pipelinedAll(tx.client, [
    () =>
      tx.client.query(
        `WITH activity AS (${activity}) SELECT to_char(day,'YYYY-MM-DD') AS date, COALESCE(sum(u.charged),0)::text AS amount FROM generate_series((clock_timestamp() AT TIME ZONE 'UTC')::date-29, (clock_timestamp() AT TIME ZONE 'UTC')::date, interval '1 day') day LEFT JOIN activity u ON (u.occurred_at AT TIME ZONE 'UTC')::date=day::date GROUP BY day ORDER BY day`,
        values,
      ),
    () =>
      tx.client.query(
        `WITH activity AS (${activity}) SELECT model_id,agent_id,activity,COALESCE(sum(charged),0)::text AS amount,count(*)::integer AS calls FROM activity GROUP BY model_id,agent_id,activity ORDER BY sum(charged) DESC NULLS LAST,model_id,agent_id,activity`,
        values,
      ),
    () =>
      tx.client.query(
        `WITH activity AS (${activity}) SELECT to_char((occurred_at AT TIME ZONE 'UTC')::date,'YYYY-MM-DD') AS date,model_id,agent_id,activity,COALESCE(sum(charged),0)::text AS amount,count(*)::integer AS calls FROM activity GROUP BY 1,2,3,4 ORDER BY 1,2,3,4`,
        values,
      ),
  ]);
  const days = z.array(z.object({ date: z.string(), amount: units })).parse(dayRows.rows);
  const breakdown = z
    .array(
      z.object({
        model_id: z.string(),
        agent_id: z.string().nullable(),
        activity: creditActivitySchema,
        amount: units,
        calls: z.number().int(),
      }),
    )
    .parse(breakdownRows.rows);
  const series = z
    .array(
      z.object({
        date: z.string(),
        model_id: z.string(),
        agent_id: z.string().nullable(),
        activity: creditActivitySchema,
        amount: units,
        calls: z.number().int(),
      }),
    )
    .parse(seriesRows.rows);
  return {
    days: days.map(day => ({ date: day.date, credits: credits(day.amount) })),
    breakdown: breakdown.map(entry => ({
      modelId: entry.model_id,
      agentId: entry.agent_id,
      activity: entry.activity,
      credits: credits(entry.amount),
      calls: entry.calls,
    })),
    series: series.map(entry => ({
      date: entry.date,
      modelId: entry.model_id,
      agentId: entry.agent_id,
      activity: entry.activity,
      credits: credits(entry.amount),
      calls: entry.calls,
    })),
  };
}
