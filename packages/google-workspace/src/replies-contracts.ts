import { z } from 'zod';
import { proactivitySchema, timeZoneSchema } from '@tulipfarm/workspace-storage/proactivity-contracts';

export const replyBodyLimit = 20_000;
export const replyWorkSchema = z.strictObject({ workspaceId: z.uuid(), settingsId: z.uuid() });
export type ReplyWork = z.infer<typeof replyWorkSchema>;

export const replyBlockedReasonSchema = z.enum(['model-configuration', 'model-disabled', 'credits-exhausted']);
export type ReplyBlockedReason = z.infer<typeof replyBlockedReasonSchema>;
export const replyNoticeSchema = z.enum([
  ...replyBlockedReasonSchema.options,
  'gmail-unavailable',
  'preparation-failed',
]);
export type ReplyNotice = z.infer<typeof replyNoticeSchema>;

export const replySettingsViewSchema = z.strictObject({
  enabled: z.boolean(),
  revision: z.number().int().nonnegative(),
  state: z.enum(['off', 'on', 'reconnect-required', 'account-changed', 'unavailable']),
  notice: replyNoticeSchema.nullable(),
  account: z.string().nullable(),
  proactivity: proactivitySchema,
});
export type ReplySettingsView = z.infer<typeof replySettingsViewSchema>;
export const replySettingsCommandSchema = z.strictObject({
  enabled: z.boolean(),
  revision: z.number().int().nonnegative(),
  timeZone: timeZoneSchema.optional(),
});

export const preparedReplyContentSchema = z.strictObject({
  from: z.strictObject({ name: z.string().max(200), address: z.string().max(320) }),
  replyToDiffers: z.boolean(),
  subject: z.string().max(500),
  message: z.string().max(32_000),
  rfcMessageId: z.string().max(254).nullable(),
  reply: z.string().min(1).max(replyBodyLimit),
  check: z.string().max(1000).nullable(),
});
export type PreparedReplyContent = z.infer<typeof preparedReplyContentSchema>;

export const replyCloseReasonSchema = z.enum([
  'answered',
  'newer-message',
  'message-gone',
  'dismissed',
  'sent',
  'not-customer',
  'first-check-limit',
  'account-changed',
  'too-old',
  'preparation-failed',
  'skipped',
]);
export const preparedReplyItemSchema = z.strictObject({
  id: z.uuid(),
  kind: z.literal('prepared_reply'),
  revision: z.number().int().positive(),
  status: z.enum(['ready', 'sending', 'unknown']),
  from: preparedReplyContentSchema.shape.from,
  replyToDiffers: z.boolean(),
  subject: z.string(),
  message: z.string(),
  reply: z.string(),
  check: z.string().nullable(),
  urgent: z.boolean(),
  needsReconnect: z.boolean(),
  problem: z.enum(['not-sent']).nullable(),
  threadUrl: z.url(),
  receivedAt: z.iso.datetime(),
  createdAt: z.iso.datetime(),
});
export type PreparedReplyItem = z.infer<typeof preparedReplyItemSchema>;

export const approveReplySchema = z.strictObject({
  revision: z.number().int().positive(),
  reply: z
    .string()
    .max(replyBodyLimit)
    .refine(value => value.trim().length > 0),
});
export const dismissReplySchema = z.strictObject({ revision: z.number().int().positive() });
export const replyOutcomeSchema = z.strictObject({
  outcome: z.enum(['sent', 'sending', 'unknown', 'not-sent', 'answered', 'newer-message', 'message-gone', 'closed']),
});
export type ReplyOutcome = z.infer<typeof replyOutcomeSchema>;

export class PreparedReplyError extends Error {
  readonly code: 'reply-conflict' | 'reply-stale' | 'reply-unavailable' | 'gmail-unavailable';
  constructor(code: PreparedReplyError['code']) {
    super(code);
    this.code = code;
  }
}
