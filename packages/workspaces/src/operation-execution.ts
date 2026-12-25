import { AccessDenied, lockAndResolveHuman, type AuthorizationTransaction, type HumanActor } from '@tulipfarm/access';
import { isAutoMode } from '@tulipfarm/workspace-storage/action-review';
import { commonCompatibility, qualified } from '@tulipfarm/workspace-storage/runtime';
import { policySchema, type OperationPolicy, type ControlCommand, type OperationQueue } from './operation-controls.ts';
import { evaluateRecord, checkMapping, OperationConflict, type LiveSource } from './operation-evaluation.ts';
import { operationRecords } from './operation-sources.ts';
import type { WorkspaceStore } from './storage.ts';

type Tx = AuthorizationTransaction;
export const operationCompatibility = { minimum: 167, maximum: commonCompatibility.maximum };
export function operationTables(tx: Tx) {
  return {
    ops: qualified(tx.schema, 'tf_operations'),
    rules: qualified(tx.schema, 'tf_operation_rules'),
    work: qualified(tx.schema, 'tf_operation_work'),
    changes: qualified(tx.schema, 'tf_operation_changes'),
    switches: qualified(tx.schema, 'tf_operation_switches'),
    members: qualified(tx.schema, 'tf_memberships'),
    teams: qualified(tx.schema, 'tf_member_teams'),
  };
}

export function evaluated(policy: OperationPolicy, source: LiveSource, now: Date) {
  checkMapping(source, policy);
  return source.records.flatMap(row => {
    const proposal = evaluateRecord(policy, row, now);
    return proposal ? [{ ...proposal, id: row.id, version: row.version }] : [];
  });
}

type Match = ReturnType<typeof evaluated>[number];
export async function reconcileOperation(
  tx: Tx,
  id: string,
  revision: number,
  policy: OperationPolicy,
  source: LiveSource,
  observed: Record<string, string>,
  mode: 'active' | 'missed',
  now: Date,
) {
  const { changes, work } = operationTables(tx);
  const matches = evaluated(policy, source, now);
  const before = { ...observed };
  const reset = new Set<string>();
  for (;;) {
    const { rows } = await tx.client.query(
      `WITH consumed AS (
         DELETE FROM ${changes} WHERE operation_id=$1 AND revision=$2 AND history_id IN
           (SELECT history_id FROM ${changes} WHERE operation_id=$1 AND revision=$2 ORDER BY history_id LIMIT 100)
         RETURNING history_id
       )
       SELECT h.row_id,h.token,h.operation,h.created_at,h.values FROM consumed c
       LEFT JOIN ${qualified(tx.schema, 'tf_table_row_history')} h ON h.id=c.history_id AND h.table_id=$3`,
      [id, revision, policy.mapping.tableId],
    );
    for (const row of rows) {
      if (!before[row.row_id]) continue;
      const decision =
        row.operation !== 'delete' && row.values
          ? evaluateRecord(
              policy,
              { id: row.row_id, version: row.token, values: source.historyValues(row.values) },
              row.created_at,
            )?.decision
          : null;
      if (decision !== before[row.row_id]) {
        reset.add(row.row_id);
        delete before[row.row_id];
      }
    }
    if (rows.length < 100) break;
  }
  if (reset.size)
    await tx.client.query(
      `UPDATE ${work} SET state='withdrawn',generation=generation+1 WHERE operation_id=$1 AND revision=$2
     AND record_id=ANY($3::uuid[]) AND state NOT IN ('completed','withdrawn')`,
      [id, revision, [...reset]],
    );
  await recordTransitions(tx, id, revision, before, matches, mode);
  return Object.fromEntries(matches.map(m => [m.id, m.decision]));
}
export async function recordTransitions(
  tx: Tx,
  id: string,
  revision: number,
  before: Record<string, string>,
  matches: Match[],
  mode: 'active' | 'backlog' | 'missed',
) {
  const { ops, work } = operationTables(tx);
  const next = Object.fromEntries(matches.map(m => [m.id, m.decision]));
  const events = matches.filter(m => before[m.id] !== m.decision);
  if (events.length) {
    await tx.client.query(
      `INSERT INTO ${work}(operation_id,revision,record_id,record_version,state,decision)
       SELECT $1,$2,event.id,event.version,event.status,event.decision FROM jsonb_to_recordset($3::jsonb)
       AS event(id uuid,version text,status text,decision text)`,
      [
        id,
        revision,
        JSON.stringify(
          events.map(m => ({
            id: m.id,
            version: m.version,
            decision: m.decision,
            status: mode === 'active' ? (m.review ? 'review' : 'routed') : mode,
          })),
        ),
      ],
    );
  }
  await tx.client.query(`UPDATE ${ops} SET observed=$2 WHERE id=$1 AND observed IS DISTINCT FROM $2::jsonb`, [
    id,
    next,
  ]);
}

export async function currentWork(tx: Tx, actor: HumanActor, id?: string) {
  const { ops, work, rules, teams } = operationTables(tx);
  const rows = await tx.client.query(
    `SELECT w.*,o.owner_id,o.generation AS operation_generation,o.state AS operation_state,r.policy
     FROM ${work} w JOIN ${ops} o ON w.operation_id=o.id
     JOIN ${rules} r ON r.operation_id=o.id AND r.revision=w.revision
     WHERE w.state NOT IN ('completed','withdrawn') AND ($2::uuid IS NULL OR w.id=$2)
     AND (o.owner_id=$1 OR (w.state IN ('review','routed') AND (
       (r.policy#>>'{mapping,destination,kind}'='member' AND r.policy#>>'{mapping,destination,id}'=$1::text)
       OR (r.policy#>>'{mapping,destination,kind}'='team' AND EXISTS (
         SELECT 1 FROM ${teams} mt WHERE mt.membership_id=$1 AND mt.team_id::text=r.policy#>>'{mapping,destination,id}')))))
     ORDER BY w.created_at DESC,w.id`,
    [actor.membershipId, id ?? null],
  );
  const auto = await isAutoMode(tx);
  const sources = new Map<string, LiveSource | null>();
  const visible: OperationQueue['work'] = [];
  const now = new Date();
  for (const row of rows.rows) {
    const policy = policySchema.parse(row.policy);
    const table = policy.mapping.tableId;
    if (!sources.has(table)) {
      try {
        sources.set(table, await operationRecords(tx, actor, table));
      } catch (e) {
        if (!(e instanceof AccessDenied)) throw e;
        sources.set(table, null);
      }
    }
    const source = sources.get(table);
    if (!source) continue;
    const record = source.records.find(r => r.id === row.record_id);
    const match = record && evaluateRecord(policy, record, now);
    if (!record || !match || match.decision !== row.decision || row.record_version !== record.version) continue;
    visible.push({
      id: row.operation_id,
      generation: row.operation_generation,
      workId: row.id,
      workGeneration: row.generation,
      state: auto && ['review', 'held'].includes(row.state) ? 'routed' : row.state,
      revision: row.revision,
      title: policy.definition.title,
      owner: actor.membershipId === row.owner_id,
      paused: row.operation_state === 'paused',
      record: match.record,
      outcome: match.outcome,
      reason: match.reason,
    });
  }
  return visible;
}

export async function resolveWork(tx: Tx, actor: HumanActor, command: Extract<ControlCommand, { workId: string }>) {
  const { ops, work } = operationTables(tx);
  await tx.client.query(`SELECT id FROM ${ops} WHERE id=$1 FOR UPDATE`, [command.id]);
  const [item] = await currentWork(tx, actor, command.workId);
  if (!item || command.id !== item.id) throw new AccessDenied();
  if (item.paused || command.generation !== item.generation || command.workGeneration !== item.workGeneration)
    throw new OperationConflict('This item changed. Reload to check the current action.');
  let next: string;
  if (item.owner && ['backlog', 'missed'].includes(item.state) && ['include', 'dismiss'].includes(command.action)) {
    const decision = (await tx.client.query(`SELECT decision FROM ${work} WHERE id=$1`, [command.workId])).rows[0]
      .decision;
    next = command.action === 'dismiss' ? 'withdrawn' : ['reminder', 'reply'].includes(decision) ? 'review' : 'routed';
  } else if (item.state === 'review' && command.action === 'approve') next = 'completed';
  else if (item.state === 'routed' && command.action === 'complete') next = 'completed';
  else throw new AccessDenied();
  const result = await tx.client.query(
    `UPDATE ${work} SET state=$2,decided_by=$3,generation=generation+1 WHERE id=$1 AND generation=$4`,
    [item.workId, next, actor.membershipId, item.workGeneration],
  );
  if (!result.rowCount) throw new OperationConflict('This item was already handled.');
}

export async function refreshPending(
  tx: Tx,
  actor: HumanActor,
  id: string,
  now: Date,
  source: LiveSource,
  resume: boolean,
) {
  const { work, rules } = operationTables(tx);
  const pending = await tx.client.query(
    `SELECT w.*,r.policy FROM ${work} w JOIN ${rules} r ON r.operation_id=w.operation_id AND r.revision=w.revision
     WHERE w.operation_id=$1 AND w.state NOT IN ('completed','withdrawn')`,
    [id],
  );
  const sources = new Map([[source.source.id, source]]);
  for (const row of pending.rows) {
    const policy = policySchema.parse(row.policy);
    const key = policy.mapping.tableId;
    if (!sources.has(key)) sources.set(key, await operationRecords(tx, actor, key));
    const records = sources.get(key)!;
    checkMapping(records, policy);
    const record = records.records.find(item => item.id === row.record_id);
    const match = record && evaluateRecord(policy, record, now);
    const state =
      !match || match.decision !== row.decision ? 'withdrawn' : resume && row.state === 'held' ? 'review' : row.state;
    if (state !== row.state || (record && record.version !== row.record_version))
      await tx.client.query(
        `UPDATE ${work} SET state=$2,record_version=$3,generation=generation+1,decided_by=NULL WHERE id=$1`,
        [row.id, state, record?.version ?? row.record_version],
      );
  }
}

export async function runOperation(runtime: WorkspaceStore['runtime'], workspaceId: string, id: string) {
  return runtime.transaction(workspaceId, operationCompatibility, async tx => {
    const { ops, rules, members } = operationTables(tx);
    const owner = (
      await tx.client.query(
        `SELECT m.user_id FROM ${ops} o JOIN ${members} m ON m.id=o.owner_id AND m.removed_at IS NULL WHERE o.id=$1`,
        [id],
      )
    ).rows[0];
    if (!owner) return false;
    const actor = await lockAndResolveHuman(tx, owner.user_id);
    const operation = (
      await tx.client.query(
        `SELECT o.state,o.published,o.observed,r.policy FROM ${ops} o JOIN ${rules} r ON r.operation_id=o.id AND r.revision=o.published
       WHERE o.id=$1 AND o.owner_id=$2 FOR UPDATE OF o`,
        [id, actor.membershipId],
      )
    ).rows[0];
    if (!operation || operation.state === 'replaced') return false;
    const policy = policySchema.parse(operation.policy);
    const source = await operationRecords(tx, actor, policy.mapping.tableId);
    if (source.overlaps.length) throw new OperationConflict('Another workflow now handles this source.');
    const now = new Date();
    await refreshPending(tx, actor, id, now, source, false);
    await reconcileOperation(
      tx,
      id,
      operation.published,
      policy,
      source,
      operation.observed,
      operation.state === 'paused' ? 'missed' : 'active',
      now,
    );
    return true;
  });
}
