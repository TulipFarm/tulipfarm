import { z } from 'zod';
import { definitionGrantPredicate, type HumanActor, lockAndResolveHuman } from '@tulipfarm/access';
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
        `SELECT a.id,a.display_name AS name,${builtInColumn ? `(a.built_in = 'bud' OR ${definitionGrantPredicate(tx, 'agent', 'a.id', '$1::uuid', "'invoke'")})` : definitionGrantPredicate(tx, 'agent', 'a.id', '$1::uuid', "'invoke'")} AS available
          FROM ${relation(tx, 'tf_agents')} a
          WHERE (${builtInColumn ? `a.built_in = 'bud' OR ` : ''}a.saved_revision IS NOT NULL) AND a.deleted_at IS NULL AND a.enabled
          ORDER BY ${builtInColumn ? `(a.built_in = 'bud') DESC,` : ''}lower(a.display_name),a.id`,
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
    agents,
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
