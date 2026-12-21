import { z } from 'zod';
import { AccessDenied, type HumanActor } from '@tulipfarm/access';
import { requireAgentPermission, withHuman } from './saved-policy.ts';
import { relation, type AgentStorage, type AgentTransaction } from './store.ts';

const providerId = z.string().regex(/^[1-9][0-9]{0,19}$/);
const scope = z.strictObject({
  agentId: z.uuid(),
  revision: z.string().regex(/^[a-f0-9]{64}$/),
  repositoryId: providerId,
  identityId: providerId,
});
const action = z.enum(['repair', 'review', 'resolve', 'approve', 'merge']);
export const repositoryGrantScope = scope;
export const repositoryGrantSelection = z.strictObject({ actions: z.array(action).max(action.options.length) });
type Scope = z.infer<typeof scope>;
type Action = z.infer<typeof action>;

async function current(tx: AgentTransaction, actor: HumanActor, target: Scope) {
  await requireAgentPermission(tx, actor, target.agentId, 'manage');
  const active = await tx.client.query(
    `SELECT 1 FROM ${relation(tx, 'tf_agents')} a
     JOIN ${relation(tx, 'tf_agent_saved_revisions')} s ON s.agent_id=a.id AND s.soul_revision=a.saved_revision
     JOIN ${relation(tx, 'tf_agent_activations')} x ON x.agent_id=a.id AND x.definition_revision=s.definition_revision
     WHERE a.id=$1 AND s.definition_revision=$2 AND a.enabled AND a.archived_at IS NULL AND x.revoked_at IS NULL`,
    [target.agentId, target.revision],
  );
  return Boolean(active.rowCount);
}

export function repositoryGrants(runtime: AgentStorage) {
  return {
    async read(workspaceId: string, user: string | HumanActor, input: Scope) {
      const target = scope.parse(input);
      return withHuman(runtime, workspaceId, user, 'read', async (tx, actor) => {
        if (tx.commonVersion < 169 || !(await current(tx, actor, target))) return { actions: [] };
        const result = await tx.client.query(
          `SELECT action FROM ${relation(tx, 'tf_agent_repository_grants')} WHERE membership_id=$1 AND agent_id=$2 AND repository_id=$3 AND identity_id=$4 AND revision=$5 ORDER BY action`,
          [actor.membershipId, target.agentId, target.repositoryId, target.identityId, target.revision],
        );
        return repositoryGrantSelection.parse({ actions: result.rows.map(row => row.action) });
      });
    },
    async replace(workspaceId: string, user: string | HumanActor, input: Scope, actions: readonly Action[]) {
      const target = scope.parse(input);
      const selected = z
        .array(action)
        .max(action.options.length)
        .refine(items => new Set(items).size === items.length)
        .parse(actions);
      return withHuman(runtime, workspaceId, user, 'write', async (tx, actor) => {
        if (tx.commonVersion < 169 || (selected.length && !(await current(tx, actor, target))))
          throw new AccessDenied();
        const table = relation(tx, 'tf_agent_repository_grants');
        const key = [actor.membershipId, target.agentId, target.repositoryId, target.identityId];
        await tx.client.query(
          `DELETE FROM ${table} WHERE membership_id=$1 AND agent_id=$2 AND repository_id=$3 AND identity_id=$4`,
          key,
        );
        if (selected.length)
          await tx.client.query(
            `INSERT INTO ${table} (membership_id,agent_id,repository_id,identity_id,revision,action) SELECT $1,$2,$3,$4,$5,unnest($6::text[])`,
            [...key, target.revision, selected],
          );
      });
    },
    async allowed(workspaceId: string, user: string | HumanActor, input: Scope, requested: Action) {
      const target = scope.parse(input);
      return withHuman(runtime, workspaceId, user, 'read', async (tx, actor) => {
        if (tx.commonVersion < 169 || !(await current(tx, actor, target))) return false;
        const result = await tx.client.query(
          `SELECT 1 FROM ${relation(tx, 'tf_agent_repository_grants')} WHERE membership_id=$1 AND agent_id=$2 AND repository_id=$3 AND identity_id=$4 AND revision=$5 AND action=$6`,
          [
            actor.membershipId,
            target.agentId,
            target.repositoryId,
            target.identityId,
            target.revision,
            action.parse(requested),
          ],
        );
        return Boolean(result.rowCount);
      });
    },
  };
}
