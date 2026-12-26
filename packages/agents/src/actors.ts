import { z } from 'zod';
import {
  agentInvocationPredicate,
  type HumanActor,
  lockAndResolveHuman,
  runnableAgentPredicate,
} from '@tulipfarm/access';
import { withAssistantName } from './assistant-actor.ts';
import { activeMemberProfiles } from './members.ts';
import { privateTasksInstalled } from '@tulipfarm/tables/task-privacy';
import { relation, type AgentTransaction } from './store.ts';

export const actorDirectorySchema = z.object({
  members: z.array(
    z.object({
      membershipId: z.uuid(),
      name: z.string(),
      email: z.string().nullable(),
      photo: z.string().nullable(),
      current: z.boolean(),
    }),
  ),
  agents: z.array(z.object({ id: z.uuid(), name: z.string(), available: z.boolean() })),
});
export type ActorDirectory = z.infer<typeof actorDirectorySchema>;

export async function actorDirectory(tx: AgentTransaction, actor: HumanActor): Promise<ActorDirectory> {
  const members = await activeMemberProfiles(tx);
  const builtInColumn = await privateTasksInstalled(tx);
  const agents = z.array(z.object({ id: z.uuid(), name: z.string(), available: z.boolean() })).parse(
    (
      await tx.client.query(
        `SELECT a.id,a.display_name AS name,${await agentInvocationPredicate(tx, 'a', '$1::uuid')} AS available
          FROM ${relation(tx, 'tf_agents')} a
          WHERE ${await runnableAgentPredicate(tx, 'a')} AND a.enabled
          ORDER BY ${builtInColumn ? `(a.built_in IS NOT DISTINCT FROM 'bud') DESC,` : ''}lower(a.display_name),a.id`,
        [actor.membershipId],
      )
    ).rows,
  );
  return {
    members: members.map(member => ({
      membershipId: member.membershipId,
      name: member.name,
      email: member.email,
      photo: member.photo,
      current: true,
    })),
    agents: await withAssistantName(tx, actor, agents),
  };
}

export function createActorDirectory(runtime: {
  transaction<T>(
    workspaceId: string,
    compatibility: unknown,
    operation: (tx: AgentTransaction) => Promise<T>,
  ): Promise<T>;
}) {
  return {
    async read(workspaceId: string, userId: string, compatibility: unknown) {
      return runtime.transaction(z.uuid().parse(workspaceId), compatibility, async tx => {
        return actorDirectory(tx, await lockAndResolveHuman(tx, userId));
      });
    },
  };
}
