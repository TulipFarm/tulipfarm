import { z } from 'zod';
import {
  currentMember,
  deferRemoteSourceChecks,
  type HumanActor,
  lockAndResolvePrincipal,
  requireAgentGrant,
  requireTeamMember,
} from '@tulipfarm/access';
import { relation, type AgentStorage, type AgentTransaction } from './store.ts';
import { agentPermissionSchema, archivedAgentSchema } from './saved-contracts.ts';
import { requirePersonalDefinitionSources } from './personal-definition-sources.ts';
import { commonCompatibility } from '@tulipfarm/workspace-storage/runtime';

export const savedAgentCompatibility = commonCompatibility;
export async function archivedAgent(transaction: AgentTransaction, actor: HumanActor, agentId: string) {
  const result = await transaction.client.query(
    `SELECT id, display_name AS name, TRUE AS archived FROM ${relation(transaction, 'tf_agents')} WHERE id=$1 AND archived_at IS NOT NULL AND saved_revision IS NOT NULL`,
    [agentId],
  );
  if (!result.rows.length) return null;
  await requireAgentPermission(transaction, actor, agentId, 'read', { archived: true });
  return archivedAgentSchema.parse(result.rows[0]);
}
export function withHuman<T>(
  runtime: AgentStorage,
  workspaceId: string,
  user: string | HumanActor,
  mode: 'read' | 'write',
  operation: (transaction: AgentTransaction & { commonVersion: number }, actor: HumanActor) => Promise<T>,
) {
  const run = () =>
    runtime.transaction(workspaceId, savedAgentCompatibility, async transaction => {
      const actor = await lockAndResolvePrincipal(transaction, user, mode);
      await currentMember(transaction, actor);
      return operation(transaction, actor);
    });
  return mode === 'write' || runtime.transactionBound ? run() : deferRemoteSourceChecks(run);
}
export async function requireAgentCreation(transaction: AgentTransaction, actor: HumanActor, teamId: string | null) {
  await currentMember(transaction, actor);
  if (teamId) await requireTeamMember(transaction, actor, teamId);
}
export async function requireAgentPermission(
  transaction: AgentTransaction,
  actor: HumanActor,
  agentId: string,
  permission: z.infer<typeof agentPermissionSchema>,
  options: { archived?: boolean } = {},
) {
  await requireAgentGrant(transaction, actor, agentId, permission, options);
  await requirePersonalDefinitionSources(
    transaction,
    [{ kind: 'agent-definition', agentId, revision: 'all-saved-revisions' }],
    actor,
  );
}
