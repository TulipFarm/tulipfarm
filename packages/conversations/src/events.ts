import { z } from 'zod';
import { toolPresentationSchema } from './tool-activity.ts';

export const conversationEventChannel = 'tf_conversation_events';

const id = z.uuid();
const count = z.number().int().nonnegative();

export const streamIdentitySchema = z.strictObject({ turnId: id, generation: count, epoch: count, step: count });
export type StreamIdentity = z.infer<typeof streamIdentitySchema>;

export const streamTextSchema = streamIdentitySchema.extend({
  seq: count,
  offset: count,
  text: z.string(),
  reset: z.boolean(),
});
export type StreamText = z.infer<typeof streamTextSchema>;

export const replyStatusSchema = z.enum(['thinking', 'tool', 'finishing', 'done']);
export type ReplyStatus = z.infer<typeof replyStatusSchema>;

export const streamProgressSchema = streamIdentitySchema.extend({
  round: z.number().int().positive(),
  status: replyStatusSchema.optional(),
  tool: z.string().min(1).max(64).optional(),
  toolRounds: count.optional(),
  seq: count.optional(),
});
export type StreamProgress = z.infer<typeof streamProgressSchema>;

export const streamChangeSchema = z.strictObject({
  turnId: id.optional(),
  settled: z.boolean().optional(),
  planId: id.optional(),
});
export type StreamChange = z.infer<typeof streamChangeSchema>;
export const streamToolSchema = streamIdentitySchema.omit({ step: true }).extend({
  id,
  tool: z.string().max(64),
  sequence: z.number().int().positive(),
  status: z.enum(['running', 'completed', 'blocked', 'failed']),
  activityStatus: z.literal('completed').optional(),
  activityDetail: z.string().max(400).optional(),
  presentation: toolPresentationSchema,
});
export type StreamTool = z.infer<typeof streamToolSchema>;

export function applyStreamTool(state: StreamTool | undefined, update: StreamTool): StreamTool {
  if (!state) return update;
  const order = update.generation - state.generation || update.epoch - state.epoch;
  return order < 0 || (order === 0 && (state.status !== 'running' || update.status === state.status)) ? state : update;
}

export const subagentStatusSchema = z.enum(['queued', 'running', 'done', 'failed', 'timed-out', 'stopped']);
export type SubagentStatus = z.infer<typeof subagentStatusSchema>;
export const subagentCardSchema = z.strictObject({
  key: z.string().regex(/^a[0-9]$/),
  kind: z.enum(['saved', 'helper']),
  name: z.string().min(1).max(60),
  role: z.string().min(1).max(80),
  family: z
    .string()
    .regex(/^[a-z0-9][a-z0-9._-]{0,99}$/)
    .optional(),
  agentId: z.uuid().optional(),
  status: subagentStatusSchema,
  step: z.string().max(80).optional(),
  credits: z.number().nonnegative(),
  elapsedMs: count,
});
export type SubagentCard = z.infer<typeof subagentCardSchema>;
export const streamSubagentsSchema = streamIdentitySchema.omit({ step: true }).extend({
  id,
  seq: count,
  agents: z.array(subagentCardSchema).min(1).max(5),
});
export type StreamSubagents = z.infer<typeof streamSubagentsSchema>;
export const subagentResultSchema = z.object({
  agents: z
    .array(subagentCardSchema.omit({ step: true }).extend({ report: z.string() }))
    .min(1)
    .max(5),
  totalCredits: z.number().nonnegative(),
});
export type SubagentResult = z.infer<typeof subagentResultSchema>;

export function applyStreamSubagents(state: StreamSubagents | undefined, update: StreamSubagents): StreamSubagents {
  if (!state) return update;
  const order = update.generation - state.generation || update.epoch - state.epoch || update.seq - state.seq;
  return order <= 0 ? state : update;
}

export const rendererCallSchema = z.strictObject({
  version: z.literal('1.0'),
  callRendererFunction: z.strictObject({
    surfaceId: id,
    functionCallId: id,
    callFunction: z.strictObject({
      '@call': z.string().min(1).max(64),
      args: z.record(z.string(), z.string().max(128)).optional(),
      catalogId: z.string().min(1).max(100),
    }),
  }),
});
export type RendererCall = z.infer<typeof rendererCallSchema>;
export const streamLayoutCallsSchema = z.strictObject({
  turnId: id,
  messageId: id,
  calls: z.array(rendererCallSchema).min(1).max(4),
});
export type StreamLayoutCalls = z.infer<typeof streamLayoutCallsSchema>;

export const streamPresenceSchema = z.strictObject({
  userId: id,
  state: z.enum(['viewing', 'typing', 'idle']),
});
export type StreamPresence = z.infer<typeof streamPresenceSchema>;

export const streamAccessRevokedSchema = z.strictObject({
  userId: id,
});
export type StreamAccessRevoked = z.infer<typeof streamAccessRevokedSchema>;

const streamId = z.string().regex(/^\d+-\d+$/);
const address = { workspaceId: id, conversationId: id, streamId: streamId.optional() };
export const conversationNotificationSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('text'), ...address, ...streamTextSchema.shape }),
  z.strictObject({ kind: z.literal('layout'), ...address, ...streamTextSchema.shape }),
  z.strictObject({ kind: z.literal('layout-calls'), ...address, ...streamLayoutCallsSchema.shape }),
  z.strictObject({ kind: z.literal('changed'), ...address, ...streamChangeSchema.shape }),
  z.strictObject({ kind: z.literal('progress'), ...address, ...streamProgressSchema.shape }),
  z.strictObject({ kind: z.literal('tool'), ...address, ...streamToolSchema.shape }),
  z.strictObject({ kind: z.literal('subagents'), ...address, ...streamSubagentsSchema.shape }),
  z.strictObject({
    kind: z.literal('subagent-stop'),
    ...address,
    turnId: id,
    id,
    key: subagentCardSchema.shape.key,
  }),
  z.strictObject({ kind: z.literal('presence'), ...address, ...streamPresenceSchema.shape }),
  z.strictObject({ kind: z.literal('access-revoked'), ...address, ...streamAccessRevokedSchema.shape }),
]);
export type ConversationNotification = z.infer<typeof conversationNotificationSchema>;

export const conversationStreamEvents = {
  text: 'text',
  layout: 'layout',
  layoutCalls: 'layout-calls',
  changed: 'changed',
  progress: 'progress',
  tool: 'tool',
  subagents: 'subagents',
  presence: 'presence',
  resync: 'resync',
  current: 'current',
} as const;

export type StreamTextState = { identity: StreamIdentity; seq: number; text: string; complete: boolean };

export function compareStreamIdentity(left: StreamIdentity, right: StreamIdentity) {
  return left.generation - right.generation || left.epoch - right.epoch || left.step - right.step;
}

export function applyStreamProgress(state: StreamProgress | undefined, update: StreamProgress): StreamProgress {
  if (!state) return update;
  const order = compareStreamIdentity(update, state) || (update.seq ?? 0) - (state.seq ?? 0);
  return order <= 0 ? state : update;
}

export function applyStreamText(state: StreamTextState | undefined, update: StreamText): StreamTextState {
  const identity = { turnId: update.turnId, generation: update.generation, epoch: update.epoch, step: update.step };
  const order = state ? compareStreamIdentity(identity, state.identity) : 1;
  if (state && order < 0) return state;
  if (!state || order > 0) {
    if (update.reset || update.offset === 0) return { identity, seq: update.seq, text: update.text, complete: true };
    return { identity, seq: update.seq, text: '', complete: false };
  }
  if (update.seq <= state.seq) return state;
  if (update.reset) return { identity, seq: update.seq, text: update.text, complete: true };
  if (!state.complete || update.offset > state.text.length) return { ...state, seq: update.seq, complete: false };
  return { identity, seq: update.seq, text: state.text.slice(0, update.offset) + update.text, complete: true };
}
