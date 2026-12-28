import {
  AccessDenied,
  checkOnce,
  mcpSourceClosure,
  requireMcpSource,
  requirePersonalGitHubSource,
  sourceDependenciesSchema,
  sourceDependencySchema,
  type HumanActor,
  type SourceDependency,
} from '@tulipfarm/access';
import { pipelined, pipelinedAll, sharedLookup } from '@tulipfarm/workspace-storage/transaction-reads';
import { relation, type AgentTransaction } from './store.ts';
import { savedSkillSources } from './skill-sources.ts';

type Definition = Extract<SourceDependency, { kind: 'workspace-skill' | 'agent-definition' }>;

const isDefinition = (source: SourceDependency): source is Definition =>
  source.kind === 'workspace-skill' || source.kind === 'agent-definition';

export function personalDefinitionSources(
  tx: AgentTransaction,
  sources: readonly SourceDependency[],
): Promise<SourceDependency[]> {
  return checkOnce(tx, ['personal-definitions', sources], () => readPersonalDefinitionSources(tx, sources));
}

async function readPersonalDefinitionSources(tx: AgentTransaction, sources: readonly SourceDependency[]) {
  const references: SourceDependency[] = [];
  for (const source of sources) {
    if (source.kind === 'agent-definition' && source.revision === 'all-saved-revisions') {
      const saved = await sharedLookup(
        tx.client,
        `SELECT soul_revision FROM ${relation(tx, 'tf_agent_saved_revisions')} WHERE agent_id=$1`,
        ['uuid'],
        [source.agentId],
      );
      references.push(
        ...sourceDependenciesSchema.parse(
          saved.rows.map(row => ({ kind: 'agent-definition', agentId: source.agentId, revision: row.soul_revision })),
        ),
      );
    } else references.push(source);
  }
  const retained: SourceDependency[] = await mcpSourceClosure(tx, references);
  const pending: SourceDependency[] = [];
  const visited = new Set<string>();
  function append(found: readonly SourceDependency[]) {
    for (const source of found) {
      const key = JSON.stringify(source);
      if (visited.has(key)) continue;
      visited.add(key);
      if (visited.size > 1000) throw new AccessDenied();
      pending.push(source);
    }
  }
  append(sources);
  const definitions = new Map<Definition, Promise<SourceDependency[]>>();
  for (let index = 0; index < pending.length; index++) {
    const source = pending[index]!;
    if (source.kind === 'github-personal' || source.kind === 'mcp-integration') retained.push(source);
    if (!isDefinition(source)) continue;
    if (!definitions.has(source))
      await pipelined(tx.client, () =>
        pending
          .slice(index)
          .filter(isDefinition)
          .map(next => {
            const read =
              next.kind === 'workspace-skill'
                ? savedSkillSources(tx, next.skillId, next.revision)
                : checkOnce(tx, ['agent-drafts', next.agentId], () => agentDraftSources(tx, next.agentId));
            definitions.set(next, read);
            return read;
          }),
      );
    append((await definitions.get(source)) ?? []);
  }
  return retained;
}

async function agentDraftSources(tx: AgentTransaction, agentId: string): Promise<SourceDependency[]> {
  const drafts = await sharedLookup(
    tx.client,
    `SELECT d.sources FROM ${relation(tx, 'tf_chat_authoring_drafts')} d JOIN ${relation(tx, 'tf_chat_authoring_decisions')} c ON c.draft_id=d.id WHERE d.proposal->>'targetId'=$1 AND c.outcome->>'kind'='agent'`,
    ['text'],
    [agentId],
  );
  const definitions = await sharedLookup(
    tx.client,
    `SELECT definition->'skills' AS skills FROM ${relation(tx, 'tf_agent_definitions')} WHERE agent_id=$1`,
    ['uuid'],
    [agentId],
  );
  const skills = new Map<string, SourceDependency>();
  for (const row of definitions.rows)
    for (const skill of row.skills ?? []) {
      const reference = sourceDependencySchema.safeParse({
        kind: 'workspace-skill',
        skillId: skill.id,
        revision: skill.revision,
      });
      if (reference.success) skills.set(JSON.stringify(reference.data), reference.data);
    }
  const saved = await pipelinedAll(
    tx.client,
    [...skills.values()].filter(isDefinition).map(skill => async () => {
      if (skill.kind !== 'workspace-skill') return [];
      const found = await sharedLookup(
        tx.client,
        `SELECT 1 FROM ${relation(tx, 'tf_workspace_skill_revisions')} WHERE skill_id=$1 AND revision=$2`,
        ['uuid', 'text'],
        [skill.skillId, skill.revision],
      );
      return found.rowCount ? [skill] : [];
    }),
  );
  return [...drafts.rows.flatMap(row => sourceDependenciesSchema.parse(row.sources)), ...saved.flat()];
}

export async function requirePersonalDefinitionSources(
  tx: AgentTransaction,
  sources: readonly SourceDependency[],
  actor?: HumanActor,
) {
  for (const source of await personalDefinitionSources(tx, sources)) {
    if (!actor) throw new AccessDenied();
    if (source.kind === 'mcp-integration') await requireMcpSource(tx, actor, source);
    else if (source.kind === 'github-personal') await requirePersonalGitHubSource(tx, actor, source);
    else throw new AccessDenied();
  }
}
