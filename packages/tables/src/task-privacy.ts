import type { AuthorizationTransaction } from '@tulipfarm/access';
import { qualified } from '@tulipfarm/workspace-storage/runtime';
import { relationInstalled } from '@tulipfarm/workspace-storage/transaction-reads';

type Tx = AuthorizationTransaction;
const relation = (tx: Tx, name: string) => qualified(tx.schema, name);

export async function privateTasksInstalled(tx: Tx): Promise<boolean> {
  return relationInstalled(tx.client, relation(tx, 'tf_private_tasks'));
}

export async function markTaskPrivate(
  tx: Tx,
  input: {
    tableId: string;
    rowId: string;
    ownerMembershipId: string;
    originConversationId?: string | null | undefined;
  },
): Promise<void> {
  if (!(await privateTasksInstalled(tx))) return;
  await tx.client.query(
    `INSERT INTO ${relation(tx, 'tf_private_tasks')} (table_id, row_id, owner_membership_id, origin_conversation_id)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (table_id, row_id) DO NOTHING`,
    [input.tableId, input.rowId, input.ownerMembershipId, input.originConversationId ?? null],
  );
}

export async function privateTaskOwner(tx: Tx, tableId: string, rowId: string): Promise<string | null> {
  if (!(await privateTasksInstalled(tx))) return null;
  const row = (
    await tx.client.query<{ owner_membership_id: string }>(
      `SELECT owner_membership_id FROM ${relation(tx, 'tf_private_tasks')} WHERE table_id=$1 AND row_id=$2`,
      [tableId, rowId],
    )
  ).rows[0];
  return row?.owner_membership_id ?? null;
}

export async function privateTaskVisible(
  tx: Tx,
  membershipId: string | null,
  tableId: string,
  rowId: string,
): Promise<boolean> {
  const owner = await privateTaskOwner(tx, tableId, rowId);
  if (!owner) return true;
  return membershipId !== null && owner === membershipId;
}

export async function hiddenPrivateTaskIds(tx: Tx, membershipId: string | null, tableId: string): Promise<Set<string>> {
  if (!(await privateTasksInstalled(tx))) return new Set();
  const rows = membershipId
    ? await tx.client.query<{ row_id: string }>(
        `SELECT row_id FROM ${relation(tx, 'tf_private_tasks')} WHERE table_id=$1 AND owner_membership_id<>$2`,
        [tableId, membershipId],
      )
    : await tx.client.query<{ row_id: string }>(
        `SELECT row_id FROM ${relation(tx, 'tf_private_tasks')} WHERE table_id=$1`,
        [tableId],
      );
  return new Set(rows.rows.map(row => row.row_id));
}
