import { currentMember, withCheckedSources, type HumanActor, type SourceDependency } from '@tulipfarm/access';
import { mergeSources } from '@tulipfarm/conversations/results';
import { teamLabel } from '@tulipfarm/workspace-storage/team-labels';
import { StorageUnavailableError } from '@tulipfarm/workspace-storage/runtime';
import { createAgentRecordTools } from './record-tools.ts';
import { createSavedAgentService } from './saved-service.ts';
import { createWorkspaceSkills } from './workspace-skills.ts';
import { createWorkflowDrafts } from './workflow-drafts.ts';
import { personalDefinitionSources } from './personal-definition-sources.ts';
import { matchInventory } from './preloader.ts';
import { requireDraftSources } from './draft-sources.ts';
import { rowReviewPrefilter, type RowReviewTurn } from './row-review-request.ts';
import { withHuman } from './saved-policy.ts';
import type { AgentStorage } from './store.ts';
import { relation } from './store.ts';
import { activeMembers } from './members.ts';
import { memberModelInventory } from './model-availability.ts';
import { readableItems } from './visible-page.ts';
import { directoryNameLimit } from './workspace-directory.ts';
import { readEffectiveCapabilities } from './data-scope.ts';
import { z } from 'zod';

async function allPages<T>(read: (after?: string) => Promise<{ items: T[]; nextCursor: string | null }>): Promise<T[]> {
  const items: T[] = [];
  let after: string | undefined;
  do {
    const page = await read(after);
    items.push(...page.items);
    if (page.nextCursor !== null && after !== undefined && page.nextCursor <= after)
      throw new Error('workspace-inventory-invalid-cursor');
    after = page.nextCursor ?? undefined;
  } while (after !== undefined);
  return items;
}

export async function readWorkspaceInventory(runtime: AgentStorage, workspaceId: string, actor: HumanActor) {
  try {
    return await listWorkspaceInventory(runtime, workspaceId, actor);
  } catch (error) {
    if (error instanceof StorageUnavailableError && error.code === 'incompatible_version')
      return { inventory: undefined, sources: [], itemSources: undefined };
    throw error;
  }
}

async function listWorkspaceInventory(runtime: AgentStorage, workspaceId: string, actor: HumanActor) {
  const unchecked = new Set<'tables' | 'agents' | 'skills'>();
  const tables = await allPages(async after => {
    const page = await createAgentRecordTools(runtime).listMetadata(workspaceId, actor, { after, limit: 100 }, () =>
      unchecked.add('tables'),
    );
    return { items: page.tables, nextCursor: page.nextCursor };
  });
  const agents = await allPages(async after => {
    const page = await createSavedAgentService(runtime).list(workspaceId, actor, { after, limit: 100 }, () =>
      unchecked.add('agents'),
    );
    return {
      items: page.agents.map(({ id, name, savedRevision, definitionRevision }) => ({
        id,
        name,
        savedRevision,
        definitionRevision,
      })),
      nextCursor: page.nextCursor,
    };
  });
  const workflows = (await createWorkflowDrafts(runtime, workspaceId).list(actor)).map(
    ({ id, definition, revision, activeRevision, enabled }) => ({
      id,
      name: definition.name,
      revision,
      activeRevision,
      enabled,
    }),
  );
  const skills = await allPages(async after => {
    const page = await createWorkspaceSkills(runtime).list(
      workspaceId,
      actor,
      { after, limit: 100, view: 'reviewed' },
      () => unchecked.add('skills'),
    );
    return {
      items: page.workspace.map(({ id, name, description, revision, status }) => ({
        id,
        name,
        description,
        revision,
        status,
      })),
      nextCursor: page.nextCursor,
    };
  });
  const tableSource = (table: (typeof tables)[number]): SourceDependency => ({
    kind: 'table-schema',
    tableId: table.id,
    revision: table.savedRevision,
  });
  const agentSource = (agent: (typeof agents)[number]): SourceDependency => ({
    kind: 'agent-definition',
    agentId: agent.id,
    revision: agent.savedRevision,
  });
  const skillSource = (skill: (typeof skills)[number]): SourceDependency => ({
    kind: 'workspace-skill',
    skillId: skill.id,
    revision: skill.revision,
  });
  const readable = await withHuman(runtime, workspaceId, actor, 'read', async tx => {
    await currentMember(tx, actor);
    const memberIds = z
      .array(z.object({ id: z.uuid() }))
      .parse(
        (
          await tx.client.query(
            `SELECT id FROM ${relation(tx, 'tf_memberships')} WHERE removed_at IS NULL ORDER BY id LIMIT $1`,
            [directoryNameLimit + 1],
          )
        ).rows,
      );
    const teamNames = z
      .array(z.object({ name: z.string() }))
      .parse(
        (
          await tx.client.query(`SELECT name FROM ${relation(tx, 'tf_teams')} ORDER BY id LIMIT $1`, [
            directoryNameLimit + 1,
          ])
        ).rows,
      );
    const members =
      memberIds.length && memberIds.length <= directoryNameLimit
        ? await activeMembers(
            tx,
            memberIds.map(member => member.id),
          )
        : [];
    const directoryNames = {
      members: members
        .filter(member => !member.name.includes('@') && member.name !== 'Unnamed member')
        .map(member => member.name),
      teams: teamNames.length <= directoryNameLimit ? teamNames.map(team => teamLabel(team.name)) : [],
    };
    const inherited: SourceDependency[] = [];
    const itemSources = {
      tables: new Map<string, SourceDependency[]>(),
      agents: new Map<string, SourceDependency[]>(),
      skills: new Map<string, SourceDependency[]>(),
    };
    async function keep<T extends { id: string }>(
      items: readonly T[],
      sourceOf: (item: T) => SourceDependency,
      kind: keyof typeof itemSources,
    ) {
      const kept = await readableItems(
        tx.client,
        items,
        async item => {
          const source = sourceOf(item);
          const dependencies = await personalDefinitionSources(tx, [source]);
          await requireDraftSources(tx, actor, [source]);
          return dependencies;
        },
        () => unchecked.add(kind),
      );
      for (const { item, result } of kept) {
        inherited.push(...result);
        itemSources[kind].set(item.id, [sourceOf(item), ...result]);
      }
      return kept.map(({ item }) => item);
    }
    const availableModels = await memberModelInventory(tx, actor.membershipId);
    const kept = await withCheckedSources(tx, async () => ({
      tables: await keep(tables, tableSource, 'tables'),
      agents: await keep(agents, agentSource, 'agents'),
      skills: await keep(skills, skillSource, 'skills'),
    }));
    const capabilities = await readEffectiveCapabilities(tx, actor);
    return {
      ...kept,
      inherited,
      itemSources,
      directoryNames,
      availableModels,
      capabilities: {
        ...capabilities,
        tables: capabilities.tables.filter(table => table.name === null || itemSources.tables.has(table.id)),
      },
    };
  });
  return {
    inventory: {
      visibility: 'requester-readable' as const,
      complete: unchecked.size === 0,
      ...(unchecked.size && { unchecked: [...unchecked] }),
      tables: readable.tables,
      agents: readable.agents,
      workflows,
      skills: readable.skills,
      directoryNames: readable.directoryNames,
      availableModels: readable.availableModels,
      capabilities: readable.capabilities,
    },
    sources: [
      ...readable.tables.map(tableSource),
      ...readable.agents.map(agentSource),
      ...readable.skills.map(skillSource),
      ...readable.inherited,
    ],
    itemSources: readable.itemSources,
  };
}

export type WorkspaceInventoryRead = Awaited<ReturnType<typeof readWorkspaceInventory>>;
export type WorkspaceInventory = Omit<NonNullable<WorkspaceInventoryRead['inventory']>, 'capabilities'> & {
  capabilities?: NonNullable<WorkspaceInventoryRead['inventory']>['capabilities'];
};

export function matchedInventorySources(
  read: Pick<WorkspaceInventoryRead, 'inventory' | 'itemSources' | 'sources'> | undefined,
  request: string,
  extraSkillIds: readonly string[] = [],
): SourceDependency[] {
  if (!read?.inventory) return [];
  if (!read.itemSources) return read.sources;
  const { matched } = matchInventory(read.inventory, request);
  const tableIds = new Set([
    ...(matched.tables?.map(table => table.id) ?? []),
    ...(read.inventory.capabilities?.tables.filter(table => table.name !== null).map(table => table.id) ?? []),
  ]);
  const skillIds = new Set([...(matched.skills?.map(skill => skill.id) ?? []), ...extraSkillIds]);
  return mergeSources([
    ...[...tableIds].flatMap(tableId => read.itemSources?.tables.get(tableId) ?? []),
    ...(matched.agents ?? []).flatMap(agent => read.itemSources?.agents.get(agent.id) ?? []),
    ...[...skillIds].flatMap(skillId => read.itemSources?.skills.get(skillId) ?? []),
  ]);
}

export function inventoryRequestForTurns(turns: readonly RowReviewTurn[], inventory: WorkspaceInventory): string {
  const latest = [...turns].reverse().find(turn => turn.role === 'user')?.text ?? '';
  return (
    rowReviewPrefilter(
      turns,
      inventory.tables.map(table => table.name),
    ) ?? latest
  );
}
