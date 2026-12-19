import { z } from 'zod';

export const followUpMinimumMinutes = 1;
export const followUpMaximumMinutes = 24 * 60;
export const followUpChainLimit = 12;
export const followUpChainHours = 24;
export const followUpReactionMinutes = 60;
export const followUpReaction = 'alarm_clock';
export const slackFollowUpCancelAction = 'slack_follow_up_cancel';
export const slackFollowUpCancelValueSchema = z.strictObject({ workspaceId: z.uuid(), followUpId: z.uuid() });

export const followUpStatusSchema = z.enum(['pending', 'claimed', 'fired', 'cancelled', 'failed', 'skipped']);
export type FollowUpStatus = z.infer<typeof followUpStatusSchema>;

export const followUpViewSchema = z.object({
  id: z.uuid(),
  isBrowserReminder: z.boolean().optional(),
  browserReminder: z.string().optional(),
  instruction: z.string(),
  dueAt: z.string(),
  createdAt: z.string(),
  timezone: z.string().nullable(),
  status: followUpStatusSchema,
  surface: z.enum(['chat', 'slack']),
  origin: z.enum(['chat', 'slack-mention', 'slack-reaction']),
  chainDepth: z.number().int().min(1),
  failureReason: z.string().nullable(),
});
export type FollowUpView = z.infer<typeof followUpViewSchema>;

export const firedFollowUpSchema = z.object({ id: z.uuid(), instruction: z.string(), requestedAt: z.string() });

export const scheduleFollowUpCallSchema = z.strictObject({
  tool: z.literal('followups.schedule'),
  instruction: z
    .string()
    .trim()
    .min(1)
    .describe(
      'What to do when it is due, written as a standalone instruction for a later turn. In a TulipFarm chat that turn sees only this instruction, not earlier messages, so include every name, ID, channel and detail it needs, e.g. "Post a short coding quote in #tech" or "Check whether workflow run X finished and report the result".',
    ),
  delayMinutes: z
    .number()
    .finite()
    .optional()
    .describe(`Minutes from now, at least ${followUpMinimumMinutes}. Give this or at, not both.`),
  at: z.iso
    .datetime({ offset: true })
    .optional()
    .describe('Exact due time as an ISO 8601 date-time with offset. Give this or delayMinutes, not both.'),
  timezone: z
    .string()
    .max(64)
    .optional()
    .describe('IANA time zone the person used, such as Europe/London, so the confirmation shows their local time.'),
});
export const notifyFollowUpCallSchema = scheduleFollowUpCallSchema.omit({ instruction: true }).extend({
  tool: z.literal('followups.notify'),
  browserReminder: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .describe(
      'Exact short notification text for the Inbox and lock screen. Never include private source data or instructions.',
    ),
  delayMinutes: z
    .number()
    .finite()
    .nonnegative()
    .optional()
    .describe('Use 0 for now or the requested delay in minutes. Omit when using at.'),
});
export const listFollowUpsCallSchema = z.strictObject({ tool: z.literal('followups.list') });
export const cancelFollowUpCallSchema = z.strictObject({ tool: z.literal('followups.cancel'), followUpId: z.uuid() });
export type ScheduleFollowUpCall =
  | z.infer<typeof scheduleFollowUpCallSchema>
  | z.infer<typeof notifyFollowUpCallSchema>;
