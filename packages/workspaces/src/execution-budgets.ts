import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { AccessDenied, currentMember, lockAndResolveHuman } from '@tulipfarm/access';
import {
  EXECUTION_BUDGETS_COMMON_VERSION,
  readExecutionBudgetSettings,
} from '@tulipfarm/workspace-storage/execution-budgets';
import {
  commonCompatibility,
  qualified,
  StorageUnavailableError,
  type SqlClient,
} from '@tulipfarm/workspace-storage/runtime';
import { saveWorkspaceExecutionBudgetsSchema } from './execution-budgets-contracts.ts';
import { WorkspaceSettingsError } from './settings.ts';
import type { WorkspaceStore } from './storage.ts';

export class ExecutionBudgetsError extends Error {
  readonly code: 'execution-budgets-admin-required';
  constructor(code: 'execution-budgets-admin-required') {
    super(code);
    this.code = code;
  }
}

type Transaction = { client: SqlClient; schema: string; workspaceId: string; commonVersion: number };

export function createExecutionBudgetsService(store: WorkspaceStore) {
  async function run<T>(
    workspaceId: string,
    userId: string,
    access: 'read' | 'save',
    work: (tx: Transaction, membershipId: string, admin: boolean) => Promise<T>,
  ) {
    const compatibility =
      access === 'save'
        ? { minimum: EXECUTION_BUDGETS_COMMON_VERSION, maximum: commonCompatibility.maximum }
        : commonCompatibility;
    try {
      return await store.runtime.transaction(z.uuid().parse(workspaceId), compatibility, async tx => {
        const actor = await lockAndResolveHuman(tx, z.uuid().parse(userId), access === 'save' ? 'write' : 'read');
        const admin = (await currentMember(tx, actor)).role === 'admin';
        if (!admin && access === 'save') throw new ExecutionBudgetsError('execution-budgets-admin-required');
        return work(tx, actor.membershipId, admin);
      });
    } catch (error) {
      if (error instanceof AccessDenied || (error instanceof StorageUnavailableError && error.code === 'disabled'))
        throw new WorkspaceSettingsError('workspace-settings-not-found', { cause: error });
      throw error;
    }
  }

  return {
    snapshot: (workspaceId: string, userId: string) =>
      run(workspaceId, userId, 'read', async (tx, _, canManage) => ({
        ...(await readExecutionBudgetSettings(tx)),
        canManage,
      })),
    save: (workspaceId: string, userId: string, input: unknown) =>
      run(workspaceId, userId, 'save', async (tx, member) => {
        const command = saveWorkspaceExecutionBudgetsSchema.parse(input);
        const { revision } = await readExecutionBudgetSettings(tx);
        if (revision !== command.expectedRevision)
          throw new WorkspaceSettingsError('workspace-settings-revision-conflict');
        const result = await tx.client.query<{ saved: boolean }>(
          `SELECT ${qualified(tx.schema, 'tf_set_execution_budgets')}($1, $2, $3, $4, $5, $6, $7) AS saved`,
          [
            userId,
            member,
            revision,
            command.taskToolCalls,
            command.taskActiveMilliseconds,
            command.taskCredits,
            command.planSliceToolCalls,
          ],
        );
        if (result.rows[0]?.saved !== true) throw new WorkspaceSettingsError('workspace-settings-revision-conflict');
        await tx.client.query(
          `INSERT INTO ${qualified(tx.schema, 'tf_audit_events')}(id, actor_id, operation, subject_id) VALUES ($1, $2, 'workspace.execution-budgets', $3)`,
          [randomUUID(), member, workspaceId],
        );
        return { ...(await readExecutionBudgetSettings(tx)), canManage: true };
      }),
  };
}
