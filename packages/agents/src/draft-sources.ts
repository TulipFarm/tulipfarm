import { z } from 'zod';
import {
  AccessDenied,
  SourceAuthorizationUnavailable,
  canAccessTable,
  chatReviewClosure,
  currentMember,
  currentTableRevisions,
  lockAuthorization,
  protectedSourceClosure,
  requirePersonalMemorySource,
  requireProtectedSource,
  savedDefinitionSources,
  sourceDependenciesSchema,
  type HumanActor,
  type SourceDependency,
} from '@tulipfarm/access';
import { canonicalJson } from '@tulipfarm/tables/canonical';
import { relation, type AgentTransaction } from './store.ts';
import { requireAgentPermission } from './saved-policy.ts';
import { requirePersonalDefinitionSources } from './personal-definition-sources.ts';
import { requireNoMcpDerived } from '@tulipfarm/access';
import { pinnedLearning } from './learning-rollout.ts';

export async function archivedEvidenceTargets(
  tx: AgentTransaction,
  actor: HumanActor,
  chatId: string,
  sources: readonly SourceDependency[],
) {
  const ids = sources.flatMap(source => (source.kind === 'agent-definition' ? [source.agentId] : []));
  if (!ids.length) return;
  const { rows } = await tx.client.query<{ id: string }>(
    `SELECT g.id FROM ${relation(tx, 'tf_chat_authoring_drafts')} d
     JOIN ${relation(tx, 'tf_chat_authoring_decisions')} a ON a.draft_id=d.id AND a.membership_id=d.membership_id
     JOIN ${relation(tx, 'tf_agents')} g ON g.id=ANY($1::uuid[]) AND g.archived_at IS NOT NULL
     WHERE d.conversation_id=$2 AND d.membership_id=$3 AND d.user_id=$4
       AND d.proposal->>'kind'='agent-archive' AND a.outcome->>'kind'='agent-archive'
       AND d.proposal->'input'->'agents' @> jsonb_build_array(jsonb_build_object('id',g.id))
       AND a.outcome->'agentIds' ? g.id::text`,
    [ids, chatId, actor.membershipId, actor.userId],
  );
  return new Set(rows.map(row => row.id));
}

export async function requireDraftSources(
  tx: AgentTransaction,
  actor: HumanActor,
  sources: readonly SourceDependency[],
  visited = new Set<string>(),
  runId?: string,
  publicOnly = false,
  ownMemory = false,
  slackTurn?: (eventId: string) => Promise<void>,
  privateConversation?: (source: SourceDependency) => Promise<void>,
  chatReview = false,
  readOnly = false,
  savedDefinition = false,
  archivedTargets?: ReadonlySet<string>,
  latestTables = false,
): Promise<void> {
  await currentMember(tx, actor);
  await lockAuthorization(tx);
  const expanded = chatReview ? await chatReviewClosure(tx, actor, sources) : await protectedSourceClosure(tx, sources);
  const closure = latestTables ? await currentTableRevisions(tx, expanded) : expanded;
  for (const source of savedDefinition ? await savedDefinitionSources(tx, closure) : closure) {
    const key = canonicalJson(source);
    if (visited.has(key)) continue;
    visited.add(key);
    if (ownMemory && source.kind === 'personal-memory') await requirePersonalMemorySource(tx, actor, source);
    else if (slackTurn && source.kind === 'shared-slack-turn') await slackTurn(source.eventId);
    else if (privateConversation && source.kind === 'private-conversation') await privateConversation(source);
    else await requireProtectedSource(tx, actor, source, runId, publicOnly, readOnly || savedDefinition);
    if (source.kind === 'agent-definition') {
      if (
        !archivedTargets?.has(source.agentId) &&
        sources.some(input => input.kind === 'agent-definition' && input.agentId === source.agentId)
      )
        await requireAgentPermission(tx, actor, source.agentId, 'read');
      else await requirePersonalDefinitionSources(tx, [{ ...source, revision: 'all-saved-revisions' }], actor);
    }
  }
}

export function requireOwnDraftSources(
  tx: AgentTransaction,
  actor: HumanActor,
  sources: readonly SourceDependency[],
): Promise<void> {
  return requireDraftSources(tx, actor, sources, new Set(), undefined, false, true);
}

const savedDefinitionSource = (source: SourceDependency) =>
  source.kind === 'workflow-definition' || source.kind === 'workspace-skill';

export async function requireOwnDefinitionSources(
  tx: AgentTransaction,
  actor: HumanActor,
  sources: readonly SourceDependency[],
  ownMemory = false,
  publicOnly = false,
) {
  const visited = new Set<string>();
  const definitions = sources.filter(savedDefinitionSource);
  await requireDraftSources(
    tx,
    actor,
    sources.filter(source => !savedDefinitionSource(source)),
    visited,
    undefined,
    publicOnly,
    ownMemory,
  );
  if (definitions.length)
    await requireDraftSources(tx, actor, definitions, visited, undefined, publicOnly, !publicOnly);
}

export async function agentListSources(
  tx: AgentTransaction,
  actor: HumanActor,
  sources: readonly SourceDependency[],
  ownMemory = false,
) {
  const hidesPrivateChat = async (checked: readonly SourceDependency[]) => {
    let hidden = false;
    await requireDraftSources(tx, actor, checked, new Set(), undefined, false, ownMemory, undefined, async source => {
      try {
        await requireProtectedSource(tx, actor, source);
      } catch (error) {
        if (!(error instanceof AccessDenied) || error instanceof SourceAuthorizationUnavailable) throw error;
        hidden = true;
      }
    });
    return hidden;
  };
  if (!(await hidesPrivateChat(sources))) return [...sources];
  const retained: SourceDependency[] = [];
  for (const source of sources) {
    if (!(await hidesPrivateChat([source]))) {
      retained.push(source);
      continue;
    }
    for (const input of await protectedSourceClosure(tx, [source]))
      if (input.kind !== 'agent-definition' && !(await hidesPrivateChat([input]))) retained.push(input);
  }
  return retained;
}

export async function requireTaskDefinitionSources(
  tx: AgentTransaction,
  owner: HumanActor,
  taskId: string,
  runId?: string,
) {
  const task = z
    .object({
      agent_id: z.uuid(),
      definition_revision: z.string(),
      skills: z.array(z.object({ id: z.string(), revision: z.string() })),
    })
    .parse(
      (
        await tx.client.query(
          `SELECT agent_id,definition_revision,skills FROM ${relation(tx, 'tf_agent_tasks')} WHERE id=$1`,
          [taskId],
        )
      ).rows[0],
    );
  const pin = task.skills.length ? await pinnedLearning(tx, owner, taskId, runId) : undefined;
  const skills: SourceDependency[] = task.skills.flatMap(skill =>
    z.uuid().safeParse(skill.id).success
      ? [
          {
            kind: 'workspace-skill' as const,
            skillId: skill.id,
            revision: pin?.id === skill.id ? pin.baseline : skill.revision,
          },
        ]
      : [],
  );
  await requireDraftSources(tx, owner, skills, new Set(), runId);
  const definitions = await tx.client.query(
    `SELECT d.sources FROM ${relation(tx, 'tf_chat_authoring_drafts')} d JOIN ${relation(tx, 'tf_chat_authoring_decisions')} c ON c.draft_id=d.id JOIN ${relation(tx, 'tf_agent_commands')} a ON a.id::text=c.outcome->'receipt'->>'commandId' JOIN ${relation(tx, 'tf_agent_saved_revisions')} s ON s.agent_id=a.agent_id AND s.soul_revision=a.accepted_revision WHERE a.agent_id=$1 AND s.definition_revision=$2 AND c.outcome->>'kind'='agent'`,
    [task.agent_id, task.definition_revision],
  );
  for (const row of definitions.rows) {
    const sources = sourceDependenciesSchema.parse(row.sources);
    const schemas = (await protectedSourceClosure(tx, sources)).filter(source => source.kind === 'table-schema');
    await requireDraftSources(tx, owner, sources, new Set(schemas.map(source => canonicalJson(source))), runId);
    for (const tableId of new Set(schemas.map(source => source.tableId)))
      if (
        !(
          (await tx.client.query(`SELECT 1 FROM ${relation(tx, 'tf_table_catalog')} WHERE id=$1`, [tableId]))
            .rowCount &&
          ((await canAccessTable(tx, owner, tableId, 'table.row.read')) ||
            (await canAccessTable(tx, owner, tableId, 'table.schema.manage')))
        )
      )
        throw new AccessDenied();
  }
}

export async function requireCommandDraftSources(tx: AgentTransaction, actor: HumanActor, commandId: string) {
  const rows = await tx.client.query(
    `SELECT d.sources,d.conversation_id,d.membership_id,d.user_id FROM ${relation(tx, 'tf_chat_authoring_drafts')} d JOIN ${relation(tx, 'tf_chat_authoring_decisions')} c ON c.draft_id=d.id WHERE c.outcome->>'kind'='agent' AND c.outcome->'receipt'->>'commandId'=$1`,
    [commandId],
  );
  for (const row of rows.rows) {
    if (row.membership_id !== actor.membershipId || row.user_id !== actor.userId) throw new AccessDenied();
    await requireNoMcpDerived(tx, row.sources);
    await requireDraftSources(
      tx,
      actor,
      [
        { kind: 'private-conversation', conversationId: z.uuid().parse(row.conversation_id) },
        ...sourceDependenciesSchema.parse(row.sources),
      ],
      new Set(),
      undefined,
      false,
      true,
    );
  }
}
