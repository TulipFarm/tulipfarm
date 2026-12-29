import { AsyncLocalStorage } from 'node:async_hooks';
import { escapeIdentifier } from 'pg';
import { z } from 'zod';
import {
  AccessDenied,
  McpEgressDenied,
  SourceLimitExceeded,
  chatErased,
  unhandledActor,
  type Actor,
  type AuthorizationTransaction,
} from './index.ts';
import {
  fileReadReceiptSchema,
  sourceDependencySchema,
  mcpSourceDependencySchema,
  taskGoogleFileSourceSchema,
  type SourceDependency,
} from './source-dependencies.ts';
import { uuidSchema } from './contracts.ts';
import { githubTaskContext, withoutGitHubSourcesBefore } from './github-task.ts';
import { checkOnce } from './checked-sources.ts';
import {
  pipelined,
  pipelinedAll,
  relationInstalled,
  sharedLookup,
} from '@tulipfarm/workspace-storage/transaction-reads';

const referenceSchema = z.union([
  sourceDependencySchema,
  z.strictObject({ kind: z.literal('task'), taskId: uuidSchema, throughSequence: z.number().int().nonnegative() }),
  z.strictObject({ kind: z.literal('attachment'), conversationId: uuidSchema, attachmentId: uuidSchema }),
  z.strictObject({ kind: z.literal('row-attachment'), tableId: uuidSchema, attachmentId: uuidSchema }),
  z.strictObject({ kind: z.literal('file'), fileId: uuidSchema, read: fileReadReceiptSchema.optional() }),
  taskGoogleFileSourceSchema,
]);
const allowedSchema = z.object({ allowed: z.boolean() });
const skillReferencesSchema = z.array(z.object({ id: z.string(), revision: z.string() }));
const webPagesSchema = z.array(z.object({ url: z.string() }));
const tableIdsSchema = z.array(z.object({ id: uuidSchema }));
const referencesSchema = z.array(referenceSchema);
type McpSource = z.infer<typeof mcpSourceDependencySchema>;
const context = new AsyncLocalStorage<readonly McpSource[]>();
const table = (tx: AuthorizationTransaction, name: string) =>
  `${escapeIdentifier(tx.schema)}.${escapeIdentifier(name)}`;

async function mcpClosure(tx: AuthorizationTransaction, sources: unknown) {
  const { sources: retained } = await sourceClosure(tx, sources, false);
  const mcp = retained.filter((source): source is McpSource => source.kind === 'mcp-integration' && !source.catalog);
  return { retained, mcp };
}

export async function mcpSourceClosure(tx: AuthorizationTransaction, sources: unknown): Promise<McpSource[]> {
  const { retained, mcp } = await mcpClosure(tx, sources);
  if (
    mcp.length &&
    retained.some(
      source => source.kind === 'unknown' || source.kind === 'unavailable' || source.kind === 'personal-memory',
    )
  )
    throw new McpEgressDenied();
  return mcp;
}

type ConversationSourceRows = {
  models: { sources: unknown }[];
  steps: { sources: unknown; output: { sources?: unknown } | null }[];
  results: { sources: unknown }[];
  actions: { integration_id: string; authorization_epoch: number; sources: unknown; result_sources: unknown }[];
};

export type ConversationSourcePrefetch = {
  installed: Map<string, boolean>;
  resultsReadable?: boolean;
  conversations: Map<string, ConversationSourceRows>;
};

export async function protectedSourceClosure(
  tx: AuthorizationTransaction,
  sources: unknown,
  prefetch?: ConversationSourcePrefetch,
  { drafts = true, savedDefinitions = true }: { drafts?: boolean; savedDefinitions?: boolean | undefined } = {},
): Promise<SourceDependency[]> {
  return (await sourceClosure(tx, sources, true, prefetch, drafts, savedDefinitions)).sources;
}

export type SourceReview = { sources: SourceDependency[]; incidental: ReadonlySet<string> };

export function reviewSourceClosure(
  tx: AuthorizationTransaction,
  sources: unknown,
  {
    prefetch,
    savedDefinitions = true,
    draftingChatId,
  }: {
    prefetch?: ConversationSourcePrefetch | undefined;
    savedDefinitions?: boolean;
    draftingChatId?: string | undefined;
  } = {},
): Promise<SourceReview> {
  return sourceClosure(tx, sources, true, prefetch, true, savedDefinitions, draftingChatId);
}

export async function requiredSourceClosure(
  tx: AuthorizationTransaction,
  sources: unknown,
  options?: Parameters<typeof reviewSourceClosure>[2],
): Promise<SourceDependency[]> {
  const review = await reviewSourceClosure(tx, sources, options);
  return review.sources.filter(source => !review.incidental.has(JSON.stringify(source)));
}

export async function currentTableRevisions(
  tx: AuthorizationTransaction,
  sources: readonly SourceDependency[],
): Promise<SourceDependency[]> {
  const ids = [
    ...new Set(
      sources.flatMap(source =>
        source.kind === 'table-rows' || source.kind === 'table-schema' ? [source.tableId] : [],
      ),
    ),
  ];
  if (!ids.length) return [...sources];
  const current = new Map(
    z
      .array(z.object({ id: uuidSchema, applied: z.string().nullable(), target: z.string() }))
      .parse(
        (
          await tx.client.query(
            `SELECT id,applied_revision AS applied,target_revision AS target FROM ${table(tx, 'tf_table_catalog')} WHERE id=ANY($1::uuid[])`,
            [ids],
          )
        ).rows,
      )
      .map(row => [row.id, row]),
  );
  const refreshed = sources.map((source): SourceDependency => {
    if (source.kind !== 'table-rows' && source.kind !== 'table-schema') return source;
    const row = current.get(source.tableId);
    const revision = source.kind === 'table-schema' ? row?.target : row?.applied;
    return revision ? { ...source, revision } : source;
  });
  return [...new Map(refreshed.map(source => [JSON.stringify(source), source])).values()];
}

async function tableInstalled(tx: AuthorizationTransaction, installed: Map<string, boolean>, name: string) {
  if (!installed.has(name)) installed.set(name, await relationInstalled(tx.client, table(tx, name)));
  return installed.get(name);
}

async function resultsReadable(tx: AuthorizationTransaction) {
  return allowedSchema.parse(
    (
      await tx.client.query("SELECT has_table_privilege(current_user,$1,'SELECT') AS allowed", [
        table(tx, 'tf_conversation_results'),
      ])
    ).rows[0],
  ).allowed;
}

async function readConversationSources(
  tx: AuthorizationTransaction,
  conversationIds: string[],
  installed: Map<string, boolean>,
): Promise<ConversationSourcePrefetch> {
  const conversations = new Map<string, ConversationSourceRows>(
    conversationIds.map(id => [id, { models: [], steps: [], results: [], actions: [] }]),
  );
  const prefetch: ConversationSourcePrefetch = { installed, conversations };
  if (!conversationIds.length) return prefetch;
  const read = async (key: keyof ConversationSourceRows, sql: string) => {
    const rows = await tx.client.query(
      conversationIds.length === 1
        ? `${sql} LIMIT 1001`
        : `SELECT * FROM (SELECT x.*, row_number() OVER (PARTITION BY x.conversation_id) AS position FROM (${sql}) x) y WHERE position<=1001`,
      [conversationIds],
    );
    for (const row of rows.rows) (conversations.get(row.conversation_id)?.[key] as unknown[] | undefined)?.push(row);
  };
  const [models, results, actions] = await pipelinedAll(
    tx.client,
    conversationSourceTables.map(name => () => tableInstalled(tx, installed, name)),
  );
  await pipelinedAll(tx.client, [
    ...(models
      ? [
          () =>
            read(
              'models',
              `SELECT t.conversation_id, s.sources FROM ${table(tx, 'tf_conversation_model_sources')} s JOIN ${table(tx, 'tf_conversation_turns')} t ON t.id=s.turn_id WHERE t.conversation_id=ANY($1::uuid[])`,
            ),
          () =>
            read(
              'steps',
              `SELECT t.conversation_id, s.sources, CASE WHEN s.output IS NULL OR s.output='null'::jsonb THEN NULL ELSE jsonb_build_object('sources', s.output->'sources') END AS output FROM ${table(tx, 'tf_conversation_execution_steps')} s JOIN ${table(tx, 'tf_conversation_turns')} t ON t.id=s.turn_id WHERE t.conversation_id=ANY($1::uuid[])`,
            ),
        ]
      : []),
    ...(results
      ? [
          async () => {
            prefetch.resultsReadable = await resultsReadable(tx);
            if (prefetch.resultsReadable)
              await read(
                'results',
                `SELECT conversation_id, sources FROM ${table(tx, 'tf_conversation_results')} WHERE conversation_id=ANY($1::uuid[])`,
              );
          },
        ]
      : []),
    ...(actions
      ? [
          () =>
            read(
              'actions',
              `SELECT a.origin->>'conversationId' AS conversation_id,a.integration_id,a.authorization_epoch,a.sources,r.sources AS result_sources FROM ${table(tx, 'tf_mcp_actions')} a LEFT JOIN ${table(tx, 'tf_mcp_receipts')} r ON r.action_id=a.id WHERE a.origin->>'kind'='private-chat' AND a.origin->>'conversationId'=ANY($1::text[])`,
            ),
        ]
      : []),
  ]);
  return prefetch;
}

const conversationSourceTables = [
  'tf_conversation_model_sources',
  'tf_conversation_results',
  'tf_mcp_actions',
] as const;

export function warmConversationSources(tx: AuthorizationTransaction) {
  return Promise.all(conversationSourceTables.map(name => relationInstalled(tx.client, table(tx, name))));
}

export async function prefetchConversationSources(tx: AuthorizationTransaction, conversationIds: string[]) {
  return readConversationSources(tx, conversationIds, new Map());
}

const viewedAgentOrDraftingChat = (
  source: { kind: string; conversationId?: string | undefined },
  draftingChatId: string | undefined,
) =>
  source.kind === 'agent-definition' ||
  (draftingChatId !== undefined && source.kind === 'private-conversation' && source.conversationId === draftingChatId);

type Definition = Extract<
  z.infer<typeof referenceSchema>,
  { kind: 'workspace-skill' | 'workflow-definition' | 'agent-definition' }
>;
type DefinitionReferences = { sources: unknown; draftChatId?: string };

const isDefinition = (source: z.infer<typeof referenceSchema>): source is Definition =>
  source.kind === 'workspace-skill' || source.kind === 'workflow-definition' || source.kind === 'agent-definition';

async function readDefinition(
  tx: AuthorizationTransaction,
  source: Definition,
  readsDrafts: () => Promise<boolean>,
): Promise<DefinitionReferences[]> {
  const draftTables = `${table(tx, 'tf_chat_authoring_drafts')} d JOIN ${table(tx, 'tf_chat_authoring_decisions')} c ON c.draft_id=d.id`;
  switch (source.kind) {
    case 'workspace-skill': {
      const row = (
        await sharedLookup(
          tx.client,
          `SELECT definition FROM ${table(tx, 'tf_workspace_skill_revisions')} WHERE skill_id=$1 AND revision=$2`,
          ['uuid', 'text'],
          [source.skillId, source.revision],
        )
      ).rows[0];
      if (!row) throw new AccessDenied();
      const references: DefinitionReferences[] = [{ sources: row.definition.sources ?? [] }];
      if (!(await readsDrafts())) return references;
      const drafts = await sharedLookup(
        tx.client,
        `SELECT d.sources FROM ${draftTables} WHERE d.proposal->>'targetId'=$1 AND c.outcome->>'kind'='skill' AND c.outcome->'receipt'->>'savedRevision'=$2`,
        ['text', 'text'],
        [source.skillId, source.revision],
      );
      return [...references, ...drafts.rows.map(draft => ({ sources: draft.sources }))];
    }
    case 'workflow-definition': {
      if (!(await readsDrafts())) return [];
      const drafts = await tx.client.query(
        `SELECT d.sources FROM ${draftTables} WHERE d.proposal->>'kind'='workflow' AND c.outcome->>'kind'='workflow' AND c.outcome->>'workflowId'=$1 AND c.outcome->>'revision'=$2`,
        [source.workflowId, source.revision],
      );
      return drafts.rows.map(draft => ({ sources: draft.sources }));
    }
    case 'agent-definition': {
      const definitions = await sharedLookup(
        tx.client,
        `SELECT DISTINCT d.definition FROM ${table(tx, 'tf_agent_definitions')} d LEFT JOIN ${table(tx, 'tf_agent_saved_revisions')} s ON s.agent_id=d.agent_id AND s.definition_revision=d.revision WHERE d.agent_id=$1 AND (s.soul_revision=$2 OR d.revision=$2)`,
        ['uuid', 'text'],
        [source.agentId, source.revision],
      );
      if (!definitions.rowCount) throw new AccessDenied();
      const references: DefinitionReferences[] = definitions.rows.flatMap(row => [
        { sources: row.definition.sources ?? [] },
        {
          sources: skillReferencesSchema
            .parse(row.definition.skills ?? [])
            .filter(skill => uuidSchema.safeParse(skill.id).success)
            .map(skill => ({ kind: 'workspace-skill', skillId: skill.id, revision: skill.revision })),
        },
      ]);
      if (!(await readsDrafts())) return references;
      const drafts = await sharedLookup(
        tx.client,
        `SELECT d.sources,d.conversation_id FROM ${draftTables} JOIN ${table(tx, 'tf_agent_commands')} a ON a.id::text=c.outcome->'receipt'->>'commandId' LEFT JOIN ${table(tx, 'tf_agent_saved_revisions')} s ON s.agent_id=a.agent_id AND s.soul_revision=a.accepted_revision WHERE a.agent_id=$1 AND (a.accepted_revision=$2 OR s.definition_revision=$2) AND c.outcome->>'kind'='agent'`,
        ['uuid', 'text'],
        [source.agentId, source.revision],
      );
      return [
        ...references,
        ...drafts.rows.map(draft => ({ sources: draft.sources, draftChatId: draft.conversation_id })),
      ];
    }
  }
}

async function sourceClosure(
  tx: AuthorizationTransaction,
  sources: unknown,
  full: boolean,
  prefetch?: ConversationSourcePrefetch,
  drafts = true,
  savedDefinitions = true,
  draftingChatId?: string,
): Promise<SourceReview> {
  const pending: z.infer<typeof referenceSchema>[] = [];
  const visited = new Set<string>();
  let restricted = 0;
  const edges = new Map<string, Set<string>>();
  const roots = new Map<string, boolean>();
  const drafted = new Map<string, Map<string, boolean>>();
  let parent: string | undefined;
  const retained = new Map<string, SourceDependency>();
  const installed = prefetch?.installed ?? new Map<string, boolean>();
  const has = (name: string) => tableInstalled(tx, installed, name);
  const definitions = new Map<string, Promise<DefinitionReferences[]>>();
  const documents = new Map<string, Promise<SourceDependency[]>>();
  function append(value: unknown, draftChatId?: string) {
    const children = parent ? (edges.get(parent) ?? new Set<string>()) : undefined;
    if (parent && children) edges.set(parent, children);
    const uses = parent ? (drafted.get(parent) ?? new Map<string, boolean>()) : roots;
    if (parent) drafted.set(parent, uses);
    for (const source of referencesSchema.parse(value)) {
      const key = JSON.stringify(source);
      children?.add(key);
      const incidental = draftChatId !== undefined && viewedAgentOrDraftingChat(source, draftChatId);
      uses.set(key, incidental && uses.get(key) !== false);
      if (visited.has(key)) continue;
      if (source.kind !== 'public-web' && ++restricted > 1000) throw new SourceLimitExceeded();
      visited.add(key);
      pending.push(source);
    }
  }
  append(sources, draftingChatId);
  for (let index = 0; index < pending.length; index++) {
    const source = pending[index];
    if (!source) throw new AccessDenied();
    const key = JSON.stringify(source);
    parent = key;
    if (
      !full &&
      source.kind !== 'mcp-integration' &&
      source.kind !== 'knowledge-document' &&
      !(await has('tf_mcp_integrations'))
    )
      continue;
    if (source.kind === 'task') retained.set(`task:${source.taskId}`, { kind: 'private-task', taskId: source.taskId });
    else if (
      source.kind !== 'attachment' &&
      source.kind !== 'row-attachment' &&
      source.kind !== 'file' &&
      source.kind !== 'google-drive-file'
    )
      retained.set(key, source);
    switch (source.kind) {
      case 'file':
      case 'tulipfarm-file':
      case 'library-file':
        if (await has('tf_file_skill_sources')) {
          const row = (
            await tx.client.query(`SELECT sources FROM ${table(tx, 'tf_file_skill_sources')} WHERE file_id=$1`, [
              source.fileId,
            ])
          ).rows[0];
          if (row) append(row.sources);
        }
        break;
      case 'knowledge-document':
        if (!tx.knowledgeSourceDependencies) throw new AccessDenied();
        if (!documents.has(key)) {
          const dependencies = tx.knowledgeSourceDependencies;
          await pipelined(tx.client, () =>
            pending.slice(index).flatMap(next => {
              const nextKey = JSON.stringify(next);
              if (next.kind !== 'knowledge-document' || documents.has(nextKey)) return [];
              const read = dependencies(next);
              documents.set(nextKey, read);
              return [read];
            }),
          );
        }
        append(await documents.get(key));
        break;
      case 'attachment':
        if (
          full &&
          !(
            await tx.client.query(
              `SELECT 1 FROM ${table(tx, 'tf_conversation_attachments')} a JOIN ${table(tx, 'tf_conversation_parts')} p ON p.conversation_id=a.conversation_id AND p.message_id=a.message_id AND p.attachment_id=a.id WHERE a.id=$1 AND a.conversation_id=$2 AND a.state='bound'`,
              [source.attachmentId, source.conversationId],
            )
          ).rowCount &&
          !(await chatErased(tx, source.conversationId))
        )
          throw new AccessDenied();
        append([{ kind: 'private-conversation', conversationId: source.conversationId }]);
        break;
      case 'row-attachment':
        append([{ kind: 'table', tableId: source.tableId }]);
        break;
      case 'workspace-skill':
      case 'workflow-definition':
      case 'agent-definition':
        if (!savedDefinitions) break;
        if (!definitions.has(key))
          await pipelined(tx.client, () =>
            pending.slice(index).flatMap(next => {
              const nextKey = JSON.stringify(next);
              if (!isDefinition(next) || definitions.has(nextKey)) return [];
              const read = checkOnce(tx, ['definition', drafts, next], () =>
                readDefinition(tx, next, async () => drafts && !!(await has('tf_chat_authoring_drafts'))),
              );
              definitions.set(nextKey, read);
              return [read];
            }),
          );
        for (const reference of (await definitions.get(key)) ?? []) append(reference.sources, reference.draftChatId);
        break;
      case 'private-task':
        append([{ kind: 'task', taskId: source.taskId, throughSequence: 2147483647 }]);
        break;
      case 'task': {
        const github = await githubTaskContext(tx, source.taskId);
        if (source.throughSequence < github.sequence) throw new AccessDenied();
        const task = (
          await tx.client.query(
            `SELECT agent_id,definition_revision,skills FROM ${table(tx, 'tf_agent_tasks')} WHERE id=$1`,
            [source.taskId],
          )
        ).rows[0];
        if (!task) throw new AccessDenied();
        if (
          full &&
          source.throughSequence !== 2147483647 &&
          !(
            await tx.client.query(
              `SELECT 1 FROM ${table(tx, 'tf_agent_task_messages')} WHERE task_id=$1 AND sequence=$2`,
              [source.taskId, source.throughSequence],
            )
          ).rowCount
        )
          throw new AccessDenied();
        const definitions = await tx.client.query(
          `SELECT soul_revision FROM ${table(tx, 'tf_agent_saved_revisions')} WHERE agent_id=$1 AND definition_revision=$2`,
          [task.agent_id, task.definition_revision],
        );
        if (definitions.rowCount) {
          for (const definition of definitions.rows)
            append([{ kind: 'agent-definition', agentId: task.agent_id, revision: definition.soul_revision }]);
        } else if (
          !(await has('tf_private_tasks')) ||
          !(
            await tx.client.query(`SELECT 1 FROM ${table(tx, 'tf_agents')} WHERE id=$1 AND built_in='bud'`, [
              task.agent_id,
            ])
          ).rowCount
        ) {
          throw new AccessDenied();
        }
        const skills = skillReferencesSchema.parse(task.skills);
        append(
          skills
            .filter(skill => uuidSchema.safeParse(skill.id).success)
            .map(skill => ({ kind: 'workspace-skill', skillId: skill.id, revision: skill.revision })),
        );
        const messages = await tx.client.query(
          `SELECT sources FROM ${table(tx, 'tf_agent_task_messages')} WHERE task_id=$1 AND sequence<=$2 AND sequence>=$3 ORDER BY sequence LIMIT 1001`,
          [source.taskId, source.throughSequence, github.sequence],
        );
        if (!messages.rowCount || messages.rows.length > 1000) throw new AccessDenied();
        for (const message of messages.rows) append(message.sources);
        if (await has('tf_conversation_model_sources')) {
          const models = await tx.client.query(
            `SELECT mcp_sources FROM ${table(tx, 'tf_agent_task_steps')} WHERE task_id=$1 LIMIT 1001`,
            [source.taskId],
          );
          if (models.rows.length > 1000) throw new AccessDenied();
          for (const model of models.rows)
            append(withoutGitHubSourcesBefore(model.mcp_sources, source.taskId, github.generation));
        }
        if (await has('tf_agent_task_steps')) {
          const receipts = await tx.client.query(
            `SELECT c.call,c.result FROM ${table(tx, 'tf_agent_tool_calls')} c JOIN ${table(tx, 'tf_agent_task_runs')} b ON b.run_id=c.run_id WHERE b.task_id=$1 AND b.generation>=$2 LIMIT 1001`,
            [source.taskId, github.generation],
          );
          if (receipts.rows.length > 1000) throw new AccessDenied();
          for (const receipt of receipts.rows) {
            if (receipt.result?.kind === 'public-web')
              append(
                webPagesSchema.parse(receipt.result.sources ?? []).map(page => ({ kind: 'public-web', url: page.url })),
              );
            else if (receipt.result?.sources) append(receipt.result.sources);
            if (full && receipt.call.tableId) append([{ kind: 'table', tableId: receipt.call.tableId }]);
            if (full && receipt.call.tool === 'tables.list' && receipt.result?.tables) {
              const tables = tableIdsSchema.parse(receipt.result.tables);
              append(tables.map(item => ({ kind: 'table', tableId: item.id })));
            }
          }
          if (full) {
            const admitted = await tx.client.query(
              `SELECT source_tables FROM ${table(tx, 'tf_agent_task_steps')} WHERE task_id=$1 LIMIT 1001`,
              [source.taskId],
            );
            if (admitted.rows.length > 1000) throw new AccessDenied();
            for (const row of admitted.rows)
              append(
                z
                  .array(uuidSchema)
                  .parse(row.source_tables)
                  .map(tableId => ({ kind: 'table', tableId })),
              );
          }
        }
        if (await has('tf_mcp_actions')) {
          const actions = await tx.client.query(
            `SELECT a.integration_id,a.authorization_epoch,a.sources,r.sources AS result_sources FROM ${table(tx, 'tf_mcp_actions')} a LEFT JOIN ${table(tx, 'tf_mcp_receipts')} r ON r.action_id=a.id WHERE a.origin->>'kind'='named-task' AND a.origin->>'taskId'=$1 LIMIT 1001`,
            [source.taskId],
          );
          if (actions.rows.length > 1000) throw new AccessDenied();
          for (const action of actions.rows) {
            append([
              {
                kind: 'mcp-integration',
                integrationId: action.integration_id,
                authorizationEpoch: action.authorization_epoch,
              },
            ]);
            append(action.sources);
            if (action.result_sources) append(action.result_sources);
          }
        }
        break;
      }
      case 'private-conversation': {
        if (source.snapshot) break;
        const read = prefetch?.conversations.has(source.conversationId)
          ? prefetch
          : await checkOnce(tx, ['chat-sources', source.conversationId], () =>
              readConversationSources(tx, [source.conversationId], installed),
            );
        const rows = read.conversations.get(source.conversationId);
        if (!rows) throw new AccessDenied();
        if (await has('tf_conversation_model_sources')) {
          if (rows.models.length > 1000) throw new AccessDenied();
          for (const model of rows.models) append(model.sources);
          if (rows.steps.length > 1000) throw new AccessDenied();
          for (const step of rows.steps) {
            append(step.sources);
            if (step.output !== null) append(step.output.sources);
          }
        }
        if (await has('tf_conversation_results')) {
          if (!read.resultsReadable) throw new AccessDenied();
          if (rows.results.length > 1000) throw new AccessDenied();
          for (const result of rows.results) append(result.sources);
        }
        if (await has('tf_mcp_actions')) {
          if (rows.actions.length > 1000) throw new AccessDenied();
          for (const action of rows.actions) {
            append([
              {
                kind: 'mcp-integration',
                integrationId: action.integration_id,
                authorizationEpoch: action.authorization_epoch,
              },
            ]);
            append(action.sources);
            if (action.result_sources) append(action.result_sources);
          }
        }
        break;
      }
      default:
        break;
    }
  }
  const active = new Map<string, number>(),
    complete = new Set<string>(),
    path: string[] = [];
  function checkCycles(key: string) {
    const start = active.get(key);
    if (start !== undefined) {
      if (path.slice(start).some(item => JSON.parse(item).kind === 'knowledge-document')) throw new AccessDenied();
      return;
    }
    if (complete.has(key)) return;
    active.set(key, path.length);
    path.push(key);
    for (const child of edges.get(key) ?? []) checkCycles(child);
    path.pop();
    active.delete(key);
    complete.add(key);
  }
  for (const key of visited) checkCycles(key);
  return { sources: [...retained.values()], incidental: incidentalSources(visited, roots, drafted) };
}

function incidentalSources(
  visited: ReadonlySet<string>,
  roots: ReadonlyMap<string, boolean>,
  uses: ReadonlyMap<string, ReadonlyMap<string, boolean>>,
): ReadonlySet<string> {
  const follows = (key: string, child: string) => {
    const from = JSON.parse(key);
    const to = JSON.parse(child);
    return viewedAgentOrDraftingChat(to, from.kind === 'private-conversation' ? from.conversationId : undefined);
  };
  const required = new Set<string>();
  const passed = new Set<string>();
  const pending = [...roots];
  for (const [key, incidental] of pending) {
    const reached = incidental ? passed : required;
    if (reached.has(key)) continue;
    reached.add(key);
    for (const [child, drafted] of uses.get(key) ?? [])
      pending.push([child, drafted || (incidental && follows(key, child))]);
  }
  return new Set([...visited].filter(key => !required.has(key)));
}

export async function mcpSourceRunner(tx: AuthorizationTransaction, sources: unknown) {
  const { mcp } = await mcpClosure(tx, sources);
  const inherited = [...(context.getStore() ?? []), ...mcp];
  return <T>(operation: () => Promise<T>): Promise<T> => context.run(inherited, operation);
}

export async function withMcpSourceContext<T>(
  tx: AuthorizationTransaction,
  sources: unknown,
  operation: () => Promise<T>,
): Promise<T> {
  return (await mcpSourceRunner(tx, sources))(operation);
}

export function denyMcpEgress() {
  if (context.getStore()?.length) throw new McpEgressDenied();
}

export async function hasMcpDerivedSources(tx: AuthorizationTransaction, sources: unknown): Promise<boolean> {
  if (context.getStore()?.length) return true;
  try {
    return (await mcpSourceClosure(tx, sources)).length > 0;
  } catch (error) {
    if (error instanceof AccessDenied) return true;
    throw error;
  }
}

export async function requireNoMcpDerived(tx: AuthorizationTransaction, sources: unknown = [], actor?: Actor) {
  denyMcpEgress();
  if (referencesSchema.parse(sources).some(source => source.kind === 'private-task')) throw new AccessDenied();
  if ((await mcpSourceClosure(tx, sources)).length) throw new McpEgressDenied();
  if (!actor) return;
  switch (actor.kind) {
    case 'human':
    case 'app':
      return;
    case 'agent':
      return requireNoMcpDerivedTasks(tx, actor.runId);
    default:
      unhandledActor(actor);
  }
}

async function requireNoMcpDerivedTasks(tx: AuthorizationTransaction, runId: string) {
  const installed = await relationInstalled(tx.client, table(tx, 'tf_agent_task_runs'));
  if (!installed) return;
  const tasks = await tx.client.query(
    `SELECT r.task_id,max(m.sequence) AS sequence FROM ${table(tx, 'tf_agent_task_runs')} r JOIN ${table(tx, 'tf_agent_task_messages')} m ON m.task_id=r.task_id WHERE r.run_id=$1 GROUP BY r.task_id`,
    [runId],
  );
  for (const task of tasks.rows)
    if ((await mcpSourceClosure(tx, [{ kind: 'task', taskId: task.task_id, throughSequence: task.sequence }])).length)
      throw new McpEgressDenied();
}
