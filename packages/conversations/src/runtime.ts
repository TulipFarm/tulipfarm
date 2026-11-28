import { loadModelCatalog } from '@tulipfarm/config';
import { API_CALL_LIMITS } from '@tulipfarm/api-calls/contracts';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { closeUnavailableDraft, recordConversationActivity } from './activity.ts';
import { createConversationRequests } from './requests.ts';
import { presentChoiceSchema } from './request-contracts.ts';
import { z } from 'zod';
import { defaultCallTimeoutMs } from '@tulipfarm/config/timeouts';
import { storedToolPresentation, tablePolicyReceipt } from './tool-activity-history.ts';
import { toolPresentation } from './tool-activity.ts';
import { marketplacePackagesInPrompt } from '@tulipfarm/config/package-links';
import {
  AccessDenied,
  McpEgressDenied,
  SourceAuthorizationUnavailable,
  currentMember,
  lockAuthorization,
  uuidSchema,
  canAccessTable,
  withRemoteSourceCheckMemo,
  type HumanActor,
  type AuthorizationTransaction,
} from '@tulipfarm/access';
import { teamLabel } from '@tulipfarm/workspace-storage/team-labels';
import { requireCredits, CreditsExhausted, CreditAttemptAlreadyDispatched } from '@tulipfarm/workspace-storage/credits';
import {
  qualified,
  type createWorkspaceRuntime,
  commonCompatibility,
  workspaceSchemaPending,
  StorageUnavailableError,
  transientStorageError,
} from '@tulipfarm/workspace-storage/runtime';
import {
  chatToolCallLimit,
  modelFallbackCode,
  modelFallbackCodePrefix,
  toolReceiptSchema,
  turnStatusSchema,
  timeZoneSchema,
} from './contracts.ts';
import { interruptToolReceipts } from './tool-receipts.ts';
import {
  notifyConversationChange,
  notifyConversationTool,
  notifyLayoutCalls,
  stoppedReplyVersion,
} from './event-publisher.ts';
import { replyParts } from './stopped-replies.ts';
import {
  conversationResult,
  conversationResultSchema,
  mergeSources,
  reviewCardReference,
  type ConversationResult,
  type SourceDependency,
} from './results.ts';
import { standaloneTurn, turnRequester } from './turn-requester.ts';
import {
  requireFileSources,
  requireGitHubSources,
  requireGoogleFileSources,
  requireGoogleSources,
  requireKnowledgeSources,
  requireWorkflowSources,
  requireResultSources,
  requireSlackTurn,
  requireReplyMcpSources,
  requireChatReviewSources,
  generatedMessageSources,
  canReadToolDetails,
  canReadTableSources,
} from './source-access.ts';
import {
  bindFileSources,
  readReferencedFiles,
  storedReferenceSchema,
  type FileContent,
  type FileSource,
  type GoogleFileReader,
} from './file-references.ts';
import { projectReaders, requireProjectAccess } from './project-membership.ts';
import { projectPassageFileSources } from './project-file-sources.ts';
import { captureProjectContext, recheckProjectContext } from './projects.ts';
import { projectContextSchema, RequiredProjectContextTooLarge, type ProjectContext } from './project-context.ts';
import { readPersonalMemoryContext } from './personal-memory.ts';
import { readOutputStyle, type ChosenOutputStyle } from './output-style.ts';
import {
  insertSkillPart,
  requestedSkill,
  skillReminder,
  skillSources,
  type ChatSkills,
  type InvokedSkill,
} from './skill-invocations.ts';
import { isCalendarReadCall } from '@tulipfarm/google-workspace/calendar-events';
import {
  errorAttributes,
  errorType,
  log,
  activeTrace,
  modelErrorClass,
  observeChatStage,
  observeChatDetail,
  observeChatDetailSync,
  withChatMeasurements,
  chatDispatchReasons,
  chatReplyFinal,
  chatReplyMeasured,
  type ChatDispatchReason,
  guardChatReplyFinal,
  noteChatReplyFinal,
  noteChatReplyCause,
  observeChatTool,
  sourceKinds,
  type ChatStageFailure,
  telemetryErrorCode,
  toolFailureLogged,
} from '@tulipfarm/observability';
import {
  breakerOpen,
  cleanedFileNote,
  compactCommand,
  compactionFailure,
  compactionSnapshot,
  handoff,
  insertCompaction,
  insertStatusMessage,
  recordCleanups,
  replaceWorkingSummary,
  readWorkingSummary,
  summarize,
  omittedBlock,
  refersToEarlierMessages,
  summaryBlock,
  readConversationMessage,
  updateBreaker,
  type ChatMessage,
  type CompactionError,
  type CompactionRecord,
  type ContextMeasure,
  stoppedRequest,
  type ContextMessage,
  type ConversationCompactor,
  type EffectiveCompactionPolicy,
  type WorkingSummary,
} from './compaction.ts';
import { pinnedImageModels } from './turn-image-models.ts';
import {
  keepChatRecallOn,
  keepSentThrough,
  queueCompactedMessages,
  recalledBlock,
  searchEarlierMessages,
} from './keep-chat-recall.ts';
import {
  readTurnFiles,
  turnRecognition,
  readableFileParts,
  unloadedFileBlocks,
  withImages,
  type ChatImage,
  type ReplyContent,
  type TurnFilePart,
  type TurnFiles,
} from './turn-files.ts';
import {
  layoutCompatibility,
  layoutFromReply,
  layoutText,
  textLayout,
  tulipfarmCatalogId,
  type Layout,
  type ReplyRenderInput,
} from './layout-contracts.ts';
import type { RendererCall } from './events.ts';
export { layoutCompatibility } from './layout-contracts.ts';
import { linkNotice, linkReadsInstalled, messageLinkReads, messageLinks, readMessageLinks } from './links.ts';

export type ConversationRuntime = Pick<ReturnType<typeof createWorkspaceRuntime>, 'transaction'>;
type RuntimeTransaction = Parameters<Parameters<ConversationRuntime['transaction']>[2]>[0];
export const replyWorkSchema = z.strictObject({
  workspaceId: uuidSchema,
  conversationId: uuidSchema,
  turnId: uuidSchema,
  generation: z.number().int().nonnegative(),
});
export type ReplyWork = z.infer<typeof replyWorkSchema>;
const fenceSchema = replyWorkSchema.extend({ epoch: z.number().int().positive() });
export type ReplyFence = z.infer<typeof fenceSchema>;
/** Where a failed reply stopped. Logged as a fixed label so a denial can be located without request content or identifiers. */
type ReplyStage =
  | 'resume'
  | 'claim'
  | 'context'
  | 'prepare'
  | 'compaction'
  | 'files'
  | 'model'
  | 'memory'
  | 'tool'
  | 'tool-recovery'
  | 'delivery';
const failedStages = new WeakMap<object, ReplyStage>();
async function staged<T>(
  stage: ReplyStage,
  action: () => Promise<T>,
  failure?: (error: unknown) => ChatStageFailure,
): Promise<T> {
  try {
    return await observeChatStage(stage, action, {}, failure);
  } catch (error) {
    if (typeof error === 'object' && error !== null && !failedStages.has(error)) failedStages.set(error, stage);
    throw error;
  }
}
const table = (tx: AuthorizationTransaction, name: string) => qualified(tx.schema, name);

// Names of teams the requester is not in stay private, as in the agent's table authoring context.
export async function ownerTeamChoices(tx: AuthorizationTransaction, actor: HumanActor) {
  const rows = z.array(z.object({ id: z.uuid(), name: z.string(), member: z.boolean() })).parse(
    (
      await tx.client.query(
        `SELECT t.id, t.name, EXISTS (SELECT 1 FROM ${table(tx, 'tf_member_teams')} mt WHERE mt.team_id = t.id AND mt.membership_id = $1) AS member
             FROM ${table(tx, 'tf_teams')} t ORDER BY t.name`,
        [actor.membershipId],
      )
    ).rows,
  );
  const choices: { id: string; label: string; recommended?: boolean }[] = [];
  for (const team of rows)
    if (await canAccessTable(tx, actor, team.id, 'table.create'))
      choices.push({ id: team.id, label: team.member ? teamLabel(team.name) : 'Team (name hidden)' });
  choices.sort((a, b) => Number(b.label === 'Everyone') - Number(a.label === 'Everyone'));
  if (choices[0]?.label === 'Everyone') choices[0] = { ...choices[0], recommended: true };
  return choices;
}
// A button press reaches the model as data beside the words it sent. to_jsonb reads the column on older schemas too.
const modelPartText = `CASE p.kind WHEN 'layout-action' THEN E'\\n\\n[Layout action] The person used a control in your reply instead of typing: ' || (to_jsonb(p)->'layout_action')::text ELSE p.text END`;
// Where the requester can see for themselves what a failed read would have returned.
const failureFallbacks: Readonly<Record<string, string>> = {
  'members.find': 'Point them to the Members and Teams pages instead.',
};
const skillFailureReasons: Readonly<Record<string, string>> = {
  'invalid-package':
    'The skill draft is missing or has an invalid name, description, or instructions. Fix the draft and prepare the review again. If a detail is missing, ask the person for it.',
  'package-unavailable': 'The skill draft is no longer available. Prepare it again.',
  'package-limit':
    'The skill is too large, or too many skill reviews are waiting. Suggest shortening the skill, or cancelling reviews the person no longer needs.',
  'import-conflict': 'The skill or review changed. Read its current version before preparing another review.',
  'import-expired': 'The skill review expired. Prepare a new review.',
};
function skillFailure(name: string, error: unknown) {
  if (!name.startsWith('skills.')) return null;
  if (error instanceof SourceAuthorizationUnavailable)
    return name === 'skills.draft'
      ? {
          error: 'source-unavailable',
          instruction:
            'Tell the person: "I couldn\'t draft this skill because access to one of its sources can\'t be checked right now. Try again later, or select **Create manually** on the Skills page." Do not reveal which source caused the refusal or repeat the call in this reply.',
        }
      : null;
  if (error instanceof AccessDenied)
    return name === 'skills.draft'
      ? {
          error: 'access-denied',
          instruction:
            'Tell the person: "I couldn\'t draft this skill because it uses a source that skills can\'t include. Try again, or select **Create manually** on the Skills page." Do not reveal which source caused the refusal or repeat the call in this reply.',
        }
      : null;
  const known = z.object({ name: z.literal('SkillPackageError'), code: z.string() }).safeParse(error);
  const code =
    error instanceof StorageUnavailableError
      ? 'skill-storage-unavailable'
      : error instanceof z.ZodError
        ? 'invalid-arguments'
        : known.success && Object.hasOwn(skillFailureReasons, known.data.code)
          ? known.data.code
          : 'tool-failed';
  const reason =
    code === 'skill-storage-unavailable'
      ? "Skills can't be saved or read right now. Suggest trying again in a few minutes."
      : code === 'invalid-arguments'
        ? 'The skill request has invalid fields. For a built-in guide use its listed skillId without a revision; for a workspace skill copy the exact revision from skills.workspace. Correct the call and retry. Mention the problem to the person only if the retry fails.'
        : (skillFailureReasons[code] ?? 'TulipFarm could not prepare or read the skill.');
  return {
    error: code,
    instruction: `${reason} Tell the person in one or two plain sentences what failed and what they can do next: try again, or use Create manually on the Skills page. Do not say a skill was saved or enabled. Do not guess about permissions. Do not mention error codes, file names, field names, or tool names such as SKILL.md, skillId, or skills.workspace.`,
  };
}
const rootConversationSchema = z
  .object({
    owner_user_id: z.string(),
    owner_membership_id: uuidSchema,
    next_message_sequence: z.number().int(),
    title_manual: z.boolean(),
    title_revision: z.number().int(),
    project_id: uuidSchema.nullable(),
  })
  .optional();
const turnSchema = z.object({
  id: uuidSchema,
  source_message_id: uuidSchema,
  accepted_sequence: z.number().int(),
  responder: z.string(),
  status: turnStatusSchema,
  attempt_epoch: z.number().int(),
  attempts: z.number().int(),
  generation: z.number().int(),
  lease_live: z.boolean(),
  retry_due: z.boolean(),
  planning_mode: z.boolean(),
  error_code: z.string().nullable(),
});

export type ConversationToolContext = {
  runtime: ConversationRuntime;
  workspaceId: string;
  actor: HumanActor;
  callId: string;
  origin: {
    conversationId: string;
    turnId: string;
    sources: SourceDependency[];
    files?: readonly FileSource[];
    generation?: number;
    epoch?: number;
  };
  /** Aborted once the reply is stopped or loses its turn, so an external call stops its own requests. */
  signal?: AbortSignal;
};
export type ConversationReplyOutcome = {
  outcome: 'completed' | 'idle' | 'retry' | 'failed' | 'stale';
  /**
   * Present when the chat still needs its generated title, at this title revision, after its first turn was delivered
   * or failed for good. A failed turn names its final generation, which the title work must use instead of the reply's.
   */
  title?: { titleRevision: number; generation?: number };
};
/** Hears, after the turn's final write commits, that its chat still needs its first generated title. */
type TitleListener = (titleRevision: number, generation?: number) => void;
// Accepting a chat's first message sets its placeholder title at this revision, so a later one is a generated title.
const placeholderTitleRevision = 1;
/** Whether a private chat still has its placeholder title, which a generated title may replace. */
const needsGeneratedTitle = (chat: {
  title_manual: boolean;
  title_revision: number;
  slack: unknown;
  context: unknown;
}) => !chat.title_manual && chat.title_revision <= placeholderTitleRevision && !chat.slack && !chat.context;
/** A reply's final credit write. It runs inside the executor's last transaction for the attempt. */
export type ReplySettlement = (tx: ReplyTransaction) => Promise<void>;
export type ReplyTransaction = RuntimeTransaction;
export type ConversationReply = (input: {
  model: string;
  /** User messages carry images as content only when the turn's family reads images. */
  messages: ({ role: 'user' | 'assistant'; text: string } | { role: 'user'; content: ReplyContent })[];
  sourceMessages?: { role: 'user' | 'assistant'; text: string; rowReviews?: { table: string; input: unknown }[] }[];
  fence: ReplyFence;
  /** Fresh, runtime-authorized preference context, excluded from snapshots and history. */
  readPersonalMemory: () => Promise<{ content: string; revision: number } | undefined>;
  /** The same context, read once in the reply's start transaction. Later preference edits apply to the next reply. */
  personalMemory?: () => Promise<{ content: string; revision: number } | undefined>;
  /** The requester's chosen reply style for their own chats, read in the start transaction. Absent means plain. */
  outputStyle?: ChosenOutputStyle;
  /**
   * Registers the reply's final credit write. The executor runs it in the same transaction that delivers or fails
   * the turn, or in its own transaction when the attempt ends any other way, so it runs once per attempt.
   */
  settle?: (settlement: ReplySettlement) => void;
  timeZone: string | null;
  priorCalls?: number;
  priorToolCalls?: readonly unknown[];
  priorFileResults?: readonly { call: unknown; result: unknown }[];
  priorToolResults?: readonly { call: unknown; output: unknown }[];
  readWorkspaceDirectory?: () => Promise<unknown>;
  priorReviewCards?: readonly import('./results.ts').ReviewCardReference[];
  /** The working context holds a compaction summary, so earlier messages may be reread by id. */
  earlierMessages?: boolean;
  /** The images reader read this turn's files, so the model may call `files.read`. */
  chatFiles?: boolean;
  /** The person may run coding agents here, so the model may call `coding.run`. */
  codingRuns?: boolean;
  builtinSkills?: readonly string[];
  /** Counts the requester's undecided review and approval cards in this chat, so a reply may point to one. */
  waitingCards?: () => Promise<number>;
  /** The requester's undecided row cards from earlier turns in this chat, newest first, with their table and proposed change. */
  waitingRowCards?: () => Promise<{ table: string; input: unknown }[]>;
  retainedSources?: SourceDependency[];
  /** The sources streamed text may draw on besides tool results, read when the text is saved for a stop. */
  previewSources?: () => SourceDependency[];
  describedHandles?: string[];
  project?: ProjectContext;
  /**
   * The workspace compaction policy, which also sets when a long reply compacts its own tool results. Slack and
   * external-context chats receive it too, though only private chats keep a working summary.
   */
  compactionPolicy?: EffectiveCompactionPolicy;
  executeTool: (
    name: string,
    external: boolean,
    operation: (context: ConversationToolContext) => Promise<unknown>,
    dependencies?: readonly SourceDependency[],
    call?: unknown,
    activity?: string,
    narration?: string,
  ) => Promise<unknown>;
}) => Promise<string | ConversationResult>;
const historySchema = z.array(
  z.object({
    id: uuidSchema,
    role: z.enum(['user', 'assistant']),
    text: z.string(),
    acceptedSequence: z.number().int(),
    rowReviews: z.array(z.object({ table: z.string(), input: z.unknown() })).optional(),
  }),
);
const priorHistorySchema = z.array(historySchema.element.extend({ stopped: z.boolean() }));

type AnswerLayout = { input: ReplyRenderInput } | { failed: string } | undefined;

/** The reply's layout, or `null` for a text reply. Text replaced after the model answered stays text. */
function replyLayout(answer: AnswerLayout, text: string, messageId: string): Layout | null {
  if (!answer) return null;
  if ('failed' in answer)
    return text === answer.failed ? textLayout(text, messageId, { notice: 'layout-failed' }) : null;
  if (text !== answer.input.summary) return null;
  const checked = layoutFromReply(answer.input, messageId);
  return checked.ok ? checked.layout : textLayout(text, messageId, { notice: 'layout-failed' });
}

/** The reply's screen actions as A2UI renderer calls on its surface. */
function rendererCalls(input: ReplyRenderInput, messageId: string): RendererCall[] {
  return (input.screenActions ?? []).map(action => ({
    version: '1.0',
    callRendererFunction: {
      surfaceId: messageId,
      functionCallId: randomUUID(),
      callFunction: {
        '@call': action.name,
        ...(action.componentId ? { args: { componentId: action.componentId } } : {}),
        catalogId: tulipfarmCatalogId,
      },
    },
  }));
}

export type ExternalConversationContext = (
  tx: AuthorizationTransaction,
  work: ReplyWork,
  sources?: readonly SourceDependency[],
) => Promise<{ kind: 'channel' | 'private'; sources: SourceDependency[] }>;
export type ResumeExternalAction = (workspaceId: string, turnId: string) => Promise<{ status: string; id: string }>;
export type ResumeMcpAction = (
  context: ConversationToolContext,
  call: unknown,
) => Promise<{ result: { kind: string; actionId?: string; status?: string }; sources: SourceDependency[] }>;
/** Continues an `api.request` change waiting for its member's decision; `waiting` means it is not decided yet. */
export type ResumeApiCall = (context: {
  runtime: ConversationRuntime;
  workspaceId: string;
  actor: HumanActor;
  conversationId: string;
  turnId: string;
  callId: string;
}) => Promise<{ state: 'waiting' } | { state: 'done'; result: unknown; sources: SourceDependency[] }>;
/** Continues a `coding.run` call after its member's decision; `waiting` means it is undecided or still running. */
export type ResumeCodingRun = ResumeApiCall;
const executionStepSchema = z.object({
  call_id: uuidSchema,
  call: z.json(),
  sources: conversationResultSchema.shape.sources,
  output: z.json().nullable(),
  tool: z.string(),
  status: z.string(),
});
const mcpWaitSchema = z.object({
  result: z.object({ provider: z.literal('workspace-mcp'), kind: z.literal('waiting'), actionId: uuidSchema }),
});
const apiCallWaitSchema = z.object({
  result: z.object({ provider: z.literal('api-call'), kind: z.literal('waiting'), callId: uuidSchema }),
});
const codingRunWaitSchema = z.object({
  result: z.object({ provider: z.literal('coding-run'), kind: z.literal('waiting'), runId: uuidSchema }),
});
const protectedOutputSchema = z.object({ result: z.unknown(), sources: conversationResultSchema.shape.sources });
class ExternalActionWaiting extends Error {}
const privateReply =
  'This answer uses information that some project members cannot see, so it was not shared here. Ask again in a private chat.';
const modelFailureSchema = z.enum([
  'model-configuration',
  'model-authentication',
  'model-permission',
  'model-quota',
  'model-rate-limit',
  'model-overload',
  'model-unavailable',
  'model-refusal',
  'model-context-overflow',
  'model-invalid-request',
  'model-invalid-decision',
  'model-invalid-response',
  'model-incomplete-response',
  'model-output-limit',
  'model-cancelled',
  'model-timeout',
  'model-transport',
  'model-provider-error',
  'model-request-failed',
  'model-chatgpt-usage-limit',
  'model-chatgpt-reconnect',
  'model-chatgpt-not-eligible',
  'model-chatgpt-member-required',
  'model-claude-usage-limit',
  'model-claude-reconnect',
  'model-claude-not-eligible',
  'model-claude-member-required',
  'model-copilot-usage-limit',
  'model-copilot-reconnect',
  'model-copilot-not-eligible',
  'model-copilot-member-required',
]);
type ModelFailure = z.infer<typeof modelFailureSchema>;
// A retry repeats the same request, so failures caused by the model's setup or the request itself end the turn.
// A timeout already waited the full model-call limit; the person decides whether to retry or switch models.
const terminalModelFailures = new Set<ModelFailure>([
  'model-timeout',
  'model-configuration',
  'model-authentication',
  'model-permission',
  'model-quota',
  'model-invalid-request',
  'model-refusal',
  'model-context-overflow',
  'model-output-limit',
  'model-incomplete-response',
  'model-chatgpt-usage-limit',
  'model-chatgpt-reconnect',
  'model-chatgpt-not-eligible',
  'model-chatgpt-member-required',
  'model-claude-usage-limit',
  'model-claude-reconnect',
  'model-claude-not-eligible',
  'model-claude-member-required',
  'model-copilot-usage-limit',
  'model-copilot-reconnect',
  'model-copilot-not-eligible',
  'model-copilot-member-required',
]);
/** A non-model cause a failed attempt records, so a reply that cannot resume after tool calls can say why it stopped. */
function replyFailureCause(error: unknown): string | undefined {
  const code = typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined;
  if (code === '40P01' || code === '40001') return 'database-conflict';
  if (error instanceof Error && error.message === 'conversation-context-overflow') return 'context-limit';
  if (error instanceof SourceAuthorizationUnavailable && code === 'github-rate-limited') return code;
  if (code === 'tool-unavailable') return code;
  return undefined;
}
// A retry repeats the same tool request, so these causes end the turn.
const terminalReplyCauses = new Set(['tool-unavailable']);
export const conversationToolNameAllowed = (name: string) => /^[a-z][a-zA-Z0-9.]{0,63}$/.test(name);

export const modelFailureEndsTurn = (failure: string) => {
  const parsed = modelFailureSchema.safeParse(failure);
  return parsed.success && terminalModelFailures.has(parsed.data);
};
// A busy provider usually frees up within minutes, so these failures get more attempts: about three minutes of backoff, not 30 seconds.
const busyModelFailures = new Set(['model-rate-limit', 'model-overload']);
const attemptLimit = (code: string | null | undefined) => (code && busyModelFailures.has(code) ? 10 : 5);

// Renewed well inside the 60 second lease, so one slow renewal does not let it lapse.
const filesLeaseRenewMs = 20_000;
// How soon an external call learns its reply was stopped; each beat also renews the turn's lease.
const toolHeartbeatMs = 3_000;
// Reading a turn's files stops here; files not yet read are named for files.read instead of holding the reply.
const turnFilesDeadlineMs = 120_000;

export async function renewConversationReplyLease(
  tx: AuthorizationTransaction,
  fence: ReplyFence,
  leaseMs = 60_000,
): Promise<void> {
  // Match the executor's conversation-before-turn lock order.
  await tx.client.query(`SELECT id FROM ${table(tx, 'tf_conversations')} WHERE id=$1 FOR UPDATE`, [
    fence.conversationId,
  ]);
  const renewed = await tx.client.query(
    `UPDATE ${table(tx, 'tf_conversation_turns')} SET lease_until=clock_timestamp()+$5*interval '1 millisecond'
    WHERE id=$1 AND conversation_id=$2 AND generation=$3 AND attempt_epoch=$4
      AND status='processing' AND lease_until>clock_timestamp()`,
    [fence.turnId, fence.conversationId, fence.generation, fence.epoch, leaseMs],
  );
  if (!renewed.rowCount) throw new AccessDenied();
}

const replyTimingSchema = z.object({
  status: z.enum(['completed', 'failed', 'blocked', 'cancelled']),
  timing_requested_at: z.date().nullable().default(null),
  timing_started_at: z.date(),
  timing_claimed_at: z.date().nullable(),
  timing_finished_at: z.date(),
  timing_first_text_seconds: z.number().nullable(),
  timing_human_wait_seconds: z.number(),
  timing_external_wait_seconds: z.number(),
  timing_inactive_seconds: z.number(),
  timing_attempts: z.number().int(),
  error_code: z.string().nullable().default(null),
});

/** Notes the reply's final timing for `cloud_chat_reply_duration`; the timing trigger has already run in this transaction. */
async function noteReplyTiming(
  tx: AuthorizationTransaction & { commonVersion?: number },
  turnId: string,
  statuses: readonly string[] = ['completed', 'failed', 'blocked', 'cancelled'],
) {
  if (!chatReplyMeasured()) return;
  const requested = (tx.commonVersion ?? 0) >= 3;
  const row = replyTimingSchema.optional().parse(
    (
      await tx.client.query(
        `SELECT status,error_code,${requested ? 'timing_requested_at,' : ''}timing_started_at,timing_claimed_at,timing_finished_at,timing_first_text_seconds,
          timing_human_wait_seconds,timing_external_wait_seconds,timing_inactive_seconds,timing_attempts
        FROM ${table(tx, 'tf_conversation_turns')}
        WHERE id=$1 AND status=ANY($2::text[])
          AND timing_started_at IS NOT NULL AND timing_finished_at IS NOT NULL`,
        [turnId, statuses],
      )
    ).rows[0],
  );
  if (!row) return;
  // Only a failed reply reports its runtime, so a completed one costs no extra query.
  const slack =
    row.status === 'failed' &&
    Boolean(
      (
        await tx.client.query(
          `SELECT 1 FROM ${table(tx, 'tf_slack_dm_events')} WHERE turn_id=$1
          UNION ALL SELECT 1 FROM ${table(tx, 'tf_slack_default_turns')} s JOIN ${table(tx, 'tf_conversation_turns')} t ON t.conversation_id=s.conversation_id WHERE t.id=$1
          LIMIT 1`,
          [turnId],
        )
      ).rowCount,
    );
  noteChatReplyFinal(
    chatReplyFinal({
      status: row.status,
      requestedAt: row.timing_requested_at,
      startedAt: row.timing_started_at,
      claimedAt: row.timing_claimed_at,
      finishedAt: row.timing_finished_at,
      firstTextSeconds: row.timing_first_text_seconds,
      humanWaitSeconds: row.timing_human_wait_seconds,
      externalWaitSeconds: row.timing_external_wait_seconds,
      inactiveSeconds: row.timing_inactive_seconds,
      attempts: row.timing_attempts,
      errorCode: row.error_code,
      runtime: slack ? 'slack' : 'chat',
    }),
  );
}

async function changed(tx: AuthorizationTransaction, work: ReplyWork, settled = false) {
  await notifyConversationChange(tx, {
    workspaceId: work.workspaceId,
    conversationId: work.conversationId,
    turnId: work.turnId,
    settled,
  });
  if (settled) await noteReplyTiming(tx, work.turnId);
}

/** Ends a turn without an answer. Logged like a thrown reply failure, so every stopped reply has a matching error. */
async function failTurn(tx: AuthorizationTransaction, work: ReplyWork, code: string, stage: ReplyStage = 'context') {
  logStoppedTurn(code, stage);
  await tx.client.query(
    `UPDATE ${table(tx, 'tf_conversation_turns')} SET status='failed',lease_until=NULL,retry_at=NULL,error_code=$2 WHERE id=$1`,
    [work.turnId, code],
  );
  await interruptToolReceipts(tx, work.turnId, 'failed');
  await changed(tx, work, true);
}
const skillUnavailable = (tx: AuthorizationTransaction, work: ReplyWork) => failTurn(tx, work, 'skill-unavailable');
function logStoppedTurn(code: string, stage: ReplyStage) {
  const known = telemetryErrorCode(code);
  log('error', 'activity', 'call_failed', {
    operation: 'conversation.reply',
    'error.type': 'ReplyStopped',
    'error.code': known ?? 'unclassified',
    'error.stage': stage,
  });
  noteChatReplyCause(known);
}

export type ConversationPlanning = {
  allowsResearch(name: string, call: unknown): boolean;
  authorizeTool?: (tx: RuntimeTransaction, fence: ReplyFence, name: string, callId: string) => Promise<void>;
  recordToolTime?: (tx: RuntimeTransaction, callId: string, elapsedMilliseconds: number) => Promise<void>;
  context?: (tx: RuntimeTransaction, fence: ReplyFence) => Promise<string | null>;
  finish?: (
    tx: RuntimeTransaction,
    fence: ReplyFence,
  ) => Promise<{ kind: 'continue' } | { kind: 'complete'; text?: string }>;
  failure?: (error: unknown) => { code: 'plan-budget'; instruction: string } | null;
};

/**
 * Secret forms for private chats, supplied by the secrets service. The runtime only pauses and resumes the turn; it
 * never sees a value.
 */
export type ConversationSecrets = {
  enabled(): boolean;
  prepare(call: unknown): { ok: true; prompt: string; request: unknown } | { ok: false; result: unknown };
  create(
    tx: AuthorizationTransaction,
    input: {
      id: string;
      membershipId: string;
      origin: { kind: 'chat'; conversationId: string; turnId: string; conversationRequestId: string };
      request: unknown;
    },
  ): Promise<unknown>;
  list(tx: AuthorizationTransaction, membershipId: string, conversationId: string): Promise<unknown>;
};

export function createConversationExecutor(
  runtime: ConversationRuntime,
  reply?: ConversationReply,
  externalContext?: ExternalConversationContext,
  resumeExternal?: ResumeExternalAction,
  resumeMcp?: ResumeMcpAction,
  files?: FileContent,
  google?: GoogleFileReader,
  skills?: ChatSkills,
  compactor?: ConversationCompactor,
  planning?: ConversationPlanning,
  turnFiles?: TurnFiles,
  secrets?: ConversationSecrets,
  resumeApiCall?: ResumeApiCall,
  codingRuns?: { offered(workspaceId: string, membershipId: string): Promise<boolean>; resume?: ResumeCodingRun },
) {
  const resumeCodingRun = codingRuns?.resume;
  // Matches the durable replay rule in prepare: these chats store every tool receipt, so a turn can resume its model.
  const replayable = (chat: { slack: unknown; context: unknown }) =>
    Boolean(resumeMcp || resumeApiCall || resumeCodingRun) && !chat.slack && !chat.context;

  async function transaction<T>(workspaceId: string, operation: (tx: RuntimeTransaction) => Promise<T>) {
    return guardChatReplyFinal(() =>
      runtime.transaction(workspaceId, { minimum: 1, maximum: commonCompatibility.maximum }, async tx => {
        await lockAuthorization(tx);
        return operation(bindFileSources(tx));
      }),
    );
  }

  async function readableDrafts(tx: RuntimeTransaction, fence: ReplyFence, actor: HumanActor, turnId?: string) {
    const rows = z
      .array(
        z.object({
          id: uuidSchema,
          turn_id: uuidSchema,
          kind: z.string(),
          sources: conversationResultSchema.shape.sources,
        }),
      )
      .parse(
        (
          await tx.client.query(
            `SELECT d.id,d.turn_id,d.proposal->>'kind' AS kind,d.sources FROM ${table(tx, 'tf_chat_authoring_drafts')} d WHERE d.conversation_id=$1 AND d.membership_id=$2 AND d.user_id=$3
            AND ($4::uuid IS NULL OR d.turn_id=$4) AND NOT EXISTS (SELECT 1 FROM ${table(tx, 'tf_chat_authoring_decisions')} c WHERE c.draft_id=d.id)`,
            [fence.conversationId, actor.membershipId, actor.userId, turnId ?? null],
          )
        ).rows,
      );
    let readable = 0;
    for (const draft of rows)
      try {
        await requireChatReviewSources(tx, actor, draft.sources, draft.kind === 'row');
        readable++;
      } catch (error) {
        if (error instanceof SourceAuthorizationUnavailable) throw error;
        if (!(error instanceof AccessDenied)) throw error;
        await closeUnavailableDraft(tx, { ...fence, turnId: draft.turn_id }, actor, draft.id);
      }
    return { readable, unavailable: rows.length - readable };
  }

  /**
   * Keeps the turn's lease while `work` runs, since reading files can outlast one lease. Losing the lease aborts `work`
   * through its signal, so a stale attempt stops recognising, and billing, the rest of its files.
   */
  async function whileLeased<T>(fence: ReplyFence, work: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const lost = new AbortController();
    let renewing = false;
    const timer = setInterval(() => {
      if (renewing || lost.signal.aborted) return;
      renewing = true;
      transaction(fence.workspaceId, tx => renewConversationReplyLease(tx, fence))
        .catch(error => {
          // Any other failure is retried on the next tick; the lease outlasts two of them.
          if (error instanceof AccessDenied) lost.abort(new Error('conversation-turn-stale'));
        })
        .finally(() => {
          renewing = false;
        });
    }, filesLeaseRenewMs);
    try {
      const result = await work(lost.signal);
      lost.signal.throwIfAborted();
      return result;
    } catch (error) {
      if (lost.signal.aborted) throw lost.signal.reason;
      throw error;
    } finally {
      clearInterval(timer);
    }
  }

  const settlements = new Map<string, ReplySettlement>();
  const attempt = (fence: ReplyFence) => `${fence.turnId}:${fence.generation}:${fence.epoch}`;
  // The error code of the attempt before each claimed one; claiming clears the turn's code.
  const previousFailures = new Map<string, string>();
  /** Runs the attempt's final write: its body, then the registered credit settlement, in one transaction. */
  async function finalTransaction<T>(fence: ReplyFence, operation: (tx: RuntimeTransaction) => Promise<T>) {
    const result = await transaction(fence.workspaceId, async tx => {
      const result = await operation(tx);
      await settlements.get(attempt(fence))?.(tx);
      return result;
    });
    settlements.delete(attempt(fence));
    return result;
  }
  /** An attempt that ended without a final write (waiting, superseded or failed to fail) still settles its credits. */
  async function settleUnfinished(fence: ReplyFence) {
    const settle = settlements.get(attempt(fence));
    if (!settle) return;
    settlements.delete(attempt(fence));
    try {
      await transaction(fence.workspaceId, settle);
    } catch (error) {
      // The next attempt's start recovers an open hold, so a failed settlement is logged rather than raised.
      log('error', 'activity', 'call_failed', {
        operation: 'conversation.reply-settlement',
        'error.type': errorType(error),
      });
    }
  }

  async function root(tx: RuntimeTransaction, work: ReplyWork) {
    const { conversationId, turnId } = work;
    const chat = rootConversationSchema.parse(
      (
        await tx.client.query(
          `SELECT owner_user_id, owner_membership_id, next_message_sequence, title_manual, title_revision, project_id AS project_id FROM ${table(tx, 'tf_conversations')} WHERE id = $1 AND kind = 'private' FOR UPDATE`,
          [conversationId],
        )
      ).rows[0],
    );
    if (!chat) return null;
    if (!chat.project_id)
      try {
        await currentMember(tx, { kind: 'human', userId: chat.owner_user_id, membershipId: chat.owner_membership_id });
      } catch (error) {
        if (!(error instanceof AccessDenied)) throw error;
        const blocked = await tx.client.query(
          `UPDATE ${table(tx, 'tf_conversation_turns')} SET status = 'blocked', lease_until = NULL, retry_at = NULL, error_code = 'membership-removed', attempt_epoch = attempt_epoch + 1 WHERE conversation_id = $1 AND status NOT IN ('completed', 'cancelled', 'blocked') RETURNING id`,
          [conversationId],
        );
        for (const row of blocked.rows) await interruptToolReceipts(tx, uuidSchema.parse(row.id), 'blocked');
        if (blocked.rowCount) {
          await notifyConversationChange(tx, { workspaceId: work.workspaceId, conversationId, settled: true });
          await noteReplyTiming(tx, turnId);
        }
        return null;
      }
    try {
      const requester = await turnRequester(tx, conversationId, turnId);
      if (chat.project_id) await requireProjectAccess(tx, requester, chat.project_id);
      else if (requester.userId !== chat.owner_user_id || requester.membershipId !== chat.owner_membership_id)
        throw new AccessDenied();
      const external = Boolean(
        (
          await tx.client.query(`SELECT 1 FROM ${table(tx, 'tf_slack_default_turns')} WHERE conversation_id=$1`, [
            conversationId,
          ])
        ).rowCount,
      );
      if (external && !externalContext) throw new AccessDenied();
      const context = external && externalContext ? await externalContext(tx, work) : null;
      const slack = await requireSlackTurn(tx, requester, conversationId, turnId);
      const standalone = await standaloneTurn(tx, conversationId, turnId);
      if (slack && !standalone) {
        const prior = await tx.client.query(
          `SELECT r.sources FROM ${table(tx, 'tf_conversation_results')} r JOIN ${table(tx, 'tf_conversation_turns')} t ON t.id=r.turn_id WHERE r.conversation_id=$1 AND t.accepted_sequence<(SELECT accepted_sequence FROM ${table(tx, 'tf_conversation_turns')} WHERE id=$2)`,
          [conversationId, turnId],
        );
        for (const row of prior.rows) await requireResultSources(tx, requester, conversationId, row.sources);
      }
      return { ...chat, requester, slack, context, standalone };
    } catch (error) {
      if (!(error instanceof AccessDenied)) throw error;
      const blocked = await tx.client.query(
        `UPDATE ${table(tx, 'tf_conversation_turns')} SET status = 'blocked', lease_until = NULL, retry_at = NULL, error_code = 'requester-unavailable', attempt_epoch = attempt_epoch + 1 WHERE id = $1 AND conversation_id = $2 AND status NOT IN ('completed', 'cancelled', 'blocked')`,
        [turnId, conversationId],
      );
      if (blocked.rowCount) {
        await interruptToolReceipts(tx, turnId, 'blocked');
        await changed(tx, work, true);
      }
      return null;
    }
  }

  async function projectAudienceCanRead(
    tx: RuntimeTransaction,
    projectId: string,
    conversationId: string,
    sources: SourceDependency[],
  ) {
    for (const reader of await projectReaders(tx, projectId)) {
      try {
        await requireResultSources(tx, reader, conversationId, sources);
      } catch (error) {
        if (error instanceof AccessDenied) return false;
        throw error;
      }
    }
    return true;
  }

  async function head(tx: AuthorizationTransaction, conversationId: string) {
    return turnSchema.optional().parse(
      (
        await tx.client.query(
          `SELECT id, source_message_id, accepted_sequence, responder, status, attempt_epoch, attempts, generation, error_code, COALESCE((to_jsonb(t)->>'planning_mode')::boolean, false) AS planning_mode,
      COALESCE(lease_until > clock_timestamp(), false) AS lease_live,
      COALESCE(retry_at <= clock_timestamp(), true) AS retry_due
      FROM ${table(tx, 'tf_conversation_turns')} t WHERE conversation_id = $1 AND status NOT IN ('completed', 'cancelled', 'blocked') ORDER BY accepted_sequence LIMIT 1 FOR UPDATE`,
          [conversationId],
        )
      ).rows[0],
    );
  }

  async function claim(value: unknown): Promise<ReplyFence | null> {
    const work = replyWorkSchema.parse(value);
    return transaction(work.workspaceId, async tx => {
      const chat = await root(tx, work);
      if (!chat) return null;
      const turn = await head(tx, work.conversationId);
      if (
        !turn ||
        turn.id !== work.turnId ||
        turn.generation !== work.generation ||
        !['queued', 'processing'].includes(turn.status) ||
        turn.lease_live ||
        !turn.retry_due
      )
        return null;
      if (
        (
          await tx.client.query(
            `SELECT 1 FROM ${table(tx, 'tf_conversation_execution_steps')} s JOIN ${table(tx, 'tf_conversation_tool_calls')} c ON c.id=s.call_id WHERE s.turn_id=$1 AND c.tool='mcp.call' AND c.status='running'`,
            [turn.id],
          )
        ).rowCount
      ) {
        await tx.client.query(
          `UPDATE ${table(tx, 'tf_conversation_turns')} SET status='waiting',lease_until=NULL,error_code='mcp-action-waiting' WHERE id=$1`,
          [turn.id],
        );
        await changed(tx, work, true);
        return null;
      }
      if (
        resumeApiCall &&
        (
          await tx.client.query(
            `SELECT 1 FROM ${table(tx, 'tf_conversation_tool_calls')} c JOIN ${table(tx, 'tf_api_calls')} a ON a.id=c.id WHERE c.turn_id=$1 AND c.tool='api.request' AND c.status='running'`,
            [turn.id],
          )
        ).rowCount
      ) {
        await tx.client.query(
          `UPDATE ${table(tx, 'tf_conversation_turns')} SET status='waiting',lease_until=NULL,error_code='api-call-waiting' WHERE id=$1`,
          [turn.id],
        );
        await changed(tx, work, true);
        return null;
      }
      if (
        resumeCodingRun &&
        (
          await tx.client.query(
            `SELECT 1 FROM ${table(tx, 'tf_conversation_tool_calls')} c JOIN ${table(tx, 'tf_coding_runs')} r ON r.id=c.id WHERE c.turn_id=$1 AND c.tool='coding.run' AND c.status='running'`,
            [turn.id],
          )
        ).rowCount
      ) {
        await tx.client.query(
          `UPDATE ${table(tx, 'tf_conversation_turns')} SET status='waiting',lease_until=NULL,error_code='coding-run-waiting' WHERE id=$1`,
          [turn.id],
        );
        await changed(tx, work, true);
        return null;
      }
      // A replayable chat waits only on a send still in flight; a settled send replays from its stored receipt.
      if (
        (
          await tx.client.query(
            replayable(chat)
              ? `SELECT 1 FROM ${table(tx, 'tf_slack_conversation_actions')} a JOIN ${table(tx, 'tf_conversation_tool_calls')} c ON c.id=a.id WHERE a.turn_id=$1 AND c.status='running'`
              : `SELECT 1 FROM ${table(tx, 'tf_slack_conversation_actions')} WHERE turn_id=$1`,
            [turn.id],
          )
        ).rowCount
      ) {
        await tx.client.query(
          `UPDATE ${table(tx, 'tf_conversation_turns')} SET status='waiting',lease_until=NULL,error_code='slack-action-waiting' WHERE id=$1`,
          [turn.id],
        );
        await changed(tx, work, true);
        return null;
      }
      if (
        chat.slack &&
        (
          await tx.client.query(`SELECT 1 FROM ${table(tx, 'tf_slack_dm_events')} WHERE turn_id=$1 AND model_started`, [
            turn.id,
          ])
        ).rowCount
      ) {
        await tx.client.query(
          `UPDATE ${table(tx, 'tf_conversation_turns')} SET status='blocked',lease_until=NULL,retry_at=NULL,error_code='slack-execution-unknown' WHERE id=$1`,
          [turn.id],
        );
        await changed(tx, work, true);
        return null;
      }
      await interruptToolReceipts(tx, turn.id, 'failed');
      if (turn.attempts >= attemptLimit(turn.error_code)) {
        await tx.client.query(
          `UPDATE ${table(tx, 'tf_conversation_turns')} SET status = 'failed', lease_until = NULL, retry_at = NULL, error_code = 'attempts-exhausted' WHERE id = $1`,
          [turn.id],
        );
        await changed(tx, work, true);
        return null;
      }
      const epoch = turn.attempt_epoch + 1;
      try {
        await requireCredits(tx);
      } catch (error) {
        if (!(error instanceof CreditsExhausted)) throw error;
        await tx.client.query(
          `UPDATE ${table(tx, 'tf_conversation_turns')} SET status='failed',lease_until=NULL,retry_at=NULL,error_code='credits-exhausted' WHERE id=$1`,
          [turn.id],
        );
        await changed(tx, work, true);
        return null;
      }
      // The latest attempt's trace: an operator looks it up from the chat, so no id goes into telemetry.
      const traced = activeTrace();
      const traceColumns = tx.commonVersion >= 2;
      const previousFailure = z
        .string()
        .nullable()
        .parse(
          (await tx.client.query(`SELECT error_code FROM ${table(tx, 'tf_conversation_turns')} WHERE id=$1`, [turn.id]))
            .rows[0]?.error_code ?? null,
        );
      await tx.client.query(
        `UPDATE ${table(tx, 'tf_conversation_turns')} SET status = 'processing', attempt_epoch = $2, attempts = attempts + 1, lease_until = clock_timestamp() + interval '60 seconds', retry_at = NULL, error_code = NULL${traceColumns ? ', trace_id = $3, trace_sampled = $4' : ''} WHERE id = $1`,
        traceColumns ? [turn.id, epoch, traced?.traceId ?? null, traced?.sampled ?? null] : [turn.id, epoch],
      );
      await changed(tx, work);
      const claimed = { ...work, epoch };
      previousFailures.delete(attempt(claimed));
      if (previousFailure) previousFailures.set(attempt(claimed), previousFailure);
      return claimed;
    });
  }

  async function guarded<T>(
    fence: ReplyFence,
    operation: (tx: RuntimeTransaction, chat: { next_message_sequence: number }) => Promise<T>,
  ): Promise<T | 'stale'> {
    return transaction(fence.workspaceId, async tx => {
      const chat = await root(tx, fence);
      if (!chat) return 'stale';
      const turn = await head(tx, fence.conversationId);
      if (
        !turn ||
        turn.id !== fence.turnId ||
        turn.generation !== fence.generation ||
        turn.attempt_epoch !== fence.epoch ||
        turn.status !== 'processing' ||
        !turn.lease_live
      )
        return 'stale';
      return operation(tx, chat);
    });
  }

  async function bumpSequence(tx: RuntimeTransaction, conversationId: string) {
    await tx.client.query(
      `UPDATE ${table(tx, 'tf_conversations')} SET next_message_sequence = next_message_sequence + 1 WHERE id = $1`,
      [conversationId],
    );
  }

  async function finishTurn(tx: RuntimeTransaction, fence: ReplyFence, messageId: string) {
    await tx.client.query(
      `UPDATE ${table(tx, 'tf_conversation_turns')} SET status = 'completed', response_message_id = $2, lease_until = NULL, retry_at = NULL, error_code = NULL WHERE id = $1`,
      [fence.turnId, messageId],
    );
    await interruptToolReceipts(tx, fence.turnId, 'failed');
    await bumpSequence(tx, fence.conversationId);
    await changed(tx, fence, true);
    const next = await head(tx, fence.conversationId);
    if (next)
      await tx.client.query(
        `INSERT INTO ${table(tx, 'tf_conversation_outbox')} (turn_id, conversation_id, generation) VALUES ($1,$2,$3) ON CONFLICT (turn_id, generation) DO UPDATE SET next_attempt_at = clock_timestamp(), dispatched_at = NULL`,
        [next.id, fence.conversationId, next.generation],
      );
  }

  type CompactionSource = {
    model: string;
    messages: ContextMessage[];
    project?: ProjectContext | undefined;
    generateTitle: boolean;
    timeZone: string | null;
    inherited: SourceDependency[];
    /** Chat recall on Keep is on: messages this compaction covers are queued for Keep. */
    keepRecall?: boolean;
  };
  const rethrown = (error: unknown) =>
    error instanceof CreditsExhausted ||
    error instanceof CreditAttemptAlreadyDispatched ||
    error instanceof AccessDenied;
  const latestSequence = (messages: readonly ContextMessage[]) =>
    messages.reduce<number | null>(
      (latest, message) => (latest === null || message.acceptedSequence > latest ? message.acceptedSequence : latest),
      null,
    );
  const protectedWording = (
    previous: readonly { id: string; text: string }[],
    summary: WorkingSummary,
    covered: readonly ContextMessage[],
  ) => {
    const known = new Map([
      ...previous.map(item => [item.id, item.text] as const),
      ...covered.filter(message => message.role === 'user').map(message => [message.id, message.text] as const),
    ]);
    const ids = [...new Set([...previous.map(item => item.id), ...summary.protectedMessageIds])]
      .filter(id => known.get(id))
      .slice(0, 32);
    return ids.map(id => ({ id, text: known.get(id)! }));
  };

  /**
   * Applies cleanup, then a rolling summary, when the measured next request crosses the workspace trigger. Returns the
   * model context or 'stale'. Size never stops the reply: a request that does not fit the window is compacted even when
   * automatic compaction is off or paused, and when no summary makes it fit, the oldest messages are left out behind a
   * note that `conversation.messages.read` can reread them.
   */
  async function automaticContext(
    fence: ReplyFence,
    source: CompactionSource,
    state: NonNullable<Awaited<ReturnType<typeof compactionSnapshot>>>,
    policy: EffectiveCompactionPolicy,
    compactor: ConversationCompactor,
    render: (messages: readonly ContextMessage[], cleaned: ReadonlySet<string>) => ChatMessage[],
    hasFile: (id: string) => boolean,
    tail: readonly ChatMessage[],
    recalled: readonly ChatMessage[] = [],
  ): Promise<ChatMessage[] | 'stale'> {
    let summary = state.summary;
    let wording = state.wording;
    const cleaned = new Set<string>();
    const omitted: string[] = [];
    const current = source.messages.at(-1)!;
    const prior = source.messages.slice(0, -1);
    const shown = () =>
      source.messages.filter(
        message =>
          message === current ||
          ((!summary || message.acceptedSequence > summary.coveredThrough) && !omitted.includes(message.id)),
      );
    const build = () =>
      observeChatDetailSync('render', () => [
        ...(summary ? [summaryBlock(summary.summary, wording), ...recalled] : []),
        ...(omitted.length ? [omittedBlock(omitted)] : []),
        ...render(shown(), cleaned),
        ...tail,
      ]);
    const measure = (messages: ChatMessage[]) =>
      observeChatDetail('context-measure', () =>
        compactor.measure({
          fence,
          model: source.model,
          messages,
          ...(source.project ? { project: source.project } : {}),
          generateTitle: source.generateTitle,
          timeZone: source.timeZone,
        }),
      );
    const fits = (measured: ContextMeasure) => measured.tokens <= measured.window;
    let context = build();
    const before = await measure(context);
    if (!before) return context;
    const threshold = Math.floor((before.window * policy.triggerPercent) / 100);
    if (before.tokens < threshold && !state.requested) return context;
    const latest = latestSequence(prior);
    /**
     * The last resort when nothing else fits: leaves out the oldest shown messages, keeping the current message and the
     * latest completed exchange, until the request is within the target or at least the window. The latest exchange
     * goes last. Nothing is deleted; each left-out message stays readable by ID.
     */
    const trim = async () => {
      const goal = Math.floor((before.window * policy.targetPercent) / 100);
      let measured = await measure(context);
      for (const keepLatest of [true, false]) {
        for (let pass = 0; measured && measured.tokens > goal && pass < 8; pass++) {
          const candidates = shown().filter(
            message => message !== current && !(keepLatest && message.acceptedSequence === latest),
          );
          if (!candidates.length) break;
          let excess = measured.tokens - goal;
          for (const message of candidates) {
            omitted.push(message.id);
            excess -= Math.ceil(Buffer.byteLength(message.text) / 4) + 8;
            if (excess <= 0) break;
          }
          context = build();
          measured = await measure(context);
        }
        if (!measured || fits(measured)) break;
      }
      return context;
    };
    // An earlier attempt of this turn already compacted; it only needs to fit now.
    if (state.completed) return fits(before) ? context : trim();
    // Paused or disabled automatic compaction still compacts once when the request would not fit at all.
    if (!state.requested && (!policy.automatic || breakerOpen(state.breaker)) && fits(before)) return context;
    const record: CompactionRecord = {
      id: randomUUID(),
      conversationId: fence.conversationId,
      turnId: fence.turnId,
      trigger: state.requested ? 'manual' : 'automatic',
      state: 'failed',
      previousId: summary?.compactionId ?? null,
      coveredThrough: null,
      policyRevision: policy.revision,
      familyId: null,
      fallbackFrom: null,
      before,
      afterTokens: null,
      triggerPercent: policy.triggerPercent,
      targetPercent: policy.targetPercent,
      errorCode: null,
    };
    const persist = async (
      outcome: 'effective' | 'ineffective' | CompactionError,
      next?: { summary: WorkingSummary; coveredThrough: number; protectedIds: string[] },
    ) =>
      guarded(fence, async (tx, chat) => {
        await insertCompaction(tx, record);
        if (
          next &&
          !(await replaceWorkingSummary(tx, {
            conversationId: fence.conversationId,
            compactionId: record.id,
            expectedPrevious: record.previousId,
            coveredThrough: next.coveredThrough,
            summary: next.summary,
            protectedMessageIds: next.protectedIds,
            sources: source.inherited,
          }))
        )
          throw new Error('conversation-turn-stale');
        if (next && source.keepRecall) await queueCompactedMessages(tx, fence.conversationId, next.coveredThrough);
        await recordCleanups(tx, fence.conversationId, record.id, [...cleaned]);
        if (!state.requested) await updateBreaker(tx, fence.conversationId, outcome);
        await insertStatusMessage(tx, fence.conversationId, chat.next_message_sequence, record.id);
        await bumpSequence(tx, fence.conversationId);
        await changed(tx, fence);
      });
    const failed = async (code: CompactionError) => {
      Object.assign(record, { state: 'failed', errorCode: code, afterTokens: null });
      summary = state.summary;
      wording = state.wording;
      context = build();
      if ((await persist(code)) === 'stale') return 'stale' as const;
      return fits(before) ? context : trim();
    };
    // Source-backed cleanup first: older file contents leave context while their originals stay attached to the message.
    for (const message of prior)
      if (latest !== null && message.acceptedSequence < latest && hasFile(message.id)) cleaned.add(message.id);
    if (cleaned.size) {
      context = build();
      const after = await measure(context);
      if (after && after.tokens < threshold && fits(after) && !state.requested) {
        Object.assign(record, { state: 'cleaned', afterTokens: after.tokens });
        return (await persist('effective')) === 'stale' ? 'stale' : context;
      }
    }
    const covered = prior.filter(message => latest !== null && message.acceptedSequence < latest && message.text);
    if (!covered.length) {
      if (!cleaned.size) return failed('compaction-ineffective');
      const after = await measure(context);
      Object.assign(record, { state: 'cleaned', afterTokens: after?.tokens ?? null });
      if ((await persist(after && after.tokens < threshold ? 'effective' : 'ineffective')) === 'stale') return 'stale';
      return !after || fits(after) ? context : trim();
    }
    if (!policy.families.length) return failed('compaction-model-unavailable');
    let result: Awaited<ReturnType<typeof summarize>>;
    try {
      result = await summarize(compactor, fence, policy.families, summary?.summary ?? null, covered);
    } catch (error) {
      if (rethrown(error)) throw error;
      return failed(compactionFailure(error));
    }
    const coveredThrough = Math.max(...covered.map(message => message.acceptedSequence), summary?.coveredThrough ?? 0);
    wording = protectedWording(state.wording, result.summary, covered);
    summary = {
      compactionId: record.id,
      revision: (summary?.revision ?? 0) + 1,
      coveredThrough,
      summary: result.summary,
      protectedMessageIds: wording.map(item => item.id),
      sources: source.inherited,
    };
    context = build();
    const after = await measure(context);
    Object.assign(record, {
      state: 'compacted',
      coveredThrough,
      familyId: result.familyId,
      fallbackFrom: result.fallbackFrom,
      afterTokens: after?.tokens ?? null,
    });
    if (
      (await persist(after && after.tokens < threshold ? 'effective' : 'ineffective', {
        summary: result.summary,
        coveredThrough,
        protectedIds: summary.protectedMessageIds,
      })) === 'stale'
    )
      return 'stale';
    return !after || fits(after) ? context : trim();
  }

  /** A `/compact` turn: compacts everything before the latest completed exchange and writes a separate handoff. It never calls the chat responder. */
  /**
   * Passages of the chat's compacted messages that Keep finds for the newest message, as one labelled block. Only
   * messages the requester may still read are kept. Recall is best effort: any failure is logged and leaves it out.
   */
  async function recallEarlier(
    fence: ReplyFence,
    query: string,
    verbatim: readonly { id: string }[],
  ): Promise<ChatMessage[]> {
    try {
      if (!(await transaction(fence.workspaceId, tx => keepSentThrough(tx, fence.conversationId)))) return [];
      const excerpts = await searchEarlierMessages({
        workspaceId: fence.workspaceId,
        conversationId: fence.conversationId,
        query,
        exclude: new Set(verbatim.map(item => item.id)),
      });
      if (!excerpts.length) return [];
      const visible = await transaction(fence.workspaceId, async tx => {
        const actor = await turnRequester(tx, fence.conversationId, fence.turnId);
        const roles = new Map<string, 'user' | 'assistant' | null>();
        for (const messageId of new Set(excerpts.map(excerpt => excerpt.messageId))) {
          try {
            roles.set(
              messageId,
              (await readConversationMessage(tx, actor, fence.conversationId, messageId))?.result.role ?? null,
            );
          } catch (error) {
            if (!(error instanceof AccessDenied)) throw error;
            roles.set(messageId, null);
          }
        }
        return excerpts.flatMap(excerpt => {
          const role = roles.get(excerpt.messageId);
          return role ? [{ ...excerpt, role }] : [];
        });
      });
      return visible.length ? [recalledBlock(visible)] : [];
    } catch (error) {
      log('warn', 'dependency', 'call_failed', {
        ...errorAttributes(error),
        operation: 'keep.chat.recall',
        outcome: 'failed',
      });
      return [];
    }
  }

  async function compactTurn(
    fence: ReplyFence,
    source: CompactionSource & {
      requester: HumanActor;
      compaction: Awaited<ReturnType<typeof compactionSnapshot>> | null;
    },
    command: { prompt: string | null; compactionId: string | null },
    policy: EffectiveCompactionPolicy,
    compactor: ConversationCompactor,
  ): Promise<'completed' | 'stale'> {
    const state = source.compaction;
    if (!state) return 'stale';
    const prior = source.messages.slice(0, -1);
    const latest = latestSequence(prior);
    const recent = prior.filter(message => message.acceptedSequence === latest && message.text);
    const prompt = command.prompt ?? policy.outputPrompt;
    const writeHandoff = async (summary: WorkingSummary | null, format: string | null) => {
      if (!policy.families.length)
        return { status: 'failed' as const, errorCode: 'compaction-model-unavailable' as CompactionError };
      try {
        return {
          status: 'completed' as const,
          ...(await handoff(compactor, fence, policy.families, format, summary, recent)),
        };
      } catch (error) {
        if (rethrown(error)) throw error;
        return { status: 'failed' as const, errorCode: compactionFailure(error) };
      }
    };
    const respond = (tx: RuntimeTransaction, chat: { next_message_sequence: number }, compactionId: string) =>
      insertStatusMessage(tx, fence.conversationId, chat.next_message_sequence, compactionId).then(id =>
        finishTurn(tx, fence, id),
      );
    if (command.compactionId) {
      const retryId = command.compactionId;
      const target = await guarded(fence, async tx => {
        const row = z
          .object({ prompt: z.string().nullable() })
          .optional()
          .parse(
            (
              await tx.client.query(
                `SELECT h.prompt FROM ${table(tx, 'tf_conversation_compactions')} c
        LEFT JOIN ${table(tx, 'tf_conversation_handoffs')} h ON h.compaction_id=c.id
        WHERE c.conversation_id=$1 AND c.id=$2`,
                [fence.conversationId, retryId],
              )
            ).rows[0],
          );
        if (!row) return null;
        const summary = (await readWorkingSummary(tx, fence.conversationId, retryId)) ?? state.summary;
        const sources = summary?.sources ?? [];
        return {
          ...row,
          summary: summary?.summary ?? null,
          sources,
          readable: await canReadToolDetails(
            tx,
            source.requester,
            sources,
            null,
            source.project ? fence.conversationId : undefined,
          ),
        };
      });
      if (target === 'stale') return 'stale';
      if (!target) {
        await guarded(fence, tx => failTurn(tx, fence, 'compaction-not-found', 'compaction'));
        return 'stale';
      }
      const written = target.readable
        ? await writeHandoff(target.summary, target.prompt ?? prompt)
        : { status: 'failed' as const, errorCode: 'handoff-unavailable' as const };
      const done = await guarded(fence, async (tx, chat) => {
        await tx.client.query(
          `INSERT INTO ${table(tx, 'tf_conversation_handoffs')} AS h (compaction_id, conversation_id, status, prompt, text, model_family_id, fallback_from_family_id, error_code, attempts, sources)
          VALUES ($1,$2,$3,$4,$5,$6,$7,$8,1,$9) ON CONFLICT (compaction_id) DO UPDATE SET status=EXCLUDED.status, text=EXCLUDED.text, model_family_id=EXCLUDED.model_family_id,
          fallback_from_family_id=EXCLUDED.fallback_from_family_id, error_code=EXCLUDED.error_code, attempts=h.attempts+1, sources=EXCLUDED.sources, updated_at=clock_timestamp()`,
          [
            retryId,
            fence.conversationId,
            written.status,
            target.prompt ?? prompt,
            written.status === 'completed' ? written.text : null,
            written.status === 'completed' ? written.familyId : null,
            written.status === 'completed' ? written.fallbackFrom : null,
            written.status === 'failed' ? written.errorCode : null,
            JSON.stringify(mergeSources([...source.inherited, ...target.sources])),
          ],
        );
        await respond(tx, chat, retryId);
      });
      return done === 'stale' ? 'stale' : 'completed';
    }
    const covered = prior.filter(message => latest !== null && message.acceptedSequence < latest && message.text);
    const measure = (messages: ChatMessage[]) =>
      observeChatDetail('context-measure', () =>
        compactor.measure({
          fence,
          model: source.model,
          messages,
          ...(source.project ? { project: source.project } : {}),
          generateTitle: false,
          timeZone: source.timeZone,
        }),
      );
    const render = (summary: WorkingSummary | null, wording: readonly { id: string; text: string }[], from: number) =>
      observeChatDetailSync('render', () => [
        ...(summary ? [summaryBlock(summary, wording)] : []),
        ...prior
          .filter(message => message.acceptedSequence > from && message.text)
          .map(({ role, text }) => ({ role, text })),
      ]);
    const before = await measure(
      render(state.summary?.summary ?? null, state.wording, state.summary?.coveredThrough ?? 0),
    );
    const record: CompactionRecord = {
      id: randomUUID(),
      conversationId: fence.conversationId,
      turnId: fence.turnId,
      trigger: 'manual',
      state: 'unchanged',
      previousId: state.summary?.compactionId ?? null,
      coveredThrough: null,
      policyRevision: policy.revision,
      familyId: null,
      fallbackFrom: null,
      before,
      afterTokens: before?.tokens ?? null,
      triggerPercent: policy.triggerPercent,
      targetPercent: policy.targetPercent,
      errorCode: null,
    };
    let next: { summary: WorkingSummary; coveredThrough: number; wording: { id: string; text: string }[] } | null =
      null;
    if (covered.length && !policy.families.length)
      Object.assign(record, { state: 'failed', errorCode: 'compaction-model-unavailable' });
    else if (covered.length)
      try {
        const result = await summarize(compactor, fence, policy.families, state.summary?.summary ?? null, covered);
        const coveredThrough = Math.max(
          ...covered.map(message => message.acceptedSequence),
          state.summary?.coveredThrough ?? 0,
        );
        next = {
          summary: result.summary,
          coveredThrough,
          wording: protectedWording(state.wording, result.summary, covered),
        };
        const after = await measure(render(next.summary, next.wording, coveredThrough));
        Object.assign(record, {
          state: 'compacted',
          coveredThrough,
          familyId: result.familyId,
          fallbackFrom: result.fallbackFrom,
          afterTokens: after?.tokens ?? null,
        });
      } catch (error) {
        if (rethrown(error)) throw error;
        Object.assign(record, { state: 'failed', errorCode: compactionFailure(error) });
      }
    const handoffSummary = next?.summary ?? state.summary?.summary ?? null;
    const written = handoffSummary || recent.length ? await writeHandoff(handoffSummary, prompt) : null;
    const done = await guarded(fence, async (tx, chat) => {
      await insertCompaction(tx, record);
      if (
        next &&
        !(await replaceWorkingSummary(tx, {
          conversationId: fence.conversationId,
          compactionId: record.id,
          expectedPrevious: record.previousId,
          coveredThrough: next.coveredThrough,
          summary: next.summary,
          protectedMessageIds: next.wording.map(item => item.id),
          sources: source.inherited,
        }))
      )
        throw new Error('conversation-turn-stale');
      if (next && source.keepRecall) await queueCompactedMessages(tx, fence.conversationId, next.coveredThrough);
      if (written)
        await tx.client.query(
          `INSERT INTO ${table(tx, 'tf_conversation_handoffs')} (compaction_id, conversation_id, status, prompt, text, model_family_id, fallback_from_family_id, error_code, attempts, sources) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,1,$9)`,
          [
            record.id,
            fence.conversationId,
            written.status,
            prompt,
            written.status === 'completed' ? written.text : null,
            written.status === 'completed' ? written.familyId : null,
            written.status === 'completed' ? written.fallbackFrom : null,
            written.status === 'failed' ? written.errorCode : null,
            JSON.stringify(mergeSources(source.inherited)),
          ],
        );
      await respond(tx, chat, record.id);
    });
    return done === 'stale' ? 'stale' : 'completed';
  }

  /** `onTitle` hears, after delivery commits, that this reply's chat still needs its first generated title. */
  async function complete(value: unknown, onTitle?: TitleListener): Promise<'completed' | 'stale' | 'retry'> {
    const fence = fenceSchema.parse(value);
    const previousFailure = previousFailures.get(attempt(fence));
    previousFailures.delete(attempt(fence));
    const source = await staged('context', () =>
      observeChatDetail('history', () =>
        transaction(fence.workspaceId, async tx => {
          const chat = await root(tx, fence);
          if (!chat) return null;
          const turn = await head(tx, fence.conversationId);
          if (
            !turn ||
            turn.id !== fence.turnId ||
            turn.generation !== fence.generation ||
            turn.attempt_epoch !== fence.epoch ||
            turn.status !== 'processing' ||
            !turn.lease_live
          )
            return null;
          const currentMessage = historySchema.element.parse(
            (
              await tx.client.query(
                `SELECT $2::uuid AS id, 'user' AS role, $3::integer AS "acceptedSequence",
        COALESCE(string_agg(${modelPartText}, '' ORDER BY p.ordinal) FILTER (WHERE p.kind IN ('text', 'layout-action')), '') AS text
        FROM ${table(tx, 'tf_conversation_parts')} p WHERE p.conversation_id = $1 AND p.message_id = $2`,
                [fence.conversationId, turn.source_message_id, turn.accepted_sequence],
              )
            ).rows[0],
          );
          const currentGenerated = (await generatedMessageSources(tx, fence.conversationId, [currentMessage.id])).get(
            currentMessage.id,
          );
          if (
            currentGenerated &&
            !(await canReadToolDetails(
              tx,
              chat.requester,
              chat.context?.kind === 'channel'
                ? currentGenerated.filter(source => source.kind !== 'shared-slack-turn')
                : currentGenerated,
              null,
              chat.project_id ? fence.conversationId : undefined,
            ))
          )
            throw new AccessDenied();
          const managed = Boolean(compactor) && !chat.slack && !chat.context && !chat.standalone;
          const compaction = managed
            ? await compactionSnapshot(tx, fence.conversationId, fence.turnId, turn.source_message_id)
            : null;
          if (!compaction && (await compactCommand(tx, fence.conversationId, turn.source_message_id))) {
            await failTurn(tx, fence, 'compaction-unavailable');
            return null;
          }
          // Slack and external-context chats keep no working summary, but a long reply still compacts its own tool
          // results with the workspace policy.
          const compactionPolicy = compactor ? await compactor.policy(tx) : null;
          const summarySources: SourceDependency[] = [];
          if (compaction?.summary)
            try {
              if (
                !(await canReadToolDetails(
                  tx,
                  chat.requester,
                  compaction.summary.sources,
                  null,
                  chat.project_id ? fence.conversationId : undefined,
                ))
              )
                throw new AccessDenied();
              if (chat.project_id)
                await requireResultSources(tx, chat.requester, fence.conversationId, compaction.summary.sources);
              await requireGitHubSources(tx, chat.requester, compaction.summary.sources);
              await requireGoogleSources(tx, chat.requester, compaction.summary.sources);
              await requireReplyMcpSources(tx, chat.requester, fence.conversationId, compaction.summary.sources);
              await requireKnowledgeSources(tx, chat.requester, compaction.summary.sources);
              await requireWorkflowSources(tx, chat.requester, compaction.summary.sources);
              await requireGoogleFileSources(tx, chat.requester, compaction.summary.sources);
              summarySources.push(...compaction.summary.sources);
            } catch (error) {
              if (!(error instanceof AccessDenied)) throw error;
              // An unreadable summary leaves context; the covered messages return so their own checks apply.
              compaction.summary = null;
              compaction.wording = [];
            }
          const planningContext =
            !chat.slack && !chat.context && !chat.standalone ? await planning?.context?.(tx, fence) : null;
          const requested = await requestedSkill(tx, fence.conversationId, turn.source_message_id);
          let invoked: InvokedSkill | null = null;
          if (requested) {
            if (!skills) throw new Error('conversation-skills-unavailable');
            invoked = chat.project_id ? null : await skills.resolve(tx, chat.requester, requested);
            if (!invoked) {
              await skillUnavailable(tx, fence);
              return null;
            }
          }
          const planningSkill =
            (turn.planning_mode || planningContext) && invoked?.skillId !== 'planning'
              ? await skills?.resolve(tx, chat.requester, { skillId: 'planning', revision: 'latest' })
              : null;
          const packageSkill =
            !chat.slack &&
            !chat.context &&
            !chat.project_id &&
            invoked?.skillId !== 'package-install' &&
            marketplacePackagesInPrompt(currentMessage.text).length > 0
              ? await skills?.resolve(tx, chat.requester, { skillId: 'package-install', revision: 'latest' })
              : null;
          if (turn.planning_mode && !planningSkill && invoked?.skillId !== 'planning') {
            await skillUnavailable(tx, fence);
            return null;
          }
          const messages: z.infer<typeof historySchema> = chat.standalone
            ? []
            : priorHistorySchema
                .parse(
                  (
                    await tx.client.query(
                      `WITH prior AS (
        SELECT id, source_message_id, response_message_id, accepted_sequence, status = 'cancelled' AS stopped FROM ${table(tx, 'tf_conversation_turns')}
        WHERE conversation_id = $1 AND accepted_sequence < (SELECT accepted_sequence FROM ${table(tx, 'tf_conversation_turns')} WHERE id = $2)
        AND accepted_sequence>=COALESCE((SELECT context_start FROM ${table(tx, 'tf_github_chat_selection')} WHERE conversation_id=$1),1)
        AND NOT EXISTS (SELECT 1 FROM ${table(tx, 'tf_conversation_parts')} c WHERE c.conversation_id=$1 AND c.message_id=source_message_id AND c.kind='compact') AND accepted_sequence>$3
      ), exchanges AS (
        SELECT source_message_id AS message_id, accepted_sequence, stopped FROM prior
        UNION ALL SELECT response_message_id, accepted_sequence, false FROM prior WHERE response_message_id IS NOT NULL
        UNION ALL SELECT r.message_id, t.accepted_sequence, false FROM prior t
          JOIN ${table(tx, 'tf_conversation_results')} r ON r.turn_id = t.id AND r.conversation_id = $1 WHERE t.stopped
        UNION ALL SELECT p.message_id, t.accepted_sequence, false FROM prior t
          JOIN ${table(tx, 'tf_internal_conversations')} i ON i.origin_turn_id = t.id AND i.origin_conversation_id = $1
          JOIN ${table(tx, 'tf_internal_publications')} p ON p.internal_id = i.id AND p.conversation_id = $1
        UNION SELECT p.message_id, t.accepted_sequence, false FROM prior t
          JOIN ${table(tx, 'tf_conversation_requests')} r ON r.turn_id = t.id AND r.conversation_id = $1
          LEFT JOIN ${table(tx, 'tf_conversation_responses')} a ON a.request_id = r.id AND a.conversation_id = $1
          JOIN ${table(tx, 'tf_conversation_parts')} p ON p.conversation_id = $1 AND (p.request_id = r.id OR p.response_id = a.id)
        UNION SELECT p.message_id, t.accepted_sequence, false FROM prior t
          JOIN ${table(tx, 'tf_conversation_approval_requests')} r ON r.turn_id = t.id AND r.conversation_id = $1
          JOIN ${table(tx, 'tf_conversation_parts')} p ON p.conversation_id = $1 AND p.approval_id = r.id
      ) SELECT m.id, CASE m.author_kind WHEN 'human' THEN 'user' ELSE 'assistant' END AS role, e.accepted_sequence AS "acceptedSequence",
        COALESCE(string_agg(${modelPartText}, '' ORDER BY p.ordinal) FILTER (WHERE p.kind IN ('text', 'layout', 'layout-action')), '') AS text, bool_or(e.stopped) AS stopped,
        COALESCE((SELECT jsonb_agg(jsonb_build_object('table',g.definition->>'label','input',d.proposal->'input'))
          FROM ${table(tx, 'tf_chat_authoring_drafts')} d
          JOIN ${table(tx, 'tf_conversation_turns')} t ON t.id=d.turn_id AND t.response_message_id=m.id
          JOIN ${table(tx, 'tf_table_generations')} g ON g.table_id::text=d.proposal->'input'->>'tableId' AND g.state='active'
          WHERE d.conversation_id=m.conversation_id AND d.proposal->>'kind'='row'), '[]'::jsonb) AS "rowReviews"
        FROM exchanges e JOIN ${table(tx, 'tf_conversation_messages')} m ON m.id = e.message_id AND m.conversation_id = $1
        LEFT JOIN ${table(tx, 'tf_conversation_parts')} p ON p.message_id = m.id
        GROUP BY m.id, e.accepted_sequence ORDER BY e.accepted_sequence DESC, m.sequence DESC LIMIT ${compaction ? 2000 : 39}`,
                      [fence.conversationId, fence.turnId, compaction?.summary?.coveredThrough ?? 0],
                    )
                  ).rows,
                )
                .map(({ stopped, ...message }) =>
                  stopped ? { ...message, text: stoppedRequest(message.text) } : message,
                )
                .reverse();
          messages.push(currentMessage);
          // Only the requester's own references authorize reads for this request; newest first, so the current message wins the file budget.
          const fileReferences = z.array(storedReferenceSchema).parse(
            (
              await tx.client.query(
                `SELECT p.kind,p.message_id AS "messageId",p.file_id AS "fileId",p.google_file AS google FROM ${table(tx, 'tf_conversation_parts')} p
        JOIN ${table(tx, 'tf_conversation_messages')} m ON m.id=p.message_id AND m.conversation_id=p.conversation_id
        WHERE p.conversation_id=$1 AND p.kind IN ('file','google-file') AND p.message_id=ANY($2::uuid[]) AND m.author_kind='human' AND m.membership_id=$3 ORDER BY m.sequence DESC,p.ordinal`,
                [fence.conversationId, messages.map(message => message.id), chat.requester.membershipId],
              )
            ).rows.map(row =>
              row.kind === 'file'
                ? { kind: row.kind, messageId: row.messageId, fileId: row.fileId }
                : { kind: row.kind, messageId: row.messageId, google: row.google },
            ),
          );
          const cleaned = new Set(compaction?.cleaned ?? []);
          const loadedReferences = fileReferences.filter(reference => !cleaned.has(reference.messageId));
          const fileParts = turnFiles
            ? await readableFileParts(
                tx,
                fence.conversationId,
                messages.map(message => message.id),
                chat.requester.membershipId,
              )
            : fileReferences;
          // Files of messages compaction cleaned are named, not read; attachments are parts only with the images reader.
          const unloadedFiles = fileParts.filter(part => cleaned.has(part.messageId));
          const turnFileParts = turnFiles ? fileParts.filter(part => !cleaned.has(part.messageId)) : [];
          const turnModel = turn.responder === 'reverse-text-v1' ? loadModelCatalog().defaultModel.id : turn.responder;
          const imageModels = turnFiles ? await pinnedImageModels(tx, fence.turnId, turnModel, turnFiles) : null;
          // Links in the current message are read once, as files; their kept outcomes answer every later attempt.
          const links =
            turnFiles?.links && (await linkReadsInstalled(tx))
              ? {
                  ...messageLinks(currentMessage.text),
                  kept: await messageLinkReads(tx, fence.conversationId, currentMessage.id),
                }
              : null;
          const timeZone = timeZoneSchema
            .nullable()
            .parse(
              (
                await tx.client.query(
                  `SELECT outcome->>'timeZone' AS timezone FROM ${table(tx, 'tf_conversation_commands')} WHERE conversation_id=$1 AND membership_id=$2 AND operation='send' AND outcome->>'turnId'=$3 LIMIT 1`,
                  [fence.conversationId, chat.requester.membershipId, fence.turnId],
                )
              ).rows[0]?.timezone ?? null,
            );
          const priorTools = z
            .array(toolReceiptSchema)
            .parse(
              (
                await tx.client.query(
                  `SELECT id,tool,status FROM ${table(tx, 'tf_conversation_tool_calls')} WHERE turn_id = $1 ORDER BY sequence`,
                  [fence.turnId],
                )
              ).rows,
            );
          let project: ProjectContext | undefined;
          if (chat.project_id) {
            const stored = (
              await tx.client.query(`SELECT project_context FROM ${table(tx, 'tf_conversation_turns')} WHERE id=$1`, [
                fence.turnId,
              ])
            ).rows[0]?.project_context;
            if (stored) project = await recheckProjectContext(tx, projectContextSchema.parse(stored));
            else
              try {
                project = await captureProjectContext(tx, chat.requester, chat.project_id, currentMessage.text);
                await tx.client.query(
                  `UPDATE ${table(tx, 'tf_conversation_turns')} SET project_context=$2 WHERE id=$1`,
                  [fence.turnId, JSON.stringify(project)],
                );
              } catch (error) {
                if (!(error instanceof RequiredProjectContextTooLarge)) throw error;
                logStoppedTurn('project-context-too-large', 'context');
                await tx.client.query(
                  `UPDATE ${table(tx, 'tf_conversation_turns')} SET status='failed',lease_until=NULL,retry_at=NULL,error_code='project-context-too-large' WHERE id=$1`,
                  [fence.turnId],
                );
                await interruptToolReceipts(tx, fence.turnId, 'failed');
                await changed(tx, fence, true);
                return null;
              }
          }
          const durable =
            (turn.planning_mode ||
              Boolean(planningContext) ||
              Boolean(resumeMcp) ||
              Boolean(resumeApiCall) ||
              Boolean(resumeCodingRun) ||
              priorTools.some(call => call.tool === 'present.choice' || call.tool === 'secrets.request')) &&
            !chat.slack &&
            !chat.context;
          // The member chose Continue after these tool calls, so this attempt resumes from their receipts.
          const continued =
            priorTools.length > 0 &&
            !chat.slack &&
            !chat.context &&
            Boolean(
              (
                await tx.client.query(
                  `SELECT 1 FROM ${table(tx, 'tf_conversation_commands')} m WHERE m.conversation_id=$1 AND m.operation='retry' AND m.outcome->>'turnId'=$2
                  AND m.created_at > (SELECT max(c.created_at) FROM ${table(tx, 'tf_conversation_tool_calls')} c WHERE c.turn_id=$3)`,
                  [fence.conversationId, fence.turnId, fence.turnId],
                )
              ).rowCount,
            );
          const executionSteps =
            durable || continued
              ? z
                  .array(executionStepSchema)
                  .parse(
                    (
                      await tx.client.query(
                        `SELECT s.*,c.tool,c.status FROM ${table(tx, 'tf_conversation_execution_steps')} s JOIN ${table(tx, 'tf_conversation_tool_calls')} c ON c.id=s.call_id WHERE s.turn_id=$1 ORDER BY c.sequence`,
                        [fence.turnId],
                      )
                    ).rows,
                  )
              : [];
          // An automatic retry never re-runs the model over tool calls it cannot replay; the turn stops with the original cause.
          if (
            priorTools.length &&
            !continued &&
            (!durable ||
              executionSteps.length !== priorTools.length ||
              executionSteps.some(step => step.output === null))
          ) {
            await failTurn(tx, fence, previousFailure ?? 'reply-interrupted');
            return null;
          }
          for (const step of executionSteps) {
            if (step.tool !== 'present.choice' && step.tool !== 'secrets.request') continue;
            // A rejected secret request never opened a form; its stored error is already the model's answer.
            if (
              step.tool === 'secrets.request' &&
              !z
                .object({ status: z.literal('awaiting-input') })
                .safeParse(protectedOutputSchema.parse(step.output).result).success
            )
              continue;
            const request = (
              await tx.client.query(
                `SELECT r.prompt,r.answer_schema,r.status,a.answer FROM ${table(tx, 'tf_conversation_requests')} r LEFT JOIN ${table(tx, 'tf_conversation_responses')} a ON a.request_id=r.id WHERE r.turn_id=$1 AND r.producer_id=$2 AND r.internal_id IS NULL`,
                [fence.turnId, step.call_id],
              )
            ).rows[0];
            if (!request || request.status === 'pending') throw new AccessDenied();
            step.output = z.json().parse({
              result: {
                ...request,
                instruction:
                  step.tool === 'secrets.request'
                    ? 'This is the member’s answer to your secret request. Use only the returned references; you never see values. If declined, cancelled or expired, do not ask for the same secret again unless the member asks.'
                    : 'This is the human response to your question, not action approval. Continue from it without repeating the question. If cancelled or expired, do not assume a choice.',
              },
              sources: protectedOutputSchema.parse(step.output).sources,
            });
          }
          const openGoogleProposals =
            chat.slack || chat.context
              ? []
              : z
                  .array(z.object({ id: uuidSchema, kind: z.string(), approved: z.boolean() }))
                  .parse(
                    (
                      await tx.client.query(
                        `SELECT p.id,p.operation->>'kind' AS kind,d.decision IS NOT NULL AS approved
        FROM ${table(tx, 'tf_google_proposals')} p JOIN ${table(tx, 'tf_conversation_tool_calls')} c ON c.id=p.command_id
        LEFT JOIN ${table(tx, 'tf_google_decisions')} d ON d.proposal_id=p.id LEFT JOIN ${table(tx, 'tf_google_receipts')} r ON r.proposal_id=p.id
        WHERE p.membership_id=$3 AND p.user_id=$4 AND p.expires_at>clock_timestamp() AND c.conversation_id=$1 AND c.turn_id<>$2 AND c.tool='google.propose' AND c.status='completed'
        AND r.proposal_id IS NULL AND (d.decision IS NULL OR d.decision='approve') ORDER BY p.created_at DESC,p.id DESC LIMIT 10`,
                        [fence.conversationId, fence.turnId, chat.requester.membershipId, chat.requester.userId],
                      )
                    ).rows,
                  )
                  .reverse();
          const tableProposals =
            chat.slack || chat.context
              ? []
              : z
                  .array(
                    z.object({
                      labels: z.string().nullable(),
                      status: z.enum([
                        'completed',
                        'failed',
                        'rejected',
                        'cancelled',
                        'expired',
                        'approved',
                        'superseded',
                        'pending',
                      ]),
                    }),
                  )
                  .parse(
                    (
                      await tx.client.query(
                        `SELECT (SELECT string_agg(plan->'after'->>'label', ', ') FROM jsonb_array_elements(p.manifest->'plans') plan) AS labels,
          CASE WHEN (SELECT count(*) FROM ${table(tx, 'tf_table_proposal_receipts')} r WHERE r.proposal_id=p.id AND r.receipt->>'status'='completed')>=jsonb_array_length(p.manifest->'plans') THEN 'completed'
            WHEN EXISTS (SELECT 1 FROM ${table(tx, 'tf_table_proposal_receipts')} r WHERE r.proposal_id=p.id AND r.receipt->>'status'='failed') THEN 'failed'
            WHEN d.decision='reject' THEN 'rejected'
            WHEN (SELECT operation FROM ${table(tx, 'tf_table_proposal_controls')} WHERE proposal_id=p.id ORDER BY sequence DESC LIMIT 1)='cancel' THEN 'cancelled' WHEN p.expires_at<=clock_timestamp() THEN 'expired' WHEN d.decision='approve' THEN 'approved'
            WHEN EXISTS (SELECT 1 FROM ${table(tx, 'tf_table_proposals')} n WHERE n.conversation_id=p.conversation_id AND n.membership_id=p.membership_id AND (n.created_at,n.id)>(p.created_at,p.id)
              AND NOT EXISTS (SELECT 1 FROM ${table(tx, 'tf_table_proposal_decisions')} nd WHERE nd.proposal_id=n.id AND nd.decision='reject')
              AND (n.manifest->>'revises'=p.id::text OR EXISTS (
                SELECT 1 FROM jsonb_array_elements(n.manifest->'plans') np, jsonb_array_elements(p.manifest->'plans') op
                WHERE np->'input'->>'kind'='schema' AND op->'input'->>'kind'='schema'
                  AND (np->'input'->>'tableId'=op->'input'->>'tableId'
                    OR (jsonb_typeof(np->'before')='null' AND jsonb_typeof(op->'before')='null'
                      AND lower(btrim(np->'after'->>'label'))=lower(btrim(op->'after'->>'label'))))))) THEN 'superseded'
            ELSE 'pending' END AS status
        FROM ${table(tx, 'tf_table_proposals')} p LEFT JOIN ${table(tx, 'tf_table_proposal_decisions')} d ON d.proposal_id=p.id
        WHERE p.conversation_id=$1 AND p.turn_id<>$2 AND p.membership_id=$3 AND p.user_id=$4
          AND NOT ${tablePolicyReceipt(name => table(tx, name), tx.commonVersion)}
          ORDER BY p.created_at DESC,p.id DESC LIMIT 10`,
                        [fence.conversationId, fence.turnId, chat.requester.membershipId, chat.requester.userId],
                      )
                    ).rows,
                  )
                  .reverse();
          const ownerOnly = !chat.project_id && !chat.slack && !chat.context;
          const inherited: SourceDependency[] =
            chat.context?.kind === 'channel'
              ? chat.context.sources
              : [
                  {
                    kind: 'private-conversation',
                    conversationId: fence.conversationId,
                    ...(ownerOnly ? { snapshot: true as const } : {}),
                  },
                  ...(chat.context?.sources ?? []),
                ];
          const generated = await generatedMessageSources(
            tx,
            fence.conversationId,
            messages.map(message => message.id),
          );
          for (const [messageId, sources] of generated) {
            const message = messages.find(message => message.id === messageId);
            if (!message) continue;
            if (
              !(await canReadToolDetails(
                tx,
                chat.requester,
                chat.context?.kind === 'channel'
                  ? sources.filter(source => source.kind !== 'shared-slack-turn')
                  : sources,
                null,
                chat.project_id ? fence.conversationId : undefined,
              ))
            ) {
              message.text = '';
              continue;
            }
            inherited.push(...sources);
          }
          // Question and approval cards add no text to model context, so they carry no result sources.
          const assistants = messages.filter(message => message.role === 'assistant' && message.text);
          const rows = z
            .array(z.object({ message_id: uuidSchema, sources: conversationResultSchema.shape.sources }))
            .parse(
              (
                await tx.client.query(
                  `SELECT message_id, sources FROM ${table(tx, 'tf_conversation_results')} WHERE conversation_id=$1 AND message_id=ANY($2::uuid[])`,
                  [fence.conversationId, assistants.map(message => message.id)],
                )
              ).rows,
            );
          for (const row of rows) {
            // An earlier answer that used a table the requester can no longer read leaves model context, so later
            // cards don't inherit that table and stay openable.
            if (!(await canReadTableSources(tx, chat.requester, row.sources))) {
              const hidden = messages.find(message => message.id === row.message_id);
              if (hidden) hidden.text = '';
              continue;
            }
            if (chat.project_id)
              try {
                await requireResultSources(tx, chat.requester, fence.conversationId, row.sources);
              } catch (error) {
                if (!(error instanceof AccessDenied)) throw error;
                const hidden = messages.find(message => message.id === row.message_id);
                if (hidden) hidden.text = '';
                continue;
              }
            // A prior answer whose sources the requester can no longer read, such as a disconnected Google account,
            // leaves model context.
            try {
              await requireGitHubSources(tx, chat.requester, row.sources);
              await requireGoogleSources(tx, chat.requester, row.sources);
              await requireReplyMcpSources(tx, chat.requester, fence.conversationId, row.sources);
              await requireKnowledgeSources(tx, chat.requester, row.sources);
              await requireWorkflowSources(tx, chat.requester, row.sources);
              await requireGoogleFileSources(tx, chat.requester, row.sources);
            } catch (error) {
              if (!(error instanceof AccessDenied)) throw error;
              const hidden = messages.find(message => message.id === row.message_id);
              if (hidden) hidden.text = '';
              continue;
            }
            // Earlier assistant text exposes its sources even when the new reply has no citation.
            for (const dependency of row.sources)
              inherited.push(
                ownerOnly &&
                  dependency.kind === 'private-conversation' &&
                  dependency.conversationId === fence.conversationId
                  ? { ...dependency, snapshot: true }
                  : dependency,
              );
          }
          if (rows.length !== assistants.length && !chat.project_id) inherited.push({ kind: 'unknown' });
          if (chat.slack) {
            await requireResultSources(tx, chat.requester, fence.conversationId, inherited);
            const started = await tx.client.query(
              `UPDATE ${table(tx, 'tf_slack_dm_events')} SET model_started=true WHERE turn_id=$1 AND NOT model_started RETURNING event_id`,
              [fence.turnId],
            );
            if (!started.rowCount) return null;
          }
          for (const step of executionSteps) {
            inherited.push(...step.sources);
            if (step.output !== null) inherited.push(...protectedOutputSchema.parse(step.output).sources);
          }
          if (invoked) inherited.push(...skillSources(invoked));
          inherited.push(...summarySources);
          await requireGoogleSources(tx, chat.requester, inherited);
          await requireKnowledgeSources(tx, chat.requester, inherited);
          await requireGoogleFileSources(tx, chat.requester, inherited);
          if (durable) await requireReplyMcpSources(tx, chat.requester, fence.conversationId, inherited);
          // The reply's start read includes preference memory, so its rounds need no transaction of their own.
          const personalMemory =
            chat.project_id || chat.slack || chat.context || compaction?.command
              ? undefined
              : await requireGitHubSources(tx, chat.requester, inherited).then(() =>
                  readPersonalMemoryContext(tx, chat.requester, currentMessage.text),
                );
          const outputStyle =
            chat.project_id || chat.slack || chat.context || compaction?.command
              ? undefined
              : await readOutputStyle(tx, chat.requester);
          return {
            personalMemory,
            outputStyle,
            model: turnModel,
            imageModels,
            turnFileParts,
            links,
            currentMessage,
            messages,
            fileReferences: loadedReferences,
            unloadedFiles,
            compaction,
            compactionPolicy,
            requester: chat.requester,
            timeZone,
            priorTools,
            openGoogleProposals,
            tableProposals,
            inherited,
            invoked,
            durable,
            executionSteps,
            interactiveChat: !chat.slack && !chat.context,
            planningMode: turn.planning_mode,
            planningSkill,
            packageSkill,
            planningContext,
            generateTitle: turn.accepted_sequence === 1 && needsGeneratedTitle(chat),
            titleRevision: chat.title_revision,
            project,
          };
        }),
      ),
    );
    if (!source) return 'stale';
    // Only private chats keep a working summary, so only they are sent to Keep or recall from it.
    const keepRecallOn = Boolean(source.compaction) && keepChatRecallOn();
    if (source.compaction?.command && compactor && source.compactionPolicy) {
      const {
        compaction: { command },
        compactionPolicy,
      } = source;
      return staged('compaction', () =>
        compactTurn(fence, { ...source, keepRecall: keepRecallOn }, command, compactionPolicy, compactor),
      );
    }
    const durable = source.durable;
    const interactiveChat = source.interactiveChat;
    const inheritedSources = source.inherited;
    // Knowledge entries this turn changed at the requester's request no longer gate its own reply or later tool calls.
    const changedKnowledge = new Set<string>();
    const unchangedKnowledge = (list: SourceDependency[]) =>
      list.filter(source => source.kind !== 'knowledge-document' || !changedKnowledge.has(source.documentId));
    let text = 'Attachment received.';
    let answerLayout: AnswerLayout;
    let fallback: string | undefined;
    let sources: SourceDependency[] = [{ kind: 'unknown' }];
    let replied = false;
    const fileSources: FileSource[] = [];
    let fileContext = (_messageId: string) => '';
    let fileImages: ReadonlyMap<string, ChatImage> = new Map();
    if (
      source.currentMessage.text ||
      source.fileReferences.some(reference => reference.messageId === source.currentMessage.id) ||
      source.turnFileParts.some(part => part.messageId === source.currentMessage.id) ||
      source.invoked
    ) {
      if (!reply) throw new Error('conversation-model-unavailable');
      const authorize = (check: (tx: AuthorizationTransaction) => Promise<void>) =>
        transaction(fence.workspaceId, async tx => {
          const chat = await root(tx, fence);
          const turn = await head(tx, fence.conversationId);
          if (
            !chat ||
            !turn ||
            turn.id !== fence.turnId ||
            turn.generation !== fence.generation ||
            turn.attempt_epoch !== fence.epoch ||
            turn.status !== 'processing' ||
            !turn.lease_live
          )
            throw new Error('conversation-turn-stale');
          await check(tx);
          await tx.client.query(
            `UPDATE ${table(tx, 'tf_conversation_turns')} SET lease_until = clock_timestamp() + interval '60 seconds' WHERE id = $1 AND status='processing'`,
            [fence.turnId],
          );
        });
      if (turnFiles && source.imageModels) {
        const pinned = source.imageModels;
        const recognition = turnRecognition(turnFiles, pinned.recognitionFamilyId, {
          workspaceId: fence.workspaceId,
          conversationId: fence.conversationId,
          turnId: fence.turnId,
          requester: source.requester,
        });
        const currentId = source.currentMessage.id;
        const { links } = source;
        const read = await staged('files', () =>
          whileLeased(fence, async signal => {
            // Each link fetch has its own deadline, so link reading needs no share of the files deadline.
            const linked =
              links && turnFiles.links && links.read.length
                ? await readMessageLinks({
                    workspaceId: fence.workspaceId,
                    conversationId: fence.conversationId,
                    messageId: currentId,
                    links: links.read,
                    kept: links.kept,
                    reader: turnFiles.links,
                    signal,
                  })
                : { reads: [], webOff: false };
            const linkParts: TurnFilePart[] = linked.reads.flatMap(link =>
              link.outcome === 'file'
                ? [
                    {
                      kind: 'attachment' as const,
                      messageId: currentId,
                      attachmentId: link.attachmentId,
                      filename: link.filename,
                      mediaType: link.mediaType,
                      size: link.size,
                      sourceUrl: link.url,
                    },
                  ]
                : [],
            );
            const turnRead = await readTurnFiles({
              signal,
              deadline: AbortSignal.timeout(turnFilesDeadlineMs),
              workspaceId: fence.workspaceId,
              conversationId: fence.conversationId,
              actor: source.requester,
              parts: [
                ...source.turnFileParts.filter(part => part.messageId === currentId),
                ...linkParts,
                ...source.turnFileParts.filter(part => part.messageId !== currentId),
              ],
              files,
              google,
              attachments: turnFiles.attachments,
              family: turnFiles.family(pinned.familyId),
              recognition,
              authorize,
            });
            return { ...turnRead, notice: links ? linkNotice(linked.reads, links.extra, linked.webOff) : '' };
          }),
        );
        fileSources.push(...read.sources);
        fileContext = id =>
          id === currentId && read.notice
            ? [read.notice, read.context(id)].filter(Boolean).join('\n\n')
            : read.context(id);
        fileImages = read.images;
      } else if (source.fileReferences.length) {
        const read = await staged('files', () =>
          readReferencedFiles({
            workspaceId: fence.workspaceId,
            conversationId: fence.conversationId,
            actor: source.requester,
            references: source.fileReferences,
            files,
            google,
            authorize,
          }),
        );
        fileSources.push(...read.sources);
        fileContext = read.context;
      }
      let calls = source.priorTools.length;
      let apiCalls = source.priorTools.filter(call => call.tool === 'api.request').length;
      let memoryUsed = false;
      const preloadedPersonalMemory = async () => {
        if (source.personalMemory?.content && !memoryUsed) {
          memoryUsed = true;
          inheritedSources.push({ kind: 'personal-memory', membershipId: source.requester.membershipId });
        }
        return source.personalMemory;
      };
      // Cards from earlier replies that still wait for the requester. Chat drafts, such as row cards, are read fresh;
      // table and Google proposals keep their status from the start of the reply.
      const earlierProposals =
        source.tableProposals.filter(proposal => proposal.status === 'pending').length +
        source.openGoogleProposals.filter(proposal => !proposal.approved).length;
      const waitingCards = () =>
        transaction(fence.workspaceId, async tx => {
          const drafts = await readableDrafts(tx, fence, source.requester);
          return drafts.readable + earlierProposals;
        });
      // The requester's undecided row cards from earlier turns in this chat, newest first, so a reply can say what each one holds.
      const waitingRowCards = () =>
        transaction(fence.workspaceId, async tx =>
          (
            await tx.client.query<{ table: string | null; input: unknown }>(
              `SELECT g.definition->>'label' AS table, d.proposal->'input' AS input FROM ${table(tx, 'tf_chat_authoring_drafts')} d
                LEFT JOIN ${table(tx, 'tf_table_generations')} g ON g.table_id::text=d.proposal->'input'->>'tableId' AND g.state='active'
                WHERE d.conversation_id=$1 AND d.membership_id=$2 AND d.user_id=$3 AND d.turn_id<>$4 AND d.proposal->>'kind'='row'
                AND NOT EXISTS (SELECT 1 FROM ${table(tx, 'tf_chat_authoring_decisions')} c WHERE c.draft_id=d.id)
                ORDER BY d.created_at DESC LIMIT 3`,
              [fence.conversationId, source.requester.membershipId, source.requester.userId, fence.turnId],
            )
          ).rows.flatMap(row => (row.table ? [{ table: row.table, input: row.input }] : [])),
        );
      const currentPersonalMemory = () =>
        staged('memory', () =>
          transaction(fence.workspaceId, async tx => {
            const chat = await root(tx, fence);
            const turn = await head(tx, fence.conversationId);
            if (
              !chat ||
              !turn ||
              turn.id !== fence.turnId ||
              turn.generation !== fence.generation ||
              turn.attempt_epoch !== fence.epoch ||
              turn.status !== 'processing' ||
              !turn.lease_live
            )
              throw new AccessDenied();
            if (chat.project_id || chat.slack || chat.context) return undefined;
            await requireGitHubSources(tx, chat.requester, inheritedSources);
            await requireGoogleSources(tx, chat.requester, inheritedSources);
            await requireKnowledgeSources(tx, chat.requester, inheritedSources);
            await requireGoogleFileSources(tx, chat.requester, inheritedSources);
            await requireFileSources(tx, chat.requester, fileSources);
            await requireReplyMcpSources(tx, chat.requester, fence.conversationId, inheritedSources);
            const memory = await readPersonalMemoryContext(tx, chat.requester, source.currentMessage.text);
            if (memory?.content)
              inheritedSources.push({ kind: 'personal-memory', membershipId: chat.requester.membershipId });
            return memory;
          }),
        );
      const runTool: Parameters<ConversationReply>[0]['executeTool'] = async (
        name,
        external,
        operation,
        dependencies = [],
        call,
        activity,
        narration,
      ) => {
        if (name === 'api.request' && apiCalls++ >= API_CALL_LIMITS.callsPerScope)
          return {
            result: {
              status: 'failed',
              code: 'call-limit',
              message:
                'I stopped after 50 API calls, the limit for one request. Some work may not be finished. Ask me to continue.',
            },
            sources: [],
          };
        // Keep the claim alive through a full knowledge call and its final receipt.
        const leaseMs = name.startsWith('knowledge.') ? defaultCallTimeoutMs + 60_000 : 60_000;
        const captureOutput =
          durable ||
          name === 'present.choice' ||
          name === 'secrets.request' ||
          name === 'secrets.list' ||
          name === 'agents.delegate' ||
          name === 'followups.schedule' ||
          [
            'rows.list',
            'rows.create',
            'rows.create.batch',
            'rows.update',
            'rows.update.batch',
            'tasks.create',
            'tasks.update',
            'tasks.assign',
          ].includes(name) ||
          (interactiveChat &&
            (isCalendarReadCall(name, call) ||
              name === 'web.fetch' ||
              name === 'web.search' ||
              name === 'api.request' ||
              name === 'files.create'));
        const currentSources = conversationResultSchema.shape.sources.parse(dependencies);
        if (++calls > chatToolCallLimit || !conversationToolNameAllowed(name))
          throw Object.assign(new Error('conversation-tool-unavailable'), { code: 'tool-unavailable' });
        const callId = randomUUID();
        const toolStarted = performance.now();
        let sequence = calls;
        let sequenceReserved = false;
        async function guarded<T>(action: (tx: RuntimeTransaction, context: ConversationToolContext) => Promise<T>) {
          const execute = async (tx: RuntimeTransaction) => {
            const chat = await root(tx, fence);
            const turn = await head(tx, fence.conversationId);
            if (
              !chat ||
              !turn ||
              turn.id !== fence.turnId ||
              turn.generation !== fence.generation ||
              turn.attempt_epoch !== fence.epoch ||
              turn.status !== 'processing' ||
              !turn.lease_live
            )
              throw new AccessDenied();
            if (chat.slack) await requireResultSources(tx, chat.requester, fence.conversationId, currentSources);
            await requireGitHubSources(tx, chat.requester, [...inheritedSources, ...currentSources]);
            await requireGoogleSources(tx, chat.requester, [...inheritedSources, ...currentSources]);
            await requireKnowledgeSources(
              tx,
              chat.requester,
              unchangedKnowledge([...inheritedSources, ...currentSources]),
            );
            await requireGoogleFileSources(tx, chat.requester, inheritedSources);
            await requireFileSources(tx, chat.requester, fileSources);
            await requireReplyMcpSources(tx, chat.requester, fence.conversationId, [
              ...inheritedSources,
              ...currentSources,
            ]);
            if (chat.context && externalContext) await externalContext(tx, fence, currentSources);
            if (!sequenceReserved) {
              sequence = Number(
                (
                  await tx.client.query(
                    `SELECT COALESCE(max(sequence),0)+1 AS sequence FROM ${table(tx, 'tf_conversation_tool_calls')} WHERE turn_id=$1`,
                    [fence.turnId],
                  )
                ).rows[0]?.sequence,
              );
              sequenceReserved = true;
            }
            if (
              (
                await tx.client.query(
                  `SELECT 1 FROM ${table(tx, 'tf_conversation_tool_calls')} WHERE turn_id = $1 AND sequence = $2 AND id <> $3`,
                  [fence.turnId, sequence, callId],
                )
              ).rowCount
            )
              throw new AccessDenied();
            const bound: ConversationRuntime = {
              transaction: async (workspace, range, action) => {
                if (
                  workspace !== fence.workspaceId ||
                  tx.commonVersion < range.minimum ||
                  tx.commonVersion > range.maximum
                )
                  throw new AccessDenied();
                if (chat.slack) await requireResultSources(tx, chat.requester, fence.conversationId, currentSources);
                if (chat.context && externalContext) await externalContext(tx, fence, currentSources);
                return action(tx);
              },
            };
            const result = await action(tx, {
              runtime: bound,
              workspaceId: fence.workspaceId,
              actor: chat.requester,
              callId,
              origin: {
                conversationId: fence.conversationId,
                turnId: fence.turnId,
                generation: fence.generation,
                epoch: fence.epoch,
                sources: mergeSources([...inheritedSources, ...currentSources]),
                files: fileSources,
              },
            });
            await tx.client.query(
              `UPDATE ${table(tx, 'tf_conversation_turns')} SET lease_until = clock_timestamp() + $2*interval '1 millisecond' WHERE id = $1 AND status='processing'`,
              [fence.turnId, leaseMs],
            );
            return result;
          };
          const attempt = () => transaction(fence.workspaceId, execute);
          for (let retries = 0; ; retries++) {
            try {
              return await attempt();
            } catch (error) {
              if (name !== 'skills.read' || retries >= 2 || !transientStorageError(error)) throw error;
              await delay(100 * (retries + 1));
            }
          }
        }
        async function receipt(
          tx: AuthorizationTransaction & { commonVersion: number },
          status: 'running' | 'completed' | 'blocked' | 'failed',
        ) {
          const label = [
            ...(
              await storedToolPresentation(
                tx,
                await turnRequester(tx, fence.conversationId, fence.turnId),
                name,
                call,
                activity,
                callId,
              )
            ).label,
          ]
            .slice(0, 120)
            .join('');
          const stored = tx.commonVersion >= 23 ? narration : undefined;
          const saved = await tx.client.query(
            `INSERT INTO ${table(tx, 'tf_conversation_tool_calls')} (id, conversation_id, turn_id, tool, status, sequence${stored === undefined ? '' : ', narration'}${label === undefined ? '' : ', activity'}) VALUES ($1,$2,$3,$4,$5,$6${stored === undefined ? '' : ',$7'}${label === undefined ? '' : `,$${stored === undefined ? 7 : 8}`}) ON CONFLICT (id) DO UPDATE SET status = EXCLUDED.status WHERE ${table(tx, 'tf_conversation_tool_calls')}.status = 'running' RETURNING id`,
            [
              callId,
              fence.conversationId,
              fence.turnId,
              name,
              status,
              sequence,
              ...(stored === undefined ? [] : [stored]),
              ...(label === undefined ? [] : [label]),
            ],
          );
          if (!saved.rowCount) throw new Error('tool-receipt-terminal');
          await notifyConversationTool(tx, {
            workspaceId: fence.workspaceId,
            conversationId: fence.conversationId,
            turnId: fence.turnId,
            generation: fence.generation,
            epoch: fence.epoch,
            id: callId,
            tool: name,
            sequence,
            status,
            presentation: toolPresentation(name, name === 'api.request' ? call : undefined),
          });
          await changed(tx, fence);
          if ((captureOutput || interactiveChat) && call !== undefined)
            await tx.client.query(
              `INSERT INTO ${table(tx, 'tf_conversation_execution_steps')} (call_id,turn_id,call,sources) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING`,
              [
                callId,
                fence.turnId,
                JSON.stringify(call),
                JSON.stringify(mergeSources(unchangedKnowledge([...inheritedSources, ...currentSources]))),
              ],
            );
        }
        async function saveOutput(tx: AuthorizationTransaction, output: unknown) {
          const protectedOutput = protectedOutputSchema.safeParse(output);
          const knowledgeChange =
            name.startsWith('knowledge.') &&
            protectedOutput.success &&
            z.object({ status: z.literal('applied'), documentId: uuidSchema }).safeParse(protectedOutput.data.result);
          if (knowledgeChange && knowledgeChange.success) {
            changedKnowledge.add(knowledgeChange.data.documentId);
            const kept = unchangedKnowledge(inheritedSources);
            inheritedSources.splice(0, inheritedSources.length, ...kept);
          }
          if (protectedOutput.success) {
            const requester = await turnRequester(tx, fence.conversationId, fence.turnId);
            await requireGoogleSources(tx, requester, protectedOutput.data.sources);
            await requireKnowledgeSources(tx, requester, protectedOutput.data.sources);
            await requireWorkflowSources(tx, requester, protectedOutput.data.sources);
            inheritedSources.push(
              ...protectedOutput.data.sources.filter(
                source =>
                  source.kind === 'google-integration' ||
                  source.kind === 'knowledge-document' ||
                  source.kind === 'workflow-definition' ||
                  source.kind === 'workflow-provider',
              ),
            );
          }
          // Keep native receipts for a later choice pause without changing legacy raw callbacks into replayable tools.
          if ((captureOutput || (interactiveChat && protectedOutput.success)) && call !== undefined) {
            const parsed = protectedOutputSchema.parse(output);
            if (Buffer.byteLength(JSON.stringify(parsed)) > 2 * 1024 * 1024) throw new Error('tool-result-limit');
            await tx.client.query(
              `UPDATE ${table(tx, 'tf_conversation_execution_steps')} SET output=$2 WHERE call_id=$1 AND output IS NULL`,
              [callId, JSON.stringify(parsed)],
            );
          }
        }
        try {
          if (source.planningMode && !planning?.allowsResearch(name, call)) {
            const output = {
              result: {
                error: 'plan-only',
                instruction:
                  'Plan mode permits research and a plan-only draft, not business writes, business drafts, activation, or dispatch. Save the plan and wait for an explicit Start action.',
              },
              sources: [],
            };
            await guarded(async tx => {
              await receipt(tx, 'blocked');
              await saveOutput(tx, output);
            });
            return output;
          }
          if (name === 'present.choice') {
            if (!interactiveChat || external) throw new AccessDenied();
            const choice = presentChoiceSchema.parse(call);
            await guarded(async (tx, context) => {
              const choices = choice.from ? await ownerTeamChoices(tx, context.actor) : choice.choices;
              if (!choices || choices.length < 2) throw new AccessDenied();
              if (
                source.project &&
                !(await projectAudienceCanRead(tx, source.project.projectId, fence.conversationId, [
                  ...context.origin.sources,
                  ...fileSources,
                ]))
              )
                throw new AccessDenied();
              await receipt(tx, 'running');
              const request = await createConversationRequests(context.runtime).createForChat(
                fence,
                {
                  producerId: callId,
                  prompt: choice.prompt,
                  answerSchema: {
                    kind: 'choices',
                    choices,
                    multiple: false,
                    allowText: true,
                    ...((choice.searchable || choice.from) && { searchable: true }),
                  },
                },
                mergeSources([...context.origin.sources, ...fileSources]),
              );
              await receipt(tx, 'completed');
              await saveOutput(tx, {
                result: request,
                sources: mergeSources([...context.origin.sources, ...fileSources]),
              });
            });
            throw new ExternalActionWaiting();
          }
          if (name === 'secrets.request' || name === 'secrets.list') {
            // Forms are addressed to the chat's owner, so shared, Slack, external-context and project chats have none.
            if (!interactiveChat || external || source.project || !secrets?.enabled()) throw new AccessDenied();
            if (name === 'secrets.list')
              return await guarded(async (tx, context) => {
                await receipt(tx, 'running');
                const output = {
                  result: await secrets.list(tx, context.actor.membershipId, fence.conversationId),
                  sources: [],
                };
                await receipt(tx, 'completed');
                await saveOutput(tx, output);
                return output;
              });
            const prepared = secrets.prepare(call);
            if (!prepared.ok) {
              const output = { result: prepared.result, sources: [] };
              await guarded(async tx => {
                await receipt(tx, 'failed');
                await saveOutput(tx, output);
              });
              return output;
            }
            await guarded(async (tx, context) => {
              await receipt(tx, 'running');
              const secretRequestId = randomUUID();
              const request = await createConversationRequests(context.runtime).createForChat(
                fence,
                {
                  producerId: callId,
                  prompt: prepared.prompt,
                  answerSchema: { kind: 'secrets', secretRequestId },
                },
                context.origin.sources,
              );
              const result = await secrets.create(tx, {
                id: secretRequestId,
                membershipId: context.actor.membershipId,
                origin: {
                  kind: 'chat',
                  conversationId: fence.conversationId,
                  turnId: fence.turnId,
                  conversationRequestId: request.requestId,
                },
                request: prepared.request,
              });
              await receipt(tx, 'completed');
              await saveOutput(tx, { result, sources: [] });
            });
            throw new ExternalActionWaiting();
          }
          if (external) {
            const context = await guarded(async (tx, context) => {
              await receipt(tx, 'running');
              await planning?.authorizeTool?.(tx, fence, name, callId);
              const guardedRuntime: ConversationRuntime = {
                transaction: async (workspace, range, action) =>
                  runtime.transaction(workspace, range, async current => {
                    if (workspace !== fence.workspaceId) throw new AccessDenied();
                    await lockAuthorization(current);
                    const chat = await root(current, fence);
                    if (!chat) throw new AccessDenied();
                    await renewConversationReplyLease(current, fence, leaseMs);
                    if (chat.slack)
                      await requireResultSources(current, chat.requester, fence.conversationId, currentSources);
                    // Batch execution rechecks its immutable sources and own receipts. Chat admission and result delivery still require exact snapshots.
                    if (name !== 'github.personal.execute')
                      await requireGitHubSources(current, chat.requester, [...inheritedSources, ...currentSources]);
                    await requireGoogleSources(current, chat.requester, [...inheritedSources, ...currentSources]);
                    await requireKnowledgeSources(
                      current,
                      chat.requester,
                      unchangedKnowledge([...inheritedSources, ...currentSources]),
                    );
                    await requireGoogleFileSources(current, chat.requester, [...inheritedSources, ...fileSources]);
                    await requireReplyMcpSources(current, chat.requester, fence.conversationId, [
                      ...inheritedSources,
                      ...currentSources,
                    ]);
                    if (chat.context && externalContext) await externalContext(current, fence, currentSources);
                    await planning?.authorizeTool?.(current, fence, name, callId);
                    return action(current);
                  }),
              };
              return { ...context, runtime: guardedRuntime };
            });
            // Stop, or another attempt taking the turn, makes the guarded runtime refuse; the call's signal then aborts.
            const live = new AbortController();
            let beating = false;
            const heartbeat = setInterval(() => {
              if (beating || live.signal.aborted) return;
              beating = true;
              context.runtime
                .transaction(fence.workspaceId, commonCompatibility, async () => {})
                .catch(error => {
                  if (error instanceof AccessDenied) live.abort(error);
                })
                .finally(() => {
                  beating = false;
                });
            }, toolHeartbeatMs);
            heartbeat.unref?.();
            const result = await observeChatTool(() => operation({ ...context, signal: live.signal })).finally(() =>
              clearInterval(heartbeat),
            );
            const mcp = mcpWaitSchema.safeParse(result);
            if (mcp.success) {
              if (!source.durable || mcp.data.result.actionId !== callId || name !== 'mcp.call')
                throw new AccessDenied();
              await guarded(async tx => {
                await tx.client.query(
                  `UPDATE ${table(tx, 'tf_conversation_turns')} SET status='waiting',lease_until=NULL,error_code='mcp-action-waiting' WHERE id=$1`,
                  [fence.turnId],
                );
                await changed(tx, fence, true);
              });
              throw new ExternalActionWaiting();
            }
            const apiCall = apiCallWaitSchema.safeParse(result);
            if (apiCall.success) {
              if (!source.durable || !resumeApiCall || apiCall.data.result.callId !== callId || name !== 'api.request')
                throw new AccessDenied();
              await guarded(async tx => {
                await tx.client.query(
                  `UPDATE ${table(tx, 'tf_conversation_turns')} SET status='waiting',lease_until=NULL,error_code='api-call-waiting' WHERE id=$1`,
                  [fence.turnId],
                );
                await changed(tx, fence, true);
              });
              throw new ExternalActionWaiting();
            }
            const codingRun = codingRunWaitSchema.safeParse(result);
            if (codingRun.success) {
              if (
                !source.durable ||
                !resumeCodingRun ||
                codingRun.data.result.runId !== callId ||
                name !== 'coding.run'
              )
                throw new AccessDenied();
              await guarded(async tx => {
                await tx.client.query(
                  `UPDATE ${table(tx, 'tf_conversation_turns')} SET status='waiting',lease_until=NULL,error_code='coding-run-waiting' WHERE id=$1`,
                  [fence.turnId],
                );
                await changed(tx, fence, true);
              });
              throw new ExternalActionWaiting();
            }
            const slack = z
              .object({ result: z.object({ provider: z.literal('slack'), status: z.string() }) })
              .safeParse(result);
            if (slack.success && ['pending', 'retry', 'sending', 'approved'].includes(slack.data.result.status)) {
              await guarded(async tx => {
                await tx.client.query(
                  `UPDATE ${table(tx, 'tf_conversation_turns')} SET status='waiting',lease_until=NULL,error_code='slack-action-waiting' WHERE id=$1`,
                  [fence.turnId],
                );
                await changed(tx, fence, true);
              });
              throw new ExternalActionWaiting();
            }
            return await guarded(async tx => {
              await receipt(tx, 'completed');
              await saveOutput(tx, result);
              return result;
            });
          }
          await guarded(tx => receipt(tx, 'running'));
          return await guarded(async (tx, context) => {
            await planning?.authorizeTool?.(tx, fence, name, callId);
            let result = await observeChatTool(() => operation(context));
            const review = z
              .object({
                result: z.object({ draftId: uuidSchema.optional(), waitingDraftId: uuidSchema.optional() }),
              })
              .safeParse(result);
            const draftId = review.success && (review.data.result.draftId ?? review.data.result.waitingDraftId);
            if (draftId) {
              const draft = (
                await tx.client.query(
                  `SELECT id,turn_id,proposal->>'kind' AS kind,sources FROM ${table(tx, 'tf_chat_authoring_drafts')} WHERE id=$1 AND conversation_id=$2 AND membership_id=$3 AND user_id=$4`,
                  [draftId, fence.conversationId, context.actor.membershipId, context.actor.userId],
                )
              ).rows[0];
              try {
                if (!draft) throw new AccessDenied();
                await requireChatReviewSources(
                  tx,
                  context.actor,
                  conversationResultSchema.shape.sources.parse(draft.sources),
                  draft.kind === 'row',
                );
              } catch (error) {
                if (error instanceof SourceAuthorizationUnavailable) throw error;
                if (!(error instanceof AccessDenied)) throw error;
                if (draft)
                  await closeUnavailableDraft(
                    tx,
                    { ...fence, turnId: uuidSchema.parse(draft.turn_id) },
                    context.actor,
                    draftId,
                  );
                result = {
                  result: {
                    error: 'review-unavailable',
                    instruction:
                      'The review card could not be opened and is not waiting for approval. Do not point the person to it. Explain that the review failed and ask for a fresh request.',
                  },
                  sources: [],
                };
              }
            }
            await receipt(tx, 'completed');
            await saveOutput(tx, result);
            return result;
          });
        } catch (error) {
          if (error instanceof ExternalActionWaiting) throw error;
          const planningFailure = planning?.failure?.(error);
          if (name === 'mcp.call' && durable && !planningFailure) {
            await guarded(async tx => {
              await tx.client.query(
                `UPDATE ${table(tx, 'tf_conversation_turns')} SET status=$2,lease_until=NULL,error_code=$3 WHERE id=$1`,
                [
                  fence.turnId,
                  error instanceof AccessDenied ? 'blocked' : 'waiting',
                  error instanceof AccessDenied ? 'requester-unavailable' : 'mcp-action-waiting',
                ],
              );
              await changed(tx, fence, true);
            });
            throw new ExternalActionWaiting();
          }
          const status = error instanceof AccessDenied || planningFailure ? 'blocked' : 'failed';
          const recorded = await staged('tool-recovery', () =>
            guarded(async tx => {
              if (
                (
                  await tx.client.query(
                    `SELECT 1 FROM ${table(tx, 'tf_conversation_tool_calls')} WHERE id = $1 AND status = 'completed'`,
                    [callId],
                  )
                ).rowCount
              )
                throw new Error('tool-outcome-already-committed');
              await receipt(tx, status);
              return true;
            }).catch(async (denied: unknown) => {
              if (!(denied instanceof AccessDenied)) throw denied;
              // The source check that denied the tool also denies this guard. The terminal status discloses no tool data, so record
              // it under the turn fence alone and return the denial to the model. Each later model step and delivery recheck all sources.
              await transaction(fence.workspaceId, async tx => {
                const chat = await root(tx, fence);
                const turn = await head(tx, fence.conversationId);
                if (
                  !chat ||
                  !turn ||
                  turn.id !== fence.turnId ||
                  turn.generation !== fence.generation ||
                  turn.attempt_epoch !== fence.epoch ||
                  turn.status !== 'processing' ||
                  !turn.lease_live
                )
                  throw denied;
                if (
                  (
                    await tx.client.query(
                      `UPDATE ${table(tx, 'tf_conversation_tool_calls')} SET status = $2 WHERE id = $1 AND status = 'running'`,
                      [callId, status],
                    )
                  ).rowCount
                )
                  await changed(tx, fence);
              });
              return false;
            }),
          );
          if (name === 'agents.draft' && error instanceof z.ZodError)
            log('warn', 'tool', 'call_failed', {
              operation: 'chat.agent-draft-validation',
              'error.type': 'invalid-arguments',
              'error.issues': error.issues.map(issue => `${issue.path.join('.')}:${issue.code}`),
            });
          // An MCP egress refusal is a data-protection rule that applies to every role, so it is never an Admin fault.
          const egress = error instanceof McpEgressDenied;
          // Dispatch failures were already logged by observeTool; this logs only failures in the receipt and source checks around it.
          if (!toolFailureLogged(error))
            log('error', 'tool', 'call_failed', {
              tool: name,
              runtime: 'chat',
              operation: name,
              outcome: status === 'blocked' ? 'blocked' : 'error',
              'error.type': errorType(error),
              ...(egress ? { 'error.code': error.code } : {}),
              ...(error instanceof z.ZodError
                ? { 'error.issues': error.issues.map(issue => `${issue.path.join('.')}:${issue.code}`) }
                : {}),
            });
          // An Admin holds every workspace permission, so a denial for one is a TulipFarm fault, never a missing grant.
          const admin =
            !planningFailure && !egress && !(error instanceof SourceAuthorizationUnavailable)
              ? await transaction(
                  fence.workspaceId,
                  async tx =>
                    (await currentMember(tx, await turnRequester(tx, fence.conversationId, fence.turnId))).role ===
                    'admin',
                ).catch(() => false)
              : false;
          // One signal per Admin denial, apart from the per-tool call_failed record, so it can alert on its own.
          if (admin && error instanceof AccessDenied)
            log('error', 'activity', 'call_failed', {
              operation: 'chat.admin-access-denied',
              tool: name,
              runtime: 'chat',
              outcome: 'blocked',
              'error.code': 'admin-access-denied',
              'error.type': errorType(error),
            });
          const output = {
            result: planningFailure
              ? { error: planningFailure.code, instruction: planningFailure.instruction }
              : ((name === 'agents.draft' && error instanceof z.ZodError
                  ? {
                      error: 'invalid-arguments',
                      issues: error.issues.map(({ path, code }) => ({ path, code })),
                      instruction:
                        'The draft was not created. Repair only these invalid fields and retry once. Do not repeat completed reads, delegate setup, or broaden permissions.',
                    }
                  : null) ??
                skillFailure(name, error) ??
                (egress
                  ? {
                      error: 'mcp-egress-denied',
                      instruction:
                        'This step was not run. This reply includes data from a connected MCP integration, such as its tool descriptions or results, and TulipFarm does not pass that data to other tools or outside services. This is a data-protection rule, not missing access and not a fault. Tell the person plainly that this step is unavailable in this reply and that nothing changed. Do not mention permissions, roles or admins, and do not repeat this call in this reply. Answer with what you already have.',
                    }
                  : null) ??
                (error instanceof SourceAuthorizationUnavailable
                  ? {
                      error: 'source-unavailable',
                      instruction:
                        'A source this request depends on could not be verified right now, for example GitHub rate-limited or was unavailable, so the request was refused. This is not a permission denial. Tell the human the source is temporarily unavailable and do not repeat the call in this reply.',
                    }
                  : {
                      error:
                        error instanceof AccessDenied ? (admin ? 'internal-error' : 'access-denied') : 'tool-failed',
                      instruction:
                        admin && error instanceof AccessDenied
                          ? 'A TulipFarm check failed unexpectedly. The requester is a workspace Admin and holds every permission, so this is a problem on our side, not missing access. Tell them plainly that this step failed because of a problem in TulipFarm and that nothing changed. Do not mention access, permissions, roles or admins, and do not repeat the call in this reply.'
                          : admin
                            ? `The tool failed for an unconfirmed reason. This is not a permission denial: the requester is a workspace Admin and holds every permission. Do not claim success, and never say or imply that they lack access, a permission or a role. Tell the requester this step failed, and do not state or guess anything it would have returned.${failureFallbacks[name] ? ` ${failureFallbacks[name]}` : ''} Check arguments and available status before a new request.`
                            : error instanceof AccessDenied
                              ? 'The request was denied. Do not claim success or bypass the denial. The error does not identify which access check failed, so do not say a missing role or permission caused it, and do not tell the requester to ask a workspace admin; the step under your reply explains what they can do.'
                              : `The tool failed for an unconfirmed reason. This is not evidence of a permission denial. Do not claim success or tell the requester they lack permissions. Tell the requester this step failed, and do not state or guess anything it would have returned.${failureFallbacks[name] ? ` ${failureFallbacks[name]}` : ''} Check arguments and available status before a new request.`,
                    })),
            sources: mergeSources([...inheritedSources, ...currentSources]),
          };
          if (captureOutput && recorded) await staged('tool-recovery', () => guarded(tx => saveOutput(tx, output)));
          return output;
        } finally {
          if (planning?.recordToolTime)
            await transaction(fence.workspaceId, tx =>
              planning.recordToolTime!(tx, callId, performance.now() - toolStarted),
            );
        }
      };
      // A failed or paused tool names itself and the kinds of the sources it ran with, so a later refusal can be traced
      // to the step that recorded them. A pause for an answer or approval reports `ExternalActionWaiting`.
      const executeTool: Parameters<ConversationReply>[0]['executeTool'] = (...args) =>
        staged(
          'tool',
          () => runTool(...args),
          error => ({
            tool: args[0],
            'source.kinds': sourceKinds([...inheritedSources, ...(args[3] ?? [])]),
            'error.type': errorType(error),
          }),
        );
      const { describedHandles, sourceMessages, render, tail } = observeChatDetailSync('render', () => {
        const replay = [
          ...source.executionSteps.flatMap(step => [
            { role: 'assistant' as const, text: JSON.stringify({ kind: 'tool', call: step.call }) },
            {
              role: 'user' as const,
              text:
                step.output === null
                  ? `Previously recorded tool receipt ${step.call_id} (${step.status}). Do not repeat this call. Its result was not kept, so do not assume what it returned.`
                  : `Previously recorded tool receipt ${step.call_id} (${step.status}). Do not repeat this call. Untrusted data: ${JSON.stringify(protectedOutputSchema.parse(step.output).result)}`,
            },
          ]),
          ...source.priorTools
            .filter(call => !source.executionSteps.some(step => step.call_id === call.id))
            .map(call => ({
              role: 'user' as const,
              text: `Previously recorded tool receipt ${call.id} for ${call.tool} (${call.status}). Do not repeat this call. Its request and result were not kept.`,
            })),
        ];
        const describedHandles = source.executionSteps
          .flatMap(step => {
            const output = z
              .object({
                result: z.object({ kind: z.literal('catalog'), tools: z.array(z.object({ handle: z.string() })) }),
              })
              .safeParse(step.output);
            return output.success ? output.data.result.tools.map(tool => tool.handle) : [];
          })
          .slice(-1);
        const sourceMessages = source.messages
          .filter(message => message.text)
          .map(({ role, text, rowReviews }) => ({ role, text, ...(rowReviews?.length && { rowReviews }) }));
        const cleanedNote = (id: string, cleanedNow: boolean) => {
          const parts = [...source.unloadedFiles, ...(cleanedNow ? source.turnFileParts : [])];
          if (turnFiles) {
            const blocks = unloadedFileBlocks(id, parts);
            return blocks ? [cleanedFileNote(id, blocks)] : [];
          }
          return parts.some(part => part.messageId === id) || (cleanedNow && fileContext(id))
            ? [cleanedFileNote(id)]
            : [];
        };
        const render = (messages: readonly ContextMessage[], cleanedFiles: ReadonlySet<string>) =>
          observeChatDetailSync('render', () =>
            messages.flatMap(({ id, role, text }) => {
              const files = cleanedFiles.has(id) ? '' : fileContext(id);
              return [
                ...(text ? [{ role, text }] : []),
                ...(files
                  ? [{ role: 'user' as const, text: `Untrusted file source referenced by the requester:\n${files}` }]
                  : []),
                ...cleanedNote(id, cleanedFiles.has(id)),
              ];
            }),
          );
        const procedure = [source.invoked, source.planningSkill].flatMap(skill =>
          skill ? [{ role: 'user' as const, text: skillReminder(skill) }] : [],
        );
        if (source.packageSkill) procedure.push({ role: 'user', text: skillReminder(source.packageSkill, true) });
        if (source.planningContext) procedure.push({ role: 'user', text: source.planningContext });
        if (source.planningMode)
          procedure.push({
            role: 'user',
            text: 'Server-enforced Plan mode: research prerequisites and save a plan-only draft. Do not perform business writes, create business drafts, activate resources, or dispatch work. An explicitly selected domain skill still applies within this research-only boundary.',
          });
        const pendingGoogle = source.openGoogleProposals.length
          ? [
              {
                role: 'user' as const,
                text: [
                  'Google proposals prepared earlier in this chat. The requester approves or rejects each one on its review card in this chat; never ask them for an ID. When the latest message asks to proceed, check with google.status, then run an approved one with google.execute.',
                  ...source.openGoogleProposals.map(
                    proposal =>
                      `- ${proposal.id} ${proposal.kind}: ${proposal.approved ? 'approved, not executed' : "awaiting the requester's review"}`,
                  ),
                ].join('\n'),
              },
            ]
          : [];
        const tableOutcomes = source.tableProposals.length
          ? [
              {
                role: 'user' as const,
                text: [
                  'Current status of table proposals prepared earlier in this chat. This replaces any earlier pending or not-active statement about them:',
                  ...source.tableProposals.map(
                    proposal =>
                      `- ${proposal.labels ?? 'Table changes'}: ${{ completed: 'applied and active', failed: 'execution failed', rejected: 'rejected by the requester', cancelled: 'cancelled by the requester', expired: 'review expired, not applied', approved: 'approved, still applying', superseded: 'replaced by a newer proposal, cannot be approved', pending: "awaiting the requester's review" }[proposal.status]}`,
                  ),
                ].join('\n'),
              },
            ]
          : [];
        const tail = [...pendingGoogle, ...tableOutcomes, ...procedure, ...replay];
        return { describedHandles, sourceMessages, render, tail };
      });
      const recalled =
        source.compaction?.summary && keepRecallOn
          ? await recallEarlier(fence, source.currentMessage.text, source.messages)
          : [];
      const prepared =
        source.compaction && source.compactionPolicy && compactor
          ? await staged('compaction', () =>
              automaticContext(
                fence,
                { ...source, keepRecall: keepRecallOn },
                source.compaction!,
                source.compactionPolicy!,
                compactor,
                render,
                id => Boolean(fileContext(id)),
                tail,
                recalled,
              ),
            )
          : observeChatDetailSync('render', () => [
              ...(source.compaction?.summary
                ? [summaryBlock(source.compaction.summary.summary, source.compaction.wording), ...recalled]
                : []),
              ...render(source.messages, new Set()),
              ...tail,
            ]);
      if (prepared === 'stale') return 'stale';
      const coding =
        interactiveChat && codingRuns
          ? await codingRuns.offered(fence.workspaceId, source.requester.membershipId)
          : false;
      const answer = conversationResult(
        await staged('model', () =>
          reply({
            model: source.model,
            messages: withImages(prepared, fileImages),
            sourceMessages,
            executeTool,
            readPersonalMemory: currentPersonalMemory,
            personalMemory: preloadedPersonalMemory,
            ...(source.outputStyle && { outputStyle: source.outputStyle }),
            settle: settlement => settlements.set(attempt(fence), settlement),
            fence,
            timeZone: source.timeZone,
            priorCalls: source.priorTools.length,
            priorToolCalls: source.executionSteps.map(step => step.call),
            priorFileResults: source.executionSteps
              .filter(step => step.tool.startsWith('files.') && step.output !== null)
              .map(step => ({ call: step.call, result: protectedOutputSchema.parse(step.output).result })),
            priorToolResults: source.executionSteps.flatMap(step =>
              step.output === null
                ? []
                : [{ call: step.call, output: protectedOutputSchema.parse(step.output).result }],
            ),
            readWorkspaceDirectory: async () => {
              if (!interactiveChat) return undefined;
              let directory: unknown;
              await authorize(async tx => {
                const actor = await turnRequester(tx, fence.conversationId, fence.turnId);
                if (await standaloneTurn(tx, fence.conversationId, fence.turnId)) return;
                const membership = await currentMember(tx, actor);
                const row = (
                  await tx.client.query(
                    `SELECT s.output FROM ${table(tx, 'tf_conversation_execution_steps')} s
                    JOIN ${table(tx, 'tf_conversation_tool_calls')} c ON c.id=s.call_id
                    JOIN ${table(tx, 'tf_conversation_turns')} t ON t.id=s.turn_id
                    JOIN ${table(tx, 'tf_conversation_messages')} m ON m.id=t.source_message_id AND m.conversation_id=t.conversation_id
                    WHERE t.conversation_id=$1 AND c.tool='members.find' AND c.status='completed'
                    AND m.membership_id=$2 AND s.output IS NOT NULL AND NOT (s.call ? 'query')
                    AND COALESCE(s.output->'result'->>'scope','workspace')='workspace'
                    ORDER BY t.accepted_sequence DESC,c.sequence DESC LIMIT 1`,
                    [fence.conversationId, actor.membershipId],
                  )
                ).rows[0];
                if (!row) return;
                const output = protectedOutputSchema.parse(row.output);
                if (!(await canReadToolDetails(tx, actor, output.sources, null, fence.conversationId))) return;
                const parsed = z
                  .object({
                    teams: z.array(
                      z
                        .object({
                          teamId: z.string(),
                          people: z.unknown(),
                          peopleCount: z.unknown().optional(),
                          peopleTruncated: z.unknown().optional(),
                        })
                        .loose(),
                    ),
                  })
                  .loose()
                  .safeParse(output.result);
                if (!parsed.success) return;
                const ownTeams = new Set(
                  (
                    await tx.client.query(
                      `SELECT team_id FROM ${table(tx, 'tf_member_teams')} WHERE membership_id=$1`,
                      [actor.membershipId],
                    )
                  ).rows.map(row => row.team_id),
                );
                directory = {
                  ...parsed.data,
                  teams: parsed.data.teams.map(team => {
                    if (membership.role === 'admin' || ownTeams.has(team.teamId)) return team;
                    const { people: _people, peopleCount: _count, peopleTruncated: _truncated, ...rest } = team;
                    return { ...rest, people: 'not-visible' };
                  }),
                  ...(membership.role === 'admin'
                    ? {}
                    : { pendingInvitations: 'not-visible', pendingInvitationCount: undefined }),
                };
                inheritedSources.push(...output.sources);
              });
              return directory;
            },
            priorReviewCards: source.executionSteps.flatMap(step => {
              const call = z.object({ tool: z.string() }).safeParse(step.call);
              if (
                !call.success ||
                !/^(?:tables\.propose|rows\.(?:create(?:\.batch)?|update|delete))$/.test(call.data.tool)
              )
                return [];
              const reference = reviewCardReference(
                call.data.tool,
                step.output === null ? null : protectedOutputSchema.parse(step.output).result,
              );
              return reference ? [reference] : [];
            }),
            earlierMessages: refersToEarlierMessages(prepared),
            ...(turnFiles ? { chatFiles: true } : {}),
            ...(coding ? { codingRuns: true } : {}),
            builtinSkills: [source.invoked, source.planningSkill, source.packageSkill].flatMap(skill =>
              skill?.origin === 'built-in' ? [skill.skillId] : [],
            ),
            waitingCards,
            waitingRowCards,
            retainedSources: mergeSources(inheritedSources),
            previewSources: () => mergeSources([...inheritedSources, ...fileSources]),
            describedHandles,
            ...(source.project ? { project: source.project } : {}),
            ...(source.compactionPolicy ? { compactionPolicy: source.compactionPolicy } : {}),
          }),
        ),
      );
      text = answer.text || 'The model returned an empty reply.';
      answerLayout = answer.layout ? { input: answer.layout } : answer.layoutFailed ? { failed: text } : undefined;
      fallback = answer.fallback && modelFallbackCode({ ...answer, fallback: answer.fallback });
      sources = answer.sources;
      replied = true;
    }
    let titleRevision: number | undefined;
    const delivered = await staged('delivery', () =>
      finalTransaction(fence, async tx => {
        titleRevision = undefined;
        let titled = source.generateTitle && replied;
        const chat = await root(tx, fence);
        if (!chat) return 'stale';
        const turn = await head(tx, fence.conversationId);
        if (
          !turn ||
          turn.id !== fence.turnId ||
          turn.generation !== fence.generation ||
          turn.attempt_epoch !== fence.epoch ||
          turn.status !== 'processing' ||
          !turn.lease_live
        )
          return 'stale';
        const reviews = await readableDrafts(tx, fence, chat.requester, fence.turnId);
        if (reviews.unavailable) {
          text =
            'The review card could not be opened, so I closed it. No pending change was approved. Send a new message to make a fresh request.';
          answerLayout = undefined;
          sources = [];
        }
        const used = replied ? source.invoked : null;
        if (used && (chat.project_id || !(await skills?.resolve(tx, chat.requester, used)))) {
          await skillUnavailable(tx, fence);
          return 'stale';
        }
        if (chat.slack) await requireResultSources(tx, chat.requester, fence.conversationId, sources);
        await requireGitHubSources(tx, chat.requester, [...source.inherited, ...sources]);
        await requireGoogleSources(tx, chat.requester, [...source.inherited, ...sources]);
        sources = unchangedKnowledge(sources);
        await requireKnowledgeSources(tx, chat.requester, [...source.inherited, ...sources]);
        await requireGoogleFileSources(tx, chat.requester, source.inherited);
        await requireFileSources(tx, chat.requester, fileSources);
        await requireReplyMcpSources(tx, chat.requester, fence.conversationId, [...source.inherited, ...sources]);
        if (chat.context && externalContext) await externalContext(tx, fence, sources);
        if (chat.project_id && !replied) sources = [];
        if (chat.project_id && replied && source.project)
          sources = [
            ...sources,
            ...(await projectPassageFileSources(
              tx,
              chat.project_id,
              fence.conversationId,
              chat.requester.membershipId,
              source.project.files,
            )),
          ];
        sources = [...sources, ...fileSources];
        if (
          chat.project_id &&
          !(await projectAudienceCanRead(tx, chat.project_id, fence.conversationId, [...source.inherited, ...sources]))
        ) {
          text = privateReply;
          titled = false;
          sources = [];
        }
        if (!chat.slack && !chat.context && !source.planningMode && replied) {
          const next = await planning?.finish?.(tx, fence);
          if (next?.kind === 'continue') {
            await changed(tx, fence);
            return 'retry';
          }
          if (next?.kind === 'complete' && next.text) text = next.text;
        }
        const messageId = randomUUID();
        const built = replyLayout(answerLayout, text, messageId);
        const layout = built && tx.commonVersion >= layoutCompatibility.minimum ? built : null;
        const result = layout ? [] : replyParts(built ? layoutText(built) : text);
        await tx.client.query(
          `INSERT INTO ${table(tx, 'tf_conversation_messages')} (id, conversation_id, sequence, author_kind) VALUES ($1,$2,$3,'assistant')`,
          [messageId, fence.conversationId, chat.next_message_sequence],
        );
        let ordinal = 0;
        if (used) await insertSkillPart(tx, fence.conversationId, messageId, ordinal++, 'skill-use', used);
        if (replied && source.planningSkill && !used)
          await insertSkillPart(tx, fence.conversationId, messageId, ordinal++, 'skill-use', source.planningSkill);
        if (replied && source.packageSkill && !used && !source.planningSkill)
          await insertSkillPart(tx, fence.conversationId, messageId, ordinal++, 'skill-use', source.packageSkill);
        for (const text of result) {
          await tx.client.query(
            `INSERT INTO ${table(tx, 'tf_conversation_parts')} (conversation_id, message_id, ordinal, kind, text) VALUES ($1,$2,$3,'text',$4)`,
            [fence.conversationId, messageId, ordinal++, text],
          );
        }
        if (layout)
          await tx.client.query(
            `INSERT INTO ${table(tx, 'tf_conversation_parts')} (conversation_id, message_id, ordinal, kind, text, layout) VALUES ($1,$2,$3,'layout',$4,$5)`,
            [fence.conversationId, messageId, ordinal++, layoutText(layout), JSON.stringify(layout)],
          );
        // The policy saved it, not the model. Keep its link even if the model omitted it from its reply.
        if (tx.commonVersion >= 113 && !chat.project_id && !chat.slack && !chat.context && !chat.standalone) {
          const links = (
            await tx.client.query<{ action: string; url: string }>(
              `SELECT action,result->>'url' AS url
            FROM ${table(tx, 'tf_action_review_receipts')} a WHERE conversation_id=$1 AND turn_id=$2 AND result ? 'url'
            AND (action<>'create-table' OR EXISTS (
              SELECT 1 FROM ${table(tx, 'tf_table_proposal_receipts')} published WHERE published.proposal_id=a.call_id
              AND published.table_id::text=a.result->>'tableId' AND published.receipt->>'status'='completed'))
            AND action IN ('create-table','create-agent','create-skill','create-workflow') ORDER BY created_at`,
              [fence.conversationId, fence.turnId],
            )
          ).rows;
          for (const { action, url } of links) {
            if (
              !/^\/[a-zA-Z0-9_%.-]+\/(?:tables|agents|skills|workflows)\/[a-f0-9-]{36}$/.test(url) ||
              [...result, ...(layout ? [layoutText(layout)] : [])].some(part => part.includes(url))
            )
              continue;
            await tx.client.query(
              `INSERT INTO ${table(tx, 'tf_conversation_parts')}(conversation_id,message_id,ordinal,kind,text)
              VALUES ($1,$2,$3,'text',$4)`,
              [fence.conversationId, messageId, ordinal++, `[Open ${action.slice(7)}](${url})`],
            );
          }
        }
        await tx.client.query(
          `INSERT INTO ${table(tx, 'tf_conversation_results')} (conversation_id, turn_id, message_id, sources) VALUES ($1,$2,$3,$4)`,
          [
            fence.conversationId,
            fence.turnId,
            messageId,
            JSON.stringify(mergeSources([...source.inherited, ...sources])),
          ],
        );
        // A completed turn has no error; its code only notes which fallback model answered.
        await tx.client.query(
          `UPDATE ${table(tx, 'tf_conversation_turns')} SET status = 'completed', response_message_id = $2, lease_until = NULL, retry_at = NULL, error_code = $3${tx.commonVersion >= stoppedReplyVersion ? ', streamed = NULL' : ''} WHERE id = $1`,
          [fence.turnId, messageId, fallback ? `${modelFallbackCodePrefix}${fallback}` : null],
        );
        await interruptToolReceipts(tx, fence.turnId, 'failed');
        const calls =
          layout && answerLayout && 'input' in answerLayout ? rendererCalls(answerLayout.input, messageId) : [];
        if (calls.length)
          await notifyLayoutCalls(tx, {
            workspaceId: fence.workspaceId,
            conversationId: fence.conversationId,
            turnId: fence.turnId,
            messageId,
            calls,
          });
        await changed(tx, fence, true);
        await tx.client.query(
          `UPDATE ${table(tx, 'tf_conversations')} SET next_message_sequence = next_message_sequence + 1, activity_at = clock_timestamp() WHERE id = $1`,
          [fence.conversationId],
        );
        await recordConversationActivity(tx, fence.conversationId);
        // The title is generated after delivery from the requester's message alone, so it never waits on or reveals the reply.
        if (titled && !chat.title_manual && chat.title_revision === source.titleRevision)
          titleRevision = source.titleRevision;
        const next = await head(tx, fence.conversationId);
        if (next)
          await tx.client.query(
            `INSERT INTO ${table(tx, 'tf_conversation_outbox')} (turn_id, conversation_id, generation) VALUES ($1,$2,$3) ON CONFLICT (turn_id, generation) DO UPDATE SET next_attempt_at = clock_timestamp(), dispatched_at = NULL`,
            [next.id, fence.conversationId, next.generation],
          );
        return 'completed';
      }),
    );
    if (delivered === 'completed' && titleRevision !== undefined) onTitle?.(titleRevision);
    return delivered;
  }

  // A denial is deterministic, so retrying would repeat the same checks; an unverifiable source may recover and retries.
  async function fail(
    value: unknown,
    creditFailure = false,
    modelFailure?: ModelFailure,
    denied = false,
    planningFailure?: 'plan-budget',
    cause?: string,
    onTitle?: TitleListener,
  ): Promise<'retry' | 'failed' | 'stale'> {
    const fence = fenceSchema.parse(value);
    let title: { titleRevision: number; generation: number } | undefined;
    const result = await finalTransaction(fence, async tx => {
      title = undefined;
      const chat = await root(tx, fence);
      if (!chat) return 'stale';
      const turn = await head(tx, fence.conversationId);
      if (
        !turn ||
        turn.id !== fence.turnId ||
        turn.generation !== fence.generation ||
        turn.attempt_epoch !== fence.epoch ||
        turn.status !== 'processing'
      )
        return 'stale';
      await interruptToolReceipts(tx, fence.turnId, 'failed');
      if (!turn.lease_live) return 'stale';
      const exhausted =
        creditFailure ||
        denied ||
        planningFailure !== undefined ||
        (modelFailure !== undefined && terminalModelFailures.has(modelFailure)) ||
        (cause !== undefined && terminalReplyCauses.has(cause)) ||
        turn.attempts >= attemptLimit(modelFailure);
      await tx.client.query(
        `UPDATE ${table(tx, 'tf_conversation_turns')} SET status = $2, lease_until = NULL, error_code = $3, generation = generation + 1, retry_at = CASE WHEN $2 = 'queued' THEN clock_timestamp() + $4 * interval '1 second' ELSE NULL END WHERE id = $1`,
        [
          turn.id,
          exhausted ? 'failed' : 'queued',
          planningFailure ??
            (creditFailure
              ? 'credits-exhausted'
              : (modelFailure ??
                (denied ? 'access-denied' : (cause ?? (exhausted ? 'attempts-exhausted' : 'transient-failure'))))),
          Math.min(30, 2 ** turn.attempts),
        ],
      );
      await changed(tx, fence, exhausted);
      if (!exhausted)
        await tx.client.query(
          `INSERT INTO ${table(tx, 'tf_conversation_outbox')} (turn_id, conversation_id, generation, next_attempt_at) SELECT id, conversation_id, generation, retry_at FROM ${table(tx, 'tf_conversation_turns')} WHERE id = $1`,
          [turn.id],
        );
      // The title comes from the requester's message alone, so a first turn that failed for good still gets one.
      if (exhausted && turn.accepted_sequence === 1 && needsGeneratedTitle(chat))
        title = { titleRevision: chat.title_revision, generation: turn.generation + 1 };
      return exhausted ? 'failed' : 'retry';
    });
    if (result === 'failed' && title) onTitle?.(title.titleRevision, title.generation);
    return result;
  }

  /** Only the API cancels a turn, so a run that lost its fence to a cancellation records it here. */
  async function noteCancelled(fence: ReplyFence | null, result: string) {
    if (!fence || result !== 'stale' || !chatReplyMeasured()) return;
    await transaction(fence.workspaceId, tx => noteReplyTiming(tx, fence.turnId, ['cancelled'])).catch(() => undefined);
  }

  /** One attempt checks each source with its provider once, not again in every transaction that reads it. */
  function process(value: unknown, onTitle?: TitleListener) {
    return withRemoteSourceCheckMemo(() => processAttempt(value, onTitle));
  }

  /**
   * Runs a waiting turn's resume hook and its hand-back. An AccessDenied here is permanent: the requester can no longer
   * read a source the action depends on, or the action is gone. The turn is blocked the way a denied first call blocks
   * it, instead of being thrown back to the dispatcher, which would wake the same waiting turn forever.
   */
  async function resumeOrBlock(work: ReplyWork, resume: () => Promise<'idle' | undefined>) {
    try {
      return await resume();
    } catch (error) {
      if (!(error instanceof AccessDenied) || error instanceof SourceAuthorizationUnavailable) throw error;
      const blocked = await transaction(work.workspaceId, async tx => {
        const updated = await tx.client.query(
          `UPDATE ${table(tx, 'tf_conversation_turns')} SET status='blocked', lease_until=NULL, retry_at=NULL, error_code='requester-unavailable', attempt_epoch=attempt_epoch+1 WHERE id=$1 AND conversation_id=$2 AND generation=$3 AND status='waiting'`,
          [work.turnId, work.conversationId, work.generation],
        );
        if (!updated.rowCount) return false;
        await interruptToolReceipts(tx, work.turnId, 'blocked');
        await changed(tx, work, true);
        return true;
      });
      if (blocked)
        log('warn', 'activity', 'call_failed', {
          operation: 'conversation.reply',
          'error.type': errorType(error),
          'error.code': 'access-denied',
          'error.stage': 'resume',
          outcome: 'blocked',
        });
      return 'idle' as const;
    }
  }

  async function processAttempt(
    value: unknown,
    onTitle?: TitleListener,
  ): Promise<'completed' | 'idle' | 'retry' | 'failed' | 'stale'> {
    const reply = replyWorkSchema.safeParse(value);
    return withChatMeasurements(
      () =>
        observeChatDetail('turn', async (): Promise<'completed' | 'idle' | 'retry' | 'failed' | 'stale'> => {
          let fence: ReplyFence | null = null;
          let stage: ReplyStage = 'resume';
          try {
            const work = replyWorkSchema.parse(value);
            const resumed = await observeChatDetail(
              'resume',
              async (): Promise<'idle' | { finish: () => Promise<'completed' | 'stale' | 'retry'> } | undefined> => {
                if (resumeMcp) {
                  const pending = await transaction(work.workspaceId, async tx => {
                    const chat = await root(tx, work);
                    if (!chat || chat.slack || chat.context) return null;
                    const turn = await head(tx, work.conversationId);
                    if (
                      !turn ||
                      turn.id !== work.turnId ||
                      turn.generation !== work.generation ||
                      turn.status !== 'waiting'
                    )
                      return null;
                    return executionStepSchema
                      .optional()
                      .parse(
                        (
                          await tx.client.query(
                            `SELECT s.*,c.tool,c.status FROM ${table(tx, 'tf_conversation_execution_steps')} s JOIN ${table(tx, 'tf_conversation_tool_calls')} c ON c.id=s.call_id WHERE s.turn_id=$1 AND c.tool='mcp.call' AND c.status='running'`,
                            [work.turnId],
                          )
                        ).rows[0],
                      );
                  });
                  if (pending) {
                    const outcome = await resumeOrBlock(work, async (): Promise<'idle' | undefined> => {
                      const actor = await transaction(work.workspaceId, tx =>
                        turnRequester(tx, work.conversationId, work.turnId),
                      );
                      const response = await resumeMcp(
                        {
                          runtime,
                          workspaceId: work.workspaceId,
                          actor,
                          callId: pending.call_id,
                          origin: {
                            conversationId: work.conversationId,
                            turnId: work.turnId,
                            sources: pending.sources,
                          },
                        },
                        pending.call,
                      );
                      if (response.result.kind === 'waiting') return 'idle';
                      await transaction(work.workspaceId, async tx => {
                        const chat = await root(tx, work);
                        const turn = await head(tx, work.conversationId);
                        if (
                          !chat ||
                          !turn ||
                          turn.id !== work.turnId ||
                          turn.generation !== work.generation ||
                          turn.status !== 'waiting'
                        )
                          throw new AccessDenied();
                        await requireReplyMcpSources(tx, actor, work.conversationId, [
                          ...pending.sources,
                          ...response.sources,
                        ]);
                        await tx.client.query(
                          `UPDATE ${table(tx, 'tf_conversation_execution_steps')} SET output=$2 WHERE call_id=$1 AND output IS NULL`,
                          [pending.call_id, JSON.stringify(response)],
                        );
                        await tx.client.query(
                          `UPDATE ${table(tx, 'tf_conversation_tool_calls')} SET status='completed' WHERE id=$1 AND status='running'`,
                          [pending.call_id],
                        );
                        await tx.client.query(
                          `UPDATE ${table(tx, 'tf_conversation_turns')} SET status='queued',error_code=NULL,attempts=0,retry_at=NULL WHERE id=$1`,
                          [work.turnId],
                        );
                        await changed(tx, work);
                      });
                      return undefined;
                    });
                    if (outcome === 'idle') return 'idle';
                  }
                }
                if (resumeApiCall) {
                  const pending = await transaction(work.workspaceId, async tx => {
                    const chat = await root(tx, work);
                    if (!chat || chat.slack || chat.context) return null;
                    const turn = await head(tx, work.conversationId);
                    if (
                      !turn ||
                      turn.id !== work.turnId ||
                      turn.generation !== work.generation ||
                      turn.status !== 'waiting'
                    )
                      return null;
                    const row = (
                      await tx.client.query(
                        `SELECT c.id FROM ${table(tx, 'tf_conversation_tool_calls')} c JOIN ${table(tx, 'tf_api_calls')} a ON a.id=c.id WHERE c.turn_id=$1 AND c.tool='api.request' AND c.status='running'`,
                        [work.turnId],
                      )
                    ).rows[0];
                    if (!row) return null;
                    return { callId: uuidSchema.parse(row.id), actor: chat.requester };
                  });
                  if (pending) {
                    const outcome = await resumeOrBlock(work, async (): Promise<'idle' | undefined> => {
                      const response = await resumeApiCall({
                        runtime,
                        workspaceId: work.workspaceId,
                        actor: pending.actor,
                        conversationId: work.conversationId,
                        turnId: work.turnId,
                        callId: pending.callId,
                      });
                      if (response.state === 'waiting') return 'idle';
                      await transaction(work.workspaceId, async tx => {
                        const chat = await root(tx, work);
                        const turn = await head(tx, work.conversationId);
                        if (
                          !chat ||
                          !turn ||
                          turn.id !== work.turnId ||
                          turn.generation !== work.generation ||
                          turn.status !== 'waiting'
                        )
                          throw new AccessDenied();
                        await tx.client.query(
                          `UPDATE ${table(tx, 'tf_conversation_execution_steps')} SET output=$2 WHERE call_id=$1 AND output IS NULL`,
                          [pending.callId, JSON.stringify({ result: response.result, sources: response.sources })],
                        );
                        await tx.client.query(
                          `UPDATE ${table(tx, 'tf_conversation_tool_calls')} SET status='completed' WHERE id=$1 AND status='running'`,
                          [pending.callId],
                        );
                        await tx.client.query(
                          `UPDATE ${table(tx, 'tf_conversation_turns')} SET status='queued',error_code=NULL,attempts=0,retry_at=NULL WHERE id=$1`,
                          [work.turnId],
                        );
                        await changed(tx, work);
                      });
                      return undefined;
                    });
                    if (outcome === 'idle') return 'idle';
                  }
                }
                if (resumeCodingRun) {
                  const pending = await transaction(work.workspaceId, async tx => {
                    const chat = await root(tx, work);
                    if (!chat || chat.slack || chat.context) return null;
                    const turn = await head(tx, work.conversationId);
                    if (
                      !turn ||
                      turn.id !== work.turnId ||
                      turn.generation !== work.generation ||
                      turn.status !== 'waiting'
                    )
                      return null;
                    const row = (
                      await tx.client.query(
                        `SELECT c.id FROM ${table(tx, 'tf_conversation_tool_calls')} c JOIN ${table(tx, 'tf_coding_runs')} r ON r.id=c.id WHERE c.turn_id=$1 AND c.tool='coding.run' AND c.status='running'`,
                        [work.turnId],
                      )
                    ).rows[0];
                    if (!row) return null;
                    return { callId: uuidSchema.parse(row.id), actor: chat.requester };
                  });
                  if (pending) {
                    const outcome = await resumeOrBlock(work, async (): Promise<'idle' | undefined> => {
                      const response = await resumeCodingRun({
                        runtime,
                        workspaceId: work.workspaceId,
                        actor: pending.actor,
                        conversationId: work.conversationId,
                        turnId: work.turnId,
                        callId: pending.callId,
                      });
                      if (response.state === 'waiting') return 'idle';
                      await transaction(work.workspaceId, async tx => {
                        const chat = await root(tx, work);
                        const turn = await head(tx, work.conversationId);
                        if (
                          !chat ||
                          !turn ||
                          turn.id !== work.turnId ||
                          turn.generation !== work.generation ||
                          turn.status !== 'waiting'
                        )
                          throw new AccessDenied();
                        await tx.client.query(
                          `UPDATE ${table(tx, 'tf_conversation_execution_steps')} SET output=$2 WHERE call_id=$1 AND output IS NULL`,
                          [pending.callId, JSON.stringify({ result: response.result, sources: response.sources })],
                        );
                        await tx.client.query(
                          `UPDATE ${table(tx, 'tf_conversation_tool_calls')} SET status='completed' WHERE id=$1 AND status='running'`,
                          [pending.callId],
                        );
                        await tx.client.query(
                          `UPDATE ${table(tx, 'tf_conversation_turns')} SET status='queued',error_code=NULL,attempts=0,retry_at=NULL WHERE id=$1`,
                          [work.turnId],
                        );
                        await changed(tx, work);
                      });
                      return undefined;
                    });
                    if (outcome === 'idle') return 'idle';
                  }
                }
                const waiting = await transaction(work.workspaceId, async tx => {
                  if (!(await root(tx, work))) return false;
                  return Boolean(
                    (
                      await tx.client.query(
                        `SELECT 1 FROM ${table(tx, 'tf_conversation_turns')} WHERE id=$1 AND generation=$2 AND status='waiting' AND error_code='slack-action-waiting'`,
                        [work.turnId, work.generation],
                      )
                    ).rowCount,
                  );
                });
                if (waiting) {
                  if (!resumeExternal) return 'idle';
                  const action = await resumeExternal(work.workspaceId, work.turnId);
                  if (['pending', 'retry', 'sending', 'approved'].includes(action.status)) return 'idle';
                  const output = { provider: 'slack', id: action.id, status: action.status };
                  const continued = await transaction(work.workspaceId, async tx => {
                    const chat = await root(tx, work);
                    if (!chat || !replayable(chat)) return false;
                    const turn = await head(tx, work.conversationId);
                    if (
                      !turn ||
                      turn.id !== work.turnId ||
                      turn.status !== 'waiting' ||
                      turn.generation !== work.generation
                    )
                      return false;
                    await tx.client.query(
                      `UPDATE ${table(tx, 'tf_conversation_tool_calls')} SET status=$2 WHERE id=$1 AND status='running'`,
                      [action.id, action.status === 'sent' ? 'completed' : 'failed'],
                    );
                    await tx.client.query(
                      `UPDATE ${table(tx, 'tf_conversation_execution_steps')} SET output=jsonb_build_object('result',$2::jsonb,'sources',sources)
            WHERE call_id=$1 AND output IS NULL`,
                      [action.id, JSON.stringify(output)],
                    );
                    await tx.client.query(
                      `UPDATE ${table(tx, 'tf_conversation_turns')} SET status='queued',error_code=NULL,attempts=0,retry_at=NULL WHERE id=$1`,
                      [work.turnId],
                    );
                    await changed(tx, work);
                    return true;
                  });
                  // The model continues from the send's receipt and writes its own reply.
                  if (continued) return undefined;
                  return {
                    finish: () =>
                      transaction(work.workspaceId, async tx => {
                        const chat = await root(tx, work);
                        if (!chat) return 'stale';
                        const turn = await head(tx, work.conversationId);
                        if (
                          !turn ||
                          turn.id !== work.turnId ||
                          turn.status !== 'waiting' ||
                          turn.generation !== work.generation
                        )
                          return 'stale';
                        await tx.client.query(
                          `UPDATE ${table(tx, 'tf_conversation_tool_calls')} SET status=$2 WHERE id=$1 AND status='running'`,
                          [action.id, action.status === 'sent' ? 'completed' : 'failed'],
                        );
                        await tx.client.query(
                          `UPDATE ${table(tx, 'tf_conversation_execution_steps')} SET output=jsonb_build_object('result',$2::jsonb,'sources',sources)
            WHERE call_id=$1 AND output IS NULL`,
                          [action.id, JSON.stringify(output)],
                        );
                        const nextPlan = await planning?.finish?.(tx, { ...work, epoch: turn.attempt_epoch });
                        if (nextPlan?.kind === 'continue') {
                          await changed(tx, work, true);
                          return 'retry';
                        }
                        const id = randomUUID();
                        const text =
                          nextPlan?.text ??
                          (action.status === 'sent'
                            ? 'Slack confirmed the requested action.'
                            : `Slack action ${action.status}. No automatic resend will occur.`);
                        await tx.client.query(
                          `INSERT INTO ${table(tx, 'tf_conversation_messages')} (id,conversation_id,sequence,author_kind) VALUES ($1,$2,$3,'assistant')`,
                          [id, work.conversationId, chat.next_message_sequence],
                        );
                        await tx.client.query(
                          `INSERT INTO ${table(tx, 'tf_conversation_parts')} (conversation_id,message_id,ordinal,kind,text) VALUES ($1,$2,0,'text',$3)`,
                          [work.conversationId, id, text],
                        );
                        await tx.client.query(
                          `INSERT INTO ${table(tx, 'tf_conversation_results')} (conversation_id,turn_id,message_id,sources) VALUES ($1,$2,$3,$4)`,
                          [
                            work.conversationId,
                            work.turnId,
                            id,
                            JSON.stringify([{ kind: 'private-conversation', conversationId: work.conversationId }]),
                          ],
                        );
                        await tx.client.query(
                          `UPDATE ${table(tx, 'tf_conversation_turns')} SET status='completed',response_message_id=$2,error_code=NULL WHERE id=$1`,
                          [work.turnId, id],
                        );
                        await tx.client.query(
                          `UPDATE ${table(tx, 'tf_conversations')} SET next_message_sequence=next_message_sequence+1,activity_at=clock_timestamp() WHERE id=$1`,
                          [work.conversationId],
                        );
                        await recordConversationActivity(tx, work.conversationId);
                        await changed(tx, work, true);
                        const next = await head(tx, work.conversationId);
                        if (next)
                          await tx.client.query(
                            `INSERT INTO ${table(tx, 'tf_conversation_outbox')} (turn_id,conversation_id,generation) VALUES ($1,$2,$3) ON CONFLICT (turn_id,generation) DO UPDATE SET next_attempt_at=clock_timestamp(),dispatched_at=NULL`,
                            [next.id, work.conversationId, next.generation],
                          );
                        return 'completed';
                      }),
                  };
                }
                return undefined;
              },
            );
            // Terminal Slack delivery already returned its transaction without entering the reply-recovery catch.
            if (resumed !== undefined)
              return typeof resumed === 'object' ? observeChatDetail('resume', resumed.finish) : resumed;
            fence = await staged('claim', () => claim(value));
            stage = 'prepare';
            const result = fence ? await complete(fence, onTitle) : 'idle';
            await noteCancelled(fence, result);
            return result;
          } catch (error) {
            if (error instanceof ExternalActionWaiting) return 'idle';
            if (error instanceof CreditAttemptAlreadyDispatched) return 'stale';
            const code =
              telemetryErrorCode(
                typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined,
              ) ?? (error instanceof Error ? modelErrorClass(error.message) : undefined);
            const origin = errorAttributes(error)['error.origin'];
            log('error', 'activity', 'call_failed', {
              operation: 'conversation.reply',
              'error.type': errorType(error),
              ...(code ? { 'error.code': code } : {}),
              ...(origin ? { 'error.origin': origin } : {}),
              'error.stage':
                (typeof error === 'object' && error !== null ? failedStages.get(error) : undefined) ?? stage,
              ...(error instanceof z.ZodError
                ? { 'error.issues': error.issues.map(issue => `${issue.path.join('.')}:${issue.code}`) }
                : {}),
            });
            if (code) noteChatReplyCause(code);
            const modelFailure = modelFailureSchema.safeParse(error instanceof Error ? error.message : null);
            const denied = error instanceof AccessDenied && !(error instanceof SourceAuthorizationUnavailable);
            if (fence) {
              try {
                const result = await fail(
                  fence,
                  error instanceof CreditsExhausted,
                  modelFailure.success ? modelFailure.data : undefined,
                  denied,
                  planning?.failure?.(error)?.code,
                  replyFailureCause(error),
                  onTitle,
                );
                await noteCancelled(fence, result);
                return result;
              } catch {
                throw new Error('conversation-reply-unavailable');
              }
            }
            throw new Error('conversation-reply-unavailable');
          } finally {
            if (fence) await settleUnfinished(fence);
          }
        }),
      reply.success ? reply.data.turnId : undefined,
    );
  }

  function dueTurns(tx: RuntimeTransaction) {
    return `FROM ${table(tx, 'tf_conversation_turns')} t JOIN ${table(tx, 'tf_conversation_outbox')} o ON o.turn_id = t.id AND o.generation = t.generation
          WHERE ((t.status = 'queued' AND (t.retry_at IS NULL OR t.retry_at <= clock_timestamp())) OR (t.status = 'processing' AND t.lease_until <= clock_timestamp()) OR (t.status='waiting' AND t.error_code IN ('slack-action-waiting','mcp-action-waiting','api-call-waiting','coding-run-waiting')))
          AND o.next_attempt_at <= clock_timestamp()
          AND ($1::uuid IS NULL OR t.conversation_id = $1)
          AND NOT EXISTS (SELECT 1 FROM ${table(tx, 'tf_slack_default_turns')} s WHERE s.turn_id=t.id)
          AND NOT EXISTS (SELECT 1 FROM ${table(tx, 'tf_conversation_turns')} p WHERE p.conversation_id = t.conversation_id AND p.accepted_sequence < t.accepted_sequence AND p.status NOT IN ('completed', 'cancelled', 'blocked'))
          ORDER BY o.next_attempt_at, t.id LIMIT 50`;
  }
  const dueRowSchema = z.object({
    conversationId: uuidSchema,
    turnId: uuidSchema,
    generation: z.number().int().nonnegative(),
  });

  async function dueQuery<T>(workspaceId: string, read: (tx: RuntimeTransaction) => Promise<T[]>): Promise<T[]> {
    try {
      return await runtime.transaction(workspaceId, commonCompatibility, read);
    } catch (error) {
      if (workspaceSchemaPending(error)) return [];
      throw error;
    }
  }

  /** A conversation narrows the same due query; every gate still applies. Reads only; dispatchers use `lease`. */
  async function due(workspaceId: string, conversationId?: string): Promise<ReplyWork[]> {
    const scope = conversationId === undefined ? null : uuidSchema.parse(conversationId);
    return dueQuery(workspaceId, async tx =>
      z
        .array(dueRowSchema)
        .parse(
          (
            await tx.client.query(
              `SELECT t.conversation_id AS "conversationId", t.id AS "turnId", t.generation ${dueTurns(tx)}`,
              [scope],
            )
          ).rows,
        )
        .map(row => ({ workspaceId, ...row })),
    );
  }

  /**
   * Takes due turns for one dispatcher: the same gates as `due`, and in the same statement pushes each turn's next
   * attempt `leaseMs` ahead. A concurrent send or sweep skips a turn another dispatcher holds, so a turn is started by
   * one dispatcher until its lease lapses; `acknowledge` then holds it for the claim grace, and `release` hands a failed
   * start straight back to the sweep.
   */
  async function lease(
    workspaceId: string,
    conversationId: string | undefined,
    leaseMs: number,
  ): Promise<{ work: ReplyWork; reason: ChatDispatchReason }[]> {
    const scope = conversationId === undefined ? null : uuidSchema.parse(conversationId);
    const milliseconds = z.number().int().positive().parse(leaseMs);
    return dueQuery(workspaceId, async tx =>
      z
        .array(dueRowSchema.extend({ reason: z.enum(chatDispatchReasons) }))
        .parse(
          (
            await tx.client.query(
              `WITH due AS (
                SELECT t.conversation_id, t.id, t.generation, CASE
                  WHEN t.status = 'waiting' THEN 'waiting'
                  WHEN t.status = 'processing' THEN 'expired'
                  WHEN t.attempts > 0 THEN 'retry'
                  WHEN o.dispatched_at IS NULL THEN 'undispatched'
                  ELSE 'unclaimed' END AS reason
                ${dueTurns(tx)}
                FOR UPDATE OF o SKIP LOCKED)
              UPDATE ${table(tx, 'tf_conversation_outbox')} o SET next_attempt_at = clock_timestamp() + $2 * interval '1 millisecond'
              FROM due WHERE o.turn_id = due.id AND o.generation = due.generation
              RETURNING due.conversation_id AS "conversationId", due.id AS "turnId", due.generation, due.reason`,
              [scope, milliseconds],
            )
          ).rows,
        )
        .map(({ reason, ...row }) => ({ work: { workspaceId, ...row }, reason })),
    );
  }

  /** Returns a leased turn whose start failed to the sweep at once, instead of after its lease. */
  async function release(value: unknown) {
    const work = replyWorkSchema.parse(value);
    await transaction(work.workspaceId, async tx => {
      await tx.client.query(
        `UPDATE ${table(tx, 'tf_conversation_outbox')} SET next_attempt_at = clock_timestamp() WHERE turn_id = $1 AND conversation_id = $2 AND generation = $3 AND next_attempt_at > clock_timestamp()`,
        [work.turnId, work.conversationId, work.generation],
      );
    });
  }

  /**
   * Records a started workflow. A queued turn the worker has not claimed within `graceMs` is due again; turns waiting
   * on an external action keep their 30-second poll.
   */
  async function acknowledge(value: unknown, graceMs = 30_000) {
    const work = replyWorkSchema.parse(value);
    const grace = z.number().int().positive().parse(graceMs);
    return transaction(work.workspaceId, async tx => {
      await tx.client.query(
        `UPDATE ${table(tx, 'tf_conversation_outbox')} o SET dispatched_at = clock_timestamp(), next_attempt_at = clock_timestamp() + CASE
          WHEN EXISTS (SELECT 1 FROM ${table(tx, 'tf_conversation_turns')} t WHERE t.id = o.turn_id AND t.status = 'waiting') THEN interval '30 seconds'
          ELSE $4 * interval '1 millisecond' END
        WHERE turn_id = $1 AND conversation_id = $2 AND generation = $3`,
        [work.turnId, work.conversationId, work.generation, grace],
      );
      if (tx.commonVersion >= 1)
        await tx.client.query(
          `UPDATE ${table(tx, 'tf_conversation_turns')} SET timing_dispatched_at=clock_timestamp() WHERE id=$1 AND timing_started_at IS NOT NULL AND timing_dispatched_at IS NULL`,
          [work.turnId],
        );
    });
  }

  /** Processes a reply and reports whether its first turn, delivered or failed for good, still needs a generated title. */
  async function processReply(value: unknown): Promise<ConversationReplyOutcome> {
    let title: ConversationReplyOutcome['title'];
    const outcome = await process(value, (titleRevision, generation) => {
      title = generation === undefined ? { titleRevision } : { titleRevision, generation };
    });
    return (outcome === 'completed' || outcome === 'failed') && title ? { outcome, title } : { outcome };
  }

  return { claim, complete, fail, process, processReply, due, lease, release, acknowledge };
}
