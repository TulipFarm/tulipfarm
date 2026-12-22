import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  chargeCredits,
  lockCredits,
  reserveResourceCredits,
  settleResourceCredits,
  CreditLimit,
  creditDispatchAllowed,
  creditPolicy,
} from './credits.ts';
import { knowledgeTaskSpend } from './knowledge-credits.ts';
import { commonCompatibility } from './runtime.ts';
import { qualified } from './names.ts';
import type { SqlClient } from './transactions.ts';

type Transaction = { client: SqlClient; schema: string; commonVersion?: number };

export const resourceCompatibility = Object.freeze({ minimum: 107, maximum: commonCompatibility.maximum });
export const storageSources = ['database', 'objects', 'apps'] as const;
export type StorageSource = (typeof storageSources)[number];

const gib = 1n << 30n;
const monthSeconds = 2_629_800n;
const daySeconds = 86_400n;
const hourMs = 3_600_000n;

export function storageDayUnits(bytes: bigint, picoUsdPerGibMonth: bigint, unitsPerPicoUsd: bigint) {
  return (bytes * picoUsdPerGibMonth * unitsPerPicoUsd * daySeconds) / (gib * monthSeconds);
}

export function runUnits(milliseconds: bigint, picoUsdPerHour: bigint, unitsPerPicoUsd: bigint) {
  return (milliseconds * picoUsdPerHour * unitsPerPicoUsd) / hourMs;
}

export async function databaseBytes(tx: Transaction) {
  const { rows } = await tx.client.query(
    `SELECT COALESCE(sum(pg_total_relation_size(c.oid)), 0)::text AS bytes
     FROM pg_class c JOIN pg_namespace n ON n.oid = c.relnamespace
     WHERE n.nspname = $1 AND c.relkind IN ('r', 'm')`,
    [tx.schema],
  );
  return BigInt(z.object({ bytes: z.string() }).parse(rows[0]).bytes);
}

export async function releaseBytes(tx: Transaction, sizes: ReadonlyMap<string, bigint>) {
  if (!sizes.size) return 0n;
  const { rows } = await tx.client.query(
    `SELECT id::text FROM ${qualified(tx.schema, 'tf_app_releases')} WHERE id::text = ANY($1::text[])`,
    [[...sizes.keys()]],
  );
  return rows.reduce((sum, row) => sum + (sizes.get((row as { id: string }).id) ?? 0n), 0n);
}

export async function storageMeasured(tx: Transaction, day: string) {
  const { rows } = await tx.client.query(
    `SELECT source FROM ${qualified(tx.schema, 'tf_storage_usage')} WHERE day = $1::date`,
    [day],
  );
  return new Set(rows.map(row => (row as { source: StorageSource }).source));
}

export async function chargeStorageDay(
  tx: Transaction,
  input: { day: string; source: StorageSource; bytes: bigint; units: bigint },
) {
  await lockCredits(tx);
  const inserted = await tx.client.query(
    `INSERT INTO ${qualified(tx.schema, 'tf_storage_usage')} (day, source, bytes, units)
     VALUES ($1::date, $2, $3, $4) ON CONFLICT DO NOTHING`,
    [input.day, input.source, input.bytes.toString(), input.units.toString()],
  );
  if (!inserted.rowCount) return false;
  if (input.units > 0n)
    await chargeCredits(tx, {
      id: `storage:${input.source}:${input.day}`,
      flowId: 'storage',
      activity: 'storage',
      modelId: `storage-${input.source}`,
      units: input.units,
    });
  return true;
}

const hasResources = (tx: Transaction) => (tx.commonVersion ?? 0) >= 178;
const resources = (tx: Transaction) => qualified(tx.schema, 'tf_credit_resources');
const roundedMinutes = (ms: bigint) => (ms > 0n ? ((ms + 59999n) / 60000n) * 60000n : 60000n);
type Price = { hourly: bigint; rate: bigint };

async function governedTask(tx: Transaction, taskId: string) {
  if (!hasResources(tx)) return;
  await lockCredits(tx);
  const { rows } = await tx.client.query(
    `SELECT policy FROM ${qualified(tx.schema, 'tf_credit_policies')} ORDER BY version DESC LIMIT 1`,
  );
  if (!rows.length || !creditPolicy.parse(rows[0].policy).enabled) return;
  const task = (
    await tx.client.query(
      `SELECT flow_id,agent_id,limits,active_milliseconds::text FROM ${qualified(tx.schema, 'tf_agent_tasks')} WHERE id=$1`,
      [taskId],
    )
  ).rows[0];
  if (!task) throw new CreditLimit('authority');
  return {
    taskId,
    flowId: z.uuid().parse(task.flow_id),
    agentId: z.uuid().parse(task.agent_id),
    remaining: z.int().parse(task.limits.activeMilliseconds) - Number(task.active_milliseconds),
    allowance: BigInt(z.int().parse(task.limits.credits)) * 1000000000000n,
  };
}

async function holdResource(
  tx: Transaction,
  task: NonNullable<Awaited<ReturnType<typeof governedTask>>>,
  input: Price & { id: string; sessionId?: string; startedAt: Date; deadline: Date },
) {
  const { id, sessionId, startedAt, deadline, hourly, rate } = input;
  const duration = BigInt(deadline.getTime() - startedAt.getTime());
  if (duration <= 0n) throw new CreditLimit('duration');
  const amount = runUnits(sessionId ? roundedMinutes(duration) : duration, hourly, rate);
  const spent = (
    await tx.client.query(
      `SELECT coalesce(sum(coalesce(charged,reserved)),0)::text spent FROM ${qualified(tx.schema, 'tf_credit_usage')} WHERE flow_id=$1`,
      [task.flowId],
    )
  ).rows[0];
  if (amount > 0n && BigInt(spent.spent) + (await knowledgeTaskSpend(tx, task.flowId)) + amount > task.allowance)
    throw new CreditLimit('allowance');
  if (
    !(await reserveResourceCredits(
      tx,
      {
        id,
        taskId: task.taskId,
        flowId: task.flowId,
        agentId: task.agentId,
        modelId: sessionId ? 'compute-browser' : 'compute-runs',
      },
      amount,
    ))
  )
    throw new CreditLimit('duplicate');
  await tx.client.query(
    `INSERT INTO ${resources(tx)}(id,task_id,session_id,started_at,deadline,hourly,rate) VALUES($1,$2,$3,$4,$5,$6,$7)`,
    [id, task.taskId, sessionId ?? null, startedAt, deadline, hourly.toString(), rate.toString()],
  );
}

async function settleResources(tx: Transaction, at: Date, filter: string, values: (string | null)[]) {
  await lockCredits(tx);
  const { rows } = await tx.client.query(
    `UPDATE ${resources(tx)}
    SET ended_at=greatest(coalesce(opened_at,started_at),least(deadline,closes_at,$1::timestamptz))
    WHERE ended_at IS NULL AND ${filter}
    RETURNING id,session_id,hourly::text,rate::text,
    floor(extract(epoch FROM (ended_at-coalesce(opened_at,started_at)))*1000)::bigint::text ms`,
    [at, ...values],
  );
  let total = 0n;
  for (const row of rows) {
    const ms = BigInt(row.ms);
    const units = runUnits(row.session_id ? roundedMinutes(ms) : ms, BigInt(row.hourly), BigInt(row.rate));
    if (!(await settleResourceCredits(tx, row.id, units, BigInt(row.rate)))) throw new Error('resource-hold-missing');
    total += units;
  }
  return total;
}

export async function startComputeStep(
  tx: Transaction,
  input: { id: string; kind: 'agent-task' | 'workflow'; subjectId: string; startedAt: Date; deadline: Date },
  price?: Price,
) {
  if (input.kind === 'agent-task') {
    const task = await governedTask(tx, input.subjectId);
    if (task) {
      if (!price) throw new CreditLimit('pricing');
      await holdResource(tx, task, { ...input, ...price, id: `compute:runs:${input.id}` });
      return true;
    }
  }
  await tx.client.query(
    `INSERT INTO ${qualified(tx.schema, 'tf_compute_steps')} (id, kind, subject_id, started_at, deadline)
     VALUES ($1, $2, $3, $4, $5) ON CONFLICT DO NOTHING`,
    [input.id, input.kind, input.subjectId, input.startedAt, input.deadline],
  );
  return false;
}

export async function finishComputeStep(tx: Transaction, id: string, endedAt: Date, governed = false) {
  if (governed) {
    await settleResources(tx, endedAt, 'id=$2 AND session_id IS NULL', [`compute:runs:${id}`]);
    return;
  }
  await tx.client.query(
    `UPDATE ${qualified(tx.schema, 'tf_compute_steps')} SET ended_at = GREATEST(started_at, LEAST(deadline, $2))
     WHERE id = $1 AND ended_at IS NULL`,
    [id, endedAt],
  );
}

export async function chargeComputeSteps(tx: Transaction, now: Date, unitsFor: (milliseconds: bigint) => bigint) {
  await lockCredits(tx);
  const { rows } = await tx.client.query(
    `UPDATE ${qualified(tx.schema, 'tf_compute_steps')}
     SET ended_at = COALESCE(ended_at, deadline), charged_at = $1
     WHERE charged_at IS NULL AND (ended_at IS NOT NULL OR deadline <= $1)
     RETURNING floor(extract(epoch FROM (ended_at - started_at)) * 1000)::bigint::text AS milliseconds`,
    [now],
  );
  const milliseconds = rows.reduce((sum, row) => sum + BigInt((row as { milliseconds: string }).milliseconds), 0n);
  const units = unitsFor(milliseconds);
  if (units > 0n)
    await chargeCredits(tx, {
      id: `compute:runs:${randomUUID()}`,
      flowId: 'compute',
      activity: 'compute',
      modelId: 'compute-runs',
      units,
    });
  return units;
}

export async function chargeComputeWindow(tx: Transaction, input: { windowStart: string; units: bigint }) {
  await lockCredits(tx);
  const inserted = await tx.client.query(
    `INSERT INTO ${qualified(tx.schema, 'tf_compute_windows')} (window_start, source, units)
     VALUES ($1, 'sandbox', $2) ON CONFLICT DO NOTHING`,
    [input.windowStart, input.units.toString()],
  );
  if (!inserted.rowCount) return false;
  if (input.units > 0n)
    await chargeCredits(tx, {
      id: `compute:sandbox:${new Date(input.windowStart).toISOString()}`,
      flowId: 'compute',
      activity: 'compute',
      modelId: 'compute-sandbox',
      units: input.units,
    });
  return true;
}

export const browserUsageCompatibility = Object.freeze({ minimum: 112, maximum: commonCompatibility.maximum });
const lacksBrowserUsage = (tx: Transaction) => (tx.commonVersion ?? browserUsageCompatibility.minimum) < 112;
const lockBrowserSession = (tx: Transaction, sessionId: string) =>
  tx.client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 761041))', [`${tx.schema}:browser:${sessionId}`]);

export async function admitTaskBrowser(
  tx: Transaction,
  input: Price & {
    taskId: string;
    sessionId: string;
    existing?: { hardDeadline?: number | undefined; openedAt?: string | undefined } | undefined;
  },
) {
  const task = await governedTask(tx, input.taskId);
  const { sessionId, existing } = input;
  if (!task) {
    if (existing?.hardDeadline !== undefined) throw new CreditLimit('authority');
    return;
  }
  if (task.remaining <= 0) throw new CreditLimit('duration');
  await lockBrowserSession(tx, sessionId);
  const active = (
    await tx.client.query(
      `SELECT id,opened_at,deadline,closes_at FROM ${resources(tx)}
    WHERE session_id=$1 AND task_id=$2 AND ended_at IS NULL AND deadline>$3 ORDER BY deadline DESC LIMIT 1`,
      [sessionId, input.taskId, new Date()],
    )
  ).rows[0];
  if (existing || active) {
    if (
      !active ||
      !existing?.hardDeadline ||
      active.deadline.getTime() !== existing.hardDeadline ||
      !existing.openedAt ||
      active.opened_at?.getTime() !== Date.parse(existing.openedAt) ||
      active.closes_at <= new Date() ||
      !(await creditDispatchAllowed(tx, { ...task, id: active.id }))
    )
      throw new CreditLimit('authority');
    return { hardDeadline: existing.hardDeadline };
  }
  const startedAt = new Date();
  const deadline = new Date(startedAt.getTime() + task.remaining);
  await holdResource(tx, task, { ...input, id: `browser:${sessionId}:${deadline.getTime()}`, startedAt, deadline });
  return { hardDeadline: deadline.getTime() };
}

export async function recordBrowserUsage(
  tx: Transaction,
  input: {
    sessionId: string;
    openedAt: Date;
    closesAt: Date;
    at: Date;
    flowId?: string | undefined;
    taskId?: string | undefined;
    hardDeadline?: number | undefined;
  },
) {
  if (lacksBrowserUsage(tx)) return;
  if (hasResources(tx) && (input.taskId || !input.flowId || input.hardDeadline !== undefined)) {
    await lockCredits(tx);
    if (input.hardDeadline !== undefined || !input.flowId) {
      const updated = await tx.client.query(
        `UPDATE ${resources(tx)} SET opened_at=$3,active_at=$4,closes_at=least(deadline,$5)
        WHERE session_id=$1 AND ($2::uuid IS NULL OR task_id=$2) AND ended_at IS NULL
        AND (deadline=$6 OR ($6::timestamptz IS NULL AND opened_at=$3))
        AND (opened_at IS NULL OR opened_at=$3) AND (active_at IS NULL OR active_at<=$4)
        AND $3>=started_at AND $3<deadline AND $4>=$3 AND $5>=$4`,
        [
          input.sessionId,
          input.taskId ?? null,
          input.openedAt,
          input.at,
          input.closesAt,
          input.hardDeadline === undefined ? null : new Date(input.hardDeadline),
        ],
      );
      if (updated.rowCount || input.hardDeadline !== undefined) return;
    }
    if (input.taskId && (await governedTask(tx, input.taskId))) return;
  }
  await lockBrowserSession(tx, input.sessionId);
  const usage = qualified(tx.schema, 'tf_browser_usage');
  const updated = await tx.client.query(
    `UPDATE ${usage}
     SET closes_at = CASE WHEN $3::timestamptz >= last_active_at THEN GREATEST(started_at, $4::timestamptz) ELSE closes_at END,
         last_active_at = GREATEST(last_active_at, $3::timestamptz)
     WHERE session_id = $1 AND opened_at = $2 AND ended_at IS NULL AND charged_at IS NULL`,
    [input.sessionId, input.openedAt, input.at, input.closesAt],
  );
  if (updated.rowCount) return;
  const { rows } = await tx.client.query(
    `SELECT flow_id, ended_at,
       bool_or(closed) OVER () OR last_active_at >= $3::timestamptz OR ended_at >= $4::timestamptz AS stale
     FROM ${usage} WHERE session_id = $1 AND opened_at = $2 ORDER BY started_at DESC LIMIT 1`,
    [input.sessionId, input.openedAt, input.at, input.closesAt],
  );
  const previous = z.object({ flow_id: z.string(), ended_at: z.date(), stale: z.boolean() }).optional().parse(rows[0]);
  if (previous?.stale) return;
  const flowId = previous?.flow_id ?? input.flowId;
  if (!flowId) return;
  const startedAt = previous?.ended_at ?? input.openedAt;
  if (!previous) await closeBrowserOpenings(tx, input.sessionId, input.openedAt, '<');
  await tx.client.query(
    `INSERT INTO ${usage} (session_id, opened_at, started_at, flow_id, last_active_at, closes_at)
     VALUES ($1, $2, $3::timestamptz, $4, $5, GREATEST($3::timestamptz, $6::timestamptz)) ON CONFLICT DO NOTHING`,
    [input.sessionId, input.openedAt, startedAt, flowId, input.at, input.closesAt],
  );
}

export async function endBrowserUsage(tx: Transaction, sessionId: string, at: Date, taskId?: string) {
  if (lacksBrowserUsage(tx)) return;
  if (hasResources(tx))
    await settleResources(tx, at, 'session_id=$2 AND opened_at<=$1 AND ($3::uuid IS NULL OR task_id=$3)', [
      sessionId,
      taskId ?? null,
    ]);
  await lockBrowserSession(tx, sessionId);
  await closeBrowserOpenings(tx, sessionId, at, '<=');
}

const closeBrowserOpenings = (tx: Transaction, sessionId: string, at: Date, openedBefore: '<' | '<=') =>
  tx.client.query(
    `UPDATE ${qualified(tx.schema, 'tf_browser_usage')}
     SET ended_at = COALESCE(ended_at, GREATEST(started_at, LEAST(closes_at, $2::timestamptz))), closed = true
     WHERE session_id = $1 AND opened_at ${openedBefore} $2::timestamptz AND NOT closed`,
    [sessionId, at],
  );

export async function chargeBrowserUsage(tx: Transaction, now: Date, unitsFor: (milliseconds: bigint) => bigint) {
  if (lacksBrowserUsage(tx)) return 0n;
  await lockCredits(tx);
  const { rows } = await tx.client.query(
    `UPDATE ${qualified(tx.schema, 'tf_browser_usage')}
     SET ended_at = COALESCE(ended_at, closes_at), charged_at = $1::timestamptz
     WHERE charged_at IS NULL AND (ended_at IS NOT NULL OR closes_at <= $1::timestamptz)
     RETURNING session_id::text, flow_id,
       floor(extract(epoch FROM opened_at) * 1000)::bigint::text AS opened,
       floor(extract(epoch FROM started_at) * 1000)::bigint::text AS started,
       ceil(extract(epoch FROM (ended_at - started_at)) / 60)::bigint::text AS minutes`,
    [now],
  );
  const stretch = z.object({
    session_id: z.string(),
    flow_id: z.string(),
    opened: z.string(),
    started: z.string(),
    minutes: z.string(),
  });
  let total = hasResources(tx) ? await settleResources(tx, now, 'session_id IS NOT NULL AND closes_at<=$1', []) : 0n;
  for (const row of rows.map(value => stretch.parse(value))) {
    const minutes = BigInt(row.minutes) > 0n ? BigInt(row.minutes) : 1n;
    const units = unitsFor(minutes * 60_000n);
    if (units <= 0n) continue;
    await chargeCredits(tx, {
      id: `browser:${row.session_id}:${row.opened}:${row.started}`,
      flowId: row.flow_id,
      activity: 'compute',
      modelId: 'compute-browser',
      units,
    });
    total += units;
  }
  return total;
}
