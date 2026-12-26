import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { AccessDenied, currentMember, lockAndResolveHuman } from '@tulipfarm/access';
import { readReviewPolicy, type ReviewAction } from '@tulipfarm/workspace-storage/action-review';
import {
  commonCompatibility,
  qualified,
  StorageUnavailableError,
  type SqlClient,
} from '@tulipfarm/workspace-storage/runtime';
import { reviewActions, saveReviewSchema } from './action-review-contracts.ts';
import { WorkspaceSettingsError } from './settings.ts';
import type { WorkspaceStore } from './storage.ts';

export class ActionReviewError extends Error {
  constructor(readonly code: 'action-review-admin-required') {
    super(code);
  }
}

const phrases: Record<ReviewAction, string> = {
  'create-table': 'creating a table',
  'create-agent': 'creating an agent',
  'create-skill': 'creating a skill',
  'create-workflow': 'creating an inactive workflow',
  'create-row': 'adding a row',
  'update-row': 'updating a row',
  'delete-row': 'deleting a row',
};

function describeActions(chosen: readonly ReviewAction[]) {
  const actions = reviewActions.filter(action => chosen.includes(action));
  const list = new Intl.ListFormat('en', { type: 'disjunction' }).format(actions.map(action => phrases[action]));
  return {
    actions,
    rule: `Ask before ${list}.`,
    interpretation: `Your assistant will ask before ${list}. Other review requirements still apply.`,
  };
}

type Transaction = { client: SqlClient; schema: string; workspaceId: string };
export function createActionReviewService(store: WorkspaceStore) {
  async function run<T>(
    workspaceId: string,
    userId: string,
    access: 'read' | 'save',
    work: (tx: Transaction, membershipId: string, admin: boolean) => Promise<T>,
  ) {
    try {
      return await store.runtime.transaction(
        z.uuid().parse(workspaceId),
        { minimum: 113, maximum: commonCompatibility.maximum },
        async tx => {
          const actor = await lockAndResolveHuman(tx, z.uuid().parse(userId), access === 'save' ? 'write' : 'read');
          const admin = (await currentMember(tx, actor)).role === 'admin';
          if (!admin && access !== 'read') throw new ActionReviewError('action-review-admin-required');
          return work(tx, actor.membershipId, admin);
        },
      );
    } catch (error) {
      if (error instanceof AccessDenied || (error instanceof StorageUnavailableError && error.code === 'disabled'))
        throw new WorkspaceSettingsError('workspace-settings-not-found', { cause: error });
      throw error;
    }
  }
  return {
    snapshot: (workspaceId: string, userId: string) =>
      run(workspaceId, userId, 'read', async (tx, _, canManage) => ({ ...(await readReviewPolicy(tx)), canManage })),
    save: (workspaceId: string, userId: string, input: unknown) =>
      run(workspaceId, userId, 'save', async (tx, member) => {
        const command = saveReviewSchema.parse(input);
        const { revision } = await readReviewPolicy(tx);
        if (revision !== command.expectedRevision)
          throw new WorkspaceSettingsError('workspace-settings-revision-conflict');
        const described = command.mode === 'ask' ? describeActions(command.actions) : null;
        const result = await tx.client.query(
          `SELECT ${qualified(tx.schema, 'tf_set_action_review')}($1,$2,$3,$4,$5,$6,$7) AS saved`,
          [
            userId,
            member,
            revision,
            command.mode,
            described?.rule ?? null,
            described?.actions ?? [],
            described?.interpretation ?? null,
          ],
        );
        if (result.rows[0]?.saved !== true) throw new WorkspaceSettingsError('workspace-settings-revision-conflict');
        await tx.client.query(
          `INSERT INTO ${qualified(tx.schema, 'tf_audit_events')}(id,actor_id,operation,subject_id) VALUES($1,$2,'workspace.action-review',$3)`,
          [randomUUID(), member, workspaceId],
        );
        return { ...(await readReviewPolicy(tx)), canManage: true };
      }),
  };
}
