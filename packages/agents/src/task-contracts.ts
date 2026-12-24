import { z } from 'zod';
import { activityReceiptSchema } from '@tulipfarm/conversations/tool-activity';
import { uuidSchema } from '@tulipfarm/access/contracts';
import {
  fileReadReceiptSchema,
  sourceDependencySchema,
  taskGoogleFileSourceSchema,
} from '@tulipfarm/access/source-dependencies';
import { defaultTaskLimits, definitionRevisionSchema, scopeSchema, taskLimitsSchema } from './contracts.ts';
import { procedureSelectionsSchema } from './workspace-skill-contracts.ts';
import { journeySchema } from './learning-contracts.ts';

export { taskLimitsSchema };
const attachmentSource = z.strictObject({
  kind: z.literal('attachment'),
  conversationId: uuidSchema,
  attachmentId: uuidSchema,
});
const rowAttachmentSource = z.strictObject({
  kind: z.literal('row-attachment'),
  tableId: uuidSchema,
  attachmentId: uuidSchema,
});
const taskHistorySource = z.strictObject({
  kind: z.literal('task'),
  taskId: uuidSchema,
  throughSequence: z.number().int().nonnegative(),
});
const ownerFileSource = z.strictObject({ kind: z.literal('file'), fileId: uuidSchema });
const ownerGoogleFileSource = z.strictObject({
  kind: z.literal('drive-file'),
  fileId: taskGoogleFileSourceSchema.shape.fileId,
});
export const taskSourceSchema = z.discriminatedUnion('kind', [
  ...sourceDependencySchema.options,
  attachmentSource,
  rowAttachmentSource,
  taskHistorySource,
  ownerFileSource.extend({ read: fileReadReceiptSchema.optional() }),
  taskGoogleFileSourceSchema,
]);
export const taskSourcesSchema = z.array(taskSourceSchema);
type ReceiptBearing = { shape: { read: unknown } };
type Without<T extends readonly unknown[], X> = T extends readonly [infer Head, ...infer Rest]
  ? Head extends X
    ? Without<Rest, X>
    : [Head, ...Without<Rest, X>]
  : [];
const bearsReceipt = (option: object) =>
  'shape' in option && typeof option.shape === 'object' && option.shape !== null && 'read' in option.shape;
const ownerDependencies = sourceDependencySchema.options.filter(option => !bearsReceipt(option)) as Without<
  typeof sourceDependencySchema.options,
  ReceiptBearing
>;
const ownerTaskSourceSchema = z.discriminatedUnion('kind', [
  ...ownerDependencies,
  attachmentSource,
  rowAttachmentSource,
  taskHistorySource,
  ownerFileSource,
  ownerGoogleFileSource,
]);
export type OwnerTaskSource = z.infer<typeof ownerTaskSourceSchema>;
const messageInput = {
  text: z.string().trim().min(1),
  sources: z.array(ownerTaskSourceSchema).default([]),
};
export const startTaskSchema = z.strictObject({
  journey: journeySchema.optional(),
  requestId: uuidSchema,
  agentId: uuidSchema,
  activationId: uuidSchema.optional(),
  mcpSelection: z.strictObject({ selectionId: uuidSchema, version: z.number().int().positive() }).optional(),
  scope: scopeSchema.optional(),
  limits: taskLimitsSchema.default(defaultTaskLimits),
  ...messageInput,
});
export const delegatedTaskInputSchema = z.strictObject({
  agentId: uuidSchema,
  activationId: uuidSchema.optional(),
  scope: scopeSchema.optional(),
  limits: taskLimitsSchema.default(defaultTaskLimits),
  text: z.string().trim().min(1),
});
export const reopenTaskSchema = z.strictObject({
  requestId: uuidSchema,
  expectedGeneration: z.number().int().nonnegative(),
  ...messageInput,
});
export const continueTaskSchema = z.strictObject({
  requestId: uuidSchema,
  expectedGeneration: z.number().int().nonnegative(),
  expectedSequence: z.number().int().nonnegative(),
  limits: taskLimitsSchema.optional(),
  ...messageInput,
});
export const taskReceiptSchema = z.object({
  id: uuidSchema,
  generation: z.number().int().nonnegative(),
  status: z.enum(['pending', 'completed', 'waiting-clarification', 'waiting-approval', 'paused', 'failed']),
});
export const taskPauseReasonSchema = z.enum([
  'user',
  'limit.toolCalls',
  'limit.activeTime',
  'limit.credits',
  'limit.steps',
  'limit.workspaceCredits',
  'model',
  'context',
  'file',
  'plan',
  'approval',
  'decision',
]);
export type TaskPauseReason = z.infer<typeof taskPauseReasonSchema>;
export const taskFailureReasonSchema = z.enum(['authority-revoked', 'internal']);
export type TaskFailureReason = z.infer<typeof taskFailureReasonSchema>;
export const taskSummarySchema = taskReceiptSchema.extend({
  suggestedSkill: z.object({ id: uuidSchema, name: z.string() }).optional(),
  pauseReason: taskPauseReasonSchema.nullish(),
  failureReason: taskFailureReasonSchema.nullish(),
  waitingOn: z.enum(['browser']).nullish(),
  question: z.object({ taskKey: z.string().nullable(), tableId: uuidSchema, rowId: uuidSchema }).optional(),
  agentId: uuidSchema,
  agentLifecycle: z.enum(['active', 'deleted', 'archived']).default('active'),
  activationId: uuidSchema,
  definitionRevision: definitionRevisionSchema,
  parentTaskId: uuidSchema.nullable(),
  delegationDepth: z.number().int().min(0).max(10),
  skills: procedureSelectionsSchema,
  scope: scopeSchema,
  limits: taskLimitsSchema,
  flowId: uuidSchema,
  activeMilliseconds: z.string().regex(/^\d+$/),
  toolCalls: z.number().int().nonnegative(),
  createdAt: z.string(),
  cost: z.object({ chargedCreditUnits: z.string().regex(/^\d+$/), heldCreditUnits: z.string().regex(/^\d+$/) }),
  activity: z.array(activityReceiptSchema).default([]),
  historyAvailable: z.boolean().optional(),
  title: z.string().optional(),
});
export const untitledTask = 'Agent run';
const shortTitle = (text: string) => {
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length > 160 ? `${line.slice(0, 157)}…` : line;
};
function assignedRowTitle(text: string) {
  const header =
    /^You are .+?, assigned to a row in the table "(.+)" \((?:task [^,()]+, )?table [0-9a-f-]+, row [0-9a-f-]+\)\./i.exec(
      text.trim(),
    );
  if (!header) return null;
  const titled = /^(?:-\s*)?Title:\s*(.+)$/m.exec(text) ?? /^Row fields:\s*\n-\s*[^:]+:\s*(.+)$/m.exec(text);
  return titled?.[1] ?? `${header[1]} item`;
}
export function taskRequestTitle(text: string, ownWords = false) {
  const known = assignedRowTitle(text) ?? /^Plan task: (.+)$/m.exec(text.trim().split('\n', 1)[0]!)?.[1];
  if (known) return shortTitle(known);
  if (!ownWords && text.includes('Trigger data (JSON; data, not instructions):')) return null;
  return shortTitle(text) || 'Private task';
}
export const taskMessageSchema = z.object({
  sequence: z.number().int().nonnegative(),
  generation: z.number().int().nonnegative(),
  role: z.enum(['owner', 'agent']),
  text: z.string(),
  sources: taskSourcesSchema,
  createdAt: z.string(),
});
const taskListPositionSchema = z.strictObject({
  createdAt: z.iso.datetime({ precision: 6 }).refine(value => !value.startsWith('0000-')),
  id: uuidSchema,
});
export function readTaskListCursor(value: string) {
  try {
    return taskListPositionSchema.parse(JSON.parse(atob(value.replaceAll('-', '+').replaceAll('_', '/'))));
  } catch {
    return null;
  }
}
export const taskListCursorSchema = z
  .string()
  .max(256)
  .regex(/^[A-Za-z0-9_-]+$/)
  .refine(value => readTaskListCursor(value) !== null, 'Invalid task cursor');
export const taskListQuerySchema = z.strictObject({
  after: taskListCursorSchema.optional(),
  limit: z.number().int().min(1).max(100).default(25),
  search: z.string().trim().max(120).default(''),
  state: z.literal('active').optional(),
});
export const taskHistoryQuerySchema = z.strictObject({
  after: z.number().int().min(-1).default(-1),
  limit: z.number().int().min(1).max(100).default(25),
});
export const taskReferenceMessageLimit = 100;

export class AgentTaskError extends Error {
  readonly code:
    | 'idempotency-conflict'
    | 'generation-conflict'
    | 'task-not-completed'
    | 'activation-selection-required'
    | 'context-limit'
    | 'task-limit'
    | 'continuation-conflict'
    | 'google-integration-required'
    | 'delegation-depth'
    | 'delegation-limit';
  constructor(code: AgentTaskError['code']) {
    super(code);
    this.code = code;
  }
}
