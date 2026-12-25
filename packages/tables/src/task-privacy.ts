import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { AccessDenied, actorSchema, canAccessTable, type AuthorizationTransaction } from '@tulipfarm/access';
import { qualified } from '@tulipfarm/workspace-storage/runtime';
import { relationInstalled } from '@tulipfarm/workspace-storage/transaction-reads';
import { taskFields } from './tasks-table.ts';
import { activeGeneration, GenerationError, readRecord } from './store.ts';

type Tx = AuthorizationTransaction;
const relation = (tx: Tx, name: string) => qualified(tx.schema, name);

export const taskVisibilitySchema = z.enum(['restricted', 'workspace']);
export type TaskVisibility = z.infer<typeof taskVisibilitySchema>;

export const taskRoleSchema = z.enum(['read', 'write']);
export type TaskRole = z.infer<typeof taskRoleSchema>;

export const taskGrantSchema = z.strictObject({
  principalType: z.enum(['member', 'team']),
  principalId: z.uuid(),
  role: taskRoleSchema,
});
export type TaskGrant = z.infer<typeof taskGrantSchema>;

export const taskAccessSummarySchema = z.strictObject({
  visibility: taskVisibilitySchema,
  scope: z.enum(['only-me', 'shared', 'workspace']),
  workspaceRole: taskRoleSchema,
  ownerMembershipId: z.uuid().nullable(),
  canEdit: z.boolean(),
  isOwner: z.boolean(),
  grantCount: z.number().int().nonnegative(),
});
export type TaskAccessSummary = z.infer<typeof taskAccessSummarySchema>;

export const taskSharingSchema = z.strictObject({
  visibility: taskVisibilitySchema,
  workspaceRole: taskRoleSchema,
  ownerMembershipId: z.uuid().nullable(),
  isOwner: z.boolean(),
  grants: z.array(taskGrantSchema),
});
export type TaskSharing = z.infer<typeof taskSharingSchema>;

export const taskSharingInputSchema = z.strictObject({
  visibility: taskVisibilitySchema,
  workspaceRole: taskRoleSchema.default('write'),
  grants: z.array(taskGrantSchema).max(200).default([]),
});
export type TaskSharingInput = z.infer<typeof taskSharingInputSchema>;

export type TaskWatcherSource = 'creator' | 'assigned' | 'commented' | 'manual';

export async function privateTasksInstalled(tx: Tx): Promise<boolean> {
  return relationInstalled(tx.client, relation(tx, 'tf_private_tasks'));
}

export async function taskAccessInstalled(tx: Tx): Promise<boolean> {
  return relationInstalled(tx.client, relation(tx, 'tf_task_access'));
}

export async function taskWatchersInstalled(tx: Tx): Promise<boolean> {
  return relationInstalled(tx.client, relation(tx, 'tf_task_watchers'));
}

export async function markTaskPrivate(
  tx: Tx,
  input: {
    tableId: string;
    rowId: string;
    ownerMembershipId: string;
    originConversationId?: string | null | undefined;
    assigneeMembershipId?: string | null | undefined;
  },
): Promise<void> {
  if (await privateTasksInstalled(tx)) {
    await tx.client.query(
      `INSERT INTO ${relation(tx, 'tf_private_tasks')} (table_id, row_id, owner_membership_id, origin_conversation_id)
       VALUES ($1, $2, $3, $4)
       ON CONFLICT (table_id, row_id) DO NOTHING`,
      [input.tableId, input.rowId, input.ownerMembershipId, input.originConversationId ?? null],
    );
  }
  if (await taskAccessInstalled(tx)) {
    await tx.client.query(
      `INSERT INTO ${relation(tx, 'tf_task_access')} (table_id, row_id, owner_membership_id, visibility, workspace_role, updated_at)
       VALUES ($1, $2, $3, 'restricted', 'read', clock_timestamp())
       ON CONFLICT (table_id, row_id) DO UPDATE
         SET visibility='restricted', workspace_role='read', updated_at=clock_timestamp()`,
      [input.tableId, input.rowId, input.ownerMembershipId],
    );
    await tx.client.query(`DELETE FROM ${relation(tx, 'tf_task_grants')} WHERE table_id=$1 AND row_id=$2`, [
      input.tableId,
      input.rowId,
    ]);
    await shareTaskWithAssignee(tx, input);
  }
  await autoWatchTask(tx, input.tableId, input.rowId, input.ownerMembershipId, 'creator');
}

export async function mayShareTask(tx: Tx, actor: unknown, tableId: string): Promise<boolean> {
  const parsed = actorSchema.safeParse(actor);
  return parsed.success && canAccessTable(tx, parsed.data, tableId, 'table.row.update');
}

export async function shareTaskWithAssignee(
  tx: Tx,
  input: {
    tableId: string;
    rowId: string;
    ownerMembershipId: string;
    assigneeMembershipId?: string | null | undefined;
  },
): Promise<void> {
  if (!input.assigneeMembershipId || input.assigneeMembershipId === input.ownerMembershipId) return;
  await tx.client.query(
    `INSERT INTO ${relation(tx, 'tf_task_access')} (table_id, row_id, owner_membership_id, visibility, workspace_role)
     VALUES ($1, $2, $3, 'restricted', 'write')
     ON CONFLICT (table_id, row_id) DO NOTHING`,
    [input.tableId, input.rowId, input.ownerMembershipId],
  );
  await tx.client.query(
    `INSERT INTO ${relation(tx, 'tf_task_grants')} (table_id, row_id, principal_type, principal_id, role, granted_by)
     SELECT table_id, row_id, 'member', $3, 'write', owner_membership_id FROM ${relation(tx, 'tf_task_access')}
     WHERE table_id=$1 AND row_id=$2 AND owner_membership_id=$4 AND NOT (visibility='workspace' AND workspace_role='write')
     FOR UPDATE
     ON CONFLICT (table_id, row_id, principal_type, principal_id) DO UPDATE SET role='write'`,
    [input.tableId, input.rowId, input.assigneeMembershipId, input.ownerMembershipId],
  );
}

export async function decideAssigneeSharing(
  tx: Tx,
  input: {
    tableId: string;
    rowId: string;
    actor: unknown;
    actorMembershipId: string | null;
    assigneeMembershipId: string;
    mayShare?: boolean;
  },
): Promise<'not-needed' | 'share' | 'refuse'> {
  if (!(await taskAccessInstalled(tx))) return 'not-needed';
  if (await privateTaskVisible(tx, input.assigneeMembershipId, input.tableId, input.rowId)) return 'not-needed';
  const { data: actor } = actorSchema.safeParse(input.actor);
  if (input.mayShare === false || actor?.kind === 'agent') return 'refuse';
  const owner = await privateTaskOwner(tx, input.tableId, input.rowId);
  return owner !== null && owner === input.actorMembershipId && (await mayShareTask(tx, actor, input.tableId))
    ? 'share'
    : 'refuse';
}

export async function initializeTaskAccess(
  tx: Tx,
  input: {
    tableId: string;
    rowId: string;
    ownerMembershipId: string;
    parentRowId?: string | null | undefined;
    assigneeMembershipId?: string | null | undefined;
  },
): Promise<void> {
  if (!(await taskAccessInstalled(tx))) return;
  let visibility: TaskVisibility = 'restricted';
  let workspaceRole: TaskRole = 'write';
  let parentOwner: string | null = null;
  let parentGrants: TaskGrant[] = [];

  if (input.parentRowId) {
    const parentRow = (
      await tx.client.query<{
        owner_membership_id: string;
        visibility: TaskVisibility;
        workspace_role: TaskRole;
      }>(
        `SELECT owner_membership_id, visibility, workspace_role FROM ${relation(tx, 'tf_task_access')} WHERE table_id=$1 AND row_id=$2`,
        [input.tableId, input.parentRowId],
      )
    ).rows[0];
    if (parentRow) {
      visibility = parentRow.visibility;
      workspaceRole = parentRow.workspace_role;
      parentOwner = parentRow.owner_membership_id;
      parentGrants = (
        await tx.client.query<{ principal_type: 'member' | 'team'; principal_id: string; role: TaskRole }>(
          `SELECT principal_type, principal_id, role FROM ${relation(tx, 'tf_task_grants')} WHERE table_id=$1 AND row_id=$2`,
          [input.tableId, input.parentRowId],
        )
      ).rows.map(row => ({
        principalType: row.principal_type,
        principalId: row.principal_id,
        role: row.role,
      }));
    } else if (await privateTasksInstalled(tx)) {
      const legacyPrivate = (
        await tx.client.query<{ owner_membership_id: string }>(
          `SELECT owner_membership_id FROM ${relation(tx, 'tf_private_tasks')} WHERE table_id=$1 AND row_id=$2`,
          [input.tableId, input.parentRowId],
        )
      ).rows[0];
      if (!legacyPrivate) {
        visibility = 'workspace';
        workspaceRole = 'write';
      }
    } else {
      visibility = 'workspace';
      workspaceRole = 'write';
    }
  }

  await tx.client.query(
    `INSERT INTO ${relation(tx, 'tf_task_access')} (table_id, row_id, owner_membership_id, visibility, workspace_role)
     VALUES ($1, $2, $3, $4, $5)
     ON CONFLICT (table_id, row_id) DO NOTHING`,
    [input.tableId, input.rowId, input.ownerMembershipId, visibility, workspaceRole],
  );

  const grantsToCopy = [...parentGrants];
  if (
    parentOwner &&
    parentOwner !== input.ownerMembershipId &&
    (visibility === 'restricted' || workspaceRole === 'read')
  ) {
    if (!grantsToCopy.some(g => g.principalType === 'member' && g.principalId === parentOwner)) {
      grantsToCopy.push({ principalType: 'member', principalId: parentOwner, role: 'write' });
    }
  }
  for (const grant of grantsToCopy) {
    if (grant.principalType === 'member' && grant.principalId === input.ownerMembershipId) continue;
    await tx.client.query(
      `INSERT INTO ${relation(tx, 'tf_task_grants')} (table_id, row_id, principal_type, principal_id, role, granted_by)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (table_id, row_id, principal_type, principal_id) DO NOTHING`,
      [input.tableId, input.rowId, grant.principalType, grant.principalId, grant.role, input.ownerMembershipId],
    );
  }
  await shareTaskWithAssignee(tx, input);

  await autoWatchTask(tx, input.tableId, input.rowId, input.ownerMembershipId, 'creator');
}

export async function privateTaskOwner(tx: Tx, tableId: string, rowId: string): Promise<string | null> {
  if (await taskAccessInstalled(tx)) {
    const row = (
      await tx.client.query<{ owner_membership_id: string; visibility: TaskVisibility }>(
        `SELECT owner_membership_id, visibility FROM ${relation(tx, 'tf_task_access')} WHERE table_id=$1 AND row_id=$2`,
        [tableId, rowId],
      )
    ).rows[0];
    if (row) return row.visibility === 'restricted' ? row.owner_membership_id : null;
  }
  if (!(await privateTasksInstalled(tx))) return null;
  const row = (
    await tx.client.query<{ owner_membership_id: string }>(
      `SELECT owner_membership_id FROM ${relation(tx, 'tf_private_tasks')} WHERE table_id=$1 AND row_id=$2`,
      [tableId, rowId],
    )
  ).rows[0];
  return row?.owner_membership_id ?? null;
}

async function hasTaskGrant(
  tx: Tx,
  tableId: string,
  rowId: string,
  membershipId: string,
  requiredRole?: TaskRole,
): Promise<boolean> {
  const roleClause = requiredRole === 'write' ? `AND tg.role='write'` : '';
  const result = await tx.client.query(
    `SELECT 1 FROM ${relation(tx, 'tf_task_grants')} tg
     WHERE tg.table_id=$1 AND tg.row_id=$2 ${roleClause}
       AND (
         (tg.principal_type='member' AND tg.principal_id=$3)
         OR (tg.principal_type='team' AND EXISTS (
           SELECT 1 FROM ${relation(tx, 'tf_member_teams')} mt
           WHERE mt.team_id=tg.principal_id AND mt.membership_id=$3
         ))
       )
     LIMIT 1`,
    [tableId, rowId, membershipId],
  );
  return Boolean(result.rowCount);
}

export async function privateTaskVisible(
  tx: Tx,
  membershipId: string | null,
  tableId: string,
  rowId: string,
): Promise<boolean> {
  if (await taskAccessInstalled(tx)) {
    const row = (
      await tx.client.query<{ owner_membership_id: string; visibility: TaskVisibility }>(
        `SELECT owner_membership_id, visibility FROM ${relation(tx, 'tf_task_access')} WHERE table_id=$1 AND row_id=$2`,
        [tableId, rowId],
      )
    ).rows[0];
    if (row) {
      if (row.visibility === 'workspace') return true;
      if (!membershipId) return false;
      if (row.owner_membership_id === membershipId) return true;
      return hasTaskGrant(tx, tableId, rowId, membershipId);
    }
  }
  const owner = await privateTaskOwner(tx, tableId, rowId);
  if (!owner) return true;
  return membershipId !== null && owner === membershipId;
}

export async function canWriteTask(
  tx: Tx,
  membershipId: string | null,
  tableId: string,
  rowId: string,
): Promise<boolean> {
  if (await taskAccessInstalled(tx)) {
    const row = (
      await tx.client.query<{ owner_membership_id: string; visibility: TaskVisibility; workspace_role: TaskRole }>(
        `SELECT owner_membership_id, visibility, workspace_role FROM ${relation(tx, 'tf_task_access')} WHERE table_id=$1 AND row_id=$2`,
        [tableId, rowId],
      )
    ).rows[0];
    if (row) {
      if (!membershipId) return false;
      if (row.owner_membership_id === membershipId) return true;
      if (row.visibility === 'workspace' && row.workspace_role === 'write') return true;
      return hasTaskGrant(tx, tableId, rowId, membershipId, 'write');
    }
  }
  return privateTaskVisible(tx, membershipId, tableId, rowId);
}

export async function visibleTaskSqlPredicate(
  tx: Tx,
  tableIdParam: string,
  membershipIdParam: string,
): Promise<string | null> {
  if (await taskAccessInstalled(tx)) {
    const hasLegacy = await privateTasksInstalled(tx);
    const accessClause = `NOT EXISTS (
      SELECT 1 FROM ${relation(tx, 'tf_task_access')} ta
      WHERE ta.table_id=${tableIdParam} AND ta.row_id=id AND ta.visibility='restricted'
        AND (${membershipIdParam}::uuid IS NULL OR (
          ta.owner_membership_id<>${membershipIdParam}
          AND NOT EXISTS (
            SELECT 1 FROM ${relation(tx, 'tf_task_grants')} tg
            WHERE tg.table_id=ta.table_id AND tg.row_id=ta.row_id
              AND (
                (tg.principal_type='member' AND tg.principal_id=${membershipIdParam})
                OR (tg.principal_type='team' AND EXISTS (
                  SELECT 1 FROM ${relation(tx, 'tf_member_teams')} mt
                  WHERE mt.team_id=tg.principal_id AND mt.membership_id=${membershipIdParam}
                ))
              )
          )
        ))
    )`;
    if (!hasLegacy) return accessClause;
    return `(${accessClause} AND NOT EXISTS (
      SELECT 1 FROM ${relation(tx, 'tf_private_tasks')} pt
      WHERE pt.table_id=${tableIdParam} AND pt.row_id=id
        AND NOT EXISTS (SELECT 1 FROM ${relation(tx, 'tf_task_access')} ta2 WHERE ta2.table_id=pt.table_id AND ta2.row_id=pt.row_id)
        AND (${membershipIdParam}::uuid IS NULL OR pt.owner_membership_id<>${membershipIdParam})
    ))`;
  }
  if (!(await privateTasksInstalled(tx))) return null;
  return `NOT EXISTS (SELECT 1 FROM ${relation(tx, 'tf_private_tasks')} pt WHERE pt.table_id=${tableIdParam} AND pt.row_id=id AND (${membershipIdParam}::uuid IS NULL OR pt.owner_membership_id<>${membershipIdParam}))`;
}

export async function hiddenPrivateTaskIds(tx: Tx, membershipId: string | null, tableId: string): Promise<Set<string>> {
  const hidden = new Set<string>();
  if (await taskAccessInstalled(tx)) {
    const rows = membershipId
      ? await tx.client.query<{ row_id: string }>(
          `SELECT ta.row_id FROM ${relation(tx, 'tf_task_access')} ta
           WHERE ta.table_id=$1 AND ta.visibility='restricted' AND ta.owner_membership_id<>$2
             AND NOT EXISTS (
               SELECT 1 FROM ${relation(tx, 'tf_task_grants')} tg
               WHERE tg.table_id=ta.table_id AND tg.row_id=ta.row_id
                 AND (
                   (tg.principal_type='member' AND tg.principal_id=$2)
                   OR (tg.principal_type='team' AND EXISTS (
                     SELECT 1 FROM ${relation(tx, 'tf_member_teams')} mt
                     WHERE mt.team_id=tg.principal_id AND mt.membership_id=$2
                   ))
                 )
             )`,
          [tableId, membershipId],
        )
      : await tx.client.query<{ row_id: string }>(
          `SELECT row_id FROM ${relation(tx, 'tf_task_access')} WHERE table_id=$1 AND visibility='restricted'`,
          [tableId],
        );
    for (const row of rows.rows) hidden.add(row.row_id);
  }
  if (await privateTasksInstalled(tx)) {
    const hasAccess = await taskAccessInstalled(tx);
    const noAccessClause = hasAccess
      ? `AND NOT EXISTS (SELECT 1 FROM ${relation(tx, 'tf_task_access')} ta WHERE ta.table_id=pt.table_id AND ta.row_id=pt.row_id)`
      : '';
    const rows = membershipId
      ? await tx.client.query<{ row_id: string }>(
          `SELECT pt.row_id FROM ${relation(tx, 'tf_private_tasks')} pt WHERE pt.table_id=$1 ${noAccessClause} AND pt.owner_membership_id<>$2`,
          [tableId, membershipId],
        )
      : await tx.client.query<{ row_id: string }>(
          `SELECT pt.row_id FROM ${relation(tx, 'tf_private_tasks')} pt WHERE pt.table_id=$1 ${noAccessClause}`,
          [tableId],
        );
    for (const row of rows.rows) hidden.add(row.row_id);
  }
  return hidden;
}

export async function readTaskSharing(
  tx: Tx,
  tableId: string,
  rowId: string,
  viewerMembershipId: string,
  options?: { isAdmin?: boolean },
): Promise<TaskSharing> {
  if (await taskAccessInstalled(tx)) {
    const accessRow = (
      await tx.client.query<{ owner_membership_id: string; visibility: TaskVisibility; workspace_role: TaskRole }>(
        `SELECT owner_membership_id, visibility, workspace_role FROM ${relation(tx, 'tf_task_access')} WHERE table_id=$1 AND row_id=$2`,
        [tableId, rowId],
      )
    ).rows[0];
    if (accessRow) {
      const grants = (
        await tx.client.query<{ principal_type: 'member' | 'team'; principal_id: string; role: TaskRole }>(
          `SELECT principal_type, principal_id, role FROM ${relation(tx, 'tf_task_grants')} WHERE table_id=$1 AND row_id=$2 ORDER BY created_at ASC`,
          [tableId, rowId],
        )
      ).rows.map(row => ({
        principalType: row.principal_type,
        principalId: row.principal_id,
        role: row.role,
      }));
      return taskSharingSchema.parse({
        visibility: accessRow.visibility,
        workspaceRole: accessRow.workspace_role,
        ownerMembershipId: accessRow.owner_membership_id,
        isOwner: accessRow.owner_membership_id === viewerMembershipId,
        grants,
      });
    }
  }
  const legacyOwner = await privateTaskOwner(tx, tableId, rowId);
  if (legacyOwner) {
    return taskSharingSchema.parse({
      visibility: 'restricted',
      workspaceRole: 'write',
      ownerMembershipId: legacyOwner,
      isOwner: legacyOwner === viewerMembershipId,
      grants: [],
    });
  }
  return taskSharingSchema.parse({
    visibility: 'workspace',
    workspaceRole: 'write',
    ownerMembershipId: null,
    isOwner: Boolean(options?.isAdmin),
    grants: [],
  });
}

async function syncTaskAssigneeAfterSharing(
  tx: Tx,
  tableId: string,
  rowId: string,
  actorMembershipId: string,
): Promise<void> {
  let generation;
  try {
    generation = await activeGeneration(tx, tableId);
  } catch (error) {
    if (error instanceof GenerationError && error.code === 'not-active') return;
    throw error;
  }
  const row = await readRecord(tx, generation, rowId);
  const rawAssignee = row?.values?.[taskFields.assignee];
  if (!rawAssignee || typeof rawAssignee !== 'object') return;
  const candidate = rawAssignee as { kind?: unknown; actor?: { type?: unknown; id?: unknown } };
  if (candidate.kind !== 'actor' || candidate.actor?.type !== 'member' || typeof candidate.actor.id !== 'string') {
    return;
  }
  const assigneeId = candidate.actor.id;
  if (!(await privateTaskVisible(tx, assigneeId, tableId, rowId))) return;
  await autoWatchTask(tx, tableId, rowId, assigneeId, 'assigned');
  if (assigneeId === actorMembershipId) return;
  if (!(await relationInstalled(tx.client, relation(tx, 'tf_inbox_items')))) return;
  const existing = await tx.client.query(
    `SELECT 1 FROM ${relation(tx, 'tf_inbox_items')}
     WHERE table_id=$1 AND row_id=$2 AND membership_id=$3 AND kind='assigned'
     LIMIT 1`,
    [tableId, rowId, assigneeId],
  );
  if (!existing.rowCount) {
    await tx.client.query(
      `INSERT INTO ${relation(tx, 'tf_inbox_items')}(id,membership_id,kind,table_id,row_id,source_id) VALUES($1,$2,'assigned',$3,$4,$5) ON CONFLICT DO NOTHING`,
      [randomUUID(), assigneeId, tableId, rowId, randomUUID()],
    );
  }
}

export async function setTaskSharing(
  tx: Tx,
  input: {
    tableId: string;
    rowId: string;
    actorMembershipId: string;
    allowUnownedClaim?: boolean;
    visibility: TaskVisibility;
    workspaceRole: TaskRole;
    grants: readonly TaskGrant[];
  },
): Promise<TaskSharing> {
  if (!(await taskAccessInstalled(tx))) throw new AccessDenied();
  const existing = (
    await tx.client.query<{ owner_membership_id: string }>(
      `SELECT owner_membership_id FROM ${relation(tx, 'tf_task_access')} WHERE table_id=$1 AND row_id=$2 FOR UPDATE`,
      [input.tableId, input.rowId],
    )
  ).rows[0];
  const ownerMembershipId = existing?.owner_membership_id ?? (await privateTaskOwner(tx, input.tableId, input.rowId));
  if (!ownerMembershipId && !input.allowUnownedClaim) throw new AccessDenied();
  if (ownerMembershipId && ownerMembershipId !== input.actorMembershipId) throw new AccessDenied();
  const resolvedOwner = ownerMembershipId ?? input.actorMembershipId;

  await tx.client.query(
    `INSERT INTO ${relation(tx, 'tf_task_access')} (table_id, row_id, owner_membership_id, visibility, workspace_role, updated_at)
     VALUES ($1, $2, $3, $4, $5, clock_timestamp())
     ON CONFLICT (table_id, row_id) DO UPDATE
       SET visibility=EXCLUDED.visibility, workspace_role=EXCLUDED.workspace_role, updated_at=clock_timestamp()`,
    [input.tableId, input.rowId, resolvedOwner, input.visibility, input.workspaceRole],
  );

  await tx.client.query(`DELETE FROM ${relation(tx, 'tf_task_grants')} WHERE table_id=$1 AND row_id=$2`, [
    input.tableId,
    input.rowId,
  ]);
  for (const grant of input.grants) {
    if (grant.principalType === 'member' && grant.principalId === resolvedOwner) continue;
    await tx.client.query(
      `INSERT INTO ${relation(tx, 'tf_task_grants')} (table_id, row_id, principal_type, principal_id, role, granted_by)
       VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (table_id, row_id, principal_type, principal_id) DO UPDATE SET role=EXCLUDED.role`,
      [input.tableId, input.rowId, grant.principalType, grant.principalId, grant.role, input.actorMembershipId],
    );
  }

  if (input.visibility === 'workspace' && (await privateTasksInstalled(tx))) {
    await tx.client.query(`DELETE FROM ${relation(tx, 'tf_private_tasks')} WHERE table_id=$1 AND row_id=$2`, [
      input.tableId,
      input.rowId,
    ]);
  }
  await syncTaskAssigneeAfterSharing(tx, input.tableId, input.rowId, input.actorMembershipId);
  return readTaskSharing(tx, input.tableId, input.rowId, input.actorMembershipId, {
    isAdmin: Boolean(input.allowUnownedClaim),
  });
}

export async function grantTaskMemberAccess(
  tx: Tx,
  input: {
    tableId: string;
    rowId: string;
    actorMembershipId: string;
    allowUnownedClaim?: boolean;
    targetMembershipId: string;
    role: TaskRole;
  },
): Promise<TaskSharing> {
  if (!(await taskAccessInstalled(tx))) throw new AccessDenied();
  const existing = (
    await tx.client.query<{ owner_membership_id: string }>(
      `SELECT owner_membership_id FROM ${relation(tx, 'tf_task_access')} WHERE table_id=$1 AND row_id=$2 FOR UPDATE`,
      [input.tableId, input.rowId],
    )
  ).rows[0];
  const ownerMembershipId = existing?.owner_membership_id ?? (await privateTaskOwner(tx, input.tableId, input.rowId));
  if (!ownerMembershipId && !input.allowUnownedClaim) throw new AccessDenied();
  if (ownerMembershipId && ownerMembershipId !== input.actorMembershipId) throw new AccessDenied();
  const resolvedOwner = ownerMembershipId ?? input.actorMembershipId;

  if (!existing) {
    const visibility: TaskVisibility = ownerMembershipId ? 'restricted' : 'workspace';
    await tx.client.query(
      `INSERT INTO ${relation(tx, 'tf_task_access')} (table_id, row_id, owner_membership_id, visibility, workspace_role, updated_at)
       VALUES ($1, $2, $3, $4, 'write', clock_timestamp())
       ON CONFLICT (table_id, row_id) DO NOTHING`,
      [input.tableId, input.rowId, resolvedOwner, visibility],
    );
  }
  if (input.targetMembershipId !== resolvedOwner) {
    await tx.client.query(
      `INSERT INTO ${relation(tx, 'tf_task_grants')} (table_id, row_id, principal_type, principal_id, role, granted_by)
       VALUES ($1, $2, 'member', $3, $4, $5)
       ON CONFLICT (table_id, row_id, principal_type, principal_id) DO UPDATE SET role=EXCLUDED.role`,
      [input.tableId, input.rowId, input.targetMembershipId, input.role, input.actorMembershipId],
    );
  }
  await autoWatchTask(tx, input.tableId, input.rowId, input.targetMembershipId, 'assigned');
  await syncTaskAssigneeAfterSharing(tx, input.tableId, input.rowId, input.actorMembershipId);
  return readTaskSharing(tx, input.tableId, input.rowId, input.actorMembershipId, {
    isAdmin: Boolean(input.allowUnownedClaim),
  });
}

export async function readTaskAccessSummaries(
  tx: Tx,
  tableId: string,
  viewerMembershipId: string,
): Promise<Map<string, TaskAccessSummary>> {
  const map = new Map<string, TaskAccessSummary>();
  if (await taskAccessInstalled(tx)) {
    const rows = (
      await tx.client.query<{
        row_id: string;
        owner_membership_id: string;
        visibility: TaskVisibility;
        workspace_role: TaskRole;
        grant_count: number;
        has_write_grant: boolean;
      }>(
        `SELECT ta.row_id, ta.owner_membership_id, ta.visibility, ta.workspace_role,
           (SELECT count(*)::int FROM ${relation(tx, 'tf_task_grants')} tg WHERE tg.table_id=ta.table_id AND tg.row_id=ta.row_id) AS grant_count,
           EXISTS (
             SELECT 1 FROM ${relation(tx, 'tf_task_grants')} tg
             WHERE tg.table_id=ta.table_id AND tg.row_id=ta.row_id AND tg.role='write'
               AND (
                 (tg.principal_type='member' AND tg.principal_id=$2)
                 OR (tg.principal_type='team' AND EXISTS (
                   SELECT 1 FROM ${relation(tx, 'tf_member_teams')} mt
                   WHERE mt.team_id=tg.principal_id AND mt.membership_id=$2
                 ))
               )
           ) AS has_write_grant
         FROM ${relation(tx, 'tf_task_access')} ta
         WHERE ta.table_id=$1`,
        [tableId, viewerMembershipId],
      )
    ).rows;
    for (const row of rows) {
      const isOwner = row.owner_membership_id === viewerMembershipId;
      const scope = row.visibility === 'workspace' ? 'workspace' : row.grant_count === 0 ? 'only-me' : 'shared';
      const canEdit =
        isOwner || (row.visibility === 'workspace' && row.workspace_role === 'write') || row.has_write_grant;
      map.set(
        row.row_id,
        taskAccessSummarySchema.parse({
          visibility: row.visibility,
          scope,
          workspaceRole: row.workspace_role,
          ownerMembershipId: row.owner_membership_id,
          canEdit,
          isOwner,
          grantCount: row.grant_count,
        }),
      );
    }
  }
  if (await privateTasksInstalled(tx)) {
    const legacyRows = (
      await tx.client.query<{ row_id: string; owner_membership_id: string }>(
        `SELECT row_id, owner_membership_id FROM ${relation(tx, 'tf_private_tasks')} WHERE table_id=$1 AND owner_membership_id=$2`,
        [tableId, viewerMembershipId],
      )
    ).rows;
    for (const row of legacyRows) {
      if (map.has(row.row_id)) continue;
      map.set(
        row.row_id,
        taskAccessSummarySchema.parse({
          visibility: 'restricted',
          scope: 'only-me',
          workspaceRole: 'write',
          ownerMembershipId: row.owner_membership_id,
          canEdit: true,
          isOwner: true,
          grantCount: 0,
        }),
      );
    }
  }
  return map;
}

export async function autoWatchTask(
  tx: Tx,
  tableId: string,
  rowId: string,
  membershipId: string,
  source: Exclude<TaskWatcherSource, 'manual'>,
): Promise<void> {
  if (!(await taskWatchersInstalled(tx))) return;
  await tx.client.query(
    `INSERT INTO ${relation(tx, 'tf_task_watchers')} (table_id, row_id, membership_id, source, muted)
     VALUES ($1, $2, $3, $4, false)
     ON CONFLICT (table_id, row_id, membership_id) DO NOTHING`,
    [tableId, rowId, membershipId, source],
  );
}

export async function setTaskWatching(
  tx: Tx,
  tableId: string,
  rowId: string,
  membershipId: string,
  watching: boolean,
): Promise<boolean> {
  if (!(await taskWatchersInstalled(tx))) return false;
  await tx.client.query(
    `INSERT INTO ${relation(tx, 'tf_task_watchers')} (table_id, row_id, membership_id, source, muted)
     VALUES ($1, $2, $3, 'manual', $4)
     ON CONFLICT (table_id, row_id, membership_id) DO UPDATE SET muted=EXCLUDED.muted`,
    [tableId, rowId, membershipId, !watching],
  );
  return watching;
}

export async function listTaskWatchers(tx: Tx, tableId: string, rowId: string): Promise<string[]> {
  if (!(await taskWatchersInstalled(tx))) return [];
  const rows = (
    await tx.client.query<{ membership_id: string }>(
      `SELECT w.membership_id
       FROM ${relation(tx, 'tf_task_watchers')} w
       JOIN ${relation(tx, 'tf_memberships')} m ON m.id=w.membership_id AND m.removed_at IS NULL
       WHERE w.table_id=$1 AND w.row_id=$2 AND NOT w.muted
       ORDER BY w.created_at ASC`,
      [tableId, rowId],
    )
  ).rows;
  const visible: string[] = [];
  for (const row of rows) {
    if (await privateTaskVisible(tx, row.membership_id, tableId, rowId)) visible.push(row.membership_id);
  }
  return visible;
}

export async function resolveTaskResponders(
  tx: Tx,
  tableId: string,
  rowId: string,
): Promise<{ watchers: string[]; responders: string[]; hasMutedWatchers: boolean }> {
  if (!(await taskWatchersInstalled(tx))) return { watchers: [], responders: [], hasMutedWatchers: false };
  const hasAccess = await taskAccessInstalled(tx);
  const hasLegacy = await privateTasksInstalled(tx);
  if (hasAccess) {
    const legacyClause = hasLegacy
      ? `LEFT JOIN ${relation(tx, 'tf_private_tasks')} pt ON pt.table_id=w.table_id AND pt.row_id=w.row_id`
      : '';
    const legacyVisible = hasLegacy
      ? `AND (pt.owner_membership_id IS NULL OR pt.owner_membership_id=w.membership_id)`
      : '';
    const rows = (
      await tx.client.query<{ membership_id: string; can_edit: boolean }>(
        `SELECT w.membership_id,
           CASE
             WHEN ta.row_id IS NULL THEN true
             WHEN ta.owner_membership_id=w.membership_id THEN true
             WHEN ta.visibility='workspace' AND ta.workspace_role='write' THEN true
             ELSE EXISTS (
               SELECT 1 FROM ${relation(tx, 'tf_task_grants')} tg
               WHERE tg.table_id=w.table_id AND tg.row_id=w.row_id AND tg.role='write'
                 AND (
                   (tg.principal_type='member' AND tg.principal_id=w.membership_id)
                   OR (tg.principal_type='team' AND EXISTS (
                     SELECT 1 FROM ${relation(tx, 'tf_member_teams')} mt
                     WHERE mt.team_id=tg.principal_id AND mt.membership_id=w.membership_id
                   ))
                 )
             )
           END AS can_edit
         FROM ${relation(tx, 'tf_task_watchers')} w
         JOIN ${relation(tx, 'tf_memberships')} m ON m.id=w.membership_id AND m.removed_at IS NULL
         LEFT JOIN ${relation(tx, 'tf_task_access')} ta ON ta.table_id=w.table_id AND ta.row_id=w.row_id
         ${legacyClause}
         WHERE w.table_id=$1 AND w.row_id=$2 AND NOT w.muted
           AND (
             (ta.row_id IS NULL ${legacyVisible})
             OR ta.visibility='workspace'
             OR ta.owner_membership_id=w.membership_id
             OR EXISTS (
               SELECT 1 FROM ${relation(tx, 'tf_task_grants')} tg
               WHERE tg.table_id=w.table_id AND tg.row_id=w.row_id
                 AND (
                   (tg.principal_type='member' AND tg.principal_id=w.membership_id)
                   OR (tg.principal_type='team' AND EXISTS (
                     SELECT 1 FROM ${relation(tx, 'tf_member_teams')} mt
                     WHERE mt.team_id=tg.principal_id AND mt.membership_id=w.membership_id
                   ))
                 )
             )
           )
         ORDER BY w.created_at ASC`,
        [tableId, rowId],
      )
    ).rows;
    const watchers = rows.map(row => row.membership_id);
    const hasMutedWatchers =
      watchers.length === 0 &&
      Boolean(
        (
          await tx.client.query(
            `SELECT 1 FROM ${relation(tx, 'tf_task_watchers')} WHERE table_id=$1 AND row_id=$2 AND muted LIMIT 1`,
            [tableId, rowId],
          )
        ).rowCount,
      );
    return {
      watchers,
      responders: rows.filter(row => row.can_edit).map(row => row.membership_id),
      hasMutedWatchers,
    };
  }
  const watchers = await listTaskWatchers(tx, tableId, rowId);
  const responders: string[] = [];
  for (const membershipId of watchers) {
    if (await canWriteTask(tx, membershipId, tableId, rowId)) responders.push(membershipId);
  }
  const hasMutedWatchers =
    watchers.length === 0 &&
    Boolean(
      (
        await tx.client.query(
          `SELECT 1 FROM ${relation(tx, 'tf_task_watchers')} WHERE table_id=$1 AND row_id=$2 AND muted LIMIT 1`,
          [tableId, rowId],
        )
      ).rowCount,
    );
  return { watchers, responders, hasMutedWatchers };
}

export async function listExpectedTaskResponders(tx: Tx, tableId: string, rowId: string): Promise<string[]> {
  return (await resolveTaskResponders(tx, tableId, rowId)).responders;
}

export async function readTaskWatchersMap(tx: Tx, tableId: string): Promise<Map<string, string[]>> {
  const map = new Map<string, string[]>();
  if (!(await taskWatchersInstalled(tx))) return map;
  const hasAccess = await taskAccessInstalled(tx);
  const hasLegacy = await privateTasksInstalled(tx);
  const accessJoin = hasAccess
    ? `LEFT JOIN ${relation(tx, 'tf_task_access')} ta ON ta.table_id=w.table_id AND ta.row_id=w.row_id`
    : '';
  const legacyJoin = hasLegacy
    ? `LEFT JOIN ${relation(tx, 'tf_private_tasks')} pt ON pt.table_id=w.table_id AND pt.row_id=w.row_id`
    : '';
  const legacyVisible = hasLegacy
    ? `AND (pt.owner_membership_id IS NULL OR pt.owner_membership_id=w.membership_id)`
    : '';
  const visibilityWhere = hasAccess
    ? `AND (
         (ta.row_id IS NULL ${legacyVisible})
         OR ta.visibility='workspace'
         OR ta.owner_membership_id=w.membership_id
         OR EXISTS (
           SELECT 1 FROM ${relation(tx, 'tf_task_grants')} tg
           WHERE tg.table_id=w.table_id AND tg.row_id=w.row_id
             AND (
               (tg.principal_type='member' AND tg.principal_id=w.membership_id)
               OR (tg.principal_type='team' AND EXISTS (
                 SELECT 1 FROM ${relation(tx, 'tf_member_teams')} mt
                 WHERE mt.team_id=tg.principal_id AND mt.membership_id=w.membership_id
               ))
             )
         )
       )`
    : hasLegacy
      ? `AND (pt.owner_membership_id IS NULL OR pt.owner_membership_id=w.membership_id)`
      : '';
  const rows = (
    await tx.client.query<{ row_id: string; membership_id: string }>(
      `SELECT w.row_id, w.membership_id
       FROM ${relation(tx, 'tf_task_watchers')} w
       JOIN ${relation(tx, 'tf_memberships')} m ON m.id=w.membership_id AND m.removed_at IS NULL
       ${accessJoin}
       ${legacyJoin}
       WHERE w.table_id=$1 AND NOT w.muted ${visibilityWhere}
       ORDER BY w.created_at ASC`,
      [tableId],
    )
  ).rows;
  for (const row of rows) {
    const list = map.get(row.row_id);
    if (list) list.push(row.membership_id);
    else map.set(row.row_id, [row.membership_id]);
  }
  return map;
}

export async function deleteTaskAccessAndWatchers(tx: Tx, tableId: string, rowId: string): Promise<void> {
  if (await taskAccessInstalled(tx)) {
    await tx.client.query(`DELETE FROM ${relation(tx, 'tf_task_grants')} WHERE table_id=$1 AND row_id=$2`, [
      tableId,
      rowId,
    ]);
    await tx.client.query(`DELETE FROM ${relation(tx, 'tf_task_access')} WHERE table_id=$1 AND row_id=$2`, [
      tableId,
      rowId,
    ]);
  }
  if (await taskWatchersInstalled(tx)) {
    await tx.client.query(`DELETE FROM ${relation(tx, 'tf_task_watchers')} WHERE table_id=$1 AND row_id=$2`, [
      tableId,
      rowId,
    ]);
  }
}
