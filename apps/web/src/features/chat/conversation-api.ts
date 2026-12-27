import { z } from 'zod';
import {
  activityStatusSchema,
  apiCallReceiptSchema,
  appReferenceSchema,
  executionReceiptSchema,
  toolPresentationSchema,
  workflowReferenceSchema,
} from '@tulipfarm/conversations/tool-activity';
import { publicWebReceiptSchema } from '@tulipfarm/conversations/public-web';
import { knowledgeActivitySchema } from '@tulipfarm/conversations/knowledge-activity';
import { rowChangeSchema, rowViewSchema } from '@tulipfarm/conversations/row-view';
import { transcriptOrder } from '@tulipfarm/conversations/transcript-order';
import { calendarHistoryResultSchema } from '@tulipfarm/google-workspace/calendar-events';
import { draftViewSchema, draftOutcomeSchema, type draftDecisionSchema } from '@tulipfarm/agents/draft-contracts';
import type { CodeSessionStartInput } from '@tulipfarm/agents/code-session-contracts';
import { chatDocumentSchema } from '@tulipfarm/conversations/rich-content';
import { layoutActionResultSchema, type LayoutActionRequest } from '@tulipfarm/conversations/layout-contracts';
import type { ConversationTurnMode } from '@tulipfarm/conversations/turn-modes';
import {
  compactCommandPartSchema,
  compactionDetailSchema,
  compactionPartSchema,
} from '@tulipfarm/conversations/compaction-contracts';
import { maintenanceViewSchema } from '@tulipfarm/conversations/maintenance-contracts';
import { firedFollowUpSchema, followUpViewSchema } from '@tulipfarm/agents/follow-up-contracts';
import { subagentResultSchema } from '@tulipfarm/conversations/events';
import { apiOrigin } from '@/lib/auth';
import { textLengthError } from './text-limit';
import { writesAllowed } from '@/lib/http';
import { TableRequestError } from '@/features/tables/request-state';
import {
  approvalSchema,
  informationSchema,
  approvalOutcomeSchema,
  requestOutcomeSchema,
  type Interaction,
  type InteractionCommand,
  type InteractionReference,
} from './interaction-contracts';
import { createPageReuse, readPageWindow, type PageReuse } from './page-reuse';
import {
  chatListReads,
  chatSchema,
  conversationRequest,
  digestSchema,
  listSchema,
  type Chat,
  type ChatListPage,
} from './chat-list-api';

const turnSchema = z.object({
  id: z.uuid(),
  status: z.enum(['queued', 'processing', 'waiting', 'reconciling', 'failed', 'completed', 'cancelled', 'blocked']),
  generation: z.number().int().nonnegative(),
  epoch: z.number().int().nonnegative().optional(),
  errorCode: z.string().nullable().optional(),
  mode: z.literal('plan').optional(),
  stats: z
    .object({
      model: z.string().optional(),
      firstTextMs: z.number().nonnegative().optional(),
      durationMs: z.number().nonnegative().optional(),
      traceId: z.string().optional(),
    })
    .optional(),
  planSwitch: z
    .object({
      fromConnectionId: z.uuid(),
      fromAccount: z.string().nullable().optional(),
      toConnectionId: z.uuid(),
      toAccount: z.string().nullable().optional(),
      reason: z.enum(['usage-limit', 'reconnect', 'not-eligible']).nullable().optional(),
    })
    .nullable()
    .optional(),
});
const attachmentSchema = z.object({
  id: z.uuid(),
  filename: z.string(),
  mediaType: z.string(),
  size: z.number().int(),
  sha256: z.string(),
  state: z.enum(['reserved', 'ready', 'bound', 'abandoned']),
  expiresAt: z.string(),
});
const skillReference = { skillId: z.string().min(1), revision: z.string().min(1), name: z.string().min(1) };
const partSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('text'), text: z.string(), content: chatDocumentSchema.optional() }),
  z.object({ kind: z.literal('layout'), text: z.string(), layout: z.unknown() }),
  z.object({
    kind: z.literal('layout-action'),
    action: z.object({
      messageId: z.uuid(),
      name: z.string(),
      sourceComponentId: z.string(),
      context: z.record(z.string(), z.unknown()).default({}),
      labels: z.record(z.string(), z.string()).optional(),
    }),
  }),
  z.object({ kind: z.literal('attachment'), attachmentId: z.uuid() }),
  z.object({ kind: z.literal('file'), fileId: z.uuid() }),
  z.object({ kind: z.literal('google-file'), fileId: z.string(), name: z.string(), mimeType: z.string() }),
  z.object({ kind: z.literal('request'), requestId: z.uuid() }),
  z.object({ kind: z.literal('response'), responseId: z.uuid() }),
  z.object({ kind: z.literal('approval'), approvalId: z.uuid() }),
  z.object({ kind: z.literal('approval-resolution'), approvalId: z.uuid() }),
  z.object({ kind: z.literal('code-session'), sessionId: z.uuid() }),
  z.object({ kind: z.literal('skill'), ...skillReference }),
  z.object({ kind: z.literal('skill-use'), ...skillReference }),
  compactCommandPartSchema,
  compactionPartSchema,
]);
const imageReceiptSchema = z.array(
  z.object({
    index: z.number().int().min(0).max(3),
    id: z.uuid(),
    state: z.enum(['pending', 'saved', 'refused', 'failed', 'cancelled']),
  }),
);
export type ImageReceipt = z.infer<typeof imageReceiptSchema>[number];
const integrationCardSchema = z.discriminatedUnion('action', [
  z.object({ action: z.literal('connect'), app: z.string() }),
  z.object({ action: z.literal('disconnect'), connectionId: z.string() }),
  z.object({
    action: z.literal('mcp'),
    name: z.string(),
    endpoint: z.string(),
    authentication: z.enum(['oauth', 'secrets', 'none']),
  }),
  z.object({
    action: z.literal('mcp-package'),
    name: z.string(),
    package: z.object({ registry: z.enum(['npm', 'pypi']), name: z.string(), version: z.string() }),
    settings: z.array(
      z.object({
        name: z.string(),
        description: z.string().optional(),
        secret: z.boolean(),
        required: z.boolean().optional(),
      }),
    ),
    egress: z.array(z.string()),
  }),
]);
export type IntegrationCardView = z.infer<typeof integrationCardSchema>;
const messageSchema = z.object({
  id: z.uuid(),
  sequence: z.number().int().positive(),
  author: z.enum(['human', 'assistant']),
  createdAt: z.string(),
  parts: z.array(partSchema),
  turn: turnSchema.nullable(),
  tools: z
    .array(
      z.object({
        id: z.uuid(),
        tool: z.string(),
        status: z.enum(['running', 'completed', 'blocked', 'failed']),
        activityStatus: activityStatusSchema.optional(),
        activityDetail: z.string().max(300).optional(),
        blockingWorkflows: z.array(z.object({ id: z.uuid(), name: z.string() })).optional(),
        activity: z.string().nullable().optional(),
        said: z.string().nullable().optional(),
        narration: z.string().nullable().optional(),
        presentation: toolPresentationSchema.optional(),
        web: publicWebReceiptSchema.nullable().optional(),
        api: apiCallReceiptSchema.nullable().optional(),
        execution: executionReceiptSchema.nullable().optional(),
        knowledge: knowledgeActivitySchema.nullable().optional(),
        fileId: z.uuid().optional(),
        fileIds: z.array(z.uuid()).max(64).optional(),
        importId: z.uuid().optional(),
        savedSkill: z.object({ id: z.uuid(), name: z.string() }).optional(),
        followUpId: z.uuid().optional(),
        googleProposalId: z.uuid().optional(),
        tableProposal: z.literal(true).optional(),
        codingRun: z.literal(true).optional(),
        browserNotOpened: z.literal(true).optional(),
        tableNotProposed: z.literal(true).optional(),
        integration: integrationCardSchema.optional(),
        rowDraftId: z.uuid().optional(),
        waitingRowDraft: z.object({ id: z.uuid(), table: z.string().optional() }).optional(),
        rowView: rowViewSchema.optional(),
        rowChange: rowChangeSchema.optional(),
        workflows: z.array(workflowReferenceSchema).optional(),
        apps: z.array(appReferenceSchema).optional(),
        subagents: subagentResultSchema.optional(),
        images: imageReceiptSchema.optional(),
        memoryChange: z
          .object({
            store: z.enum(['memory', 'knowledge']),
            operation: z.enum(['edit', 'forget', 'add', 'update', 'remove']),
            title: z.string().optional(),
          })
          .optional(),
      }),
    )
    .default([]),
  calendarResults: z.array(calendarHistoryResultSchema).default([]),
  followUp: firedFollowUpSchema.nullable().optional(),
  stoppedTurnId: z.uuid().optional(),
  turnSequence: z.number().int().positive().optional(),
});
const historySchema = z.object({
  messages: z.array(messageSchema),
  nextBefore: z.number().int().positive().nullable(),
  hasGitHubProposals: z.boolean().optional(),
});
const historyPagesSchema = z.object({
  chat: chatSchema.optional(),
  pages: z
    .array(z.object({ digest: digestSchema, value: historySchema.optional() }))
    .min(1)
    .max(5),
});
export type { Chat, ChatListPage };
export const chatListSchema = listSchema;
export const chatHistorySchema = historySchema.extend({ chat: chatSchema, hasGitHubProposals: z.boolean() });
export type ChatHistoryPage = z.infer<typeof historySchema>;
const destinationSchema = z.object({
  id: z.uuid(),
  title: z.string(),
  activityAt: z.string(),
  projectId: z.uuid().nullable(),
  projectName: z.string().nullable(),
});
const fileAudienceSchema = z.discriminatedUnion('status', [
  z.object({ fileId: z.uuid(), status: z.literal('ready') }),
  z.object({ fileId: z.uuid(), status: z.literal('unavailable') }),
  z.object({
    fileId: z.uuid(),
    status: z.literal('audience'),
    missing: z.array(z.object({ membershipId: z.uuid(), name: z.string() })).nullable(),
  }),
]);
const replyRatingsSchema = z.object({
  ratings: z.array(
    z.object({
      messageId: z.uuid(),
      rating: z.enum(['up', 'down']),
      lesson: z
        .object({
          status: z.enum(['pending', 'learned', 'nothing', 'failed', 'undone']),
          summary: z.string().nullable(),
        })
        .nullable()
        .default(null),
    }),
  ),
});
export type ReplyRatings = z.infer<typeof replyRatingsSchema>['ratings'];
export type ReplyRating = ReplyRatings[number]['rating'];
export type ChatDestination = z.infer<typeof destinationSchema>;
export type FileAudience = z.infer<typeof fileAudienceSchema>;
export type ConversationMessage = z.infer<typeof messageSchema>;
export type SkillReference = Omit<Extract<z.infer<typeof partSchema>, { kind: 'skill' }>, 'kind'>;
export type ConversationPart =
  | Extract<z.infer<typeof partSchema>, { kind: 'text' | 'attachment' | 'file' }>
  | {
      kind: 'google-file';
      fileId: string;
      name: string;
      mimeType: string;
      expectedIntegration: { integrationId: string; accountId: string; generation: number };
    }
  | { kind: 'skill'; skillId: string; revision: string }
  | { kind: 'compact'; prompt?: string; compactionId?: string };
export type CompactionDetail = z.infer<typeof compactionDetailSchema>;
export type CompactionPart = z.infer<typeof compactionPartSchema>;
export type MaintenanceView = z.infer<typeof maintenanceViewSchema>;
export type SendCommand = {
  kind: 'send';
  chatId: string;
  commandId: string;
  messageId: string;
  model?: string;
  planConnectionId?: string;
  parts: ConversationPart[];
  timeZone?: string;
  mode?: ConversationTurnMode;
  code?: CodeSessionStartInput;
  app?: {
    appId?: string;
    title?: string;
    visibility?: 'private' | 'public';
    harness?: 'claude-code' | 'codex' | 'copilot' | 'pi';
  };
};
export type ConversationCommand =
  | ({ kind: 'draft-decision'; chatId: string; draftId: string } & z.infer<typeof draftDecisionSchema>)
  | Exclude<InteractionCommand, { kind: 'answer' }>
  | (Extract<InteractionCommand, { kind: 'answer' }> & { otherwise?: SendCommand | null })
  | { kind: 'create'; chatId: string; commandId: string; projectId?: string | null; agentId?: string | null }
  | { kind: 'move'; chatId: string; commandId: string; projectId: string }
  | SendCommand
  | ({ kind: 'layout-action'; chatId: string; commandId: string; replyId: string } & Omit<
      LayoutActionRequest,
      'commandId'
    >)
  | { kind: 'rename'; chatId: string; commandId: string; title: string; expectedRevision: number }
  | { kind: 'archive'; chatId: string; commandId: string; archived: boolean }
  | { kind: 'pin'; chatId: string; commandId: string; pinned: boolean }
  | { kind: 'delete'; chatId: string; commandId: string }
  | { kind: 'resume-maintenance'; chatId: string; commandId: string }
  | { kind: 'retry' | 'cancel'; chatId: string; commandId: string; turnId: string; expectedGeneration: number };

function unsupportedText(text: string) {
  return text.includes('\0') || /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/u.test(text);
}

export function textError(text: string) {
  if (!text.trim()) return null;
  if (unsupportedText(text)) return 'Remove unsupported characters before sending.';
  return textLengthError(text);
}

export function titleError(title: string) {
  const trimmed = title.trim();
  if (!trimmed || unsupportedText(trimmed)) return 'Enter a valid chat title.';
  return trimmed.length > 640 ||
    [...new Intl.Segmenter('und', { granularity: 'grapheme' }).segment(trimmed)].length > 50
    ? 'Use at most 50 characters in the title.'
    : null;
}

const localMessages = new Set<string>();

export function consumeLocalMessage(id: string) {
  return localMessages.delete(id);
}

export function conversationApi(workspaceId: string, denied: (status: number) => void) {
  const base = `${apiOrigin}/v1/workspaces/${encodeURIComponent(workspaceId)}/conversations`;
  const request = conversationRequest(workspaceId, denied);
  async function fileResponse(chatId: string, path: string, method: string, signal: AbortSignal, body?: File | string) {
    if (method !== 'GET') await writesAllowed();
    const response = await fetch(`${base}/${chatId}${path}`, {
      method,
      credentials: 'include',
      cache: 'no-store',
      signal,
      ...(body === undefined
        ? {}
        : {
            headers: { 'Content-Type': typeof body === 'string' ? 'application/json' : 'application/octet-stream' },
            body,
          }),
    });
    signal.throwIfAborted();
    if ([401, 403].includes(response.status)) denied(response.status);
    if (response.status === 404) await request(`/${chatId}`, 'GET', signal);
    if (!response.ok) {
      const error = z.object({ error: z.string() }).safeParse(await response.json().catch(() => null));
      const code = error.success ? error.data.error : 'attachment-request-failed';
      throw new TableRequestError(
        response.status,
        code,
        code === 'attachment-quota'
          ? 'Workspace attachment capacity is full. Keep this draft and retry this file after capacity becomes available. Removing and selecting the file again will not free workspace capacity.'
          : response.status === 409
            ? 'This file expired or changed. Remove it and select it again.'
            : response.status === 413
              ? 'The file is too large. Choose a file no larger than 10 MB.'
              : 'The file is unavailable. Retry, or remove it from your draft.',
      );
    }
    return response;
  }
  return {
    eventsUrl: (chatId: string) => `${base}/${chatId}/events`,
    async prepareChat(signal: AbortSignal, _create?: (requestId: string) => Promise<unknown>) {
      signal.throwIfAborted();
    },
    async draft(chatId: string, id: string, signal: AbortSignal) {
      return draftViewSchema.parse(await request(`/${chatId}/drafts/${id}`, 'GET', signal, undefined, true));
    },
    async upload(chatId: string, id: string, file: File, signal: AbortSignal) {
      const digest = await crypto.subtle.digest('SHA-256', await file.arrayBuffer());
      signal.throwIfAborted();
      const sha256 = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
      const metadata = {
        filename: file.name,
        mediaType: file.type || 'application/octet-stream',
        size: file.size,
        sha256,
      };
      const reserved = attachmentSchema.parse(
        await (await fileResponse(chatId, `/uploads/${id}`, 'PUT', signal, JSON.stringify(metadata))).json(),
      );
      if (reserved.state === 'ready' && Date.parse(reserved.expiresAt) > Date.now()) return reserved;
      if (reserved.state !== 'reserved')
        throw new Error('This file is no longer available for sending. Remove it and select it again.');
      const uploaded = attachmentSchema.parse(
        await (await fileResponse(chatId, `/uploads/${id}/content`, 'PUT', signal, file)).json(),
      );
      if (uploaded.state !== 'ready') throw new Error('This file is no longer available for sending.');
      return uploaded;
    },
    async attachment(chatId: string, id: string, signal: AbortSignal) {
      return attachmentSchema.parse(await (await fileResponse(chatId, `/uploads/${id}`, 'GET', signal)).json());
    },
    async download(chatId: string, id: string, signal: AbortSignal) {
      return (await fileResponse(chatId, `/attachments/${id}/content`, 'GET', signal)).blob();
    },
    async compaction(chatId: string, compactionId: string, signal: AbortSignal): Promise<CompactionDetail> {
      return compactionDetailSchema.parse(
        await request(`/${chatId}/compactions/${compactionId}`, 'GET', signal, undefined, true),
      );
    },
    async stopSubagent(chatId: string, turnId: string, id: string, key: string, signal: AbortSignal) {
      return z
        .object({ requested: z.boolean() })
        .parse(await request(`/${chatId}/turns/${turnId}/subagents/stop`, 'POST', signal, { id, key }, true));
    },
    async followUp(chatId: string, id: string, signal: AbortSignal) {
      return followUpViewSchema.parse(await request(`/${chatId}/follow-ups/${id}`, 'GET', signal, undefined, true));
    },
    async cancelFollowUp(chatId: string, id: string, signal: AbortSignal) {
      return followUpViewSchema.parse(
        await request(`/${chatId}/follow-ups/${id}/cancel`, 'POST', signal, undefined, true),
      );
    },
    async ratings(chatId: string, signal: AbortSignal): Promise<ReplyRatings> {
      return replyRatingsSchema.parse(await request(`/${chatId}/ratings`, 'GET', signal, undefined, true)).ratings;
    },
    async rate(chatId: string, messageId: string, rating: ReplyRating | null, signal: AbortSignal) {
      await request(`/${chatId}/messages/${messageId}/rating`, 'PUT', signal, { rating }, true);
    },
    async forgetLesson(chatId: string, messageId: string, signal: AbortSignal) {
      await request(`/${chatId}/messages/${messageId}/lesson`, 'DELETE', signal, undefined, true);
    },
    async maintenance(chatId: string, signal: AbortSignal): Promise<MaintenanceView> {
      return maintenanceViewSchema.parse(await request(`/${chatId}/maintenance`, 'GET', signal, undefined, true));
    },
    async interaction(chatId: string, reference: InteractionReference, signal: AbortSignal): Promise<Interaction> {
      if (reference.kind === 'request')
        return {
          kind: 'information',
          request: informationSchema.parse(
            await request(`/${chatId}/requests/${reference.requestId}`, 'GET', signal, undefined, true),
          ),
        };
      return {
        kind: 'approval',
        request: approvalSchema.parse(
          await request(`/${chatId}/approvals/${reference.approvalId}`, 'GET', signal, undefined, true),
        ),
      };
    },
    ...chatListReads(request),
    async destinations(query: string, signal: AbortSignal) {
      return z
        .object({ chats: z.array(destinationSchema) })
        .parse(await request(`/destinations?${new URLSearchParams({ query })}`, 'GET', signal, undefined, true)).chats;
    },
    async fileAudience(chatId: string, fileIds: readonly string[], signal: AbortSignal) {
      return z
        .object({ projectId: z.uuid().nullable(), files: z.array(fileAudienceSchema) })
        .parse(await request(`/${chatId}/file-audience`, 'POST', signal, { fileIds }, true));
    },
    async history(
      chatId: string,
      signal: AbortSignal,
      pages: number,
      reuse: PageReuse<ChatHistoryPage> = createPageReuse(),
    ) {
      const messages = new Map<string, ConversationMessage>();
      let nextBefore: number | null = null;
      let hasGitHubProposals = false;
      if (pages === 1) {
        const generation = ++reuse.generation;
        reuse.pages = [];
        const [result, chat] = await Promise.all([
          request(`/${chatId}/messages`, 'GET', signal).then(value =>
            historySchema.extend({ digest: digestSchema.optional() }).parse(value),
          ),
          request(`/${chatId}`, 'GET', signal).then(value => chatSchema.parse(value)),
        ]);
        signal.throwIfAborted();
        if (reuse.generation === generation && result.digest)
          reuse.pages = [{ digest: result.digest, value: historySchema.parse(result) }];
        return {
          chat,
          messages: result.messages,
          nextBefore: result.nextBefore,
          hasGitHubProposals: result.hasGitHubProposals ?? true,
        };
      }
      let chat: Chat | undefined;
      const results = await readPageWindow<ChatHistoryPage, number>(
        pages,
        signal,
        reuse,
        async (before, count, known) => {
          const result = historyPagesSchema.parse(
            await request(`/${chatId}/messages/pages`, 'POST', signal, { before, count, known }),
          );
          if (before === null && !result.chat) throw new Error('Missing chat metadata');
          if (result.chat) chat = result.chat;
          return result.pages;
        },
        page => page.nextBefore,
      );
      for (const result of results) {
        hasGitHubProposals ||= result.hasGitHubProposals ?? true;
        for (const message of result.messages) messages.set(message.id, message);
        nextBefore = result.nextBefore;
      }
      if (!chat) throw new Error('Missing chat metadata');
      return {
        chat,
        messages: transcriptOrder([...messages.values()]),
        nextBefore,
        hasGitHubProposals,
      };
    },
    async findMessage(chatId: string, messageId: string, signal: AbortSignal): Promise<number | null | 'unsent'> {
      let before: number | null = null;
      for (let pages = 1; pages <= 2; pages++) {
        const query = before === null ? '' : `?before=${before}`;
        const page = historySchema.parse(await request(`/${chatId}/messages${query}`, 'GET', signal));
        if (page.messages.some(message => message.id === messageId && message.author === 'human')) return pages;
        before = page.nextBefore;
        if (before === null) break;
      }
      return null;
    },
    async layoutFunction(chatId: string, replyId: string, call: unknown, signal: AbortSignal) {
      return request(`/${chatId}/layouts/${replyId}/functions`, 'POST', signal, call, true);
    },
    async command(command: ConversationCommand, userSignal: AbortSignal) {
      const signal = AbortSignal.any([userSignal, AbortSignal.timeout(15000)]);
      const path = `/${command.chatId}`;
      const commandId = command.commandId;
      switch (command.kind) {
        case 'draft-decision':
          return draftOutcomeSchema.parse(
            await request(
              `${path}/drafts/${command.draftId}/decision`,
              'PUT',
              signal,
              {
                commandId,
                digest: command.digest,
                decision: command.decision,
                ...(command.consent ? { consent: command.consent } : {}),
              },
              true,
            ),
          );
        case 'answer':
          return requestOutcomeSchema.parse(
            await request(
              `${path}/requests/${command.requestId}/responses/${command.responseId}`,
              'PUT',
              signal,
              { commandId, expectedRevision: command.expectedRevision, answer: command.answer },
              true,
            ),
          );
        case 'cancel-request':
          return requestOutcomeSchema.parse(
            await request(
              `${path}/requests/${command.requestId}/cancel`,
              'POST',
              signal,
              { commandId, expectedRevision: command.expectedRevision },
              true,
            ),
          );
        case 'decide':
          return approvalOutcomeSchema.parse(
            await request(
              `${path}/approvals/${command.requestId}/decision`,
              'PUT',
              signal,
              { commandId, expectedRevision: command.expectedRevision, decision: command.decision },
              true,
            ),
          );
        case 'create':
          return z.object({ id: z.uuid() }).parse(
            await request(path, 'PUT', signal, {
              commandId,
              ...(command.projectId ? { projectId: command.projectId } : {}),
              ...(command.agentId ? { agentId: command.agentId } : {}),
            }),
          );
        case 'move':
          return z.object({ projectId: z.uuid() }).parse(
            await request(`${path}/move`, 'POST', signal, {
              commandId,
              projectId: command.projectId,
              confirmFullHistoryIncludingAdmins: true,
            }),
          );
        case 'send':
          if (localMessages.size >= 100) localMessages.delete(localMessages.values().next().value!);
          localMessages.add(command.messageId);
          return z
            .object({
              messageId: z.uuid(),
              turnId: z.uuid(),
              sequence: z.number().int(),
              sessionId: z.uuid().optional(),
            })
            .parse(
              await request(`${path}/messages/${command.messageId}`, 'PUT', signal, {
                commandId,
                model: command.model,
                ...(command.planConnectionId ? { planConnectionId: command.planConnectionId } : {}),
                parts: command.parts,
                timeZone: command.timeZone,
                mode: command.mode,
                ...(command.code ? { code: command.code } : {}),
                ...(command.app ? { app: command.app } : {}),
              }),
            );
        case 'layout-action': {
          const { kind: _kind, chatId: _chatId, replyId, ...body } = command;
          return layoutActionResultSchema.parse(
            await request(`${path}/layouts/${replyId}/actions`, 'POST', signal, body, true),
          );
        }
        case 'rename':
          return z.object({ titleRevision: z.number().int() }).parse(
            await request(path, 'PATCH', signal, {
              commandId,
              title: command.title,
              expectedRevision: command.expectedRevision,
            }),
          );
        case 'archive':
          return z
            .object({ archived: z.boolean() })
            .parse(await request(path, 'PATCH', signal, { commandId, archived: command.archived }));
        case 'pin':
          return z
            .object({ pinned: z.boolean() })
            .parse(await request(path, 'PATCH', signal, { commandId, pinned: command.pinned }));
        case 'delete':
          return z.object({ deleted: z.literal(true) }).parse(await request(path, 'DELETE', signal, { commandId }));
        case 'resume-maintenance':
          return maintenanceViewSchema.parse(await request(`${path}/maintenance`, 'PUT', signal, { commandId }, true));
        case 'retry':
        case 'cancel':
          return z
            .object({ turnId: z.uuid(), status: z.enum(['queued', 'cancelled']), generation: z.number().int() })
            .parse(
              await request(`${path}/turns/${command.turnId}/${command.kind}`, 'POST', signal, {
                commandId,
                expectedGeneration: command.expectedGeneration,
              }),
            );
      }
    },
  };
}
export type ConversationApi = ReturnType<typeof conversationApi>;
export function draftConversationApi(
  api: ConversationApi,
  chatId: string,
  onCreated: () => void = () => {},
  projectId: string | null = null,
  agentId: string | null = null,
): ConversationApi {
  const commandId = crypto.randomUUID();
  const createdAt = new Date().toISOString();
  let created = false;
  let creating: Promise<void> | null = null;
  async function ensureCreated(signal: AbortSignal, create?: (requestId: string) => Promise<unknown>) {
    if (created) return;
    creating ??= (
      create ? create(commandId) : api.command({ kind: 'create', chatId, commandId, projectId, agentId }, signal)
    )
      .then(() => {
        created = true;
        onCreated();
      })
      .finally(() => {
        creating = null;
      });
    await creating;
    signal.throwIfAborted();
  }
  return {
    ...api,
    prepareChat: ensureCreated,
    async history(id, signal, pages, reuse) {
      if (created) return api.history(id, signal, pages, reuse);
      return {
        chat: {
          id: chatId,
          title: 'New chat',
          titleRevision: 0,
          titleManual: false,
          archived: false,
          pinned: false,
          isClosed: false,
          activityAt: createdAt,
          createdAt,
          projectId,
          agentId,
        },
        messages: [],
        nextBefore: null,
        hasGitHubProposals: false,
      };
    },
    async command(command, signal) {
      await ensureCreated(signal);
      return api.command(command, signal);
    },
    async findMessage(id, messageId, signal) {
      if (!created) return 'unsent';
      return api.findMessage(id, messageId, signal);
    },
    async upload(id, attachmentId, file, signal) {
      await ensureCreated(signal);
      return api.upload(id, attachmentId, file, signal);
    },
  };
}
export type ConversationHistory = Awaited<ReturnType<ConversationApi['history']>>;
export function hasPendingReplies(history: ConversationHistory) {
  return history.messages.some(
    message => message.turn && ['queued', 'processing', 'reconciling'].includes(message.turn.status),
  );
}
