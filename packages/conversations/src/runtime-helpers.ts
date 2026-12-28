import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { closeUnavailableDraft } from './activity.ts';

import { z } from 'zod';
import { enrollmentRepair } from './tool-recovery.ts';

import {
  AccessDenied,
  ReplyStopped,
  ProjectAudienceDenied,
  currentTableRevisions,
  AuthorizationLockUpgradeError,
  SourceAuthorizationUnavailable,
  SourceLimitExceeded,
  currentMember,
  uuidSchema,
  canAccessTable,
  type HumanActor,
  type AuthorizationTransaction,
} from '@tulipfarm/access';
import { teamLabel } from '@tulipfarm/workspace-storage/team-labels';
import { CreditsExhausted, CreditAttemptAlreadyDispatched } from '@tulipfarm/workspace-storage/credits';
import { qualified, type createWorkspaceRuntime, StorageUnavailableError } from '@tulipfarm/workspace-storage/runtime';
import { turnStatusSchema } from './contracts.ts';
import { cancelExecutionTurn, chatExecutionVersion } from './execution.ts';
import { interruptToolReceipts } from './tool-receipts.ts';
import { notifyConversationChange } from './event-publisher.ts';
import { conversationResultSchema, mergeSources, type ConversationResult, type SourceDependency } from './results.ts';
import { standaloneTurn, turnRequester } from './turn-requester.ts';
import { requireResultSources, requireSlackTurn, requireChatReviewSources } from './source-access.ts';
import { type FileSource } from './file-references.ts';
import { projectReaders, requireProjectAccess } from './project-membership.ts';

import { type ProjectContext } from './project-context.ts';
import { type ChosenOutputStyle } from './output-style.ts';

import {
  log,
  observeChatStage,
  chatReplyFinal,
  chatReplyMeasured,
  noteChatReplyFinal,
  noteChatReplyCause,
  type ChatStageFailure,
  telemetryErrorCode,
} from '@tulipfarm/observability';
import { type EffectiveCompactionPolicy } from './compaction.ts';

import { type ReplyContent } from './turn-files.ts';
import {
  layoutFromReply,
  textLayout,
  tulipfarmCatalogId,
  type Layout,
  type ReplyRenderInput,
} from './layout-contracts.ts';
import type { RendererCall } from './events.ts';
import { accessTeamQuestion } from './team-question.ts';

export type ConversationRuntime = Pick<ReturnType<typeof createWorkspaceRuntime>, 'transaction'>;
export type RuntimeTransaction = Parameters<Parameters<ConversationRuntime['transaction']>[2]>[0];
export const replyWorkSchema = z.strictObject({
  workspaceId: uuidSchema,
  conversationId: uuidSchema,
  turnId: uuidSchema,
  generation: z.number().int().nonnegative(),
});
export type ReplyWork = z.infer<typeof replyWorkSchema>;
export const fenceSchema = replyWorkSchema.extend({ epoch: z.number().int().positive() });
export type ReplyFence = z.infer<typeof fenceSchema>;
export type ReplyStage =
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
export const failedStages = new WeakMap<object, ReplyStage>();
export async function staged<T>(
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
export const table = (tx: AuthorizationTransaction, name: string) => qualified(tx.schema, name);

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
type TeamChoice = { id: string; label: string; recommended?: boolean | undefined };

export async function namedTeamChoices(
  tx: AuthorizationTransaction,
  actor: HumanActor,
  choices: TeamChoice[],
  prompt: string,
) {
  const asksForTeam = accessTeamQuestion(prompt) !== undefined;
  if (!asksForTeam && !choices.some(choice => uuidSchema.safeParse(choice.id).success)) return choices;
  const teams = z
    .array(z.object({ id: z.uuid(), name: z.string(), member: z.boolean() }))
    .parse(
      (
        await tx.client.query(
          `SELECT t.id, t.name, EXISTS (SELECT 1 FROM ${table(tx, 'tf_member_teams')} mt WHERE mt.team_id = t.id AND mt.membership_id = $1) AS member
             FROM ${table(tx, 'tf_teams')} t ORDER BY length(t.name) DESC, t.id`,
          [actor.membershipId],
        )
      ).rows,
    )
    .map(team => ({ ...team, label: teamLabel(team.name) }));
  if (!asksForTeam && !choices.some(choice => teams.some(team => team.id === choice.id))) return choices;
  const escape = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const names = (name: string, text: string) =>
    new RegExp(`(?<![\\p{L}\\p{N}_])${escape(name)}(?![\\p{L}\\p{N}_])`, 'iu').test(text);
  const described = (label: string) => {
    for (const team of teams)
      for (const name of new Set([team.label, team.name])) {
        const rest = new RegExp(`^(?:the )?${escape(name)}(?: team)?(\\s*[(:,–—-].*)?$`, 'iu').exec(label.trim());
        if (!rest) continue;
        const alone = !teams.some(other => other.id !== team.id && names(other.label, rest[1] ?? ''));
        const detail = rest[1]?.trim() ?? '';
        const access = !detail || /^\([^()]*\b(?:access|read[- ]only|read)\b[^()]*\)$/i.test(detail);
        return { team, alone, access, detail, exact: alone && name === team.label };
      }
    return;
  };
  const corrected = choices.map(choice => {
    const own = teams.find(team => team.id === choice.id);
    const meant = described(choice.label);
    if (!own) return { choice, meant: meant?.alone && meant.access && meant.team.member ? meant : undefined };
    const { recommended, ...rest } = choice;
    const label = meant?.exact && meant.team.id === own.id;
    return {
      choice: {
        ...rest,
        label: label ? choice.label : own.member ? own.label : 'Team (name hidden)',
        ...(recommended !== undefined && (!recommended || !meant || meant.team.id === own.id) && { recommended }),
      },
      detail: label ? meant.detail : '',
    };
  });
  const offered = new Map(
    corrected.flatMap(({ choice, detail }) => (detail === undefined ? [] : [[choice.id, detail]])),
  );
  return corrected.flatMap(({ choice, meant }): TeamChoice[] => {
    if (!meant) return [choice];
    const detail = offered.get(meant.team.id);
    if (detail !== undefined) return detail && meant.detail && detail !== meant.detail ? [choice] : [];
    offered.set(meant.team.id, meant.detail);
    return [{ ...choice, id: meant.team.id, label: meant.exact ? choice.label : meant.team.label }];
  });
}
export const modelPartText = `CASE p.kind WHEN 'layout-action' THEN E'\\n\\n[Layout action] The person used a control in your reply instead of typing: ' || (to_jsonb(p)->'layout_action')::text ELSE p.text END`;
export const failureFallbacks: Readonly<Record<string, string>> = {
  'members.find': 'Point them to the Members and Teams pages instead.',
};
export const skillFailureReasons: Readonly<Record<string, string>> = {
  'invalid-package':
    'The skill draft is missing or has an invalid name, description, or instructions. Fix the draft and prepare the review again. If a detail is missing, ask the person for it.',
  'package-unavailable': 'The skill draft is no longer available. Prepare it again.',
  'package-limit':
    'The skill is too large, or too many skill reviews are waiting. Suggest shortening the skill, or cancelling reviews the person no longer needs.',
  'import-conflict': 'The skill or review changed. Read its current version before preparing another review.',
  'import-expired': 'The skill review expired. Prepare a new review.',
};
export function skillFailure(name: string, error: unknown) {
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
export const rootConversationSchema = z
  .object({
    owner_user_id: z.string(),
    owner_membership_id: uuidSchema,
    next_message_sequence: z.number().int(),
    title_manual: z.boolean(),
    title_revision: z.number().int(),
    project_id: uuidSchema.nullable(),
    agent_id: uuidSchema.nullable().default(null),
  })
  .optional();
export const turnSchema = z.object({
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
  plan_id: uuidSchema.nullable(),
  error_code: z.string().nullable(),
});

export type ConversationToolContext = {
  runtime: ConversationRuntime;
  workspaceId: string;
  actor: HumanActor;
  callId: string;
  origin: {
    conversationId: string;
    previousTableId?: string;
    turnId: string;
    sources: SourceDependency[];
    files?: readonly FileSource[];
    generation?: number;
    epoch?: number;
  };
  signal?: AbortSignal;
};
export type ConversationReplyOutcome = {
  outcome: 'completed' | 'idle' | 'retry' | 'failed' | 'stale';
  title?: { titleRevision: number; generation?: number };
};
export type TitleListener = (titleRevision: number, generation?: number) => void;
export const placeholderTitleRevision = 1;
export const needsGeneratedTitle = (chat: {
  title_manual: boolean;
  title_revision: number;
  slack: unknown;
  context: unknown;
}) => !chat.title_manual && chat.title_revision <= placeholderTitleRevision && !chat.slack && !chat.context;
export type ReplySettlement = (tx: ReplyTransaction) => Promise<void>;
export type ReplyTransaction = RuntimeTransaction;
export type ConversationReply = (input: {
  model: string;
  messages: ({ role: 'user' | 'assistant'; text: string } | { role: 'user'; content: ReplyContent })[];
  sourceMessages?: { role: 'user' | 'assistant'; text: string; rowReviews?: { table: string; input: unknown }[] }[];
  fence: ReplyFence;
  readPersonalMemory: () => Promise<{ content: string; revision: number } | undefined>;
  personalMemory?: () => Promise<{ content: string; revision: number } | undefined>;
  outputStyle?: ChosenOutputStyle;
  assistantName?: string;
  settle?: (settlement: ReplySettlement) => void;
  timeZone: string | null;
  toolCallLimit?: number;
  priorCalls?: number;
  previousTarget?: 'table' | 'row';
  priorToolCalls?: readonly unknown[];
  resumable?: boolean;
  priorFileResults?: readonly { call: unknown; result: unknown }[];
  planFiles?: readonly string[];
  priorToolResults?: readonly { call: unknown; output: unknown }[];
  readWorkspaceDirectory?: () => Promise<unknown>;
  priorReviewCards?: readonly import('./results.ts').ReviewCardReference[];
  earlierMessages?: boolean;
  chatFiles?: boolean;
  codingRuns?: boolean;
  builtinSkills?: readonly string[];
  waitingCards?: () => Promise<number>;
  requestCards?: (ids: readonly string[]) => Promise<{ open: number; uncounted: number }>;
  waitingRowCards?: () => Promise<{ table: string; input: unknown }[]>;
  retainedSources?: SourceDependency[];
  previewSources?: () => SourceDependency[];
  describedHandles?: string[];
  project?: ProjectContext;
  agent?: { id: string; name: string; instructions: string };
  compactionPolicy?: EffectiveCompactionPolicy;
  executeTool: (
    name: string,
    external: boolean,
    operation: (context: ConversationToolContext) => Promise<unknown>,
    dependencies?: readonly SourceDependency[],
    call?: unknown,
    activity?: string,
    narration?: string,
    beforeRun?: () => Promise<void>,
  ) => Promise<unknown>;
}) => Promise<string | ConversationResult>;
export const historySchema = z.array(
  z.object({
    id: uuidSchema,
    role: z.enum(['user', 'assistant']),
    text: z.string(),
    acceptedSequence: z.number().int(),
    rowReviews: z.array(z.object({ table: z.string(), input: z.unknown() })).optional(),
  }),
);
export const priorHistorySchema = z.array(historySchema.element.extend({ stopped: z.boolean() }));

export type AnswerLayout = { input: ReplyRenderInput } | { failed: string } | undefined;

export function replyLayout(answer: AnswerLayout, text: string, messageId: string): Layout | null {
  if (!answer) return null;
  if ('failed' in answer)
    return text === answer.failed ? textLayout(text, messageId, { notice: 'layout-failed' }) : null;
  if (text !== answer.input.summary) return null;
  const checked = layoutFromReply(answer.input, messageId);
  return checked.ok ? checked.layout : textLayout(text, messageId, { notice: 'layout-failed' });
}

export function rendererCalls(input: ReplyRenderInput, messageId: string): RendererCall[] {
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
export type ResumeApiCall = (context: {
  runtime: ConversationRuntime;
  workspaceId: string;
  actor: HumanActor;
  conversationId: string;
  turnId: string;
  callId: string;
}) => Promise<{ state: 'waiting' } | { state: 'done'; result: unknown; sources: SourceDependency[] }>;
export type ResumeCodingRun = ResumeApiCall;
export const executionStepSchema = z.object({
  call_id: uuidSchema,
  call: z.json(),
  sources: conversationResultSchema.shape.sources,
  output: z.json().nullable(),
  tool: z.string(),
  status: z.string(),
  before_retry: z.boolean().optional(),
});
export const mcpWaitSchema = z.object({
  result: z.object({ provider: z.literal('workspace-mcp'), kind: z.literal('waiting'), actionId: uuidSchema }),
});
export const apiCallWaitSchema = z.object({
  result: z.object({ provider: z.literal('api-call'), kind: z.literal('waiting'), callId: uuidSchema }),
});
export const codingRunWaitSchema = z.object({
  result: z.object({ provider: z.literal('coding-run'), kind: z.literal('waiting'), runId: uuidSchema }),
});
export const protectedOutputSchema = z.object({ result: z.unknown(), sources: conversationResultSchema.shape.sources });
export const rolledBackWriteResult = { error: 'write-rolled-back' } as const;
const rolledBackWrite = z.object({
  rolledBack: z.literal(true),
  result: z.strictObject({ error: z.literal(rolledBackWriteResult.error) }),
});

export function enrollmentRepairId(steps: readonly z.infer<typeof executionStepSchema>[]) {
  if (
    steps.at(-1)?.tool !== 'present.choice' ||
    steps.at(-1)?.status !== 'completed' ||
    steps.at(-2)?.tool !== 'agents.draft' ||
    steps.at(-2)?.status !== 'blocked'
  )
    return;
  const index = enrollmentRepair(
    steps.map(step => ({
      call: step.call,
      output: z.object({ result: z.unknown() }).safeParse(step.output).data?.result,
    })),
  );
  return steps[index]?.call_id;
}
export const atomicWriteTools: ReadonlySet<string> = new Set([
  'tables.propose',
  'agents.draft',
  'workflows.draft',
  'rows.create',
  'rows.create.batch',
  'rows.update',
  'rows.update.batch',
  'rows.delete',
  'tasks.create',
  'tasks.update',
  'tasks.assign',
  'plan.save',
]);
const helperDelegation = z.object({
  tool: z.literal('agents.delegate'),
  agents: z.array(z.object({ kind: z.literal('helper') })).min(1),
});
export function canRunAgain(step: z.infer<typeof executionStepSchema>) {
  if (step.status !== 'failed' || step.call === null) return false;
  if (step.output !== null) return rolledBackWrite.safeParse(step.output).success;
  return atomicWriteTools.has(step.tool) || helperDelegation.safeParse(step.call).success;
}
export class ExternalActionWaiting extends Error {}
export const privateReply =
  'This answer isn’t shown here because it uses information that at least one person in this project can’t see. Ask again in a private chat outside this project.';
export const modelFailureSchema = z.enum([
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
export type ModelFailure = z.infer<typeof modelFailureSchema>;
export const terminalModelFailures = new Set<ModelFailure>([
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
export const replyHandedOver = 'worker-restart';
export class ReplyHandedOver extends Error {
  readonly code = replyHandedOver;
  constructor() {
    super('conversation-worker-restart');
    this.name = 'ReplyHandedOver';
  }
}
export function replyFailureCause(error: unknown): string | undefined {
  if (error instanceof ReplyHandedOver) return error.code;
  const code = typeof error === 'object' && error !== null && 'code' in error ? error.code : undefined;
  if (error instanceof AccessDenied && (code === 'source-changed' || code === 'source-limit')) return code;
  if (code === '40P01' || code === '40001') return 'database-conflict';
  if (error instanceof Error && error.message === 'conversation-context-overflow') return 'context-limit';
  if (error instanceof SourceAuthorizationUnavailable && code === 'github-rate-limited') return code;
  if (code === 'tool-unavailable') return code;
  return undefined;
}
const retryableDatabaseConflictCodes = new Set(['40P01', '40001', '55P03']);
export function retryableDatabaseConflict(error: unknown): boolean {
  let current: unknown = error;
  for (let depth = 0; depth < 4 && typeof current === 'object' && current !== null; depth++) {
    const code = 'code' in current ? current.code : undefined;
    if (typeof code === 'string' && retryableDatabaseConflictCodes.has(code)) return true;
    current = 'cause' in current ? current.cause : undefined;
  }
  return false;
}
export async function runAuthorizedTransaction<T>(
  attempt: (mode: 'read' | 'write') => Promise<T>,
  initialMode: 'read' | 'write' = 'read',
  maxConflictRetries = 3,
): Promise<T> {
  let mode = initialMode;
  for (let retries = 0; ;) {
    try {
      return await attempt(mode);
    } catch (error) {
      if (mode === 'read' && error instanceof AuthorizationLockUpgradeError) {
        mode = 'write';
        continue;
      }
      if (retries >= maxConflictRetries || !retryableDatabaseConflict(error)) throw error;
      const backoff = Math.min(400, 25 * 2 ** retries) * (0.5 + Math.random());
      retries++;
      await delay(backoff);
    }
  }
}
export const terminalReplyCauses = new Set(['tool-unavailable']);
export const conversationToolNameAllowed = (name: string) => /^[a-z][a-zA-Z0-9.]{0,63}$/.test(name);

export const modelFailureEndsTurn = (failure: string) => {
  const parsed = modelFailureSchema.safeParse(failure);
  return parsed.success && terminalModelFailures.has(parsed.data);
};
export const busyModelFailures = new Set(['model-rate-limit', 'model-overload']);
export const crashedAttemptLimit = 2;
export const attemptLimit = (code: string | null | undefined) => (code && busyModelFailures.has(code) ? 10 : 5);

export const filesLeaseRenewMs = 20_000;
export const toolHeartbeatMs = 3_000;
export const turnFilesDeadlineMs = 120_000;

export async function renewConversationReplyLease(
  tx: AuthorizationTransaction,
  fence: ReplyFence,
  leaseMs = 60_000,
): Promise<void> {
  await tx.client.query(`SELECT id FROM ${table(tx, 'tf_conversations')} WHERE id=$1 FOR UPDATE`, [
    fence.conversationId,
  ]);
  const renewed = await tx.client.query(
    `UPDATE ${table(tx, 'tf_conversation_turns')} SET lease_until=clock_timestamp()+$5*interval '1 millisecond'
    WHERE id=$1 AND conversation_id=$2 AND generation=$3 AND attempt_epoch=$4
      AND status='processing' AND lease_until>clock_timestamp()`,
    [fence.turnId, fence.conversationId, fence.generation, fence.epoch, leaseMs],
  );
  if (!renewed.rowCount) throw await inactiveReplyDenial(tx, fence.turnId);
}

export const replyTimingSchema = z.object({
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

export async function noteReplyTiming(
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

export async function changed(tx: AuthorizationTransaction, work: ReplyWork, settled = false) {
  await notifyConversationChange(tx, {
    workspaceId: work.workspaceId,
    conversationId: work.conversationId,
    turnId: work.turnId,
    settled,
  });
  if (!settled) return;
  await noteReplyTiming(tx, work.turnId);
  await releaseFailedReply(tx, work.conversationId);
}

export async function releaseFailedReply(
  tx: AuthorizationTransaction & { commonVersion?: number },
  conversationId: string,
) {
  const released = await tx.client.query(
    `UPDATE ${table(tx, 'tf_conversation_turns')} f SET status='blocked',lease_until=NULL,retry_at=NULL
    WHERE f.conversation_id=$1 AND f.status='failed' AND EXISTS (
      SELECT 1 FROM ${table(tx, 'tf_conversation_turns')} q
      WHERE q.conversation_id=f.conversation_id AND q.status='queued' AND q.accepted_sequence>f.accepted_sequence)
    RETURNING f.id`,
    [conversationId],
  );
  if (!released.rowCount) return;
  if ((tx.commonVersion ?? 0) >= chatExecutionVersion)
    for (const turn of z.array(z.object({ id: uuidSchema })).parse(released.rows))
      await cancelExecutionTurn(tx, conversationId, turn.id);
  await wakeHead(tx, conversationId);
}

export async function failTurn(
  tx: AuthorizationTransaction,
  work: ReplyWork,
  code: string,
  stage: ReplyStage = 'context',
) {
  logStoppedTurn(code, stage);
  await tx.client.query(
    `UPDATE ${table(tx, 'tf_conversation_turns')} SET status='failed',lease_until=NULL,retry_at=NULL,error_code=$2 WHERE id=$1`,
    [work.turnId, code],
  );
  await interruptToolReceipts(tx, work.turnId, 'failed');
  await changed(tx, work, true);
}
export const skillUnavailable = (tx: AuthorizationTransaction, work: ReplyWork) =>
  failTurn(tx, work, 'skill-unavailable');
export function logStoppedTurn(code: string, stage: ReplyStage) {
  const known = telemetryErrorCode(code);
  log('error', 'activity', 'call_failed', {
    operation: 'conversation.reply',
    'error.type': 'ReplyStopped',
    'error.code': known ?? 'unclassified',
    'error.stage': stage,
  });
  noteChatReplyCause(known);
}

export type EndedReply = 'turn-superseded' | 'plan-budget';

export type ConversationPlanning = {
  readOnlyCall?: (call: { tool: string; method?: unknown }) => boolean;
  allowsResearch(name: string, call: unknown): boolean;
  authorizeTool?: (
    tx: RuntimeTransaction,
    fence: ReplyFence,
    name: string,
    callId: string,
    call?: unknown,
  ) => Promise<void>;
  recordToolTime?: (tx: RuntimeTransaction, callId: string, elapsedMilliseconds: number) => Promise<void>;
  context?: (tx: RuntimeTransaction, fence: ReplyFence) => Promise<string | null>;
  finish?: (
    tx: RuntimeTransaction,
    fence: ReplyFence,
    ended?: EndedReply,
  ) => Promise<{ kind: 'continue' } | { kind: 'complete'; text?: string }>;
  failure?: (error: unknown) => { code: 'plan-budget'; instruction: string } | null;
};

export type ConversationSecrets = {
  enabled(): boolean;
  prepare(call: unknown): { ok: true; prompt: string; request: unknown } | { ok: false; result: unknown };
  preflight?: (
    tx: AuthorizationTransaction,
    input: {
      workspaceId: string;
      conversationId: string;
      turnId: string;
      membershipId: string;
      request: unknown;
    },
  ) => Promise<{ ok: true } | { ok: false; result: unknown }>;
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

export async function readableDrafts(
  tx: RuntimeTransaction,
  fence: ReplyFence,
  actor: HumanActor,
  { turnId, closeUnreadable = true }: { turnId?: string; closeUnreadable?: boolean } = {},
) {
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
  const agentDraftIds: string[] = [];
  for (const draft of rows)
    try {
      await requireChatReviewSources(tx, actor, draft.sources, draft.kind === 'row');
      if (draft.kind === 'agent' && draft.turn_id !== fence.turnId) agentDraftIds.push(draft.id);
      readable++;
    } catch (error) {
      if (error instanceof SourceAuthorizationUnavailable) throw error;
      if (!(error instanceof AccessDenied)) throw error;
      if (closeUnreadable) await closeUnavailableDraft(tx, { ...fence, turnId: draft.turn_id }, actor, draft.id);
    }
  return { readable, unavailable: rows.length - readable, agentDraftIds };
}

const reviewCardStatuses = {
  waiting: "waiting for the requester's review",
  dismissed: 'dismissed by the requester, not applied',
  replaced: 'closed because the change was made another way',
  unavailable: 'closed, no longer available',
  approved: 'approved by the requester',
  applied: 'approved and applied',
  rejected: 'rejected by the requester, not run',
  expired: 'expired, not run',
  succeeded: 'approved and completed',
  failed: 'approved, but Google rejected it',
  unconfirmed: 'approved, outcome not confirmed',
} as const;

const reviewCardStatusNames = Object.keys(reviewCardStatuses) as (keyof typeof reviewCardStatuses)[];

export async function reviewCards(tx: RuntimeTransaction, fence: ReplyFence, actor: HumanActor) {
  const { rows } = await tx.client.query(
    `SELECT card,status FROM (
      SELECT d.id,d.created_at,concat_ws(' ',CASE WHEN d.proposal->>'kind'='row' THEN split_part(d.proposal->'input'->>'tool','.',2) END,d.proposal->>'kind') AS card,
        CASE WHEN a.draft_id IS NULL THEN 'waiting'
          WHEN a.outcome->>'kind'='dismissed' THEN CASE WHEN a.input->>'decision'='workspace-policy' THEN 'replaced' ELSE 'dismissed' END
          WHEN a.outcome->>'kind'='unavailable' THEN 'unavailable'
          WHEN a.outcome->>'kind'='row' THEN 'applied' ELSE 'approved' END AS status
      FROM ${table(tx, 'tf_chat_authoring_drafts')} d LEFT JOIN ${table(tx, 'tf_chat_authoring_decisions')} a ON a.draft_id=d.id
      WHERE d.conversation_id=$1 AND d.turn_id<>$2 AND d.membership_id=$3 AND d.user_id=$4
      UNION ALL
      SELECT p.id,p.created_at,p.operation->>'kind' AS card,
        CASE WHEN r.status IN ('succeeded','failed') THEN r.status WHEN r.proposal_id IS NOT NULL THEN 'unconfirmed'
          WHEN g.decision='reject' THEN 'rejected' ELSE 'expired' END AS status
      FROM ${table(tx, 'tf_google_proposals')} p JOIN ${table(tx, 'tf_conversation_tool_calls')} c ON c.id=p.command_id
      LEFT JOIN ${table(tx, 'tf_google_decisions')} g ON g.proposal_id=p.id LEFT JOIN ${table(tx, 'tf_google_receipts')} r ON r.proposal_id=p.id
      WHERE c.conversation_id=$1 AND c.turn_id<>$2 AND p.membership_id=$3 AND p.user_id=$4 AND c.tool='google.propose' AND c.status='completed'
        AND (g.decision='reject' OR (r.proposal_id IS NOT NULL AND g.decision='approve') OR (r.proposal_id IS NULL AND p.expires_at<=clock_timestamp()))
    ) cards ORDER BY created_at DESC,id DESC LIMIT 10`,
    [fence.conversationId, fence.turnId, actor.membershipId, actor.userId],
  );
  return z
    .array(z.object({ card: z.string(), status: z.enum(reviewCardStatusNames) }))
    .parse(rows)
    .reverse()
    .map(({ card, status }) => `- ${card}: ${reviewCardStatuses[status]}`);
}

export async function loadRootConversation(
  tx: RuntimeTransaction,
  work: ReplyWork,
  externalContext?: ExternalConversationContext,
) {
  const { conversationId, turnId } = work;
  const chat = rootConversationSchema.parse(
    (
      await tx.client.query(
        `SELECT owner_user_id, owner_membership_id, next_message_sequence, title_manual, title_revision, project_id AS project_id, (to_jsonb(c)->>'agent_id')::uuid AS agent_id FROM ${table(tx, 'tf_conversations')} c WHERE id = $1 AND kind = 'private' FOR UPDATE`,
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

export async function requireProjectAudience(
  tx: RuntimeTransaction,
  projectId: string,
  conversationId: string,
  sources: SourceDependency[],
) {
  const current = await currentTableRevisions(tx, mergeSources(sources));
  for (const reader of await projectReaders(tx, projectId)) {
    try {
      await requireResultSources(tx, reader, conversationId, current);
    } catch (error) {
      if (
        !(error instanceof AccessDenied) ||
        error instanceof SourceAuthorizationUnavailable ||
        error instanceof SourceLimitExceeded
      )
        throw error;
      throw new ProjectAudienceDenied();
    }
  }
}

export async function projectAudienceCanRead(...args: Parameters<typeof requireProjectAudience>) {
  try {
    await requireProjectAudience(...args);
    return true;
  } catch (error) {
    if (error instanceof AccessDenied && !(error instanceof SourceLimitExceeded)) return false;
    throw error;
  }
}

export async function head(tx: AuthorizationTransaction, conversationId: string) {
  return turnSchema.optional().parse(
    (
      await tx.client.query(
        `SELECT id, source_message_id, accepted_sequence, responder, status, attempt_epoch, attempts, generation, error_code, COALESCE((to_jsonb(t)->>'planning_mode')::boolean, false) AS planning_mode,
    (to_jsonb(t)->>'plan_id')::uuid AS plan_id,
    COALESCE(lease_until > clock_timestamp(), false) AS lease_live,
    COALESCE(retry_at <= clock_timestamp(), true) AS retry_due
    FROM ${table(tx, 'tf_conversation_turns')} t WHERE conversation_id = $1 AND status NOT IN ('completed', 'cancelled', 'blocked') ORDER BY accepted_sequence LIMIT 1 FOR UPDATE`,
        [conversationId],
      )
    ).rows[0],
  );
}

export async function replyCancelled(tx: AuthorizationTransaction, turnId: string) {
  const turn = await tx.client.query(
    `SELECT 1 FROM ${table(tx, 'tf_conversation_turns')} WHERE id = $1 AND status = 'cancelled'`,
    [turnId],
  );
  return Boolean(turn.rowCount);
}

export async function inactiveReplyDenial(tx: AuthorizationTransaction, turnId: string) {
  return (await replyCancelled(tx, turnId)) ? new ReplyStopped() : new AccessDenied();
}

export async function saveStatusReply(tx: RuntimeTransaction, work: ReplyWork, sequence: number, text: string) {
  const id = randomUUID();
  await tx.client.query(
    `INSERT INTO ${table(tx, 'tf_conversation_messages')} (id,conversation_id,sequence,author_kind) VALUES ($1,$2,$3,'assistant')`,
    [id, work.conversationId, sequence],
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
  return id;
}

export async function bumpSequence(tx: RuntimeTransaction, conversationId: string) {
  await tx.client.query(
    `UPDATE ${table(tx, 'tf_conversations')} SET next_message_sequence = next_message_sequence + 1 WHERE id = $1`,
    [conversationId],
  );
}

export async function finishTurn(tx: RuntimeTransaction, fence: ReplyFence, messageId: string) {
  await tx.client.query(
    `UPDATE ${table(tx, 'tf_conversation_turns')} SET status = 'completed', response_message_id = $2, lease_until = NULL, retry_at = NULL, error_code = NULL WHERE id = $1`,
    [fence.turnId, messageId],
  );
  await interruptToolReceipts(tx, fence.turnId, 'failed');
  await bumpSequence(tx, fence.conversationId);
  await changed(tx, fence, true);
  await wakeHead(tx, fence.conversationId);
}

async function wakeHead(tx: AuthorizationTransaction, conversationId: string) {
  const next = await head(tx, conversationId);
  if (next)
    await tx.client.query(
      `INSERT INTO ${table(tx, 'tf_conversation_outbox')} (turn_id, conversation_id, generation) VALUES ($1,$2,$3) ON CONFLICT (turn_id, generation) DO UPDATE SET next_attempt_at = clock_timestamp(), dispatched_at = NULL`,
      [next.id, conversationId, next.generation],
    );
}

export const rethrown = (error: unknown) =>
  error instanceof CreditsExhausted || error instanceof CreditAttemptAlreadyDispatched || error instanceof AccessDenied;

export type RootConversation = NonNullable<Awaited<ReturnType<typeof loadRootConversation>>>;
export type TurnHead = NonNullable<Awaited<ReturnType<typeof head>>>;
export type RuntimeTransactionRunner = <T>(
  workspaceId: string,
  operation: (tx: RuntimeTransaction) => Promise<T>,
  mode?: 'read' | 'write',
  maxConflictRetries?: number,
) => Promise<T>;
export type GuardedTurnRunner = <T>(
  fence: ReplyFence,
  operation: (tx: RuntimeTransaction, chat: { next_message_sequence: number }) => Promise<T>,
) => Promise<T | 'stale'>;
