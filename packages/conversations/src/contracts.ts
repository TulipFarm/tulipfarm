import { z } from 'zod';
import {
  apiCallReceiptSchema,
  appReferenceSchema,
  executionReceiptSchema,
  toolPresentationSchema,
  activityStatusSchema,
  workflowReferenceSchema,
} from './tool-activity.ts';
export { appReferenceSchema, workflowReferenceSchema } from './tool-activity.ts';
import { publicWebReceiptSchema } from './public-web.ts';
import { knowledgeActivitySchema } from './knowledge-activity.ts';
import { compactCommandPartSchema, compactionPartSchema } from './compaction-contracts.ts';
export { publicWebResultSchema, publicWebUrlSchema, webSourceSchema, webPageSchema } from './public-web.ts';
import { uuidSchema } from '@tulipfarm/access';
import { calendarHistoryResultSchema } from '@tulipfarm/google-workspace/calendar-events';
import { googleFileBindingSchema, googleFileIdSchema } from '@tulipfarm/google-workspace/public-contracts';
import { chatDocumentReferences, chatDocumentSchema, chatDocumentText } from './rich-content.ts';
import { rowChangeSchema, rowViewSchema } from './row-view.ts';
import { subagentCardSchema, subagentResultSchema } from './events.ts';
import { layoutActionSchema, layoutSchema } from './layout-contracts.ts';
import { conversationTurnModes } from './turn-modes.ts';

const unicodeText = z
  .string()
  .refine(
    value =>
      !value.includes('\0') && !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(value),
    'Text must be valid PostgreSQL Unicode',
  );
export const textPartSchema = z
  .strictObject({
    kind: z.literal('text'),
    text: unicodeText.min(1),
    content: chatDocumentSchema.optional(),
  })
  .refine(
    part => !part.content || chatDocumentText(part.content) === part.text,
    'Rich content text does not match its projection',
  );
export const attachmentPartSchema = z.strictObject({ kind: z.literal('attachment'), attachmentId: uuidSchema });
export const filePartSchema = z.strictObject({ kind: z.literal('file'), fileId: uuidSchema });
export const googleFilePartSchema = z.strictObject({
  kind: z.literal('google-file'),
  fileId: googleFileIdSchema,
  name: unicodeText.min(1).max(512),
  mimeType: z.string().min(1).max(127),
  expectedIntegration: googleFileBindingSchema,
});
const googleFileDisplaySchema = googleFilePartSchema.omit({ expectedIntegration: true });
const skillIdSchema = z
  .string()
  .regex(/^(?:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[a-z][a-z0-9-]{0,63})$/);
const skillRevisionSchema = z.string().regex(/^(?:latest|[a-f0-9]{64}|[1-9][0-9]{0,8})$/);
export const skillPartSchema = z.strictObject({
  kind: z.literal('skill'),
  skillId: skillIdSchema,
  revision: skillRevisionSchema,
});
export const compactPartSchema = z
  .strictObject({
    kind: z.literal('compact'),
    prompt: unicodeText.trim().min(1).optional(),
    compactionId: uuidSchema.optional(),
  })
  .refine(part => !(part.prompt && part.compactionId), 'A handoff retry cannot change the handoff prompt');
export const inputPartSchema = z.discriminatedUnion('kind', [
  textPartSchema,
  attachmentPartSchema,
  filePartSchema,
  googleFilePartSchema,
  skillPartSchema,
  compactPartSchema,
]);
export const createChatSchema = z
  .strictObject({
    commandId: uuidSchema,
    chatId: uuidSchema,
    projectId: uuidSchema.optional(),
    agentId: uuidSchema.optional(),
  })
  .refine(value => !(value.projectId && value.agentId), 'A chat cannot belong to both a project and an agent');
export const moveChatSchema = z.strictObject({
  commandId: uuidSchema,
  projectId: uuidSchema,
  confirmFullHistoryIncludingAdmins: z.literal(true),
});
export const conversationModelSchema = z.string().regex(/^[a-z0-9][a-z0-9._-]{0,99}$/);
export const chatToolCallLimit = 1000;
export const timeZoneSchema = z
  .string()
  .min(1)
  .max(100)
  .refine(value => {
    try {
      new Intl.DateTimeFormat('en', { timeZone: value });
      return true;
    } catch {
      return false;
    }
  }, 'Unknown timezone');
export const sendMessageSchema = z.strictObject({
  commandId: uuidSchema,
  messageId: uuidSchema,
  model: conversationModelSchema.optional(),
  planConnectionId: uuidSchema.optional(),
  mode: z.enum(conversationTurnModes).optional(),
  app: z
    .strictObject({
      appId: uuidSchema.optional(),
      title: unicodeText.trim().min(1).max(120).optional(),
      visibility: z.enum(['private', 'public']).optional(),
      harness: z.enum(['claude-code', 'codex', 'copilot', 'pi']).optional(),
    })
    .optional(),
  code: z
    .strictObject({
      agent: z.enum(['claude-code', 'codex', 'copilot']),
      repository: z
        .string()
        .trim()
        .min(3)
        .max(200)
        .regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/, 'Repository must be in owner/repo format'),
      baseBranch: z
        .string()
        .trim()
        .min(1)
        .max(200)
        .refine(
          value => !/\s|\.\./.test(value) && !value.startsWith('/') && !value.endsWith('/'),
          'Invalid git branch name',
        ),
      githubAccount: z.string().trim().min(1).max(120).optional(),
      reviewers: z
        .array(
          z.strictObject({
            agent: z.enum(['claude-code', 'codex', 'copilot']),
            model: z.string().trim().min(1).max(120).optional(),
          }),
        )
        .optional(),
      budgetMinutes: z.number().int().min(15).max(1440).optional(),
    })
    .optional(),
  timeZone: timeZoneSchema.optional(),
  parts: z
    .array(inputPartSchema)
    .min(1)
    .max(64)
    .refine(
      parts =>
        parts.reduce((size, part) => size + (part.kind === 'text' ? Buffer.byteLength(part.text) : 0), 0) <= 1048576,
      'Message exceeds 1 MiB',
    )
    .refine(parts => parts.filter(part => part.kind === 'attachment').length <= 20, 'At most 20 attachments')
    .refine(parts => {
      const ids = parts.flatMap(part => (part.kind === 'attachment' ? [part.attachmentId] : []));
      return new Set(ids).size === ids.length;
    }, 'Duplicate attachment')
    .refine(
      parts => parts.filter(part => part.kind === 'file' || part.kind === 'google-file').length <= 20,
      'At most 20 file references',
    )
    .refine(parts => {
      const ids = parts.flatMap(part =>
        part.kind === 'file' ? [part.fileId] : part.kind === 'google-file' ? [`google:${part.fileId}`] : [],
      );
      return new Set(ids).size === ids.length;
    }, 'Duplicate file reference')
    .refine(parts => parts.filter(part => part.kind === 'skill').length <= 1, 'At most one skill')
    .refine(parts => {
      const documents = parts.flatMap(part => (part.kind === 'text' && part.content ? [part.content] : []));
      if (!documents.length) return true;
      const rich = documents.flatMap(document =>
        chatDocumentReferences(document).map(reference => `${reference.source}:${reference.id}`),
      );
      const indexed = parts.flatMap(part =>
        part.kind === 'file'
          ? [`tulipfarm:${part.fileId}`]
          : part.kind === 'google-file'
            ? [`google:${part.fileId}`]
            : [],
      );
      return (
        rich.length === new Set(rich).size &&
        rich.length === indexed.length &&
        rich.every((reference, index) => reference === indexed[index])
      );
    }, 'Rich content file references do not match indexed file parts')
    .refine(
      parts => !parts.some(part => part.kind === 'compact') || parts.length === 1,
      'A compact command must be the only part',
    ),
});
const segmenter = new Intl.Segmenter('und', { granularity: 'grapheme' });
export const chatTitleLimit = 50;
export const chatTitleSchema = unicodeText
  .trim()
  .min(1)
  .max(640)
  .refine(value => [...segmenter.segment(value)].length <= chatTitleLimit, 'Title exceeds 50 characters');
const wordSegmenter = new Intl.Segmenter('und', { granularity: 'word' });
const titleFits = (value: string) => value.length <= 640 && [...segmenter.segment(value)].length <= chatTitleLimit;
export function shortenTitle(text: string) {
  if (titleFits(text)) return text;
  let kept = '';
  let cut = '';
  for (const { segment, isWordLike } of wordSegmenter.segment(text)) {
    if (!titleFits(`${kept}${segment}…`)) break;
    kept += segment;
    if (isWordLike) cut = kept;
  }
  if (!cut)
    for (const { segment } of segmenter.segment(text)) {
      if (!titleFits(`${cut}${segment}…`)) break;
      cut += segment;
    }
  return `${cut.trimEnd()}…`;
}
export function extractPromptText(parts: readonly z.infer<typeof inputPartSchema>[], maxLength = 500): string {
  const collapsed = parts
    .flatMap(part => (part.kind === 'text' ? [part.text] : []))
    .join('')
    .replace(/\uFFFC/gu, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
  if (!collapsed) return '';
  if (collapsed.length <= maxLength) return collapsed;
  return `${collapsed.slice(0, maxLength - 1).trimEnd()}…`;
}
export function initialTitle(parts: readonly z.infer<typeof inputPartSchema>[], skillName = '') {
  const collapse = (value: string) =>
    value
      .replace(/\uFFFC/gu, ' ')
      .replace(/\s+/gu, ' ')
      .trim();
  const text =
    collapse(parts.flatMap(part => (part.kind === 'text' ? [part.text] : [])).join('')) || collapse(skillName);
  return (
    shortenTitle(text) ||
    (parts.some(part => part.kind === 'attachment')
      ? 'Attachments'
      : parts.some(part => part.kind === 'file' || part.kind === 'google-file')
        ? 'Files'
        : 'New chat')
  );
}
export const renameChatSchema = z.strictObject({
  commandId: uuidSchema,
  expectedRevision: z.number().int().nonnegative(),
  title: chatTitleSchema,
});
export const archiveChatSchema = z.strictObject({ commandId: uuidSchema, archived: z.boolean() });
export const pinChatSchema = z.strictObject({ commandId: uuidSchema, pinned: z.boolean() });
export const rateReplySchema = z.strictObject({ rating: z.enum(['up', 'down']).nullable() });
export const replyLessonSchema = z.strictObject({
  status: z.enum(['pending', 'learned', 'nothing', 'failed', 'undone']),
  summary: z.string().nullable(),
});
export type ReplyLesson = z.infer<typeof replyLessonSchema>;
export const replyRatingsSchema = z.strictObject({
  ratings: z.array(
    z.strictObject({
      messageId: uuidSchema,
      rating: z.enum(['up', 'down']),
      lesson: replyLessonSchema.nullable(),
    }),
  ),
});
export type ReplyRating = z.infer<typeof rateReplySchema>['rating'];
export const deleteChatSchema = z.strictObject({ commandId: uuidSchema });
export const historyQuerySchema = z.strictObject({ before: z.number().int().positive().max(2147483647).optional() });
export const cursorSchema = z.strictObject({ activityAt: z.iso.datetime({ precision: 6 }), id: uuidSchema });
export const conversationListScopeSchema = z.enum(['scoped', 'all']);
export type ConversationListScope = z.infer<typeof conversationListScopeSchema>;
export const listQuerySchema = z.strictObject({
  archived: z.boolean().default(false),
  query: unicodeText.max(640).default(''),
  cursor: cursorSchema.optional(),
  projectId: uuidSchema.optional(),
  agentId: uuidSchema.optional(),
  scope: conversationListScopeSchema.default('scoped'),
});
export const chatSchema = z.object({
  id: uuidSchema,
  title: z.string(),
  titleRevision: z.number().int(),
  titleManual: z.boolean().default(false),
  archived: z.boolean(),
  pinned: z.boolean().default(false),
  isClosed: z.boolean().default(false),
  activityAt: z.string(),
  createdAt: z.string(),
  projectId: uuidSchema.nullable().default(null),
  agentId: uuidSchema.nullable().default(null),
  model: conversationModelSchema.nullable().default(null),
  lastMessagePreview: z.string().nullable().optional(),
  needsReview: z.boolean().optional(),
  working: z.boolean().optional(),
});
export const chatDestinationSchema = z.object({
  id: uuidSchema,
  title: z.string(),
  activityAt: z.string(),
  projectId: uuidSchema.nullable(),
  projectName: z.string().nullable(),
});
export const destinationQuerySchema = z.strictObject({ query: unicodeText.max(640).default('') });
export const fileAudienceQuerySchema = z.strictObject({
  fileIds: z
    .array(uuidSchema)
    .min(1)
    .max(5)
    .refine(ids => new Set(ids).size === ids.length, 'Duplicate file'),
});
export const turnStatusSchema = z.enum([
  'queued',
  'processing',
  'waiting',
  'reconciling',
  'failed',
  'completed',
  'cancelled',
  'blocked',
]);
export const modelFallbackCodePrefix = 'model-fallback:';
export function modelFallbackCode(answer: {
  fallback: string;
  fallbackReason?: string | undefined;
  fallbackOwnPlan?: true | undefined;
}) {
  if (!answer.fallbackReason) return answer.fallback;
  return `${answer.fallback}:${answer.fallbackReason}${answer.fallbackOwnPlan ? ':own' : ''}`;
}
export const turnSummarySchema = z.object({
  id: uuidSchema,
  status: turnStatusSchema,
  generation: z.number().int().nonnegative(),
  epoch: z.number().int().nonnegative().optional(),
  errorCode: z.string().nullable().optional(),
  mode: z.literal('plan').optional(),
  planSwitch: z
    .object({
      fromConnectionId: uuidSchema,
      fromAccount: z.string().nullable().optional(),
      toConnectionId: uuidSchema,
      toAccount: z.string().nullable().optional(),
      reason: z.enum(['usage-limit', 'reconnect', 'not-eligible']).nullable().optional(),
    })
    .nullable()
    .optional(),
  stats: z
    .object({
      model: z.string().optional(),
      firstTextMs: z.number().nonnegative().optional(),
      durationMs: z.number().nonnegative().optional(),
      traceId: z.string().optional(),
    })
    .optional(),
});
export const controlTurnSchema = z.strictObject({
  commandId: uuidSchema,
  expectedGeneration: z.number().int().nonnegative(),
});
export const controlResultSchema = z.object({
  turnId: uuidSchema,
  status: z.enum(['queued', 'cancelled']),
  generation: z.number().int().nonnegative(),
});
const skillReference = { skillId: skillIdSchema, revision: skillRevisionSchema, name: z.string().min(1).max(120) };
export const displayPartSchema = z.discriminatedUnion('kind', [
  textPartSchema,
  attachmentPartSchema,
  filePartSchema,
  googleFileDisplaySchema,
  z.strictObject({ kind: z.literal('request'), requestId: uuidSchema }),
  z.strictObject({ kind: z.literal('response'), responseId: uuidSchema }),
  z.strictObject({ kind: z.literal('approval'), approvalId: uuidSchema }),
  z.strictObject({ kind: z.literal('approval-resolution'), approvalId: uuidSchema }),
  z.strictObject({ kind: z.literal('skill'), ...skillReference }),
  z.strictObject({ kind: z.literal('skill-use'), ...skillReference }),
  compactCommandPartSchema,
  compactionPartSchema,
  z.strictObject({ kind: z.literal('layout'), text: z.string(), layout: layoutSchema }),
  z.strictObject({ kind: z.literal('layout-action'), action: layoutActionSchema }),
  z.strictObject({ kind: z.literal('code-session'), sessionId: uuidSchema }),
]);
export const imageReceiptSchema = z.array(
  z.object({
    index: z.number().int().min(0).max(3),
    id: uuidSchema,
    state: z.enum(['pending', 'saved', 'refused', 'failed', 'cancelled']),
  }),
);
export type ImageReceipt = z.infer<typeof imageReceiptSchema>;
export const integrationCardSchema = z.discriminatedUnion('action', [
  z.strictObject({ action: z.literal('connect'), app: z.string().regex(/^[a-z][a-z-]{0,39}$/) }),
  z.strictObject({
    action: z.literal('disconnect'),
    connectionId: z
      .string()
      .regex(/^(google|(github|atlassian):[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})$/),
  }),
  z.strictObject({
    action: z.literal('mcp'),
    name: z.string().min(1).max(120),
    endpoint: z.url({ protocol: /^https$/ }).max(2048),
    authentication: z.enum(['oauth', 'secrets', 'none']),
  }),
  z.strictObject({
    action: z.literal('mcp-package'),
    name: z.string().min(1).max(120),
    package: z.strictObject({
      registry: z.enum(['npm', 'pypi']),
      name: z.string().min(1).max(214),
      version: z.string().min(1).max(128),
    }),
    settings: z
      .array(
        z.strictObject({
          name: z.string().regex(/^[A-Z_][A-Z0-9_]{0,127}$/),
          description: z.string().max(300).optional(),
          secret: z.boolean(),
          required: z.boolean().optional(),
        }),
      )
      .max(20),
    egress: z.array(z.string().max(253)).max(20),
  }),
]);
export const memoryChangeSchema = z.object({
  store: z.enum(['memory', 'knowledge']),
  operation: z.enum(['edit', 'forget', 'add', 'update', 'remove']),
  title: z.string().max(512).optional(),
});
export const toolReceiptSchema = z.object({
  id: uuidSchema,
  tool: z.string(),
  status: z.enum(['running', 'completed', 'blocked', 'failed']),
  activityStatus: activityStatusSchema.optional(),
  activityDetail: z.string().max(300).optional(),
  blockingWorkflows: z
    .array(z.object({ id: uuidSchema, name: z.string().max(256) }))
    .max(5)
    .optional(),
  activity: z.string().nullable().default(null),
  said: z.string().nullable().default(null),
  narration: z.string().nullable().default(null),
  presentation: toolPresentationSchema.optional(),
  web: publicWebReceiptSchema.nullable().default(null),
  api: apiCallReceiptSchema.nullable().optional(),
  execution: executionReceiptSchema.nullable().optional(),
  browserNotOpened: z.literal(true).optional(),
  tableNotProposed: z.literal(true).optional(),
  codingRun: z.literal(true).optional(),
  knowledge: knowledgeActivitySchema.nullable().optional(),
  fileId: uuidSchema.optional(),
  fileIds: z.array(uuidSchema).max(64).optional(),
  importId: uuidSchema.optional(),
  savedSkill: z.object({ id: uuidSchema, name: z.string() }).optional(),
  followUpId: uuidSchema.optional(),
  googleProposalId: uuidSchema.optional(),
  tableProposal: z.literal(true).optional(),
  integration: integrationCardSchema.optional(),
  rowDraftId: uuidSchema.optional(),
  waitingRowDraft: z.object({ id: uuidSchema, table: z.string().max(256).optional() }).optional(),
  rowView: rowViewSchema.optional(),
  rowChange: rowChangeSchema.optional(),
  workflows: z.array(workflowReferenceSchema).optional(),
  apps: z.array(appReferenceSchema).optional(),
  subagents: subagentResultSchema.optional(),
  images: imageReceiptSchema.optional(),
  memoryChange: memoryChangeSchema.optional(),
});
export const stopSubagentSchema = z.strictObject({ id: uuidSchema, key: subagentCardSchema.shape.key });
export const stopSubagentResultSchema = z.object({ requested: z.boolean() });
export const messageSchema = z.object({
  id: uuidSchema,
  sequence: z.number().int().positive(),
  author: z.enum(['human', 'assistant']),
  createdAt: z.string(),
  parts: z.array(displayPartSchema),
  turn: turnSummarySchema.nullable(),
  tools: z.array(toolReceiptSchema).default([]),
  calendarResults: z.array(calendarHistoryResultSchema).default([]),
  followUp: z.object({ id: uuidSchema, instruction: z.string(), requestedAt: z.string() }).nullable().optional(),
  stoppedTurnId: uuidSchema.optional(),
  turnSequence: z.number().int().positive().optional(),
});
export const historySchema = z.object({
  messages: z.array(messageSchema),
  nextBefore: z.number().int().positive().nullable(),
  hasGitHubProposals: z.boolean(),
});
export class ConversationConflict extends Error {
  readonly code:
    | 'command-conflict'
    | 'identity-conflict'
    | 'title-conflict'
    | 'turn-conflict'
    | 'request-conflict'
    | 'credits-exhausted'
    | 'project-archived'
    | 'agent-unavailable'
    | 'move-conflict'
    | 'file-unavailable'
    | 'file-audience'
    | 'google-file-audience'
    | 'google-integration-changed'
    | 'skill-unavailable'
    | 'compaction-not-found'
    | 'maintenance-not-resumable'
    | 'layout-action-unavailable'
    | 'layout-action-sent'
    | 'lesson-changed';
  constructor(code: ConversationConflict['code']) {
    super(code);
    this.code = code;
  }
}
