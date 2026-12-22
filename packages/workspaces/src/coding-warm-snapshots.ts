import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { AccessDenied, currentMember, lockAndResolveHuman } from '@tulipfarm/access';
import {
  commonCompatibility,
  qualified,
  StorageUnavailableError,
  workspaceSchemaPending,
  type SqlClient,
} from '@tulipfarm/workspace-storage/runtime';
import {
  deleteCodingWarmSnapshotSchema,
  rebuildCodingWarmSnapshotSchema,
  saveCodingRepoSetupSchema,
  type CodingRepoSettingItem,
  type CodingWarmSnapshotItem,
  type WorkspaceCodingWarmSnapshots,
} from './coding-warm-snapshots-contracts.ts';
import { WorkspaceSettingsError } from './settings.ts';
import type { WorkspaceStore } from './storage.ts';

const WARM_SNAPSHOT_COMMON_VERSION = 173;
const WARM_SNAPSHOT_DEFAULT_BASE_TEMPLATE = 'coding';

export class CodingWarmSnapshotsError extends Error {
  readonly code: 'coding-warm-snapshots-admin-required';
  constructor(code: 'coding-warm-snapshots-admin-required') {
    super(code);
    this.code = code;
  }
}

type Transaction = { client: SqlClient; schema: string; workspaceId: string; commonVersion: number };

type SnapshotRow = {
  repository: string;
  branch: string;
  base_template: string;
  snapshot_name: string;
  revision: number;
  commit_sha: string;
  status: 'building' | 'ready' | 'failed';
  last_error: string | null;
  built_at: Date | string | null;
  last_used_at: Date | string;
  updated_at: Date | string;
};

async function readWarmSnapshots(tx: Transaction): Promise<{
  snapshots: CodingWarmSnapshotItem[];
  repoSettings: CodingRepoSettingItem[];
}> {
  if (tx.commonVersion < WARM_SNAPSHOT_COMMON_VERSION) return { snapshots: [], repoSettings: [] };
  const [snapshots, settings] = await Promise.all([
    tx.client.query<SnapshotRow>(
      `SELECT repository, branch, base_template, snapshot_name, revision, commit_sha, status, last_error, built_at, last_used_at, updated_at
       FROM ${qualified(tx.schema, 'tf_coding_warm_snapshots')}
       ORDER BY updated_at DESC`,
    ),
    tx.client.query<{ repository: string; setup_command: string | null; updated_at: Date | string }>(
      `SELECT repository, setup_command, updated_at
       FROM ${qualified(tx.schema, 'tf_coding_repo_settings')}
       ORDER BY repository ASC`,
    ),
  ]);
  return {
    snapshots: snapshots.rows.map(row => ({
      repository: row.repository,
      branch: row.branch,
      baseTemplate: row.base_template,
      snapshotName: row.snapshot_name,
      revision: row.revision,
      commitSha: row.commit_sha,
      status: row.status,
      lastError: row.last_error,
      builtAt: row.built_at ? new Date(row.built_at).toISOString() : null,
      lastUsedAt: new Date(row.last_used_at).toISOString(),
      updatedAt: new Date(row.updated_at).toISOString(),
    })),
    repoSettings: settings.rows.map(row => ({
      repository: row.repository,
      setupCommand: row.setup_command,
      updatedAt: new Date(row.updated_at).toISOString(),
    })),
  };
}

export function createCodingWarmSnapshotsService(
  store: WorkspaceStore & {
    triggerWarmSnapshotRebuild?: (workspaceId: string, repository: string, branch: string) => Promise<void>;
    deleteWarmSnapshotTemplate?: (snapshotName: string) => Promise<void>;
  },
) {
  async function run<T>(
    workspaceId: string,
    userId: string,
    access: 'read' | 'save',
    work: (tx: Transaction, membershipId: string, admin: boolean) => Promise<T>,
  ) {
    const compatibility =
      access === 'save'
        ? { minimum: WARM_SNAPSHOT_COMMON_VERSION, maximum: commonCompatibility.maximum }
        : commonCompatibility;
    try {
      return await store.runtime.transaction(z.uuid().parse(workspaceId), compatibility, async tx => {
        const actor = await lockAndResolveHuman(tx, z.uuid().parse(userId), access === 'save' ? 'write' : 'read');
        const admin = (await currentMember(tx, actor)).role === 'admin';
        if (!admin && access === 'save') throw new CodingWarmSnapshotsError('coding-warm-snapshots-admin-required');
        return work(tx, actor.membershipId, admin);
      });
    } catch (error) {
      if (access === 'read' && workspaceSchemaPending(error))
        return { canManage: false, snapshots: [], repoSettings: [] } as T;
      if (error instanceof AccessDenied || (error instanceof StorageUnavailableError && error.code === 'disabled'))
        throw new WorkspaceSettingsError('workspace-settings-not-found', { cause: error });
      throw error;
    }
  }

  return {
    list: (workspaceId: string, userId: string): Promise<WorkspaceCodingWarmSnapshots> =>
      run(workspaceId, userId, 'read', async (tx, _, canManage) => ({
        canManage,
        ...(await readWarmSnapshots(tx)),
      })),

    saveSetup: (workspaceId: string, userId: string, input: unknown): Promise<WorkspaceCodingWarmSnapshots> =>
      run(workspaceId, userId, 'save', async (tx, member) => {
        const command = saveCodingRepoSetupSchema.parse(input);
        const trimmed = command.setupCommand?.trim() || null;
        if (trimmed) {
          await tx.client.query(
            `INSERT INTO ${qualified(tx.schema, 'tf_coding_repo_settings')}
             (repository, setup_command, updated_at, updated_by_membership_id)
             VALUES ($1, $2, clock_timestamp(), $3)
             ON CONFLICT (repository) DO UPDATE
             SET setup_command = EXCLUDED.setup_command, updated_at = clock_timestamp(), updated_by_membership_id = EXCLUDED.updated_by_membership_id`,
            [command.repository, trimmed, member],
          );
        } else {
          await tx.client.query(
            `DELETE FROM ${qualified(tx.schema, 'tf_coding_repo_settings')} WHERE repository = $1`,
            [command.repository],
          );
        }
        await tx.client.query(
          `INSERT INTO ${qualified(tx.schema, 'tf_audit_events')}(id, actor_id, operation, subject_id) VALUES ($1, $2, 'workspace.coding-warm-snapshot-setup', $3)`,
          [randomUUID(), member, workspaceId],
        );
        return { canManage: true, ...(await readWarmSnapshots(tx)) };
      }),

    rebuild: async (workspaceId: string, userId: string, input: unknown): Promise<{ accepted: boolean }> => {
      const command = rebuildCodingWarmSnapshotSchema.parse(input);
      await run(workspaceId, userId, 'save', async (tx, member) => {
        await tx.client.query(
          `INSERT INTO ${qualified(tx.schema, 'tf_audit_events')}(id, actor_id, operation, subject_id) VALUES ($1, $2, 'workspace.coding-warm-snapshot-rebuild', $3)`,
          [randomUUID(), member, workspaceId],
        );
      });
      if (store.triggerWarmSnapshotRebuild) {
        await store.triggerWarmSnapshotRebuild(workspaceId, command.repository, command.branch);
        return { accepted: true };
      }
      return { accepted: false };
    },

    remove: async (workspaceId: string, userId: string, input: unknown): Promise<WorkspaceCodingWarmSnapshots> => {
      const command = deleteCodingWarmSnapshotSchema.parse(input);
      const baseTemplate = command.baseTemplate ?? WARM_SNAPSHOT_DEFAULT_BASE_TEMPLATE;
      const deleted = await run(workspaceId, userId, 'save', async (tx, member) => {
        const result = await tx.client.query<{ snapshot_name: string }>(
          `DELETE FROM ${qualified(tx.schema, 'tf_coding_warm_snapshots')}
           WHERE repository = $1 AND branch = $2 AND base_template = $3
           RETURNING snapshot_name`,
          [command.repository, command.branch, baseTemplate],
        );
        await tx.client.query(
          `INSERT INTO ${qualified(tx.schema, 'tf_audit_events')}(id, actor_id, operation, subject_id) VALUES ($1, $2, 'workspace.coding-warm-snapshot-delete', $3)`,
          [randomUUID(), member, workspaceId],
        );
        return {
          snapshotName: result.rows[0]?.snapshot_name ?? null,
          state: { canManage: true, ...(await readWarmSnapshots(tx)) },
        };
      });
      if (deleted.snapshotName && store.deleteWarmSnapshotTemplate) {
        await store.deleteWarmSnapshotTemplate(deleted.snapshotName).catch(() => {});
      }
      return deleted.state;
    },
  };
}
