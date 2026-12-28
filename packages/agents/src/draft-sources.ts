import { z } from 'zod';
import { pipelinedAll } from '@tulipfarm/workspace-storage/transaction-reads';
import {
  AccessDenied,
  SourceAuthorizationUnavailable,
  canAccessTable,
  chatReviewClosure,
  currentMember,
  currentTableRevisions,
  lockAuthorization,
  protectedSourceClosure,
  requireLibraryFileReference,
  requireMcpTaskRun,
  requirePersonalMemorySource,
  requireProtectedSource,
  requireTulipFarmFileReference,
  reviewSourceClosure,
  savedDefinitionSources,
  sourceDependenciesSchema,
  withCheckedSources,
  type HumanActor,
  type SourceDependency,
} from '@tulipfarm/access';
import { withCurrentFileAccessOnly } from '@tulipfarm/conversations/file-references';
import { canonicalJson } from '@tulipfarm/tables/canonical';
import { relation, type AgentTransaction } from './store.ts';
import { requireAgentPermission } from './saved-policy.ts';
import { requirePersonalDefinitionSources } from './personal-definition-sources.ts';
import { requireNoMcpDerived } from '@tulipfarm/access';
import { pinnedLearning } from './learning-rollout.ts';
import { ownerStartedTask } from './owner-started.ts';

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
       AND a.outcome->'agentIds' ? g.id::text AND g.archived_at <= a.created_at`,
    [ids, chatId, actor.membershipId, actor.userId],
  );
  return new Set(rows.map(row => row.id));
}

export async function archivedSinceListed(
  tx: AgentTransaction,
  actor: HumanActor,
  listed: readonly SourceDependency[],
) {
  const ids = listed.flatMap(source => (source.kind === 'agent-definition' ? [source.agentId] : []));
  return ids.length ? archivedRestoreTargets(tx, actor, ids) : [];
}

export async function archivedRestoreTargets(tx: AgentTransaction, actor: HumanActor, agentIds: readonly string[]) {
  const { rows } = await tx.client.query<{ id: string }>(
    `SELECT id FROM ${relation(tx, 'tf_agents')} WHERE id=ANY($1::uuid[]) AND archived_at IS NOT NULL`,
    [agentIds],
  );
  for (const { id } of rows) await requireAgentPermission(tx, actor, id, 'read', { archived: true });
  return rows.map(row => row.id);
}

type DraftSourceOptions = {
  publicOnly?: boolean | undefined;
  ownMemory?: boolean | undefined;
  slackTurn?: ((eventId: string) => Promise<void>) | undefined;
  privateConversation?: ((source: SourceDependency) => Promise<void>) | undefined;
  chatReview?: boolean | undefined;
  readOnly?: boolean | undefined;
  savedDefinition?: boolean | undefined;
  archivedTargets?: ReadonlySet<string> | undefined;
  latestTables?: boolean | undefined;
  draftingChatId?: string | undefined;
  ownTaskFiles?: boolean | undefined;
};

export function requireDraftSources(
  tx: AgentTransaction,
  actor: HumanActor,
  sources: readonly SourceDependency[],
  visited = new Set<string>(),
  runId?: string,
  options: DraftSourceOptions = {},
): Promise<void> {
  return withCheckedSources(tx, () => checkDraftSources(tx, actor, sources, visited, runId, options));
}

async function checkDraftSources(
  tx: AgentTransaction,
  actor: HumanActor,
  sources: readonly SourceDependency[],
  visited: Set<string>,
  runId: string | undefined,
  {
    publicOnly = false,
    ownMemory = false,
    slackTurn,
    privateConversation,
    chatReview = false,
    readOnly = false,
    savedDefinition = false,
    archivedTargets,
    latestTables = false,
    draftingChatId,
    ownTaskFiles = false,
  }: DraftSourceOptions,
) {
  await currentMember(tx, actor);
  await lockAuthorization(tx);
  const review = await (chatReview
    ? chatReviewClosure(tx, actor, sources, { draftingChatId })
    : reviewSourceClosure(tx, sources, { draftingChatId }));
  const closure = latestTables ? await currentTableRevisions(tx, review.sources) : review.sources;
  const together: (() => Promise<void>)[] = [];
  const settle = async () => {
    for (const checks = together.splice(0); checks.length;) await pipelinedAll(tx.client, checks.splice(0, 25));
  };
  for (const source of savedDefinition ? await savedDefinitionSources(tx, closure) : closure) {
    const key = canonicalJson(source);
    if (visited.has(key)) continue;
    const incidental = !publicOnly && review.incidental.has(JSON.stringify(source));
    if (incidental && source.kind === 'private-conversation') continue;
    visited.add(key);
    const check = async () => {
      if (incidental && source.kind === 'agent-definition') {
        await requirePersonalDefinitionSources(tx, [{ ...source, revision: 'all-saved-revisions' }], actor);
        return;
      }
      if (ownMemory && source.kind === 'personal-memory') await requirePersonalMemorySource(tx, actor, source);
      else if (slackTurn && source.kind === 'shared-slack-turn') await slackTurn(source.eventId);
      else if (privateConversation && source.kind === 'private-conversation') await privateConversation(source);
      else if (ownTaskFiles && (source.kind === 'tulipfarm-file' || source.kind === 'library-file'))
        await requireOwnTaskFile(tx, actor, source, runId);
      else {
        const ownChatRead = ownMemory && source.kind === 'github-personal' && source.origin !== 'task';
        await requireProtectedSource(
          tx,
          actor,
          source,
          ownChatRead ? undefined : runId,
          publicOnly,
          readOnly || savedDefinition,
        );
      }
      if (source.kind === 'agent-definition') {
        if (
          !archivedTargets?.has(source.agentId) &&
          sources.some(input => input.kind === 'agent-definition' && input.agentId === source.agentId)
        )
          await requireAgentPermission(tx, actor, source.agentId, 'read');
        else await requirePersonalDefinitionSources(tx, [{ ...source, revision: 'all-saved-revisions' }], actor);
      }
    };
    if (databaseSources.has(source.kind)) together.push(check);
    else {
      await settle();
      await check();
    }
  }
  await settle();
}

const databaseSources = new Set<SourceDependency['kind']>([
  'table',
  'table-rows',
  'table-schema',
  'agent-definition',
  'workspace-skill',
]);

async function requireOwnTaskFile(
  tx: AgentTransaction,
  actor: HumanActor,
  source: Extract<SourceDependency, { kind: 'tulipfarm-file' | 'library-file' }>,
  runId?: string,
) {
  if (runId) await requireMcpTaskRun(tx, actor, runId);
  const current = withCurrentFileAccessOnly(tx);
  if (source.kind === 'library-file') await requireLibraryFileReference(current, actor, source);
  else await requireTulipFarmFileReference(current, actor, source);
}

export function requireOwnDraftSources(
  tx: AgentTransaction,
  actor: HumanActor,
  sources: readonly SourceDependency[],
): Promise<void> {
  return requireDraftSources(tx, actor, sources, new Set(), undefined, { ownMemory: true });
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
    { publicOnly, ownMemory },
  );
  if (definitions.length)
    await requireDraftSources(tx, actor, definitions, visited, undefined, { publicOnly, ownMemory: !publicOnly });
}

export async function readableListedAgents(
  tx: AgentTransaction,
  actor: HumanActor,
  sources: readonly SourceDependency[],
  ownMemory = false,
) {
  const readable: SourceDependency[] = [];
  for (const source of sources)
    try {
      await requireDraftSources(tx, actor, [source], undefined, undefined, { ownMemory });
      readable.push(source);
    } catch (error) {
      if (!(error instanceof AccessDenied) || error instanceof SourceAuthorizationUnavailable) throw error;
    }
  return readable;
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
  const ownMemory = await ownerStartedTask(tx, owner, taskId, { viewing: !runId });
  await requireDraftSources(tx, owner, skills, new Set(), runId, { ownMemory });
  const definitions = await tx.client.query(
    `SELECT d.sources,d.conversation_id FROM ${relation(tx, 'tf_chat_authoring_drafts')} d JOIN ${relation(tx, 'tf_chat_authoring_decisions')} c ON c.draft_id=d.id JOIN ${relation(tx, 'tf_agent_commands')} a ON a.id::text=c.outcome->'receipt'->>'commandId' JOIN ${relation(tx, 'tf_agent_saved_revisions')} s ON s.agent_id=a.agent_id AND s.soul_revision=a.accepted_revision WHERE a.agent_id=$1 AND s.definition_revision=$2 AND c.outcome->>'kind'='agent'`,
    [task.agent_id, task.definition_revision],
  );
  for (const row of definitions.rows) {
    const sources = sourceDependenciesSchema.parse(row.sources);
    const schemas = (await protectedSourceClosure(tx, sources)).filter(source => source.kind === 'table-schema');
    await requireDraftSources(tx, owner, sources, new Set(schemas.map(source => canonicalJson(source))), runId, {
      ownMemory,
      draftingChatId: row.conversation_id,
      ownTaskFiles: true,
    });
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

export async function authoredSources(
  tx: AgentTransaction,
  definitions: readonly { kind: string }[],
): Promise<ReadonlyMap<string, SourceDependency>> {
  const sources = sourceDependenciesSchema.parse(
    definitions.filter(source => source.kind === 'agent-definition' || source.kind === 'workspace-skill'),
  );
  if (!sources.length) return new Map();
  return new Map(
    (await protectedSourceClosure(tx, sources))
      .filter(
        source => source.kind === 'personal-memory' || (source.kind === 'github-personal' && source.origin !== 'task'),
      )
      .map(source => [canonicalJson(source), source]),
  );
}

export async function runAuthoredSources(
  tx: AgentTransaction,
  owner: HumanActor,
  runId: string,
  viewing = false,
): Promise<ReadonlyMap<string, SourceDependency>> {
  const task = z
    .object({
      id: z.uuid(),
      agent_id: z.uuid(),
      definition_revision: z.string(),
      skills: z.array(z.object({ id: z.string(), revision: z.string() })),
    })
    .optional()
    .parse(
      (
        await tx.client.query(
          `SELECT t.id,t.agent_id,t.definition_revision,t.skills FROM ${relation(tx, 'tf_agent_task_runs')} b JOIN ${relation(tx, 'tf_agent_tasks')} t ON t.id=b.task_id WHERE b.run_id=$1`,
          [runId],
        )
      ).rows[0],
    );
  if (!task || !(await ownerStartedTask(tx, owner, task.id, { viewing }))) return new Map();
  const definitions: SourceDependency[] = [
    { kind: 'agent-definition', agentId: task.agent_id, revision: task.definition_revision },
    ...task.skills
      .filter(skill => z.uuid().safeParse(skill.id).success)
      .map(skill => ({ kind: 'workspace-skill' as const, skillId: skill.id, revision: skill.revision })),
  ];
  return authoredSources(tx, definitions);
}

export async function requireTaskResultSources(
  tx: AgentTransaction,
  owner: HumanActor,
  sources: readonly SourceDependency[],
  runId: string,
  { execute, readOnly = false }: { execute: boolean; readOnly?: boolean },
) {
  const authored = await runAuthoredSources(tx, owner, runId, readOnly);
  await requireDraftSources(tx, owner, [...authored.values()], new Set(), undefined, { ownMemory: true, readOnly });
  await requireDraftSources(tx, owner, sources, new Set(authored.keys()), execute ? runId : undefined, { readOnly });
}

export async function requireCommandDraftSources(tx: AgentTransaction, actor: HumanActor, commandId: string) {
  const rows = await tx.client.query(
    `SELECT d.sources,d.conversation_id,d.membership_id,d.user_id FROM ${relation(tx, 'tf_chat_authoring_drafts')} d JOIN ${relation(tx, 'tf_chat_authoring_decisions')} c ON c.draft_id=d.id WHERE c.outcome->>'kind'='agent' AND c.outcome->'receipt'->>'commandId'=$1`,
    [commandId],
  );
  for (const row of rows.rows) {
    if (row.membership_id !== actor.membershipId || row.user_id !== actor.userId) throw new AccessDenied();
    await requireNoMcpDerived(tx, row.sources);
    const conversationId = z.uuid().parse(row.conversation_id);
    const sources = sourceDependenciesSchema.parse(row.sources);
    await requireDraftSources(
      withCurrentFileAccessOnly(tx),
      actor,
      [{ kind: 'private-conversation', conversationId }, ...sources],
      new Set(),
      undefined,
      { ownMemory: true, archivedTargets: await archivedEvidenceTargets(tx, actor, conversationId, sources) },
    );
  }
}
