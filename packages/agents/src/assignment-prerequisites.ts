import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { AccessDenied } from '@tulipfarm/access';
import { formatTaskKey, taskNumberOf } from '@tulipfarm/tables/task-keys';
import { privateTaskVisible } from '@tulipfarm/tables/task-privacy';
import { TaskTableError } from '@tulipfarm/tables/tasks-table';
import { readCheckpoint, eligibleResponder } from './assignment-checkpoints.ts';
import { completionGate, type AssignmentIdentity } from './assignment-evidence.ts';
import { relation, type AgentTransaction } from './store.ts';

export const prerequisitesInstalled = (tx: AgentTransaction) =>
  'commonVersion' in tx && Number(tx.commonVersion) >= 162;
export const prerequisiteInputSchema = z.strictObject({
  generation: z.int().positive(),
  requiredRowId: z.string().trim().min(1).max(36),
  action: z.enum(['require', 'remove']),
  edgeId: z.uuid().optional(),
});
const stateSchema = z.enum(['waiting', 'blocked', 'verified']);
export const prerequisitesSchema = z.object({
  generation: z.number(),
  canConfigure: z.boolean(),
  items: z.array(z.object({ id: z.uuid(), rowId: z.uuid(), key: z.string().nullable(), state: stateSchema })),
});
export const prerequisiteBlocked = 'Prerequisite blocked';
export const prerequisiteWaiting = 'Waiting for prerequisite verification';

async function graph(tx: AgentTransaction, row: AssignmentIdentity) {
  const edges = relation(tx, 'tf_assignment_prerequisites');
  return (
    await tx.client.query<{
      root: string;
      required_row_id: string;
      required_generation: string;
      run_state: string | null;
    }>(
      `WITH RECURSIVE paths(root,required_row_id,required_generation) AS (
    SELECT id,required_row_id,required_generation FROM ${edges}
    WHERE table_id=$1 AND row_id=$2 AND generation=$3 AND removed_at IS NULL
    UNION
    SELECT p.root,e.required_row_id,e.required_generation FROM paths p JOIN ${edges} e
      ON e.table_id=$1 AND e.row_id=p.required_row_id AND e.generation=p.required_generation AND e.removed_at IS NULL
  ) SELECT p.*,a.run_state FROM paths p LEFT JOIN ${relation(tx, 'tf_row_assignments')} a
    ON a.table_id=$1 AND a.row_id=p.required_row_id AND a.generation=p.required_generation`,
      [row.table_id, row.row_id, row.generation],
    )
  ).rows;
}

async function states(tx: AgentTransaction, row: AssignmentIdentity) {
  type State = z.infer<typeof stateSchema>;
  const result = new Map<string, State>();
  const checked = new Map<string, State>();
  for (const node of await graph(tx, row)) {
    const key = `${node.required_row_id}:${node.required_generation}`;
    let state = checked.get(key);
    if (!state) {
      if (!node.run_state || ['failed', 'stopped'].includes(node.run_state)) state = 'blocked';
      else if (node.run_state !== 'done') state = 'waiting';
      else {
        const gate = await completionGate(tx, {
          table_id: row.table_id,
          row_id: node.required_row_id,
          generation: Number(node.required_generation),
        });
        state = gate.requirements.length && !gate.held.length ? 'verified' : 'blocked';
      }
      checked.set(key, state);
    }
    const previous = result.get(node.root);
    if (!previous || state === 'blocked' || previous === 'verified') result.set(node.root, state);
  }
  return result;
}

export async function prerequisiteHold(tx: AgentTransaction, row: AssignmentIdentity) {
  if (!prerequisitesInstalled(tx)) return null;
  const values = [...(await states(tx, row)).values()];
  return values.includes('blocked') ? prerequisiteBlocked : values.includes('waiting') ? prerequisiteWaiting : null;
}

export async function readPrerequisites(tx: AgentTransaction, viewer: string, tableId: string, rowId: string) {
  if (!prerequisitesInstalled(tx)) throw new TaskTableError('tasks-unavailable');
  const current = await readCheckpoint(tx, viewer, tableId, rowId);
  const edges = (
    await tx.client.query<{ id: string; required_row_id: string }>(
      `SELECT id,required_row_id FROM ${relation(tx, 'tf_assignment_prerequisites')}
     WHERE table_id=$1 AND row_id=$2 AND generation=$3 AND removed_at IS NULL ORDER BY created_at,id`,
      [tableId, rowId, current.generation],
    )
  ).rows;
  const statuses = await states(tx, { table_id: tableId, row_id: rowId, generation: current.generation });
  const items = [];
  for (const edge of edges) {
    if (!(await privateTaskVisible(tx, viewer, tableId, edge.required_row_id))) continue;
    const number = await taskNumberOf(tx, tableId, edge.required_row_id);
    items.push({
      id: edge.id,
      rowId: edge.required_row_id,
      key: number === null ? null : formatTaskKey(number),
      state: statuses.get(edge.id) ?? 'blocked',
    });
  }
  return prerequisitesSchema.parse({
    generation: current.generation,
    canConfigure: current.canConfigure && (await eligibleResponder(tx, viewer, tableId, rowId)),
    items,
  });
}

export async function editPrerequisite(
  tx: AgentTransaction,
  viewer: string,
  tableId: string,
  rowId: string,
  input: z.infer<typeof prerequisiteInputSchema>,
) {
  const current = await readCheckpoint(tx, viewer, tableId, rowId);
  if (!current.canConfigure || current.generation !== input.generation || input.requiredRowId === rowId)
    throw new AccessDenied();
  const edges = relation(tx, 'tf_assignment_prerequisites');
  const params = [tableId, rowId, current.generation, input.requiredRowId, viewer];
  if (input.action === 'remove') {
    const removed = await tx.client.query(
      `UPDATE ${edges} SET removed_at=clock_timestamp(),removed_by=$5
      WHERE table_id=$1 AND row_id=$2 AND generation=$3 AND required_row_id=$4 AND id=$6 AND removed_at IS NULL`,
      [...params, input.edgeId],
    );
    if (!removed.rowCount) throw new AccessDenied();
    return;
  }
  const child = (
    await tx.client.query(
      `SELECT generation FROM ${relation(tx, 'tf_row_assignments')}
    WHERE table_id=$1 AND row_id=$2 AND run_state<>'stopped' FOR UPDATE`,
      [tableId, input.requiredRowId],
    )
  ).rows[0];
  if (!child) throw new AccessDenied();
  const downstream = await graph(tx, {
    table_id: tableId,
    row_id: input.requiredRowId,
    generation: Number(child.generation),
  });
  if (downstream.some(node => node.required_row_id === rowId.toLowerCase())) throw new AccessDenied();
  const inserted = await tx.client.query(
    `INSERT INTO ${edges}(table_id,row_id,generation,required_row_id,created_by,id,required_generation)
    VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT DO NOTHING`,
    [...params, randomUUID(), child.generation],
  );
  if (!inserted.rowCount) throw new AccessDenied();
}
