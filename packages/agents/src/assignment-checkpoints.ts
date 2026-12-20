import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { AccessDenied, requireTablePermission } from '@tulipfarm/access';
import { canWriteTask, privateTaskVisible } from '@tulipfarm/tables/task-privacy';
import { TaskTableError } from '@tulipfarm/tables/tasks-table';
import { relation, type AgentTransaction } from './store.ts';

export const checkpointsInstalled = (tx: AgentTransaction) => 'commonVersion' in tx && Number(tx.commonVersion) >= 160;
export const checkpointInputSchema = z.strictObject({
  generation: z.int().positive(),
  previousId: z.uuid().nullable(),
  deadline: z.iso.datetime({ offset: true }),
  backupMembershipId: z.uuid(),
  accept: z.boolean().optional(),
});
export const checkpointSchema = z.object({
  generation: z.number(),
  id: z.uuid().nullable(),
  ownerMembershipId: z.uuid(),
  backupMembershipId: z.uuid().nullable(),
  deadline: z.string().nullable(),
  blocker: z.string().nullable(),
  canConfigure: z.boolean(),
  canAccept: z.boolean(),
});

export async function eligibleResponder(tx: AgentTransaction, membershipId: string, tableId: string, rowId: string) {
  const member = (
    await tx.client.query(`SELECT user_id FROM ${relation(tx, 'tf_memberships')} WHERE id=$1 AND removed_at IS NULL`, [
      membershipId,
    ])
  ).rows[0];
  if (!member) return false;
  const actor = { kind: 'human' as const, userId: String(member.user_id), membershipId };
  try {
    await requireTablePermission(tx, actor, tableId, 'table.row.read');
    await requireTablePermission(tx, actor, tableId, 'table.row.update');
    return (
      (await privateTaskVisible(tx, membershipId, tableId, rowId)) &&
      (await canWriteTask(tx, membershipId, tableId, rowId))
    );
  } catch (error) {
    if (error instanceof AccessDenied) return false;
    throw error;
  }
}

export async function readCheckpoint(tx: AgentTransaction, viewer: string, tableId: string, rowId: string) {
  if (!checkpointsInstalled(tx)) throw new TaskTableError('tasks-unavailable');
  const row = (
    await tx.client.query(
      `SELECT a.generation,coalesce(c.owner_id,a.sponsor_membership_id) AS owner_id,c.id,c.backup_id,c.deadline,c.blocker
     FROM ${relation(tx, 'tf_row_assignments')} a LEFT JOIN ${relation(tx, 'tf_assignment_checkpoints')} c
     ON c.table_id=a.table_id AND c.row_id=a.row_id AND c.generation=a.generation AND c.retired_at IS NULL
     WHERE a.table_id=$1 AND a.row_id=$2 AND a.run_state NOT IN ('done','stopped')`,
      [tableId, rowId],
    )
  ).rows[0];
  if (!row) throw new AccessDenied();
  return checkpointSchema.parse({
    generation: Number(row.generation),
    ownerMembershipId: row.owner_id,
    id: row.id,
    backupMembershipId: row.backup_id,
    deadline: row.deadline?.toISOString() ?? null,
    blocker: row.blocker,
    canConfigure: viewer === row.owner_id,
    canAccept: viewer === row.backup_id && !!row.blocker,
  });
}

export async function setCheckpoint(
  tx: AgentTransaction,
  viewer: string,
  tableId: string,
  rowId: string,
  value: unknown,
) {
  const input = checkpointInputSchema.parse(value);
  const current = await readCheckpoint(tx, viewer, tableId, rowId);
  if (
    current.generation !== input.generation ||
    current.id !== input.previousId ||
    !(input.accept ? current.canAccept : current.canConfigure) ||
    viewer === input.backupMembershipId ||
    !(await eligibleResponder(tx, input.backupMembershipId, tableId, rowId))
  )
    throw new AccessDenied();
  if (current.id) {
    await tx.client.query(
      `UPDATE ${relation(tx, 'tf_assignment_checkpoints')} SET retired_at=clock_timestamp() WHERE id=$1`,
      [current.id],
    );
    await tx.client.query(
      `UPDATE ${relation(tx, 'tf_inbox_items')} SET resolved_at=clock_timestamp() WHERE kind='waiting' AND source_id=$1 AND resolved_at IS NULL`,
      [current.id],
    );
  }
  const inserted = await tx.client.query(
    `INSERT INTO ${relation(tx, 'tf_assignment_checkpoints')}(id,table_id,row_id,generation,owner_id,backup_id,deadline,accepted)
    SELECT $1,$2,$3,$4,$5,$6,$7::timestamptz,$8 WHERE $7::timestamptz>clock_timestamp()`,
    [
      randomUUID(),
      tableId,
      rowId,
      current.generation,
      viewer,
      input.backupMembershipId,
      input.deadline,
      input.accept ?? false,
    ],
  );
  if (!inserted.rowCount) throw new AccessDenied();
  return readCheckpoint(tx, viewer, tableId, rowId);
}

export async function escalateCheckpoints(tx: AgentTransaction, stops: { taskId: string; userId: string }[]) {
  if (!checkpointsInstalled(tx)) return;
  const checkpoints = relation(tx, 'tf_assignment_checkpoints');
  const assignments = relation(tx, 'tf_row_assignments');
  await tx.client.query(`WITH retired AS (
    UPDATE ${checkpoints} c SET retired_at=clock_timestamp() WHERE retired_at IS NULL AND NOT EXISTS(
      SELECT FROM ${assignments} a WHERE a.table_id=c.table_id AND a.row_id=c.row_id AND a.generation=c.generation AND a.run_state NOT IN ('done','stopped')
    ) RETURNING id)
    UPDATE ${relation(tx, 'tf_inbox_items')} SET resolved_at=clock_timestamp() WHERE kind='waiting' AND source_id IN (SELECT id FROM retired) AND resolved_at IS NULL`);
  const rows = (
    await tx.client.query(`SELECT c.*,a.current_task_id,t.owner_user_id,
    CASE WHEN m.id IS NULL THEN 'Owner unavailable'
      WHEN a.run_state='failed' THEN 'Run failed'
      WHEN a.run_state='waiting' AND a.completion_hold='reconcile' THEN 'Reconciliation required'
      WHEN a.reason IN ('Agent unavailable','Needs reassignment','Out of credits','Prerequisite blocked') THEN a.reason
      ELSE 'Missed checkpoint' END AS cause,
    (SELECT count(*) FROM ${relation(tx, 'tf_row_assignment_runs')} r WHERE r.table_id=a.table_id AND r.row_id=a.row_id AND r.generation=a.generation) AS attempts
    FROM ${assignments} a JOIN ${checkpoints} c USING(table_id,row_id,generation)
    LEFT JOIN ${relation(tx, 'tf_memberships')} m ON m.id=c.owner_id AND m.removed_at IS NULL
    LEFT JOIN ${relation(tx, 'tf_agent_tasks')} t ON t.id=a.current_task_id
    WHERE c.retired_at IS NULL AND c.escalated_at IS NULL AND a.run_state NOT IN ('done','stopped')
      AND (c.deadline<=clock_timestamp() OR m.id IS NULL OR a.run_state='failed'
        OR (a.run_state='waiting' AND a.completion_hold='reconcile') OR a.reason IN ('Agent unavailable','Needs reassignment','Out of credits','Prerequisite blocked'))
    ORDER BY c.deadline LIMIT 50 FOR UPDATE OF a SKIP LOCKED`)
  ).rows;
  for (const row of rows) {
    const updated = await tx.client.query(
      `UPDATE ${checkpoints} SET blocker=$2,escalated_at=clock_timestamp()
      WHERE id=$1 AND retired_at IS NULL AND escalated_at IS NULL`,
      [row.id, row.cause],
    );
    if (!updated.rowCount) continue;
    if (row.current_task_id && row.owner_user_id)
      stops.push({ taskId: row.current_task_id, userId: row.owner_user_id });
    const backup = await eligibleResponder(tx, row.backup_id, row.table_id, row.row_id);
    for (const member of [row.owner_id, row.backup_id]) {
      const isBackup = member === row.backup_id;
      if (!(isBackup ? backup : await eligibleResponder(tx, member, row.table_id, row.row_id))) continue;
      const action = isBackup
        ? 'Review evidence before accepting responsibility and setting a new deadline.'
        : `Review evidence and reset the checkpoint.${backup ? '' : ' Choose another backup.'}`;
      await tx.client.query(
        `INSERT INTO ${relation(tx, 'tf_inbox_items')}(id,membership_id,kind,table_id,row_id,source_id,summary)
        VALUES($1,$2,'waiting',$3,$4,$5,$6) ON CONFLICT DO NOTHING`,
        [randomUUID(), member, row.table_id, row.row_id, row.id, `${row.cause} · ${row.attempts} runs. ${action}`],
      );
    }
  }
}
