import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { AccessDenied, currentMember, lockAndResolveHuman } from '@tulipfarm/access';
import { readMachineSizeSettings, SANDBOX_LIMIT_COMMON_VERSION } from '@tulipfarm/workspace-storage/machine-sizes';
import {
  commonCompatibility,
  qualified,
  StorageUnavailableError,
  type SqlClient,
} from '@tulipfarm/workspace-storage/runtime';
import { saveWorkspaceMachineSizesSchema } from './machine-sizes-contracts.ts';
import { WorkspaceSettingsError } from './settings.ts';
import type { WorkspaceStore } from './storage.ts';

export class MachineSizesError extends Error {
  readonly code: 'machine-sizes-admin-required';
  constructor(code: 'machine-sizes-admin-required') {
    super(code);
    this.code = code;
  }
}

type Transaction = { client: SqlClient; schema: string; workspaceId: string; commonVersion: number };

export function createMachineSizesService(store: WorkspaceStore) {
  async function run<T>(
    workspaceId: string,
    userId: string,
    access: 'read' | 'save',
    work: (tx: Transaction, membershipId: string, admin: boolean) => Promise<T>,
  ) {
    const compatibility =
      access === 'save'
        ? { minimum: SANDBOX_LIMIT_COMMON_VERSION, maximum: commonCompatibility.maximum }
        : commonCompatibility;
    try {
      return await store.runtime.transaction(z.uuid().parse(workspaceId), compatibility, async tx => {
        const actor = await lockAndResolveHuman(tx, z.uuid().parse(userId), access === 'save' ? 'write' : 'read');
        const admin = (await currentMember(tx, actor)).role === 'admin';
        if (!admin && access === 'save') throw new MachineSizesError('machine-sizes-admin-required');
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
        ...(await readMachineSizeSettings(tx)),
        canManage,
      })),
    save: (workspaceId: string, userId: string, input: unknown) =>
      run(workspaceId, userId, 'save', async (tx, member) => {
        const command = saveWorkspaceMachineSizesSchema.parse(input);
        const { revision, sandboxLimit } = await readMachineSizeSettings(tx);
        if (revision !== command.expectedRevision)
          throw new WorkspaceSettingsError('workspace-settings-revision-conflict');
        const result = await tx.client.query<{ saved: boolean }>(
          `SELECT ${qualified(tx.schema, 'tf_set_machine_sizes')}($1, $2, $3, $4, $5, $6, $7, $8, $9, $10) AS saved`,
          [
            userId,
            member,
            revision,
            command.codingMemoryMiB,
            command.browserMemoryMiB,
            command.executionMemoryMiB,
            command.codingCpuMillis,
            command.browserCpuMillis,
            command.executionCpuMillis,
            command.sandboxLimit ?? sandboxLimit,
          ],
        );
        if (result.rows[0]?.saved !== true) throw new WorkspaceSettingsError('workspace-settings-revision-conflict');
        await tx.client.query(
          `INSERT INTO ${qualified(tx.schema, 'tf_audit_events')}(id, actor_id, operation, subject_id) VALUES ($1, $2, 'workspace.machine-sizes', $3)`,
          [randomUUID(), member, workspaceId],
        );
        return { ...(await readMachineSizeSettings(tx)), canManage: true };
      }),
  };
}
