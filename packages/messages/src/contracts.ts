import { z } from 'zod';
import {
  meetingHoursSchema,
  meetingHoursShape,
  proactivitySchema,
  timeZoneSchema,
} from '@tulipfarm/workspace-storage/proactivity-contracts';
import { messageCategories } from './decisions.ts';
import { meetingStateSchema, meetingTimeSchema } from './meetings.ts';

export const replyBodyLimit = 20_000;
export const messageAppSchema = z.enum(['gmail', 'slack']);
export type MessageAppId = z.infer<typeof messageAppSchema>;
export const messageWorkSchema = z.strictObject({ workspaceId: z.uuid(), sourceId: z.uuid() });
export type MessageWork = z.infer<typeof messageWorkSchema>;

export const messageBlockedReasonSchema = z.enum(['model-configuration', 'model-disabled', 'credits-exhausted']);
export type MessageBlockedReason = z.infer<typeof messageBlockedReasonSchema>;
export const messageNoticeSchema = z.enum([
  ...messageBlockedReasonSchema.options,
  'app-unavailable',
  'check-failed',
  'daily-limit',
  'draft-limit',
]);
export type MessageNotice = z.infer<typeof messageNoticeSchema>;

export const messageSettingsViewSchema = z.strictObject({
  app: messageAppSchema,
  enabled: z.boolean(),
  revision: z.number().int().nonnegative(),
  state: z.enum(['off', 'on', 'confirm', 'reconnect-required', 'account-changed', 'unavailable']),
  notice: messageNoticeSchema.nullable(),
  account: z.string().nullable(),
  proactivity: proactivitySchema,
  meetingHours: meetingHoursSchema.optional(),
});
export type MessageSettingsView = z.infer<typeof messageSettingsViewSchema>;
export const messageSettingsCommandSchema = z.strictObject({
  enabled: z.boolean(),
  revision: z.number().int().nonnegative(),
  timeZone: timeZoneSchema.optional(),
});
export const meetingHoursCommandSchema = z
  .strictObject({ ...meetingHoursShape, timeZone: timeZoneSchema })
  .refine(({ start, end }) => start < end);

export const messageContentSchema = z.strictObject({
  from: z.strictObject({ name: z.string().max(200), address: z.string().max(320) }),
  replyToDiffers: z.boolean(),
  canReply: z.boolean(),
  direct: z.boolean(),
  subject: z.string().max(500),
  message: z.string().max(32_000),
  rfcMessageId: z.string().max(254).nullable(),
  summary: z.string().max(300).nullable(),
  action: z.string().max(300).nullable(),
  due: z.iso.date().nullable(),
  reply: z.string().min(1).max(replyBodyLimit).nullable().default(null),
  check: z.string().max(1000).nullable().default(null),
});
export type MessageContent = z.infer<typeof messageContentSchema>;

export const messageItemSchema = z.strictObject({
  id: z.uuid(),
  kind: z.literal('message'),
  app: messageAppSchema,
  revision: z.number().int().positive(),
  status: z.enum(['attention', 'drafting', 'ready', 'sending', 'unknown']),
  from: messageContentSchema.shape.from,
  replyToDiffers: z.boolean(),
  canDraft: z.boolean(),
  subject: z.string(),
  message: z.string(),
  summary: z.string().nullable(),
  action: z.string().nullable(),
  due: z.iso.date().nullable(),
  category: z.enum(messageCategories).nullable(),
  urgent: z.boolean(),
  reply: z.string().nullable(),
  check: z.string().nullable(),
  meeting: z
    .strictObject({
      state: meetingStateSchema,
      checkedAt: z.iso.datetime(),
      timeZone: timeZoneSchema,
      times: z.array(meetingTimeSchema),
      unconfirmed: z.boolean(),
    })
    .optional(),
  needsReconnect: z.boolean(),
  problem: z.enum(['not-sent', 'draft-failed']).nullable(),
  url: z.url(),
  receivedAt: z.iso.datetime(),
  createdAt: z.iso.datetime(),
});
export type MessageItem = z.infer<typeof messageItemSchema>;

export const approveMessageSchema = z.strictObject({
  revision: z.number().int().positive(),
  reply: z
    .string()
    .max(replyBodyLimit)
    .refine(value => value.trim().length > 0),
});
export const draftMessageSchema = z.strictObject({ revision: z.number().int().positive() });
export const closeMessageSchema = z.strictObject({
  revision: z.number().int().positive(),
  notUseful: z.boolean().optional(),
});
export const messageOutcomeSchema = z.strictObject({
  outcome: z.enum([
    'sent',
    'sending',
    'unknown',
    'not-sent',
    'answered',
    'newer-message',
    'message-gone',
    'time-taken',
    'calendar-unavailable',
    'drafting',
    'closed',
  ]),
});
export type MessageOutcome = z.infer<typeof messageOutcomeSchema>;

export class MessageError extends Error {
  readonly code: 'message-conflict' | 'message-stale' | 'messages-unavailable' | 'app-unavailable';
  constructor(code: MessageError['code'], options?: ErrorOptions) {
    super(code, options);
    this.code = code;
  }
}
