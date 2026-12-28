import { forgetChatInKeep } from './keep-chat-recall.ts';
import { loadModelCatalog } from '@tulipfarm/config';
import { stickyFallbackReasons } from '@tulipfarm/config/model-fallback';
import {
  checkLayout,
  layoutActionRequestSchema,
  layoutCompatibility,
  layoutComponentMap,
  layoutText,
  type LayoutAction,
  packageInstallationLayout,
  packageInstallRequest,
} from './layout-contracts.ts';
import { imageReceipt } from './image-outputs.ts';
import { createHash, randomUUID } from 'node:crypto';
import { budCompatibility, clearBudConversation } from './bud-assistant.ts';
import { z } from 'zod';
import { withoutTrailingControlMarker } from './reply-text.ts';
import { transcriptOrder } from './transcript-order.ts';
import { readToolNarration } from './tool-narration.ts';
import { googleToolActivity } from './google-tool-activity.ts';
import { browserNotOpened } from './browser-receipts.ts';
import { tableNotProposed } from './table-receipts.ts';
import { apiCallReceipt, executionReceipt, toolPresentation } from './tool-activity.ts';
import {
  storedPrivateQuestion,
  storedToolActivity,
  storedToolPresentation,
  waitingRowDraft,
  tablePolicyReceipt,
  tableProposalSupersededCondition,
} from './tool-activity-history.ts';
import { publicWebReceiptForHistory } from './public-web-history.ts';
import { knowledgeActivityForHistory } from './knowledge-activity-history.ts';
import { rowChangeForReceipt, rowViewForReceipt } from './row-view.ts';
import { appReferences } from './app-receipts.ts';
import { savedToolRecords } from './saved-tool-records.ts';
import { readableWorkflows, workflowReferences } from './workflow-receipts.ts';
import { mergeSources, sourceDependenciesSchema } from './results.ts';
import { requireCredits, CreditsExhausted } from '@tulipfarm/workspace-storage/credits';
import { pipelinedAll } from '@tulipfarm/workspace-storage/transaction-reads';
import { recordFileUse } from '@tulipfarm/files';
import { emitHook } from '@tulipfarm/extensions';
import { activeTrace, observeChatDetail, SpanStatusCode, trace, trackEvent } from '@tulipfarm/observability';
import {
  AccessDenied,
  type AuthorizationTransaction,
  currentMember,
  deferRemoteSourceChecks,
  type HumanActor,
  lockAndResolveHuman,
  withCheckedSources,
  prefetchConversationSources,
  RemoteSourceChecksDeferred,
  countRemoteTargets,
  remoteTargetCounts,
  requireAgentGrant,
  KnowledgeAuthorizationUnavailable,
  SourceAuthorizationUnavailable,
  warmConversationSources,
  uuidSchema,
} from '@tulipfarm/access';
import {
  afterCommit,
  qualified,
  StorageUnavailableError,
  commonCompatibility,
  type createWorkspaceRuntime,
} from '@tulipfarm/workspace-storage/runtime';
import { getTurnStreamBuffer, publishRealtimeEvent, turnStreamKey } from '@tulipfarm/workspace-storage/realtime';
import { AttachmentError } from './attachments.ts';
import { cancelExecutionTurn, chatExecutionVersion, deleteChatExecution, hasExecutionWork } from './execution.ts';
import { interruptToolReceipts } from './tool-receipts.ts';
import { releaseFailedReply } from './runtime-helpers.ts';
import { keepStoppedReply } from './stopped-replies.ts';
import { notifyConversationChange } from './event-publisher.ts';
import {
  requireConversationMcpSources,
  requireMcpSources,
  requireGitHubSources,
  requireGoogleFileSources,
  requireGoogleSources,
  requireKnowledgeSources,
  requireWorkflowSources,
  KnowledgeSourceRemoved,
  canReadToolDetails,
  generatedMessageSources,
} from './source-access.ts';
import { calendarResultsForHistory } from './calendar-results.ts';
import {
  admitFileReferences,
  admitGoogleFileReferences,
  bindFileSources,
  resolveFileAudience,
} from './file-references.ts';
import { authorizeChat, type ChatAccessRule } from './chat-access.ts';
import { requireProjectAccess } from './project-membership.ts';
import { requireResultSources } from './source-access.ts';
import { readCompaction } from './compaction.ts';
import { recordConversationActivity } from './activity.ts';
import { readMaintenance, resumeMaintenance } from './maintenance.ts';
import { insertSkillPart, type ChatSkills, type InvokedSkill } from './skill-invocations.ts';
import { noteFollowUp, noteRating, readLessons, undoLesson, type ReplyLessonWork } from './reply-lessons.ts';
import { turnImageModelsVersion, type TurnImageModels } from './turn-image-models.ts';

import {
  archiveChatSchema,
  pinChatSchema,
  rateReplySchema,
  replyRatingsSchema,
  chatDestinationSchema,
  chatSchema,
  deleteChatSchema,
  destinationQuerySchema,
  fileAudienceQuerySchema,
  integrationCardSchema,
  ConversationConflict,
  createChatSchema,
  extractPromptText,
  moveChatSchema,
  historyQuerySchema,
  initialTitle,
  listQuerySchema,
  renameChatSchema,
  sendMessageSchema,
  messageSchema,
  controlTurnSchema,
  controlResultSchema,
  turnStatusSchema,
  toolReceiptSchema,
  memoryChangeSchema,
  timeZoneSchema,
  stopSubagentSchema,
  modelFallbackCodePrefix,
} from './contracts.ts';
import { conversationEventChannel, subagentResultSchema, type ConversationNotification } from './events.ts';

const turnPlanConnectionVersion = 89;
const planSwitch = (tx: AuthorizationTransaction) => {
  const label = (column: string) =>
    `CASE WHEN m.membership_id = $3 THEN (SELECT COALESCE(a.identity->>'login', c.email) FROM ${table(tx, 'tf_subscription_connections')} c LEFT JOIN ${table(tx, 'tf_github_accounts')} a ON a.id = c.github_account_id WHERE c.id = t.${column}) END`;
  return `CASE WHEN t.plan_switched_from IS NOT NULL AND t.plan_connection_used IS NOT NULL THEN jsonb_build_object('fromConnectionId', t.plan_switched_from, 'fromAccount', ${label('plan_switched_from')}, 'toConnectionId', t.plan_connection_used, 'toAccount', ${label('plan_connection_used')}, 'reason', t.plan_switch_reason) END`;
};

export {
  ConversationConflict,
  createChatSchema,
  moveChatSchema,
  sendMessageSchema,
  renameChatSchema,
  archiveChatSchema,
  pinChatSchema,
  rateReplySchema,
  replyRatingsSchema,
  deleteChatSchema,
} from './contracts.ts';
type Runtime = Pick<ReturnType<typeof createWorkspaceRuntime>, 'transaction'>;
const turnStart = `COALESCE((to_jsonb(t)->>'timing_requested_at')::timestamptz, t.timing_started_at)`;
const turnStats = `CASE WHEN t.timing_finished_at IS NOT NULL THEN jsonb_build_object('model', t.responder,
  'firstTextMs', round(extract(epoch FROM t.timing_first_text_at - ${turnStart}) * 1000),
  'durationMs', round(extract(epoch FROM t.timing_finished_at - ${turnStart}) * 1000),
  'traceId', CASE WHEN (to_jsonb(t)->>'trace_sampled')::boolean THEN to_jsonb(t)->>'trace_id' END) END`;
const table = (tx: AuthorizationTransaction, name: string) => qualified(tx.schema, name);
function chatModel(latest: string | null) {
  const catalog = loadModelCatalog();
  const kept = latest ? catalog.model(latest) : undefined;
  return kept?.selectable && !kept.paused ? kept.id : catalog.defaultModel.id;
}
const latestModel = `CASE WHEN t.status = 'completed' AND t.error_code ~ '^${modelFallbackCodePrefix}[a-z][a-z0-9-]*:(${stickyFallbackReasons.join('|')})(:|$)'
  THEN split_part(t.error_code, ':', 2) ELSE t.responder END`;
const chatColumns = `c.id, c.title, c.title_revision AS "titleRevision", c.title_manual AS "titleManual", c.archived_at IS NOT NULL AS archived, COALESCE((to_jsonb(c)->>'is_closed')::boolean,false) AS "isClosed",
  (to_jsonb(c)->>'agent_id')::uuid AS "agentId",
  to_char(c.activity_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "activityAt",
  to_char(c.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "createdAt"`;
const identitySchema = z.object({ id: uuidSchema });
const sentSchema = z.object({
  messageId: uuidSchema,
  turnId: uuidSchema,
  sequence: z.number().int().positive(),
  timeZone: timeZoneSchema.optional(),
  sessionId: uuidSchema.optional(),
});
const revisionSchema = z.object({ titleRevision: z.number().int().nonnegative() });
const archivedSchema = z.object({ archived: z.boolean() });
const pinnedSchema = z.object({ pinned: z.boolean() });
const pinnedLimit = 50;
const movedSchema = z.object({ projectId: uuidSchema });
const hiddenReply = 'This reply is hidden because it uses information you cannot access.';
const sourceUnavailableReply =
  'This reply is hidden because an app or source it used was removed or you can no longer access it.';
async function sourcesReadable(tx: AuthorizationTransaction, actor: HumanActor, chatId: string) {
  try {
    await requireConversationMcpSources(tx, actor, chatId);
    return true;
  } catch (error) {
    if (error instanceof AccessDenied) return false;
    throw error;
  }
}

const withoutConversation = (sources: unknown, chatId: string) => {
  const parsed = sourceDependenciesSchema.safeParse(sources);
  return parsed.success
    ? parsed.data.filter(source => source.kind !== 'private-conversation' || source.conversationId !== chatId)
    : sources;
};

async function listable<T extends { id: string; projectId: string | null }>(
  tx: AuthorizationTransaction,
  actor: HumanActor,
  rows: T[],
) {
  const projectRows = rows.filter(chat => chat.projectId);
  if (!projectRows.length) return rows;
  const prefetch = await prefetchConversationSources(
    tx,
    projectRows.map(chat => chat.id),
  );
  const chats = [];
  for (const chat of rows) {
    if (chat.projectId)
      try {
        await requireConversationMcpSources(tx, actor, chat.id, prefetch);
      } catch (error) {
        if (!(error instanceof AccessDenied)) throw error;
        continue;
      }
    chats.push(chat);
  }
  return chats;
}
export const knowledgeUnavailableReply =
  'This reply is unavailable because a knowledge source it cited changed or your access to it ended. Search knowledge again to make a new request.';
export const knowledgeUncheckedReply =
  "This reply can't be shown right now because your access to a knowledge source it used couldn't be checked. Reload this chat to try again.";
export const knowledgeRemovedReply =
  'This reply is unavailable because a Knowledge source it used was removed or replaced by you. Make a new request to use current Knowledge.';
async function detailsVisible(...input: Parameters<typeof canReadToolDetails>) {
  try {
    return await canReadToolDetails(...input);
  } catch (error) {
    if (error instanceof KnowledgeAuthorizationUnavailable) return false;
    throw error;
  }
}
const createdFileOutput = z.object({ result: z.object({ file: z.object({ id: uuidSchema }) }) });
const followUpsVersion = 27;
const pinsVersion = 43;
const hasPins = (tx: object) => Number((tx as { commonVersion?: number }).commonVersion ?? 0) >= pinsVersion;
const turnSequenceColumn = (tx: AuthorizationTransaction) => `COALESCE(t.accepted_sequence,
  (SELECT min(rt.accepted_sequence) FROM ${table(tx, 'tf_conversation_turns')} rt WHERE rt.conversation_id = m.conversation_id AND rt.response_message_id = m.id),
  (SELECT min(rt.accepted_sequence) FROM ${table(tx, 'tf_conversation_results')} r JOIN ${table(tx, 'tf_conversation_turns')} rt ON rt.id = r.turn_id WHERE r.message_id = m.id),
  (SELECT min(rt.accepted_sequence) FROM ${table(tx, 'tf_conversation_parts')} p
    JOIN ${table(tx, 'tf_conversation_requests')} q ON q.conversation_id = p.conversation_id
      AND (q.id = p.request_id OR q.id = (SELECT a.request_id FROM ${table(tx, 'tf_conversation_responses')} a WHERE a.id = p.response_id))
    JOIN ${table(tx, 'tf_conversation_turns')} rt ON rt.id = q.turn_id WHERE p.message_id = m.id),
  (SELECT min(rt.accepted_sequence) FROM ${table(tx, 'tf_conversation_parts')} p
    JOIN ${table(tx, 'tf_conversation_approval_requests')} q ON q.conversation_id = p.conversation_id AND q.id = p.approval_id
    JOIN ${table(tx, 'tf_conversation_turns')} rt ON rt.id = q.turn_id WHERE p.message_id = m.id),
  (SELECT min(rt.accepted_sequence) FROM ${table(tx, 'tf_conversation_parts')} p
    JOIN ${table(tx, 'tf_conversation_compactions')} c ON c.id = (to_jsonb(p)->>'compaction_id')::uuid
    JOIN ${table(tx, 'tf_conversation_turns')} rt ON rt.id = c.turn_id WHERE p.message_id = m.id AND p.kind = 'compaction'))`;
const lastMessagePreviewColumn = (tx: AuthorizationTransaction & { commonVersion: number }) =>
  `(SELECT LEFT(regexp_replace(p.text, E'[\\r\\n\\t]+', ' ', 'g'), 140)
    FROM ${table(tx, 'tf_conversation_messages')} m
    JOIN ${table(tx, 'tf_conversation_parts')} p ON p.conversation_id = m.conversation_id AND p.message_id = m.id
    WHERE m.conversation_id = c.id AND p.kind = 'text' AND p.text IS NOT NULL AND btrim(p.text) <> ''
    ORDER BY m.sequence DESC, p.ordinal ASC LIMIT 1) AS "lastMessagePreview",
    EXISTS (SELECT 1 FROM ${table(tx, 'tf_conversation_turns')} t
      JOIN ${table(tx, 'tf_conversation_messages')} m ON m.conversation_id=t.conversation_id AND m.id=t.source_message_id
      WHERE t.conversation_id=c.id AND m.membership_id=$2 AND t.status IN ('queued','processing')) AS working,
    (EXISTS (SELECT 1 FROM ${table(tx, 'tf_chat_authoring_drafts')} d
      WHERE d.conversation_id=c.id AND d.membership_id=$2 AND d.user_id=$1
        AND d.proposal->>'kind'<>'skill'
        AND NOT EXISTS (SELECT 1 FROM ${table(tx, 'tf_chat_authoring_drafts')} newer
          WHERE d.proposal->>'kind' IN ('workflow','workflow-activation')
            AND newer.conversation_id=d.conversation_id AND newer.created_at>d.created_at
            AND newer.membership_id=d.membership_id AND newer.user_id=d.user_id
            AND newer.proposal->>'kind'=d.proposal->>'kind'
            AND newer.proposal->>'targetId'=d.proposal->>'targetId')
        AND NOT EXISTS (SELECT 1 FROM ${table(tx, 'tf_chat_authoring_decisions')} r WHERE r.draft_id=d.id))
    OR EXISTS (SELECT 1 FROM ${table(tx, 'tf_table_proposals')} p
      WHERE p.conversation_id=c.id AND p.membership_id=$2 AND p.user_id=$1 AND p.expires_at>now()
        AND NOT EXISTS (SELECT 1 FROM ${table(tx, 'tf_table_proposal_decisions')} d WHERE d.proposal_id=p.id)
        AND NOT ${tablePolicyReceipt(name => table(tx, name), tx.commonVersion)}
        AND NOT ${tableProposalSupersededCondition(name => table(tx, name))})
    OR EXISTS (SELECT 1 FROM ${table(tx, 'tf_conversation_approval_requests')} q
      WHERE q.conversation_id=c.id AND q.membership_id=$2 AND q.expires_at>now()
        AND NOT EXISTS (SELECT 1 FROM ${table(tx, 'tf_conversation_approval_resolutions')} r WHERE r.request_id=q.id))) AS "needsReview"`;

const ratingsVersion = 199;
const hasRatings = (tx: { commonVersion: number }) => tx.commonVersion >= ratingsVersion;
const pinnedColumn = (tx: AuthorizationTransaction, membership: string) =>
  hasPins(tx)
    ? `EXISTS (SELECT 1 FROM ${table(tx, 'tf_conversation_pins')} pin WHERE pin.conversation_id = c.id AND pin.membership_id = ${membership}) AS pinned`
    : 'false AS pinned';
const memoryChangeTools = new Set([
  'memory.edit',
  'memory.forget',
  'knowledge.add',
  'knowledge.update',
  'knowledge.remove',
]);
function memoryChangeOutput(row: { tool: string; status: string; output?: unknown }) {
  if (row.status !== 'completed' || !memoryChangeTools.has(row.tool)) return {};
  const output = z
    .object({ result: z.object({ status: z.literal('applied'), change: memoryChangeSchema }) })
    .safeParse(row.output);
  return output.success && output.data.result.change.store === (row.tool.startsWith('memory.') ? 'memory' : 'knowledge')
    ? { memoryChange: output.data.result.change }
    : {};
}
function followUpOutput(row: { tool: string; status: string; output?: unknown }) {
  if (row.status !== 'completed' || (row.tool !== 'followups.schedule' && row.tool !== 'followups.notify')) return {};
  const output = z.object({ result: z.object({ followUp: z.object({ id: uuidSchema }) }) }).safeParse(row.output);
  return output.success ? { followUpId: output.data.result.followUp.id } : {};
}
function integrationCard(row: { tool: string; status: string; output?: unknown }) {
  if (row.status !== 'completed') return {};
  const output = z
    .object({
      result: z.union([
        z.object({ status: z.literal('connect-card'), app: z.string() }),
        z.object({ status: z.literal('review-required'), connection: z.object({ connectionId: z.string() }) }),
        z.object({
          status: z.literal('mcp-connect-card'),
          name: z.string(),
          endpoint: z.string(),
          authentication: z.string(),
        }),
        z.object({
          status: z.literal('mcp-connect-card'),
          name: z.string(),
          package: z.unknown(),
          settings: z.unknown(),
          egress: z.unknown(),
        }),
      ]),
    })
    .safeParse(row.output);
  if (!output.success) return {};
  const card = integrationCardSchema.safeParse(
    row.tool === 'integrations.connect' && 'app' in output.data.result
      ? { action: 'connect', app: output.data.result.app }
      : row.tool === 'integrations.disconnect' && 'connection' in output.data.result
        ? { action: 'disconnect', connectionId: output.data.result.connection.connectionId }
        : row.tool === 'integrations.mcp.connect' && 'package' in output.data.result
          ? {
              action: 'mcp-package',
              name: output.data.result.name,
              package: output.data.result.package,
              settings: output.data.result.settings,
              egress: output.data.result.egress,
            }
          : row.tool === 'integrations.mcp.connect' && 'endpoint' in output.data.result
            ? {
                action: 'mcp',
                name: output.data.result.name,
                endpoint: output.data.result.endpoint,
                authentication: output.data.result.authentication,
              }
            : null,
  );
  return card.success ? { integration: card.data } : {};
}
function skillImportOutput(row: { tool: string; status: string; output?: unknown }) {
  if (
    row.status !== 'completed' ||
    !['skills.draft', 'skills.import', 'skills.import.status', 'skills.import.select'].includes(row.tool)
  )
    return {};
  if (row.tool === 'skills.draft') {
    const saved = z
      .object({
        result: z.object({ status: z.literal('saved'), skillId: uuidSchema, skillName: z.string().min(1) }),
      })
      .safeParse(row.output);
    if (saved.success) return { savedSkill: { id: saved.data.result.skillId, name: saved.data.result.skillName } };
  }
  const output = z.object({ result: z.object({ importId: uuidSchema }) }).safeParse(row.output);
  return output.success ? { importId: output.data.result.importId } : {};
}
function createdFile(row: { tool: string; status: string; output?: unknown }) {
  if (row.tool === 'skills.execute' && row.status === 'completed') {
    const output = z
      .object({
        result: z.object({ status: z.literal('completed'), files: z.array(z.object({ id: uuidSchema })).max(64) }),
      })
      .safeParse(row.output);
    return output.success ? { fileIds: output.data.result.files.map(file => file.id) } : {};
  }
  if (row.tool === 'coding.run' && row.status === 'completed') {
    const output = z.object({ result: z.object({ diffFile: z.object({ id: uuidSchema }) }) }).safeParse(row.output);
    return output.success ? { fileId: output.data.result.diffFile.id } : {};
  }
  if ((row.tool === 'execution.run' || row.tool.startsWith('browser.')) && row.status === 'completed') {
    const output = z
      .object({ result: z.object({ files: z.array(z.object({ id: uuidSchema })).max(10) }) })
      .safeParse(row.output);
    return output.success && output.data.result.files.length
      ? { fileIds: output.data.result.files.map(file => file.id) }
      : {};
  }
  const output =
    row.tool === 'files.create' && row.status === 'completed' ? createdFileOutput.safeParse(row.output) : null;
  return output?.success ? { fileId: output.data.result.file.id } : {};
}
const contextLimitCodes = new Set([
  'context-limit',
  'compaction-failed',
  'compaction-paused',
  'model-context-overflow',
]);
const compactionParts = (
  tx: AuthorizationTransaction,
) => `WHEN 'compact' THEN jsonb_build_object('kind', p.kind, 'prompt', p.text, 'compactionId', to_jsonb(p)->>'compaction_id')
  WHEN 'compaction' THEN (SELECT jsonb_build_object('kind', p.kind, 'compactionId', c.id, 'trigger', c.trigger, 'state', c.state, 'beforeTokens', c.before_tokens, 'afterTokens', c.after_tokens,
    'windowTokens', c.window_tokens, 'errorCode', c.error_code, 'handoffStatus', h.status) FROM ${qualified(tx.schema, 'tf_conversation_compactions')} c
    LEFT JOIN ${qualified(tx.schema, 'tf_conversation_handoffs')} h ON h.compaction_id=c.id WHERE c.id=(to_jsonb(p)->>'compaction_id')::uuid)`;
const skillReference = `jsonb_build_object('kind', p.kind, 'skillId', to_jsonb(p)->>'skill_id', 'revision', to_jsonb(p)->>'skill_revision', 'name', to_jsonb(p)->>'skill_name')`;

export type ConversationAdmission = {
  pinTurn?: (tx: AuthorizationTransaction, workspaceId: string, familyId: string) => Promise<TurnImageModels | null>;
  retryTurn?: (
    tx: AuthorizationTransaction & { commonVersion: number },
    retry: { workspaceId: string; conversationId: string; turnId: string; actor: HumanActor },
  ) => Promise<void>;
  startCodeSession?: (
    tx: AuthorizationTransaction,
    input: {
      workspaceId: string;
      conversationId: string;
      turnId: string;
      actor: HumanActor;
      request: string;
      code: NonNullable<z.infer<typeof sendMessageSchema>['code']>;
    },
  ) => Promise<{ sessionId: string }>;
  learnFromRating?: (work: ReplyLessonWork) => void;
};

type HistoryPhase =
  | 'ownership_and_sources'
  | 'messages_query'
  | 'messages_process'
  | 'details_query'
  | 'details_process'
  | 'sources'
  | 'github_sources'
  | 'workflow_and_project_sources'
  | 'deferred_sources'
  | 'tool_metadata'
  | 'tool_receipts';

function historyTiming() {
  try {
    if (!activeTrace()?.sampled) return;
    const tracer = trace.getTracer('tulipfarm');
    let span: ReturnType<typeof tracer.startSpan> | undefined;
    let current: HistoryPhase | undefined;
    return (phase?: HistoryPhase, outcome: 'success' | 'error' | 'deferred' = 'success') => {
      try {
        if (current === 'deferred_sources') {
          const counts = remoteTargetCounts();
          if (counts) {
            span?.setAttribute('targets.checked', counts.checked);
            span?.setAttribute('targets.distinct', counts.distinct);
            span?.setAttribute('targets.reused', counts.reused);
          }
        }
        span?.setAttribute('outcome', outcome);
        if (outcome === 'error') span?.setStatus({ code: SpanStatusCode.ERROR });
      } catch {}
      try {
        span?.end();
      } catch {}
      span = undefined;
      current = phase;
      try {
        if (phase) span = tracer.startSpan(`conversation.history.${phase}`);
      } catch {}
    };
  } catch {}
}

export function createConversations(runtime: Runtime, skills?: ChatSkills, admission: ConversationAdmission = {}) {
  async function allowance(tx: AuthorizationTransaction) {
    try {
      await requireCredits(tx);
    } catch (error) {
      if (error instanceof CreditsExhausted) throw new ConversationConflict('credits-exhausted');
      throw error;
    }
  }
  async function human<T>(
    workspaceId: string,
    userId: string,
    operation: (tx: AuthorizationTransaction & { commonVersion: number }, actor: HumanActor) => Promise<T>,
    options: { cancelWithCaller?: boolean } = {},
  ) {
    return runtime.transaction(workspaceId, { ...commonCompatibility, ...options }, async tx => {
      const actor = await observeChatDetail('actor', async () => {
        return lockAndResolveHuman(tx, userId);
      });
      return operation(bindFileSources(tx), actor);
    });
  }
  async function reader<T>(
    workspaceId: string,
    userId: string,
    operation: (tx: AuthorizationTransaction & { commonVersion: number }, actor: HumanActor) => Promise<T>,
    phase?: ReturnType<typeof historyTiming>,
  ) {
    const attempt = () =>
      human(
        workspaceId,
        userId,
        (tx, actor) => {
          tx.readOnly = true;
          return operation(tx, actor);
        },
        { cancelWithCaller: true },
      );
    if (!phase) return deferRemoteSourceChecks(attempt);
    try {
      return await deferRemoteSourceChecks(async () => {
        phase();
        try {
          return await attempt();
        } catch (error) {
          if (error instanceof RemoteSourceChecksDeferred) phase('deferred_sources', 'deferred');
          else phase(undefined, 'error');
          throw error;
        }
      });
    } finally {
      phase();
    }
  }

  async function owned(
    tx: AuthorizationTransaction,
    actor: HumanActor,
    chatId: string,
    write = false,
    rule: ChatAccessRule = 'read',
  ) {
    const slackDefault = () =>
      tx.client.query(`SELECT 1 FROM ${table(tx, 'tf_slack_default_turns')} WHERE conversation_id=$1`, [chatId]);
    const conversation = () =>
      tx.client.query(
        `SELECT ${chatColumns}, project_id AS "projectId", next_message_sequence AS "nextSequence",
      (owner_user_id = $2 AND owner_membership_id = $3) AS owner,
      ${pinnedColumn(tx, '$3')},
      (SELECT ${latestModel} FROM ${table(tx, 'tf_conversation_turns')} t WHERE t.conversation_id = c.id AND t.responder NOT IN ('package-install-v1','schema-revert-v1')
        ORDER BY t.accepted_sequence DESC LIMIT 1) AS model
      FROM ${table(tx, 'tf_conversations')} c WHERE id = $1 AND kind = 'private' AND deleted_at IS NULL ${write ? 'FOR UPDATE' : ''}`,
        [chatId, actor.userId, actor.membershipId],
      );
    const [slack, found] = write
      ? [await slackDefault(), undefined]
      : await pipelinedAll(tx.client, [slackDefault, conversation]);
    if (slack.rowCount) throw new AccessDenied();
    const row = (found ?? (await conversation())).rows[0];
    if (!row) throw new AccessDenied();
    const chat = chatSchema
      .extend({ nextSequence: z.number().int(), titleManual: z.boolean(), owner: z.boolean() })
      .parse(row);
    await authorizeChat(tx, actor, chat, rule);
    return chat;
  }
  async function activeProject(tx: AuthorizationTransaction, actor: HumanActor, projectId: string) {
    if ((await requireProjectAccess(tx, actor, projectId)).archived) throw new ConversationConflict('project-archived');
  }
  async function activeAgent(
    tx: AuthorizationTransaction & { commonVersion: number },
    actor: HumanActor,
    agentId: string,
  ) {
    if (tx.commonVersion < 130) throw new StorageUnavailableError('incompatible_version');
    await requireAgentGrant(tx, actor, agentId, 'invoke');
    const found = await tx.client.query(
      `SELECT 1 FROM ${table(tx, 'tf_agents')} a
       WHERE a.id = $1 AND a.saved_revision IS NOT NULL AND a.deleted_at IS NULL AND a.archived_at IS NULL AND a.enabled
         AND EXISTS (SELECT 1 FROM ${table(tx, 'tf_agent_activations')} v WHERE v.agent_id = a.id AND v.revoked_at IS NULL)`,
      [agentId],
    );
    if (!found.rowCount) throw new ConversationConflict('agent-unavailable');
  }

  async function command<T>(
    tx: AuthorizationTransaction,
    actor: HumanActor,
    chatId: string,
    commandId: string,
    operation: string,
    input: unknown,
    resultSchema: z.ZodType<T>,
    execute: () => Promise<T>,
    creating = false,
    allowDeletedReplay = false,
  ): Promise<T> {
    await tx.client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 184735))', [
      `${tx.schema}:${actor.membershipId}:${commandId}`,
    ]);
    const digest = createHash('sha256').update(JSON.stringify(input)).digest('hex');
    const prior = z
      .object({ operation: z.string(), conversation_id: uuidSchema, input_digest: z.string(), outcome: z.unknown() })
      .optional()
      .parse(
        (
          await tx.client.query(
            `SELECT operation, conversation_id, input_digest, outcome FROM ${table(tx, 'tf_conversation_commands')} WHERE membership_id = $1 AND command_id = $2`,
            [actor.membershipId, commandId],
          )
        ).rows[0],
      );
    if (prior) {
      if (prior.operation !== operation || prior.conversation_id !== chatId || prior.input_digest !== digest)
        throw new ConversationConflict('command-conflict');
      if (creating || !allowDeletedReplay) await owned(tx, actor, chatId);
      else if (
        !(
          await tx.client.query(
            `SELECT 1 FROM ${table(tx, 'tf_conversations')} WHERE id = $1 AND owner_user_id = $2 AND owner_membership_id = $3`,
            [chatId, actor.userId, actor.membershipId],
          )
        ).rowCount
      )
        throw new AccessDenied();
      return resultSchema.parse(prior.outcome);
    }
    if (!creating) await owned(tx, actor, chatId, true);
    const outcome = await execute();
    await tx.client.query(
      `INSERT INTO ${table(tx, 'tf_conversation_commands')} (membership_id, command_id, operation, conversation_id, input_digest, outcome) VALUES ($1,$2,$3,$4,$5,$6)`,
      [actor.membershipId, commandId, operation, chatId, digest, outcome],
    );
    return outcome;
  }

  async function create(workspaceId: string, userId: string, value: unknown) {
    const input = createChatSchema.parse(value);
    return human(workspaceId, userId, (tx, actor) =>
      command(
        tx,
        actor,
        input.chatId,
        input.commandId,
        'create',
        input,
        identitySchema,
        async () => {
          if (input.projectId) await activeProject(tx, actor, input.projectId);
          if (input.agentId) await activeAgent(tx, actor, input.agentId);
          const inserted = input.projectId
            ? await tx.client.query(
                `INSERT INTO ${table(tx, 'tf_conversations')} (id, owner_user_id, owner_membership_id, project_id) VALUES ($1,$2,$3,$4) ON CONFLICT (id) DO NOTHING RETURNING id`,
                [input.chatId, actor.userId, actor.membershipId, input.projectId],
              )
            : input.agentId
              ? await tx.client.query(
                  `INSERT INTO ${table(tx, 'tf_conversations')} (id, owner_user_id, owner_membership_id, agent_id) VALUES ($1,$2,$3,$4) ON CONFLICT (id) DO NOTHING RETURNING id`,
                  [input.chatId, actor.userId, actor.membershipId, input.agentId],
                )
              : await tx.client.query(
                  `INSERT INTO ${table(tx, 'tf_conversations')} (id, owner_user_id, owner_membership_id) VALUES ($1,$2,$3) ON CONFLICT (id) DO NOTHING RETURNING id`,
                  [input.chatId, actor.userId, actor.membershipId],
                );
          if (!inserted.rowCount) {
            await owned(tx, actor, input.chatId);
            throw new ConversationConflict('identity-conflict');
          }
          await allowance(tx);
          await notifyConversationChange(tx, { workspaceId, conversationId: input.chatId });
          afterCommit(tx.client, () =>
            trackEvent(
              'conversation_started',
              { userId: actor.userId, workspaceId },
              { in_project: Boolean(input.projectId) },
            ),
          );
          return { id: input.chatId };
        },
        true,
      ),
    );
  }

  async function send(
    workspaceId: string,
    userId: string,
    chatIdInput: string,
    value: unknown,
    recorded?: () => void,
    arrivedAt?: number,
  ) {
    return human(workspaceId, userId, (tx, actor) =>
      observeChatDetail('send-write', () =>
        sendInTransaction(tx, actor, workspaceId, chatIdInput, value, recorded, arrivedAt),
      ),
    );
  }

  function startLesson(tx: AuthorizationTransaction, work: ReplyLessonWork) {
    afterCommit(tx.client, () => admission.learnFromRating?.(work));
  }

  async function sendInTransaction(
    tx: AuthorizationTransaction & { commonVersion: number },
    actor: HumanActor,
    workspaceId: string,
    chatIdInput: string,
    value: unknown,
    recorded?: () => void,
    arrivedAt?: number,
    action?: LayoutAction,
  ) {
    const chatId = uuidSchema.parse(chatIdInput);
    const input = sendMessageSchema.parse(value);
    if (input.mode === 'plan' && tx.commonVersion < 1) throw new StorageUnavailableError('incompatible_version');
    if (action && tx.commonVersion < layoutCompatibility.minimum)
      throw new StorageUnavailableError('incompatible_version');
    return command(
      tx,
      actor,
      chatId,
      input.commandId,
      'send',
      action ? { ...input, action } : input,
      sentSchema,
      async () => {
        await allowance(tx);
        const chat = await owned(tx, actor, chatId, true, 'turn');
        if (action) await admitLayoutAction(tx, chatId, action);
        const packageInstall =
          tx.commonVersion >= layoutCompatibility.minimum
            ? packageInstallRequest(input.parts, input.mode, chat.projectId)
            : null;
        const attachments = input.parts.flatMap(part => (part.kind === 'attachment' ? [part.attachmentId] : [])).sort();
        if (attachments.length) {
          for (const id of attachments) {
            const row = (
              await tx.client.query(
                `SELECT id FROM ${table(tx, 'tf_conversation_attachments')} WHERE id = $1 AND conversation_id = $2 AND membership_id = $3 AND state = 'ready' AND expires_at > clock_timestamp() FOR UPDATE`,
                [id, chatId, actor.membershipId],
              )
            ).rows[0];
            if (!row) throw new AttachmentError('attachment-conflict');
          }
        }
        const files = input.parts.flatMap(part => (part.kind === 'file' ? [part.fileId] : []));
        if (files.length) {
          await admitFileReferences(tx, actor, chat.projectId, files);
          for (const fileId of files) await recordFileUse(tx, actor, fileId);
        }
        const google = input.parts.flatMap(part => (part.kind === 'google-file' ? [part] : []));
        if (google.length) {
          await admitGoogleFileReferences(
            tx,
            actor,
            chat.projectId,
            google.map(part => part.expectedIntegration),
          );
        }
        const invocation = input.parts.find(part => part.kind === 'skill');
        let skill: InvokedSkill | null = null;
        if (invocation) {
          if (!skills) throw new StorageUnavailableError('incompatible_version');
          skill = chat.projectId ? null : await skills.resolve(tx, actor, invocation, true);
          if (!skill) throw new ConversationConflict('skill-unavailable');
        }
        const compact = input.parts.find(part => part.kind === 'compact');
        if (compact) {
          if (
            compact.compactionId &&
            !(
              await tx.client.query(
                `SELECT 1 FROM ${table(tx, 'tf_conversation_compactions')} WHERE conversation_id=$1 AND id=$2`,
                [chatId, compact.compactionId],
              )
            ).rowCount
          )
            throw new ConversationConflict('compaction-not-found');
        }
        const inserted = await tx.client.query(
          `INSERT INTO ${table(tx, 'tf_conversation_messages')} (id, conversation_id, sequence, author_kind, membership_id) VALUES ($1,$2,$3,'human',$4) ON CONFLICT (id) DO NOTHING RETURNING id`,
          [input.messageId, chatId, chat.nextSequence, actor.membershipId],
        );
        if (!inserted.rowCount) throw new ConversationConflict('identity-conflict');
        for (const [ordinal, part] of input.parts.entries()) {
          if (part.kind === 'text') {
            await tx.client.query(
              `INSERT INTO ${table(tx, 'tf_conversation_parts')} (conversation_id, message_id, ordinal, kind, text, rich_content) VALUES ($1,$2,$3,'text',$4,$5)`,
              [chatId, input.messageId, ordinal, part.text, part.content ? JSON.stringify(part.content) : null],
            );
          } else if (part.kind === 'file')
            await tx.client.query(
              `INSERT INTO ${table(tx, 'tf_conversation_parts')} (conversation_id, message_id, ordinal, kind, file_id) VALUES ($1,$2,$3,'file',$4)`,
              [chatId, input.messageId, ordinal, part.fileId],
            );
          else if (part.kind === 'compact')
            await tx.client.query(
              `INSERT INTO ${table(tx, 'tf_conversation_parts')} (conversation_id, message_id, ordinal, kind, text, compaction_id) VALUES ($1,$2,$3,'compact',$4,$5)`,
              [chatId, input.messageId, ordinal, part.prompt ?? null, part.compactionId ?? null],
            );
          else if (part.kind === 'google-file')
            await tx.client.query(
              `INSERT INTO ${table(tx, 'tf_conversation_parts')} (conversation_id, message_id, ordinal, kind, google_file) VALUES ($1,$2,$3,'google-file',$4)`,
              [
                chatId,
                input.messageId,
                ordinal,
                JSON.stringify({
                  fileId: part.fileId,
                  ...part.expectedIntegration,
                  name: part.name,
                  mimeType: part.mimeType,
                }),
              ],
            );
          else if (part.kind === 'attachment') {
            await tx.client.query(
              `INSERT INTO ${table(tx, 'tf_conversation_parts')} (conversation_id, message_id, ordinal, kind, attachment_id) VALUES ($1,$2,$3,'attachment',$4)`,
              [chatId, input.messageId, ordinal, part.attachmentId],
            );
            await tx.client.query(
              `UPDATE ${table(tx, 'tf_conversation_attachments')} SET state = 'bound', message_id = $2 WHERE id = $1`,
              [part.attachmentId, input.messageId],
            );
          } else if (skill) await insertSkillPart(tx, chatId, input.messageId, ordinal, 'skill', skill);
        }
        if (action)
          await tx.client.query(
            `INSERT INTO ${table(tx, 'tf_conversation_parts')} (conversation_id, message_id, ordinal, kind, layout_action) VALUES ($1,$2,$3,'layout-action',$4)`,
            [chatId, input.messageId, input.parts.length, JSON.stringify(action)],
          );
        if (admission.learnFromRating && input.parts.some(part => part.kind === 'text'))
          for (const lesson of await noteFollowUp(tx, actor, chatId, input.messageId))
            startLesson(tx, { workspaceId, conversationId: chatId, membershipId: actor.membershipId, ...lesson });
        const codeStart = input.mode === 'code' && input.code && admission.startCodeSession ? input.code : null;
        const responder = packageInstall
          ? 'package-install-v1'
          : codeStart
            ? 'code-session-v1'
            : (input.model ?? chatModel(chat.model));
        const turnId = randomUUID();
        const requested = arrivedAt !== undefined && tx.commonVersion >= 3;
        const picked = input.planConnectionId && tx.commonVersion >= turnPlanConnectionVersion;
        const columns = [
          'id',
          'conversation_id',
          'source_message_id',
          'accepted_sequence',
          'responder',
          ...(input.mode === 'plan' ? ['planning_mode'] : []),
          ...(requested ? ['timing_requested_at'] : []),
          ...(picked ? ['plan_connection_id'] : []),
        ];
        const values: unknown[] = [turnId, chatId, input.messageId, chat.nextSequence, responder];
        const expressions = values.map((_, index) => `$${index + 1}`);
        if (input.mode === 'plan') expressions.push('true');
        if (requested) {
          values.push(Math.max(0, performance.now() - arrivedAt));
          expressions.push(`clock_timestamp() - make_interval(secs => $${values.length}::double precision / 1000)`);
        }
        if (picked) {
          values.push(input.planConnectionId);
          expressions.push(`$${values.length}`);
        }
        await tx.client.query(
          `INSERT INTO ${table(tx, 'tf_conversation_turns')} (${columns.join(', ')}) VALUES (${expressions.join(',')})`,
          values,
        );
        if (!chat.projectId && input.mode) {
          const requiredVersion = input.mode === 'app' || input.mode === 'diagnose' ? 141 : 115;
          if (tx.commonVersion >= requiredVersion) {
            await tx.client.query(
              `INSERT INTO ${table(tx, 'tf_conversation_turn_modes')} (conversation_id, membership_id, mode, updated_at)
               VALUES ($1, $2, $3, clock_timestamp())
               ON CONFLICT (conversation_id, membership_id) DO UPDATE
               SET mode = EXCLUDED.mode, updated_at = clock_timestamp()`,
              [chatId, actor.membershipId, input.mode],
            );
          }
        }
        if (!packageInstall && !codeStart && admission.pinTurn && tx.commonVersion >= turnImageModelsVersion) {
          const pinned = await admission.pinTurn(
            tx,
            workspaceId,
            responder === 'reverse-text-v1' ? loadModelCatalog().defaultModel.id : responder,
          );
          if (pinned)
            await tx.client.query(`UPDATE ${table(tx, 'tf_conversation_turns')} SET image_models=$2 WHERE id=$1`, [
              turnId,
              JSON.stringify(pinned),
            ]);
        }
        let startedSessionId: string | undefined;
        if (packageInstall) {
          const responseId = randomUUID();
          const layout = packageInstallationLayout(packageInstall, responseId);
          await tx.client.query(
            `INSERT INTO ${table(tx, 'tf_conversation_messages')} (id, conversation_id, sequence, author_kind) VALUES ($1,$2,$3,'assistant')`,
            [responseId, chatId, chat.nextSequence + 1],
          );
          await tx.client.query(
            `INSERT INTO ${table(tx, 'tf_conversation_parts')} (conversation_id, message_id, ordinal, kind, text, layout) VALUES ($1,$2,0,'layout',$3,$4)`,
            [chatId, responseId, layoutText(layout), JSON.stringify(layout)],
          );
          await tx.client.query(
            `INSERT INTO ${table(tx, 'tf_conversation_results')} (conversation_id, turn_id, message_id, sources) VALUES ($1,$2,$3,$4)`,
            [chatId, turnId, responseId, JSON.stringify([{ kind: 'private-conversation', conversationId: chatId }])],
          );
          await tx.client.query(
            `UPDATE ${table(tx, 'tf_conversation_turns')} SET status='completed',response_message_id=$2 WHERE id=$1`,
            [turnId, responseId],
          );
        } else if (codeStart && admission.startCodeSession) {
          const requestText = input.parts
            .flatMap(part => (part.kind === 'text' ? [part.text] : []))
            .join('\n')
            .trim();
          const started = await admission.startCodeSession(tx, {
            workspaceId,
            conversationId: chatId,
            turnId,
            actor,
            request: requestText || 'Code session',
            code: codeStart,
          });
          startedSessionId = started.sessionId;
          const responseId = randomUUID();
          await tx.client.query(
            `INSERT INTO ${table(tx, 'tf_conversation_messages')} (id, conversation_id, sequence, author_kind) VALUES ($1,$2,$3,'assistant')`,
            [responseId, chatId, chat.nextSequence + 1],
          );
          await tx.client.query(
            `INSERT INTO ${table(tx, 'tf_conversation_parts')} (conversation_id, message_id, ordinal, kind, code_session_id) VALUES ($1,$2,0,'code-session',$3)`,
            [chatId, responseId, started.sessionId],
          );
          await tx.client.query(
            `INSERT INTO ${table(tx, 'tf_conversation_results')} (conversation_id, turn_id, message_id, sources) VALUES ($1,$2,$3,$4)`,
            [chatId, turnId, responseId, JSON.stringify([{ kind: 'private-conversation', conversationId: chatId }])],
          );
          await tx.client.query(
            `UPDATE ${table(tx, 'tf_conversation_turns')} SET status='completed',response_message_id=$2,code_session_id=$3 WHERE id=$1`,
            [turnId, responseId, started.sessionId],
          );
        } else {
          await tx.client.query(
            `INSERT INTO ${table(tx, 'tf_conversation_outbox')} (turn_id, conversation_id, generation) VALUES ($1,$2,0)`,
            [turnId, chatId],
          );
          await releaseFailedReply(tx, chatId);
        }
        if (!packageInstall && !codeStart && tx.commonVersion >= 1) {
          await tx.client.query(
            `WITH interrupted AS (
          UPDATE ${table(tx, 'tf_conversation_turns')} SET status='queued',generation=generation+1,error_code=NULL,retry_at=NULL
          WHERE conversation_id=$1 AND status='waiting' AND error_code='plan-worker-waiting'
          RETURNING id,conversation_id,generation)
          INSERT INTO ${table(tx, 'tf_conversation_outbox')} (turn_id,conversation_id,generation)
          SELECT id,conversation_id,generation FROM interrupted`,
            [chatId],
          );
        }
        const title =
          chat.nextSequence === 1 && !chat.titleManual
            ? packageInstall
              ? `Install ${packageInstall.name.replaceAll('-', ' ')}`
              : initialTitle(input.parts, skill?.name)
            : null;
        await tx.client.query(
          `UPDATE ${table(tx, 'tf_conversations')} SET next_message_sequence = next_message_sequence + $3, activity_at = clock_timestamp(), title = COALESCE($2, title), title_revision = title_revision + CASE WHEN $2::text IS NULL THEN 0 ELSE 1 END WHERE id = $1`,
          [chatId, title, packageInstall || codeStart ? 2 : 1],
        );
        await recordConversationActivity(tx, chatId);
        if (tx.commonVersion >= budCompatibility.minimum) {
          await tx.client.query(
            `UPDATE ${table(tx, 'tf_bud_nudges')} SET status='answered'
          WHERE membership_id=$1 AND status='opened' AND fingerprint=(SELECT active_nudge FROM ${table(tx, 'tf_bud_state')} WHERE membership_id=$1 AND conversation_id=$2)`,
            [actor.membershipId, chatId],
          );
          await tx.client.query(
            `UPDATE ${table(tx, 'tf_bud_state')} SET active_nudge=NULL WHERE membership_id=$1 AND conversation_id=$2`,
            [actor.membershipId, chatId],
          );
        }
        await notifyConversationChange(tx, { workspaceId, conversationId: chatId, turnId });
        recorded?.();
        const prompt = extractPromptText(input.parts);
        afterCommit(tx.client, () => {
          trackEvent('message_sent', { userId: actor.userId, workspaceId });
          if (prompt) {
            void emitHook('chat.message-sent', {
              workspaceId,
              conversationId: chatId,
              userId: actor.userId,
              sequence: chat.nextSequence,
              prompt,
            });
          }
        });
        return {
          messageId: input.messageId,
          turnId,
          sequence: chat.nextSequence,
          ...(input.timeZone ? { timeZone: input.timeZone } : {}),
          ...(startedSessionId ? { sessionId: startedSessionId } : {}),
        };
      },
    );
  }

  async function admitLayoutAction(tx: AuthorizationTransaction, chatId: string, action: LayoutAction) {
    const row = (
      await tx.client.query(
        `SELECT p.layout FROM ${table(tx, 'tf_conversation_parts')} p
        JOIN ${table(tx, 'tf_conversation_messages')} m ON m.id = p.message_id AND m.conversation_id = p.conversation_id
        WHERE p.conversation_id = $1 AND p.message_id = $2 AND p.kind = 'layout' AND m.author_kind = 'assistant' LIMIT 1`,
        [chatId, action.messageId],
      )
    ).rows[0] as { layout: unknown } | undefined;
    const checked = row ? checkLayout(row.layout, action.messageId) : undefined;
    if (!checked?.ok || !layoutComponentMap(checked.layout).has(action.sourceComponentId))
      throw new ConversationConflict('layout-action-unavailable');
    const sent = await tx.client.query(
      `SELECT 1 FROM ${table(tx, 'tf_conversation_parts')} WHERE conversation_id = $1 AND kind = 'layout-action' AND layout_action->>'messageId' = $2 LIMIT 1`,
      [chatId, action.messageId],
    );
    if (sent.rowCount) throw new ConversationConflict('layout-action-sent');
  }

  async function readLayout(workspaceId: string, userId: string, chatIdInput: string, messageIdInput: string) {
    const chatId = uuidSchema.parse(chatIdInput);
    const messageId = uuidSchema.parse(messageIdInput);
    return human(workspaceId, userId, async (tx, actor) => {
      await owned(tx, actor, chatId);
      const row = (
        await tx.client.query(
          `SELECT p.layout FROM ${table(tx, 'tf_conversation_parts')} p
          JOIN ${table(tx, 'tf_conversation_messages')} m ON m.id = p.message_id AND m.conversation_id = p.conversation_id
          WHERE p.conversation_id = $1 AND p.message_id = $2 AND p.kind = 'layout' AND m.author_kind = 'assistant' LIMIT 1`,
          [chatId, messageId],
        )
      ).rows[0] as { layout: unknown } | undefined;
      const checked = row ? checkLayout(row.layout, messageId) : undefined;
      return checked?.ok ? checked.layout : null;
    });
  }

  async function sendLayoutAction(
    workspaceId: string,
    userId: string,
    chatIdInput: string,
    replyMessageIdInput: string,
    value: unknown,
    arrivedAt?: number,
  ) {
    const replyMessageId = uuidSchema.parse(replyMessageIdInput);
    const request = layoutActionRequestSchema.parse(value);
    if (request.surfaceId !== replyMessageId) throw new ConversationConflict('layout-action-unavailable');
    return human(workspaceId, userId, (tx, actor) =>
      sendInTransaction(
        tx,
        actor,
        workspaceId,
        chatIdInput,
        {
          commandId: request.commandId,
          messageId: request.sentMessageId,
          parts: [{ kind: 'text', text: request.userMessage }],
        },
        undefined,
        arrivedAt,
        {
          messageId: replyMessageId,
          name: request.name,
          sourceComponentId: request.sourceComponentId,
          context: request.context,
          ...(request.labels && Object.keys(request.labels).length ? { labels: request.labels } : {}),
        },
      ),
    );
  }

  async function read(workspaceId: string, userId: string, chatId: string) {
    chatId = uuidSchema.parse(chatId);
    return reader(workspaceId, userId, async (tx, actor) => {
      return chatSchema.parse(await owned(tx, actor, chatId));
    });
  }

  async function compaction(workspaceId: string, userId: string, chatIdInput: string, compactionIdInput: string) {
    const chatId = uuidSchema.parse(chatIdInput);
    const compactionId = uuidSchema.parse(compactionIdInput);
    return reader(workspaceId, userId, async (tx, actor) => {
      await pipelinedAll(tx.client, [
        () => owned(tx, actor, chatId),
        () => requireConversationMcpSources(tx, actor, chatId),
      ]);
      const detail = await readCompaction(tx, actor, chatId, compactionId);
      if (!detail) throw new AccessDenied();
      return detail;
    });
  }

  async function maintenance(workspaceId: string, userId: string, chatId: string) {
    return human(workspaceId, userId, async (tx, actor) => {
      await owned(tx, actor, uuidSchema.parse(chatId));
      if (tx.commonVersion < 1) return { maintenance: null };
      return readMaintenance(tx, chatId);
    });
  }

  async function resume(workspaceId: string, userId: string, chatId: string, value: unknown) {
    const input = z.strictObject({ commandId: uuidSchema }).parse(value);
    return human(workspaceId, userId, async (tx, actor) => {
      await owned(tx, actor, uuidSchema.parse(chatId), true, 'turn');
      if (tx.commonVersion < 1) throw new StorageUnavailableError('incompatible_version');
      await resumeMaintenance(tx, actor, chatId, input.commandId);
      await notifyConversationChange(tx, { workspaceId, conversationId: chatId });
      return readMaintenance(tx, chatId);
    });
  }

  async function history(workspaceId: string, userId: string, chatIdInput: string, value: unknown = {}) {
    const chatId = uuidSchema.parse(chatIdInput);
    const input = historyQuerySchema.parse(value);
    const phase = historyTiming();
    const run = () =>
      reader(workspaceId, userId, (tx, actor) => withCheckedSources(tx, () => readHistory(tx, actor)), phase);
    return phase ? countRemoteTargets(run) : run();

    async function readHistory(tx: AuthorizationTransaction & { commonVersion: number }, actor: HumanActor) {
      phase?.('ownership_and_sources');
      const [chat] = await pipelinedAll(tx.client, [() => owned(tx, actor, chatId), () => warmConversationSources(tx)]);
      phase?.('messages_query');
      const [messageRows, gitHubProposal] = await pipelinedAll(tx.client, [
        () =>
          tx.client.query(
            `SELECT m.id, m.sequence, m.author_kind AS author, m.created_at AS "createdAt",
        (SELECT jsonb_agg(CASE p.kind WHEN 'text' THEN jsonb_strip_nulls(jsonb_build_object('kind', p.kind, 'text', p.text, 'content', p.rich_content)) WHEN 'attachment' THEN jsonb_build_object('kind', p.kind, 'attachmentId', to_jsonb(p)->>'attachment_id') WHEN 'file' THEN jsonb_build_object('kind', p.kind, 'fileId', to_jsonb(p)->>'file_id') WHEN 'google-file' THEN jsonb_build_object('kind', p.kind, 'fileId', to_jsonb(p)->'google_file'->>'fileId', 'name', to_jsonb(p)->'google_file'->>'name', 'mimeType', to_jsonb(p)->'google_file'->>'mimeType') WHEN 'request' THEN jsonb_build_object('kind', p.kind, 'requestId', to_jsonb(p)->>'request_id') WHEN 'response' THEN jsonb_build_object('kind', p.kind, 'responseId', to_jsonb(p)->>'response_id') WHEN 'layout' THEN jsonb_build_object('kind', p.kind, 'text', p.text, 'layout', to_jsonb(p)->'layout') WHEN 'layout-action' THEN jsonb_build_object('kind', p.kind, 'action', to_jsonb(p)->'layout_action') WHEN 'code-session' THEN jsonb_build_object('kind', p.kind, 'sessionId', to_jsonb(p)->>'code_session_id') WHEN 'skill' THEN ${skillReference} WHEN 'skill-use' THEN ${skillReference} ${compactionParts(tx)} ELSE jsonb_build_object('kind', p.kind, 'approvalId', to_jsonb(p)->>'approval_id') END ORDER BY p.ordinal) FROM ${table(tx, 'tf_conversation_parts')} p WHERE p.message_id = m.id) AS parts,
        CASE WHEN t.id IS NULL THEN NULL ELSE jsonb_strip_nulls(jsonb_build_object('id', t.id, 'status', t.status, 'generation', t.generation, 'epoch', t.attempt_epoch, 'errorCode', t.error_code, 'mode', CASE WHEN (to_jsonb(t)->>'planning_mode')::boolean THEN 'plan' END, 'stats', ${turnStats}${tx.commonVersion >= turnPlanConnectionVersion ? `, 'planSwitch', ${planSwitch(tx)}` : ''})) END AS turn
        ${tx.commonVersion >= followUpsVersion ? `,(SELECT jsonb_build_object('id', f.id, 'instruction', f.instruction, 'requestedAt', to_char(f.created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')) FROM ${table(tx, 'tf_follow_ups')} f WHERE f.fired_message_id = m.id) AS "followUp"` : ''}
        ,(SELECT st.id FROM ${table(tx, 'tf_conversation_results')} r JOIN ${table(tx, 'tf_conversation_turns')} st ON st.id = r.turn_id WHERE r.message_id = m.id AND st.status = 'cancelled' AND m.author_kind = 'assistant') AS "stoppedTurnId"
        ,${turnSequenceColumn(tx)} AS "turnSequence"
        FROM ${table(tx, 'tf_conversation_messages')} m LEFT JOIN ${table(tx, 'tf_conversation_turns')} t ON t.source_message_id = m.id
        WHERE m.conversation_id = $1 AND ($2::integer IS NULL OR m.sequence < $2) ORDER BY m.sequence DESC LIMIT 51`,
            [
              chatId,
              input.before ?? null,
              ...(tx.commonVersion >= turnPlanConnectionVersion ? [actor.membershipId] : []),
            ],
          ),
        () =>
          tx.client.query(
            `SELECT 1 FROM ${table(tx, 'tf_conversation_tool_calls')} c JOIN ${table(tx, 'tf_conversation_turns')} t ON t.id = c.turn_id WHERE t.conversation_id = $1 AND c.tool = 'github.personal.propose' LIMIT 1`,
            [chatId],
          ),
      ]);
      phase?.('messages_process');
      const rows = z
        .array(
          messageSchema.extend({
            createdAt: z.date(),
            stoppedTurnId: uuidSchema.nullable(),
            turnSequence: z.number().int().positive().nullable(),
          }),
        )
        .parse(messageRows.rows);
      const messages = transcriptOrder(rows.slice(0, 50)).map(({ stoppedTurnId, turnSequence, ...row }) => ({
        ...row,
        parts:
          row.author === 'assistant'
            ? row.parts.map(part =>
                part.kind === 'text' ? { ...part, text: withoutTrailingControlMarker(part.text) } : part,
              )
            : row.parts,
        createdAt: row.createdAt.toISOString(),
        ...(stoppedTurnId ? { stoppedTurnId } : {}),
        ...(turnSequence ? { turnSequence } : {}),
      }));
      const googleRead = `EXISTS (
        SELECT 1 FROM ${table(tx, 'tf_conversation_tool_calls')} gc JOIN ${table(tx, 'tf_conversation_turns')} gt ON gt.id=gc.turn_id
        WHERE gt.conversation_id=$2 AND gc.tool='google.read' AND gt.accepted_sequence<=(SELECT accepted_sequence FROM ${table(tx, 'tf_conversation_turns')} WHERE id=c.turn_id)
       )`;
      const googleSafeActivity = `, CASE WHEN ${googleRead} THEN NULL ELSE c.activity END AS activity, c.activity AS stored_activity${
        tx.commonVersion >= 23 ? `, CASE WHEN ${googleRead} THEN NULL ELSE c.narration END AS narration` : ''
      }`;
      const messageIds = messages.map(message => message.id);
      const turnIds = messages.flatMap(message => (message.turn ? [message.turn.id] : []));
      phase?.('details_query');
      const [calendar, origins, resultRows, toolRows] = await pipelinedAll(tx.client, [
        () => calendarResultsForHistory(tx, actor, chatId, messageIds),
        () => generatedMessageSources(tx, chatId, messageIds),
        () =>
          tx.client.query(
            `SELECT message_id, sources FROM ${table(tx, 'tf_conversation_results')} WHERE message_id=ANY($1::uuid[])`,
            [messageIds],
          ),
        async () =>
          turnIds.length
            ? (
                await tx.client.query(
                  `SELECT c.turn_id, c.id, c.tool, c.status${googleSafeActivity}, s.call, s.output, s.sources, g.id AS google_proposal_id, d.id AS row_draft_id FROM ${table(tx, 'tf_conversation_tool_calls')} c LEFT JOIN ${table(tx, 'tf_conversation_execution_steps')} s ON s.call_id=c.id AND s.turn_id=c.turn_id
        LEFT JOIN ${table(tx, 'tf_google_proposals')} g ON c.tool='google.propose' AND c.status='completed' AND g.command_id=c.id AND g.membership_id=$3 AND g.user_id=$4
        LEFT JOIN ${table(tx, 'tf_chat_authoring_drafts')} d ON c.tool IN ('rows.create','rows.create.batch','rows.update','rows.update.batch','rows.delete','tasks.create','tasks.update','tasks.assign') AND c.status='completed' AND d.id=c.id AND d.proposal->>'kind'='row' AND d.membership_id=$3 AND d.user_id=$4
          AND NOT EXISTS (SELECT 1 FROM ${table(tx, 'tf_chat_authoring_decisions')} dc WHERE dc.draft_id=d.id AND dc.outcome->>'kind'='unavailable')
        WHERE c.turn_id = ANY($1::uuid[]) AND c.conversation_id=$2 ORDER BY c.created_at, c.sequence, c.id`,
                  [turnIds, chatId, actor.membershipId, actor.userId],
                )
              ).rows
            : [],
      ]);
      phase?.('details_process');
      for (const message of messages) message.calendarResults = calendar.get(message.id) ?? [];
      const results = new Map<string, unknown>(
        resultRows.rows.map(row => {
          const retained = sourceDependenciesSchema.safeParse(row.sources);
          const generated = origins.get(row.message_id);
          return [
            row.message_id,
            generated && retained.success ? mergeSources([...retained.data, ...generated]) : row.sources,
          ];
        }),
      );
      phase?.('sources');
      const hidden = new Set<string>();
      for (const message of messages) {
        const generated = origins.get(message.id);
        if (!generated && !message.followUp) continue;
        if (await detailsVisible(tx, actor, generated, null, chat.projectId ? chatId : undefined)) continue;
        if (message.followUp) {
          message.followUp = { ...message.followUp, instruction: 'Follow-up unavailable' };
          message.parts = [
            { kind: 'text', text: 'This follow-up is unavailable because a source it used is no longer available.' },
          ];
        } else message.parts = [{ kind: 'text', text: hiddenReply }];
      }
      async function conceal(
        text: string | ((error: AccessDenied) => string),
        hide: boolean,
        check: (sources: unknown) => Promise<void>,
      ) {
        for (const message of messages) {
          if (!results.has(message.id)) continue;
          try {
            await check(results.get(message.id));
          } catch (error) {
            const unchecked = error instanceof KnowledgeAuthorizationUnavailable;
            if (error instanceof SourceAuthorizationUnavailable && !unchecked) throw error;
            if (!(error instanceof AccessDenied)) throw error;
            if (hide) hidden.add(message.id);
            const reason = typeof text === 'function' ? text(error) : text;
            message.parts = [{ kind: 'text', text: unchecked && !chat.projectId ? knowledgeUncheckedReply : reason }];
          }
        }
      }
      await conceal(
        'This reply is unavailable because its Google account or access changed. Reconnect Google and make a new request.',
        false,
        async sources => {
          await requireGoogleSources(tx, actor, sources);
          await requireGoogleFileSources(tx, actor, sources);
        },
      );
      await conceal(
        error => (error instanceof KnowledgeSourceRemoved ? knowledgeRemovedReply : knowledgeUnavailableReply),
        false,
        sources => requireKnowledgeSources(tx, actor, sources),
      );
      phase?.('github_sources');
      await conceal(
        error =>
          'code' in error && error.code === 'source-changed'
            ? 'This reply is unavailable because a GitHub source it used changed. Make a new request to use current GitHub data.'
            : 'This reply is unavailable because its selected GitHub account or access changed. Select an active account to start fresh context.',
        false,
        sources => requireGitHubSources(tx, actor, sources),
      );
      phase?.('workflow_and_project_sources');
      await conceal(hiddenReply, true, sources => requireWorkflowSources(tx, actor, sources));
      if (!(await sourcesReadable(tx, actor, chatId)))
        await conceal(sourceUnavailableReply, true, sources =>
          requireMcpSources(tx, actor, chatId, withoutConversation(sources, chatId), undefined, true),
        );
      if (chat.projectId) await conceal(hiddenReply, true, sources => requireResultSources(tx, actor, chatId, sources));
      phase?.('tool_metadata');
      const hasGitHubProposals = !!gitHubProposal.rowCount;
      const toolsByTurn = new Map<string, typeof toolRows>();
      for (const row of toolRows) {
        const turn = toolsByTurn.get(row.turn_id);
        if (turn) turn.push(row);
        else toolsByTurn.set(row.turn_id, [row]);
      }
      const viewer = {
        actor,
        admin:
          toolRows.some(row => row.status === 'blocked' && row.tool === 'tables.propose') &&
          (await currentMember(tx, actor)).role === 'admin',
      };
      const apiCallIds = toolRows.filter(row => row.tool === 'api.request').map(row => row.id);
      const digestedApiCalls = new Set(
        !hidden.size && tx.commonVersion >= 34 && apiCallIds.length
          ? (
              await tx.client.query(
                `SELECT id FROM ${qualified(tx.schema, 'tf_api_calls')} WHERE id=ANY($1::uuid[]) AND digest IS NOT NULL`,
                [apiCallIds],
              )
            ).rows.map(row => row.id)
          : [],
      );
      const codingRunIds = toolRows.filter(row => row.tool === 'coding.run').map(row => row.id);
      const recordedCodingRuns = new Set(
        !hidden.size && tx.commonVersion >= 67 && codingRunIds.length
          ? (
              await tx.client.query(
                `SELECT id FROM ${qualified(tx.schema, 'tf_coding_runs')} WHERE id=ANY($1::uuid[])`,
                [codingRunIds],
              )
            ).rows.map(row => row.id)
          : [],
      );
      phase?.('tool_receipts');
      const saved = savedToolRecords(tx, actor, toolRows);
      for (const message of messages)
        if (message.turn) {
          const rows = toolsByTurn.get(message.turn.id) ?? [];
          message.tools = [];
          const shownDrafts = new Set(rows.flatMap(row => (row.row_draft_id ? [row.row_draft_id] : [])));
          for (const row of rows) {
            const retained = sourceDependenciesSchema.safeParse(row.sources);
            const generated = origins.get(message.id);
            if (generated && retained.success) row.sources = mergeSources([...retained.data, ...generated]);
            if (!(await detailsVisible(tx, actor, row.sources, row.output, chat.projectId ? chatId : undefined))) {
              const privateQuestion = storedPrivateQuestion(row);
              message.tools.push(
                toolReceiptSchema.parse({
                  id: row.id,
                  tool: row.tool,
                  status: row.status,
                  presentation: { label: 'Used a tool', brand: null },
                  ...(privateQuestion
                    ? { activityStatus: privateQuestion.status, activityDetail: privateQuestion.detail }
                    : {}),
                  ...(row.google_proposal_id ? { googleProposalId: row.google_proposal_id } : {}),
                  ...(row.row_draft_id ? { rowDraftId: row.row_draft_id } : {}),
                }),
              );
              continue;
            }
            const waiting = hidden.size ? undefined : waitingRowDraft(row.tool, row.output);
            const pointTo = waiting && !shownDrafts.has(waiting.id) ? waiting : undefined;
            if (waiting) shownDrafts.add(waiting.id);
            let rowView = hidden.size ? undefined : rowViewForReceipt(row);
            if (rowView) {
              try {
                const outputSources = z.object({ sources: sourceDependenciesSchema }).parse(row.output).sources;
                await requireResultSources(tx, actor, chatId, [
                  ...(row.sources ?? []),
                  ...outputSources,
                  { kind: 'table-rows', tableId: rowView.tableId, revision: rowView.revision },
                ]);
              } catch (error) {
                if (!(error instanceof AccessDenied)) throw error;
                rowView = undefined;
              }
            }
            let rowChange = hidden.size ? undefined : rowChangeForReceipt(row);
            if (rowChange) {
              try {
                await requireResultSources(tx, actor, chatId, [
                  ...(row.sources ?? []),
                  { kind: 'table-rows', tableId: rowChange.tableId, revision: rowChange.revision },
                ]);
              } catch (error) {
                if (!(error instanceof AccessDenied)) throw error;
                rowChange = undefined;
              }
            }
            const workflows = hidden.size ? undefined : await workflowReferences(tx, actor, row);
            const apps = hidden.size ? undefined : await appReferences(saved, row);
            const subagents =
              !hidden.size && row.tool === 'agents.delegate'
                ? subagentResultSchema.safeParse(row.output?.result).data
                : undefined;
            message.tools.push(
              toolReceiptSchema.parse({
                ...row,
                rowView,
                rowChange,
                workflows,
                apps,
                subagents,
                ...(await storedToolActivity(tx, hidden.size ? { ...row, call: undefined } : row, viewer, saved).then(
                  async ({ status, detail, proposal, workflows }) => {
                    const blockingWorkflows = hidden.size ? [] : await readableWorkflows(tx, actor, workflows);
                    return {
                      activityStatus: status,
                      ...(detail ? { activityDetail: detail } : {}),
                      ...(proposal ? { tableProposal: true } : {}),
                      ...(blockingWorkflows.length ? { blockingWorkflows } : {}),
                    };
                  },
                )),
                ...readToolNarration(hidden.size ? null : row.narration),
                presentation: hidden.size
                  ? toolPresentation(row.tool)
                  : await storedToolPresentation(tx, actor, row.tool, row.call, row.stored_activity, row.id, saved),
                activity:
                  hidden.size || row.tool.startsWith('web.') || row.tool === 'api.request'
                    ? null
                    : (googleToolActivity(row.tool, row.call, row.stored_activity) ?? row.activity),
                web: await publicWebReceiptForHistory(tx, actor, {
                  ...(chat.projectId ? { projectChatId: chatId } : {}),
                  tool: row.tool,
                  status: row.status,
                  call: row.call,
                  output: row.output,
                  sources: row.sources,
                }),
                api: hidden.size
                  ? null
                  : apiCallReceipt(row.tool, row.output, row.tool === 'api.request' && digestedApiCalls.has(row.id)),
                execution: hidden.size ? null : executionReceipt(row.tool, row.call, row.output),
                ...(recordedCodingRuns.has(row.id) ? { codingRun: true } : {}),
                ...browserNotOpened(row),
                ...tableNotProposed(row),
                knowledge: await knowledgeActivityForHistory(tx, actor, {
                  ...(chat.projectId ? { projectChatId: chatId } : {}),
                  tool: row.tool,
                  status: row.status,
                  call: row.call,
                  output: row.output,
                  sources: row.sources,
                }),
                ...(hidden.size
                  ? {}
                  : {
                      ...createdFile(row),
                      ...skillImportOutput(row),
                      ...followUpOutput(row),
                      ...integrationCard(row),
                      ...memoryChangeOutput(row),
                    }),
                ...(!hidden.size && row.tool === 'images.generate'
                  ? {
                      images: await imageReceipt(saved, message.turn.id, row.call, row.status === 'running'),
                    }
                  : {}),
                ...(!hidden.size && row.google_proposal_id ? { googleProposalId: row.google_proposal_id } : {}),
                ...(!hidden.size && row.row_draft_id ? { rowDraftId: row.row_draft_id } : {}),
                ...(pointTo ? { waitingRowDraft: pointTo } : {}),
              }),
            );
          }
        }
      phase?.();
      return { messages, nextBefore: rows.length > 50 ? rows[49]!.sequence : null, hasGitHubProposals };
    }
  }

  async function canReadStream(workspaceId: string, userId: string, chatId: string, value: unknown) {
    const input = z
      .object({
        kind: z.enum(['text', 'layout', 'tool', 'subagents', 'progress']),
        turnId: uuidSchema,
        generation: z.number().int().nonnegative(),
        epoch: z.number().int().nonnegative(),
        id: uuidSchema.optional(),
      })
      .parse(value);
    const read = async (tx: AuthorizationTransaction, actor: HumanActor) => {
      tx.readOnly = true;
      const [chat, , turn] = await pipelinedAll(tx.client, [
        () => owned(tx, actor, uuidSchema.parse(chatId)),
        () => requireConversationMcpSources(tx, actor, chatId),
        () =>
          tx.client.query(
            `SELECT t.generation,t.attempt_epoch,t.source_message_id,to_jsonb(t)->'streamed' AS streamed,s.sources,s.output,
            (SELECT jsonb_agg(m.sources) FROM ${table(tx, 'tf_conversation_model_sources')} m
             WHERE m.turn_id=t.id AND m.epoch=$4) AS model_sources
           FROM ${table(tx, 'tf_conversation_turns')} t
           LEFT JOIN ${table(tx, 'tf_conversation_execution_steps')} s ON s.turn_id=t.id AND s.call_id=$3
           WHERE t.id=$1 AND t.conversation_id=$2`,
            [input.turnId, chatId, input.id ?? null, input.epoch],
          ),
      ]);
      const row = turn.rows[0];
      if (!row || row.generation !== input.generation || row.attempt_epoch !== input.epoch) return false;
      const generated =
        (await generatedMessageSources(tx, chatId, [row.source_message_id])).get(row.source_message_id) ?? [];
      if (input.kind === 'tool' || input.kind === 'subagents') {
        if (!input.id || (input.kind === 'subagents' && row.output == null)) return false;
        const retained = sourceDependenciesSchema.safeParse(row.sources);
        if (!retained.success) return false;
        return canReadToolDetails(
          tx,
          actor,
          mergeSources([...retained.data, ...generated]),
          row.output,
          chat.projectId ? chatId : undefined,
        );
      }
      let streamedSource: unknown = null;
      const bufferedRaw = await getTurnStreamBuffer(
        turnStreamKey(workspaceId, chatId, input.turnId, input.generation, input.epoch),
      );
      if (bufferedRaw) {
        try {
          streamedSource = JSON.parse(bufferedRaw);
        } catch {}
      }
      if (streamedSource === null) streamedSource = row.streamed;
      const streamed = z
        .object({
          generation: z.literal(input.generation),
          epoch: z.literal(input.epoch),
          sources: sourceDependenciesSchema,
        })
        .safeParse(streamedSource);
      const modelSources = z.array(sourceDependenciesSchema).safeParse(row.model_sources ?? []);
      if (!streamed.success || !modelSources.success) return false;
      return canReadToolDetails(
        tx,
        actor,
        mergeSources([...streamed.data.sources, ...modelSources.data.flat(), ...generated]),
        null,
        chat.projectId ? chatId : undefined,
      );
    };
    return deferRemoteSourceChecks(() => human(workspaceId, userId, read));
  }

  async function list(workspaceId: string, userId: string, value: unknown = {}) {
    const input = listQuerySchema.parse(value);
    return human(workspaceId, userId, async (tx, actor) => {
      if (input.scope === 'all') {
        const [found] = await pipelinedAll(tx.client, [
          () =>
            tx.client.query(
              `SELECT ${chatColumns}, c.project_id AS "projectId",
            ${pinnedColumn(tx, '$2')},
            ${lastMessagePreviewColumn(tx)}
          FROM ${table(tx, 'tf_conversations')} c
          LEFT JOIN ${table(tx, 'tf_projects')} p ON p.id = c.project_id
          WHERE c.kind = 'private' AND c.deleted_at IS NULL AND (c.archived_at IS NOT NULL) = $3
          AND ((c.project_id IS NULL AND c.owner_user_id = $1 AND c.owner_membership_id = $2)
            OR (c.project_id IS NOT NULL AND p.archived_at IS NULL AND EXISTS (SELECT 1 FROM ${table(tx, 'tf_project_members')} pm WHERE pm.project_id = p.id AND pm.membership_id = $2 AND pm.removed_at IS NULL)))
          AND NOT EXISTS (SELECT 1 FROM ${table(tx, 'tf_slack_default_turns')} s WHERE s.conversation_id = c.id)
          AND ($4 = '' OR position(lower($4) in lower(c.title)) > 0
            OR (p.name IS NOT NULL AND position(lower($4) in lower(p.name)) > 0)
            OR EXISTS (SELECT 1 FROM ${table(tx, 'tf_agent_definitions')} ad WHERE ad.agent_id = (to_jsonb(c)->>'agent_id')::uuid AND position(lower($4) in lower(COALESCE(ad.definition->>'name', ''))) > 0))
          AND ($5::timestamptz IS NULL OR (c.activity_at, c.id) < ($5::timestamptz, $6::uuid))
          ORDER BY c.activity_at DESC, c.id DESC LIMIT 51`,
              [
                actor.userId,
                actor.membershipId,
                input.archived,
                input.query,
                input.cursor?.activityAt ?? null,
                input.cursor?.id ?? null,
              ],
            ),
          () => warmConversationSources(tx),
        ]);
        const rows = z.array(chatSchema).parse(found.rows);
        const page = rows.slice(0, 50);
        const agentAccess = new Map<string, boolean>();
        const authorized: z.infer<typeof chatSchema>[] = [];
        for (const chat of page) {
          if (chat.agentId) {
            let allowed = agentAccess.get(chat.agentId);
            if (allowed === undefined) {
              try {
                await requireAgentGrant(tx, actor, chat.agentId, 'invoke');
                allowed = true;
              } catch (error) {
                if (!(error instanceof AccessDenied)) throw error;
                allowed = false;
              }
              agentAccess.set(chat.agentId, allowed);
            }
            if (!allowed) continue;
          }
          authorized.push(chat);
        }
        const chats = await listable(tx, actor, authorized);
        const last = page.at(-1);
        return { chats, nextCursor: rows.length > 50 && last ? { activityAt: last.activityAt, id: last.id } : null };
      }
      if (input.projectId) await requireProjectAccess(tx, actor, input.projectId);
      if (input.agentId) await requireAgentGrant(tx, actor, input.agentId, 'invoke');
      const [found] = await pipelinedAll(tx.client, [
        () =>
          tx.client.query(
            `SELECT ${chatColumns}, project_id AS "projectId",
          ${pinnedColumn(tx, '$2')},
          ${lastMessagePreviewColumn(tx)}
        FROM ${table(tx, 'tf_conversations')} c
        WHERE kind = 'private' AND deleted_at IS NULL AND (archived_at IS NOT NULL) = $3
        AND project_id IS NOT DISTINCT FROM $7::uuid AND ($7::uuid IS NOT NULL OR (owner_user_id = $1 AND owner_membership_id = $2))
        AND (to_jsonb(c)->>'agent_id')::uuid IS NOT DISTINCT FROM $8::uuid
        AND NOT EXISTS (SELECT 1 FROM ${table(tx, 'tf_slack_default_turns')} s WHERE s.conversation_id = c.id)
        AND position(lower($4) in lower(title)) > 0
        AND ($5::timestamptz IS NULL OR (activity_at, id) < ($5::timestamptz, $6::uuid))
        ORDER BY activity_at DESC, id DESC LIMIT 51`,
            [
              actor.userId,
              actor.membershipId,
              input.archived,
              input.query,
              input.cursor?.activityAt ?? null,
              input.cursor?.id ?? null,
              input.projectId ?? null,
              input.agentId ?? null,
            ],
          ),
        () => warmConversationSources(tx),
      ]);
      const rows = z.array(chatSchema).parse(found.rows);
      const chats = await listable(tx, actor, rows.slice(0, 50));
      const last = rows.slice(0, 50).at(-1);
      return { chats, nextCursor: rows.length > 50 && last ? { activityAt: last.activityAt, id: last.id } : null };
    });
  }

  async function destinations(workspaceId: string, userId: string, value: unknown = {}) {
    const { query } = destinationQuerySchema.parse(value);
    return human(workspaceId, userId, async (tx, actor) => {
      const chats: z.infer<typeof chatDestinationSchema>[] = [];
      let after: { activityAt: string; id: string } | null = null;
      for (let page = 0; page < 10 && chats.length < 20; page++) {
        const [found] = await pipelinedAll(tx.client, [
          () =>
            tx.client.query(
              `SELECT c.id, c.title, to_char(c.activity_at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') AS "activityAt",
            c.project_id AS "projectId", p.name AS "projectName"
          FROM ${table(tx, 'tf_conversations')} c LEFT JOIN ${table(tx, 'tf_projects')} p ON p.id = c.project_id
          WHERE c.kind = 'private' AND c.deleted_at IS NULL AND c.archived_at IS NULL
            AND ((c.project_id IS NULL AND c.owner_user_id = $1 AND c.owner_membership_id = $2)
              OR (c.project_id IS NOT NULL AND p.archived_at IS NULL AND EXISTS (SELECT 1 FROM ${table(tx, 'tf_project_members')} pm WHERE pm.project_id = p.id AND pm.membership_id = $2 AND pm.removed_at IS NULL)))
            AND NOT EXISTS (SELECT 1 FROM ${table(tx, 'tf_slack_default_turns')} s WHERE s.conversation_id = c.id)
            AND position(lower($3) in lower(c.title)) > 0
            AND ($4::timestamptz IS NULL OR (c.activity_at, c.id) < ($4::timestamptz, $5::uuid))
          ORDER BY c.activity_at DESC, c.id DESC LIMIT 20`,
              [actor.userId, actor.membershipId, query, after?.activityAt ?? null, after?.id ?? null],
            ),
          () => warmConversationSources(tx),
        ]);
        const rows = z.array(chatDestinationSchema).parse(found.rows);
        const prefetch = await prefetchConversationSources(
          tx,
          rows.map(chat => chat.id),
        );
        for (const chat of rows) {
          if (chats.length === 20) break;
          try {
            await requireConversationMcpSources(tx, actor, chat.id, prefetch);
            chats.push(chat);
          } catch (error) {
            if (!(error instanceof AccessDenied)) throw error;
          }
        }
        const last = rows.at(-1);
        if (rows.length < 20 || !last) break;
        after = { activityAt: last.activityAt, id: last.id };
      }
      return { chats };
    });
  }

  async function pinned(workspaceId: string, userId: string) {
    return human(workspaceId, userId, async (tx, actor) => {
      if (!hasPins(tx)) return { chats: [] };
      const [found] = await pipelinedAll(tx.client, [
        () =>
          tx.client.query(
            `SELECT ${chatColumns}, c.project_id AS "projectId", true AS pinned
          FROM ${table(tx, 'tf_conversation_pins')} pin
          JOIN ${table(tx, 'tf_conversations')} c ON c.id = pin.conversation_id
          WHERE pin.membership_id = $2 AND c.kind = 'private' AND c.deleted_at IS NULL AND c.archived_at IS NULL
            AND ((c.project_id IS NULL AND c.owner_user_id = $1 AND c.owner_membership_id = $2)
              OR EXISTS (SELECT 1 FROM ${table(tx, 'tf_projects')} p JOIN ${table(tx, 'tf_project_members')} pm ON pm.project_id = p.id
                WHERE p.id = c.project_id AND p.archived_at IS NULL AND pm.membership_id = $2 AND pm.removed_at IS NULL))
            AND NOT EXISTS (SELECT 1 FROM ${table(tx, 'tf_slack_default_turns')} s WHERE s.conversation_id = c.id)
          ORDER BY pin.pinned_at DESC, c.id DESC LIMIT ${pinnedLimit}`,
            [actor.userId, actor.membershipId],
          ),
        () => warmConversationSources(tx),
      ]);
      return { chats: await listable(tx, actor, z.array(chatSchema).parse(found.rows)) };
    });
  }

  async function fileAudience(workspaceId: string, userId: string, chatIdInput: string, value: unknown) {
    const chatId = uuidSchema.parse(chatIdInput);
    const { fileIds } = fileAudienceQuerySchema.parse(value);
    return human(workspaceId, userId, async (tx, actor) => {
      const chat = await owned(tx, actor, chatId, false, 'turn');
      return { projectId: chat.projectId, files: await resolveFileAudience(tx, actor, chat.projectId, fileIds) };
    });
  }

  async function rename(workspaceId: string, userId: string, chatIdInput: string, value: unknown) {
    const chatId = uuidSchema.parse(chatIdInput);
    const input = renameChatSchema.parse(value);
    return human(workspaceId, userId, (tx, actor) =>
      command(tx, actor, chatId, input.commandId, 'rename', input, revisionSchema, async () => {
        await owned(tx, actor, chatId, true, 'manage');
        const result = await tx.client.query(
          `UPDATE ${table(tx, 'tf_conversations')} SET title = $2, title_revision = title_revision + 1, title_manual = true WHERE id = $1 AND title_revision = $3 RETURNING title_revision AS "titleRevision"`,
          [chatId, input.title, input.expectedRevision],
        );
        if (!result.rowCount) throw new ConversationConflict('title-conflict');
        return revisionSchema.parse(result.rows[0]);
      }),
    );
  }

  async function archive(workspaceId: string, userId: string, chatIdInput: string, value: unknown) {
    const chatId = uuidSchema.parse(chatIdInput);
    const input = archiveChatSchema.parse(value);
    return human(workspaceId, userId, (tx, actor) =>
      command(tx, actor, chatId, input.commandId, 'archive', input, archivedSchema, async () => {
        await owned(tx, actor, chatId, true, 'manage');
        await tx.client.query(
          `UPDATE ${table(tx, 'tf_conversations')} SET archived_at = CASE WHEN $2 THEN COALESCE(archived_at, clock_timestamp()) ELSE NULL END WHERE id = $1`,
          [chatId, input.archived],
        );
        return { archived: input.archived };
      }),
    );
  }

  async function pin(workspaceId: string, userId: string, chatIdInput: string, value: unknown) {
    const chatId = uuidSchema.parse(chatIdInput);
    const input = pinChatSchema.parse(value);
    return human(workspaceId, userId, (tx, actor) => {
      if (!hasPins(tx)) throw new StorageUnavailableError('incompatible_version');
      return command(tx, actor, chatId, input.commandId, 'pin', input, pinnedSchema, async () => {
        await tx.client.query(
          input.pinned
            ? `INSERT INTO ${table(tx, 'tf_conversation_pins')} (membership_id, conversation_id) VALUES ($1, $2) ON CONFLICT DO NOTHING`
            : `DELETE FROM ${table(tx, 'tf_conversation_pins')} WHERE membership_id = $1 AND conversation_id = $2`,
          [actor.membershipId, chatId],
        );
        return { pinned: input.pinned };
      });
    });
  }

  async function ratings(workspaceId: string, userId: string, chatIdInput: string) {
    const chatId = uuidSchema.parse(chatIdInput);
    return human(workspaceId, userId, async (tx, actor) => {
      await owned(tx, actor, chatId);
      if (!hasRatings(tx)) return { ratings: [] };
      const { rows } = await tx.client.query(
        `SELECT message_id AS "messageId", rating FROM ${table(tx, 'tf_conversation_ratings')}
         WHERE conversation_id = $1 AND membership_id = $2 ORDER BY message_id`,
        [chatId, actor.membershipId],
      );
      const lessons = await readLessons(tx, actor, chatId);
      return replyRatingsSchema.parse({
        ratings: rows.map(row => ({ ...row, lesson: lessons.get(row.messageId) ?? null })),
      });
    });
  }

  async function rate(
    workspaceId: string,
    userId: string,
    chatIdInput: string,
    messageIdInput: string,
    value: unknown,
  ) {
    const chatId = uuidSchema.parse(chatIdInput);
    const messageId = uuidSchema.parse(messageIdInput);
    const { rating } = rateReplySchema.parse(value);
    return human(workspaceId, userId, async (tx, actor) => {
      if (!hasRatings(tx)) throw new StorageUnavailableError('incompatible_version');
      await owned(tx, actor, chatId);
      const reply = await tx.client.query(
        `SELECT 1 FROM ${table(tx, 'tf_conversation_messages')}
         WHERE conversation_id = $1 AND id = $2 AND author_kind = 'assistant'`,
        [chatId, messageId],
      );
      if (!reply.rowCount) throw new AccessDenied();
      if (rating)
        await tx.client.query(
          `INSERT INTO ${table(tx, 'tf_conversation_ratings')} (conversation_id, membership_id, message_id, rating)
           VALUES ($1, $2, $3, $4)
           ON CONFLICT (conversation_id, membership_id, message_id)
             DO UPDATE SET rating = EXCLUDED.rating, rated_at = clock_timestamp()`,
          [chatId, actor.membershipId, messageId, rating],
        );
      else
        await tx.client.query(
          `DELETE FROM ${table(tx, 'tf_conversation_ratings')}
           WHERE conversation_id = $1 AND membership_id = $2 AND message_id = $3`,
          [chatId, actor.membershipId, messageId],
        );
      const revision = await noteRating(tx, actor, chatId, messageId, rating, !!admission.learnFromRating);
      if (revision)
        startLesson(tx, {
          workspaceId,
          conversationId: chatId,
          messageId,
          membershipId: actor.membershipId,
          revision,
        });
      return { rating };
    });
  }

  async function forgetLesson(workspaceId: string, userId: string, chatIdInput: string, messageIdInput: string) {
    const chatId = uuidSchema.parse(chatIdInput);
    const messageId = uuidSchema.parse(messageIdInput);
    return human(workspaceId, userId, async (tx, actor) => {
      await owned(tx, actor, chatId);
      await undoLesson(tx, actor, chatId, messageId);
      return { undone: true as const };
    });
  }

  async function remove(workspaceId: string, userId: string, chatIdInput: string, value: unknown) {
    const chatId = uuidSchema.parse(chatIdInput);
    const input = deleteChatSchema.parse(value);
    return human(workspaceId, userId, (tx, actor) =>
      command(
        tx,
        actor,
        chatId,
        input.commandId,
        'delete',
        input,
        z.object({ deleted: z.literal(true) }),
        async () => {
          const chat = await owned(tx, actor, chatId, true, 'manage');
          if (!chat.owner) throw new AccessDenied();
          if (tx.commonVersion >= chatExecutionVersion) await deleteChatExecution(tx, chatId);
          const turns = z.array(z.object({ id: uuidSchema })).parse(
            (
              await tx.client.query(
                `UPDATE ${table(tx, 'tf_conversation_turns')}
        SET status = 'cancelled', generation = generation + 1, attempt_epoch = attempt_epoch + 1, lease_until = NULL, retry_at = NULL, error_code = 'conversation-deleted'
        WHERE conversation_id = $1 AND status IN ('queued', 'processing', 'waiting', 'reconciling') RETURNING id`,
                [chatId],
              )
            ).rows,
          );
          for (const turn of turns) await interruptToolReceipts(tx, turn.id, 'failed');
          await tx.client.query(
            `UPDATE ${table(tx, 'tf_conversations')} SET deleted_at = clock_timestamp() WHERE id = $1`,
            [chatId],
          );
          await forgetChatInKeep(tx, chatId);
          await clearBudConversation(tx, chatId, workspaceId);
          return { deleted: true as const };
        },
        false,
        true,
      ),
    );
  }

  async function control(
    workspaceId: string,
    userId: string,
    chatIdInput: string,
    turnIdInput: string,
    operation: 'retry' | 'cancel',
    value: unknown,
  ) {
    const chatId = uuidSchema.parse(chatIdInput);
    const turnId = uuidSchema.parse(turnIdInput);
    const input = controlTurnSchema.parse(value);
    return human(workspaceId, userId, (tx, actor) =>
      command(tx, actor, chatId, input.commandId, operation, { turnId, ...input }, controlResultSchema, async () => {
        await owned(tx, actor, chatId, true, 'turn');
        const turn = z
          .object({
            status: turnStatusSchema,
            generation: z.number().int(),
            attempt_epoch: z.number().int(),
            error_code: z.string().nullable(),
          })
          .optional()
          .parse(
            (
              await tx.client.query(
                `SELECT status, generation, attempt_epoch, error_code FROM ${table(tx, 'tf_conversation_turns')} WHERE id = $1 AND conversation_id = $2 FOR UPDATE`,
                [turnId, chatId],
              )
            ).rows[0],
          );
        if (!turn) throw new AccessDenied();
        const executionWaiting =
          operation === 'cancel' &&
          turn.status === 'waiting' &&
          tx.commonVersion >= chatExecutionVersion &&
          (await hasExecutionWork(tx, chatId, turnId));
        if (
          turn.generation !== input.expectedGeneration ||
          (operation === 'retry'
            ? turn.status !== 'failed'
            : !executionWaiting && !['queued', 'processing', 'failed'].includes(turn.status))
        )
          throw new ConversationConflict('turn-conflict');
        const status = operation === 'retry' ? 'queued' : 'cancelled';
        if (operation === 'retry') await allowance(tx);
        if (operation === 'retry') {
          await recordConversationActivity(tx, chatId, false);
          await tx.client.query(
            `UPDATE ${table(tx, 'tf_conversation_working_summaries')} SET active=false
          WHERE conversation_id=$1 AND active AND covered_through >= (SELECT accepted_sequence FROM ${table(tx, 'tf_conversation_turns')} WHERE id=$2)`,
            [chatId, turnId],
          );
        }
        const generation = turn.generation + 1;
        if (operation === 'cancel' && turn.status === 'processing')
          await keepStoppedReply(tx, chatId, { id: turnId, generation: turn.generation, epoch: turn.attempt_epoch });
        if (operation === 'cancel' && tx.commonVersion >= chatExecutionVersion)
          await cancelExecutionTurn(tx, chatId, turnId);
        await tx.client.query(
          `UPDATE ${table(tx, 'tf_conversation_turns')} SET status = $2, generation = $3, attempt_epoch = attempt_epoch + 1, attempts = CASE WHEN $2 = 'queued' THEN 0 ELSE attempts END, lease_until = NULL, retry_at = NULL, error_code = NULL${operation === 'retry' && tx.commonVersion >= turnPlanConnectionVersion ? ', plan_connection_used = NULL, plan_switched_from = NULL, plan_switch_reason = NULL' : ''} WHERE id = $1`,
          [turnId, status, generation],
        );
        await interruptToolReceipts(tx, turnId, 'failed');
        if (operation === 'retry' && contextLimitCodes.has(turn.error_code ?? ''))
          await tx.client.query(
            `UPDATE ${table(tx, 'tf_conversation_turns')} SET compaction_requested=true WHERE id=$1`,
            [turnId],
          );
        if (operation === 'retry') {
          await tx.client.query(
            `INSERT INTO ${table(tx, 'tf_conversation_outbox')} (turn_id, conversation_id, generation) VALUES ($1,$2,$3)`,
            [turnId, chatId, generation],
          );
          await admission.retryTurn?.(tx, { workspaceId, conversationId: chatId, turnId, actor });
        } else
          await tx.client.query(
            `UPDATE ${table(tx, 'tf_conversation_outbox')} SET next_attempt_at = clock_timestamp(), dispatched_at = NULL WHERE conversation_id = $1 AND turn_id = (SELECT id FROM ${table(tx, 'tf_conversation_turns')} WHERE conversation_id = $1 AND status NOT IN ('completed', 'cancelled', 'blocked') ORDER BY accepted_sequence LIMIT 1)`,
            [chatId],
          );
        await notifyConversationChange(tx, {
          workspaceId,
          conversationId: chatId,
          turnId,
          settled: status === 'cancelled',
        });
        return { turnId, status, generation };
      }),
    );
  }

  async function move(workspaceId: string, userId: string, chatIdInput: string, value: unknown) {
    const chatId = uuidSchema.parse(chatIdInput);
    const input = moveChatSchema.parse(value);
    return human(workspaceId, userId, (tx, actor) =>
      command(tx, actor, chatId, input.commandId, 'move', input, movedSchema, async () => {
        const chat = await owned(tx, actor, chatId, true, 'manage');
        if (!chat.owner || chat.projectId || chat.agentId) throw new ConversationConflict('move-conflict');
        if (
          tx.commonVersion >= budCompatibility.minimum &&
          (await tx.client.query(`SELECT 1 FROM ${table(tx, 'tf_bud_state')} WHERE conversation_id=$1`, [chatId]))
            .rowCount
        )
          throw new ConversationConflict('move-conflict');
        if (tx.commonVersion >= budCompatibility.minimum)
          await tx.client.query(`DELETE FROM ${table(tx, 'tf_bud_preferences')} WHERE conversation_id=$1`, [chatId]);
        await activeProject(tx, actor, input.projectId);
        await tx.client.query(`UPDATE ${table(tx, 'tf_conversations')} SET project_id = $2 WHERE id = $1`, [
          chatId,
          input.projectId,
        ]);
        return { projectId: input.projectId };
      }),
    );
  }

  async function stopSubagent(
    workspaceId: string,
    userId: string,
    chatIdInput: string,
    turnIdInput: string,
    value: unknown,
  ) {
    const chatId = uuidSchema.parse(chatIdInput);
    const turnId = uuidSchema.parse(turnIdInput);
    const input = stopSubagentSchema.parse(value);
    return human(workspaceId, userId, async (tx, actor) => {
      await owned(tx, actor, chatId, true, 'turn');
      const running = (
        await tx.client.query(
          `SELECT 1 FROM ${table(tx, 'tf_conversation_tool_calls')} c JOIN ${table(tx, 'tf_conversation_turns')} t ON t.id=c.turn_id
          WHERE c.id=$1 AND c.turn_id=$2 AND c.conversation_id=$3 AND c.tool='agents.delegate' AND c.status='running' AND t.status='processing'`,
          [input.id, turnId, chatId],
        )
      ).rowCount;
      if (!running) return { requested: false };
      const payload: ConversationNotification = {
        kind: 'subagent-stop',
        workspaceId,
        conversationId: chatId,
        turnId,
        id: input.id,
        key: input.key,
      };
      afterCommit(tx.client, () => {
        void publishRealtimeEvent(conversationEventChannel, JSON.stringify(payload));
      });
      return { requested: true };
    });
  }

  return {
    create,
    send,
    sendLayoutAction,
    readLayout,
    sendInTransaction,
    stopSubagent,
    read,
    compaction,
    maintenance,
    resumeMaintenance: resume,
    history,
    canReadStream,
    list,
    destinations,
    pinned,
    fileAudience,
    rename,
    archive,
    pin,
    ratings,
    rate,
    forgetLesson,
    remove,
    move,
    retry: (workspaceId: string, userId: string, chatId: string, turnId: string, value: unknown) =>
      control(workspaceId, userId, chatId, turnId, 'retry', value),
    cancel: (workspaceId: string, userId: string, chatId: string, turnId: string, value: unknown) =>
      control(workspaceId, userId, chatId, turnId, 'cancel', value),
  };
}
