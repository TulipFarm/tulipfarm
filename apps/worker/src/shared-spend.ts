import { qualified, type createWorkspaceRuntime } from '@tulipfarm/workspace-storage/runtime';

type Transaction = Parameters<Parameters<ReturnType<typeof createWorkspaceRuntime>['transaction']>[2]>[0];
type Scope = { operation: string; sponsor: string; campaign: string; parent: string; child: string };
type Event =
  | { kind: 'reserve'; cents: number; retry?: boolean; onLimit?: () => void }
  | { kind: 'unknown' | 'absent'; reference: string }
  | { kind: 'partial' | 'settled'; reference: string; cents: number };

export function campaignSpend(tx: Transaction, scope: Scope, event: Event) {
  return spend(tx, scope, event, 'simulated-campaign-usd-v1');
}

export function refundSpend(tx: Transaction, scope: Scope, event: Event) {
  return spend(tx, scope, event, 'simulated-refund-usd-v1');
}

async function spend(
  tx: Transaction,
  scope: Scope,
  event: Event,
  policy: 'simulated-campaign-usd-v1' | 'simulated-refund-usd-v1',
) {
  const ceiling = policy === 'simulated-refund-usd-v1' ? 2500 : 4000;
  const { operation, sponsor, campaign, parent, child } = scope;
  const table = qualified(tx.schema, 'tf_shared_spend');
  const cents = 'cents' in event ? event.cents : 0;
  if ('cents' in event && (!Number.isSafeInteger(cents) || cents <= 0)) return false;
  const reference = event.kind === 'reserve' ? (event.retry ? 'reservation:2' : 'reservation') : event.reference;
  if (!reference.trim()) return false;
  await tx.client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 648303))', [tx.schema]);
  const history = (await tx.client.query(`SELECT * FROM ${table} WHERE operation=$1 ORDER BY id DESC`, [operation]))
    .rows;
  const last = history[0];
  if (
    last &&
    (last.policy !== policy ||
      last.sponsor !== sponsor ||
      last.campaign !== campaign ||
      last.parent !== parent ||
      last.child !== child)
  )
    return false;
  const repeated = history.find(row => row.reference === reference);
  if (event.kind === 'reserve') {
    if (
      !(
        await tx.client.query(
          `SELECT 1 FROM ${qualified(tx.schema, 'tf_memberships')} WHERE id=$1 AND removed_at IS NULL`,
          [sponsor],
        )
      ).rowCount
    )
      return false;
    if (last?.state === 'reserve') return last.reference === reference && last.held === cents;
    if (event.retry ? last?.state !== 'absent' || repeated || history.at(-1)?.held !== cents : last) return false;
  } else {
    if (!last) return false;
    if (repeated) return repeated.state === event.kind && (!('cents' in event) || repeated.settled === cents);
    if (last.held === 0) return false;
    if (event.kind === 'absent' && last.settled !== 0) return false;
    if (
      'cents' in event &&
      (cents < last.settled ||
        cents > last.settled + last.held ||
        (event.kind === 'partial' && (cents === last.settled || cents === last.settled + last.held)))
    )
      return false;
  }
  const totals = (
    await tx.client.query(
      `WITH balances AS (
        SELECT DISTINCT ON(operation) operation,sponsor,campaign,parent,child,policy,held+
          sum(settled-lagged) OVER(PARTITION BY operation) AS exposure
        FROM (
          SELECT *,CASE WHEN occurred_at>=date_trunc('day',statement_timestamp(),'UTC')
            THEN lag(settled,1,0) OVER(PARTITION BY operation ORDER BY id) ELSE settled END AS lagged
          FROM ${table}
        ) entries ORDER BY operation,id DESC
      )
      SELECT COALESCE(sum(exposure),0) AS workspace,
        COALESCE(sum(exposure) FILTER(WHERE sponsor=$1),0) AS sponsor,
        COALESCE(sum(exposure) FILTER(WHERE campaign=$2 AND policy=$5),0) AS campaign,
        COALESCE(sum(exposure) FILTER(WHERE parent=$3),0) AS parent,
        COALESCE(sum(exposure) FILTER(WHERE child=$4),0) AS child,
        COALESCE(sum(exposure) FILTER(WHERE operation=$6),0) AS action FROM balances`,
      [sponsor, campaign, parent, child, policy, operation],
    )
  ).rows[0];
  const settled = event.kind === 'partial' || event.kind === 'settled' ? cents : (last?.settled ?? 0);
  const held =
    event.kind === 'reserve'
      ? cents
      : event.kind === 'absent' || event.kind === 'settled'
        ? 0
        : last.held + last.settled - settled;
  const delta = held + settled - (last?.held ?? 0) - (last?.settled ?? 0);
  const balances: Record<string, { before: number; after: number }> = {};
  for (const [level, limit] of Object.entries({
    workspace: 5000,
    sponsor: 5000,
    campaign: 5000,
    parent: 5000,
    child: ceiling,
    action: ceiling,
  })) {
    const before = limit - Number(totals[level]);
    if (event.kind === 'reserve' && before < delta) {
      event.onLimit?.();
      return false;
    }
    balances[level] = { before, after: before - delta };
  }
  await tx.client.query(
    `INSERT INTO ${table}(operation,sponsor,campaign,parent,child,state,reference,held,settled,policy,balances)
    VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
    [operation, sponsor, campaign, parent, child, event.kind, reference, held, settled, policy, balances],
  );
  return true;
}
