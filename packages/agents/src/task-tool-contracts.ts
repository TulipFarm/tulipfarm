import { z } from 'zod';
import { agentRecordSchema } from './record-contracts.ts';

const taskKey = z.string();
const refusal = z.strictObject({ error: z.string(), instruction: z.string() });
const attachments = z.array(
  z.strictObject({ id: z.uuid(), filename: z.string(), mediaType: z.string(), size: z.number() }),
);
const reminders = z.array(z.record(z.string(), z.json()));
const summary = z.strictObject({
  key: taskKey,
  title: z.string().nullable(),
  assignee: z.string().nullable(),
  assigneeName: z.string().nullable(),
  runState: z.string().nullable(),
  parentKey: taskKey.nullable(),
});

export const taskToolResultSchema = z.union([
  refusal.extend({
    message: z.string().optional(),
    fieldId: z.string().optional(),
    key: taskKey.optional(),
    reminder: refusal.optional(),
  }),
  agentRecordSchema.extend({
    key: taskKey.optional(),
    reminder: z.union([refusal, z.strictObject({ set: z.literal(true), reminders })]).optional(),
  }),
  z.strictObject({ key: taskKey, posted: z.literal(true) }),
  z.strictObject({ key: taskKey, set: z.literal(true), reminders }),
  z.strictObject({ key: taskKey, cancelled: z.uuid() }),
  z.strictObject({
    total: z.number(),
    tasks: z.array(summary),
  }),
  summary.extend({
    description: z.string().nullable(),
    reporter: z.string().nullable(),
    reporterName: z.string().nullable(),
    fields: z.array(z.strictObject({ id: z.string(), label: z.string(), kind: z.string(), value: z.json() })),
    canEdit: z.boolean(),
    attachments,
    comments: z.array(
      z.strictObject({
        author: z.string().nullable(),
        authorName: z.string().nullable(),
        body: z.string().nullable(),
        createdAt: z.string(),
        attachments,
      }),
    ),
    reminders,
  }),
]);
