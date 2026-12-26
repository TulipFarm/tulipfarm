import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { withAssistantName } from './assistant-actor.ts';
import { packageIdentity } from './system-package-compiler.ts';
import {
  editPrerequisite,
  prerequisiteHold,
  prerequisitesInstalled,
  prerequisiteInputSchema,
  readPrerequisites,
} from './assignment-prerequisites.ts';
export { prerequisiteInputSchema, prerequisitesSchema } from './assignment-prerequisites.ts';
import { checkpointsInstalled, eligibleResponder, readCheckpoint, setCheckpoint } from './assignment-checkpoints.ts';
export { checkpointInputSchema, checkpointSchema } from './assignment-checkpoints.ts';
import { z } from 'zod';
import {
  AccessDenied,
  canInvokeAgent,
  currentMember,
  humanTableGrantPredicate,
  type HumanActor,
  lockAndResolveHuman,
  requireTablePermission,
  runnableAgentPredicate,
} from '@tulipfarm/access';
import { defaultAssistantName } from '@tulipfarm/conversations/bud-contracts';
import { creditPricing } from '@tulipfarm/extensions';
import { recordsTypedWrites } from '@tulipfarm/tables/typed-writes';
import { valuesSchema } from '@tulipfarm/tables/definition';
import { activeGeneration, readRecord, writeRunState } from '@tulipfarm/tables/store';
import {
  allTaskKeys,
  formatTaskKey,
  parseTaskKey,
  rowOfTaskNumber,
  taskKeysOf,
  taskKeysReady,
  taskNumberOf,
} from '@tulipfarm/tables/task-keys';
import { isBudAgent, runStateOf, TaskTableError, taskFields } from '@tulipfarm/tables/tasks-table';
import {
  autoWatchTask,
  canWriteTask,
  grantTaskMemberAccess,
  hiddenPrivateTaskIds,
  listTaskWatchers,
  privateTasksInstalled,
  privateTaskVisible,
  readTaskAccessSummaries,
  readTaskSharing,
  readTaskWatchersMap,
  setTaskSharing,
  setTaskWatching,
  taskAccessSummarySchema,
  taskRoleSchema,
  taskSharingInputSchema,
  taskSharingSchema,
  visibleTaskSqlPredicate,
} from '@tulipfarm/tables/task-privacy';
import { resolveTaskWaitingRecipients } from './escalation-recipients.ts';
import {
  reconciliationObservationSchema,
  requirementVerifierSchema,
  readbackTargetSchema,
} from './assignment-evidence-contracts.ts';
import { completionGate, rowOperationExists } from './assignment-evidence.ts';
import { coordinate, deliverComment, deliverRowFiles, releaseHeldRow, rowExists, wakeRow } from './row-assignments.ts';
import {
  cancelReminder,
  createReminder,
  listReminders,
  reminderSchema,
  remindersSchema,
  stopReminders,
  tasksTableId,
  TaskReminderError,
} from './task-reminders.ts';
import {
  hasAssignmentEvidence,
  hasChatReminders,
  hasPushDeliveries,
  relation,
  type AgentTransaction,
} from './store.ts';
import { relationInstalled } from '@tulipfarm/workspace-storage/transaction-reads';
import {
  commentAttachmentLimit,
  listRowAttachments,
  rowAttachmentIdsSchema,
  rowAttachmentSchema,
  changeRowAttachments,
  setRowAttachments,
} from './row-attachments.ts';

const runStateSchema = z.enum(['queued', 'working', 'waiting', 'done', 'failed', 'stopped']);

export const rowThreadSchema = z.object({
  items: z.array(
    z.object({
      id: z.uuid(),
      kind: z.enum(['comment', 'progress', 'event']),
      author: z
        .discriminatedUnion('type', [
          z.object({ type: z.literal('member'), id: z.uuid() }),
          z.object({ type: z.literal('agent'), id: z.uuid() }),
        ])
        .nullable(),
      body: z.string().nullable(),
      event: z.record(z.string(), z.unknown()).nullable(),
      mentions: z.array(z.uuid()),
      createdAt: z.string(),
      editedAt: z.string().nullable(),
      deleted: z.boolean(),
      mine: z.boolean(),
      attachments: z.array(rowAttachmentSchema),
    }),
  ),
  assignment: z
    .object({
      agentId: z.uuid(),
      sponsorMembershipId: z.uuid(),
      runState: runStateSchema,
      reason: z.string().nullable(),
      wakeAt: z.string().nullable(),
      canRunNow: z.boolean(),
    })
    .nullable(),
  runs: z.array(
    z.object({
      taskId: z.uuid(),
      agentId: z.uuid(),
      startedAt: z.string(),
      endedAt: z.string().nullable(),
      outcome: z.string().nullable(),
    }),
  ),
});
export type RowThread = z.infer<typeof rowThreadSchema>;

export const tasksTableSchema = z.object({ tableId: z.uuid().nullable() });

export const taskActivitySchema = z.object({
  tableId: z.uuid().nullable(),
  tasks: z.array(
    z.object({
      rowId: z.uuid(),
      agentId: z.uuid(),
      sponsorMembershipId: z.uuid(),
      runState: runStateSchema.exclude(['stopped']),
      reason: z.string().nullable(),
      wakeAt: z.string().nullable(),
      updatedAt: z.string(),
      run: z
        .object({
          taskId: z.uuid(),
          startedAt: z.string(),
          endedAt: z.string().nullable(),
          outcome: z.string().nullable(),
          steps: z.number().int().nonnegative(),
        })
        .nullable(),
      note: z.object({ body: z.string(), createdAt: z.string() }).nullable(),
    }),
  ),
  comments: z.array(z.object({ rowId: z.uuid(), count: z.number().int().positive() })),
  access: z.record(z.uuid(), taskAccessSummarySchema).default({}),
  watchers: z.record(z.uuid(), z.array(z.uuid())).default({}),
  needsMe: z.record(z.uuid(), z.boolean()).default({}),
  me: z.uuid(),
});
export type TaskActivity = z.infer<typeof taskActivitySchema>;

export const taskWatchSchema = z.object({
  watching: z.boolean(),
  watchers: z.array(z.uuid()),
});
export type TaskWatch = z.infer<typeof taskWatchSchema>;

export const taskGrantMemberInputSchema = z.strictObject({
  membershipId: z.uuid(),
  role: taskRoleSchema.default('write'),
});

export { taskAccessSummarySchema, taskSharingInputSchema, taskSharingSchema };

export const taskDetailSchema = z.object({
  key: z.string(),
  number: z.number().int().nonnegative(),
  tableId: z.uuid(),
  rowId: z.uuid(),
  record: z.object({ id: z.uuid(), token: z.uuid(), values: valuesSchema }),
  runState: z.enum(['queued', 'working', 'waiting', 'done', 'failed']).nullable(),
  canEdit: z.boolean(),
  watching: z.boolean().default(false),
  watchers: z.array(z.uuid()).default([]),
  sharing: taskSharingSchema.optional(),
  thread: rowThreadSchema,
  reminders: remindersSchema,
  attachments: z.array(rowAttachmentSchema),
});
export type TaskDetail = z.infer<typeof taskDetailSchema>;

export const taskKeysSchema = z.object({
  tableId: z.uuid().nullable(),
  keys: z.array(z.object({ rowId: z.uuid(), key: z.string(), number: z.number().int().nonnegative() })),
});
export type TaskKeys = z.infer<typeof taskKeysSchema>;

export { reminderSchema, remindersSchema, TaskReminderError };
export { reminderInputSchema } from './task-reminders.ts';

export const mentionableSchema = z.object({ membershipIds: z.array(z.uuid()) });
export const commentInputSchema = z.strictObject({
  body: z.string().trim().min(1),
  mentions: z.array(z.uuid()).max(50).default([]),
  attachmentIds: z.array(z.uuid()).max(commentAttachmentLimit).default([]),
});
export const commentEditSchema = commentInputSchema.extend({
  attachmentIds: z.array(z.uuid()).max(commentAttachmentLimit).optional(),
});
export const rowAttachmentsInputSchema = z
  .strictObject({ add: rowAttachmentIdsSchema.default([]), remove: rowAttachmentIdsSchema.default([]) })
  .refine(change => change.add.length + change.remove.length > 0);
export const rowAttachmentsSchema = z.object({ attachments: z.array(rowAttachmentSchema) });

export const rowInboxItemSchema = z.object({
  checkpointId: z.uuid().optional(),
  id: z.uuid(),
  kind: z.enum(['assigned', 'waiting', 'finished', 'failed', 'mention', 'reminder']),
  tableId: z.uuid(),
  tableName: z.string(),
  rowId: z.uuid(),
  taskId: z.uuid().optional(),
  reminderId: z.uuid().optional(),
  taskKey: z.string().optional(),
  summary: z.string().nullable(),
  createdAt: z.string(),
});

export const chatReminderSchema = z.object({
  id: z.uuid(),
  kind: z.literal('reminder'),
  chatId: z.uuid(),
  summary: z.string(),
  createdAt: z.string(),
});
export const inboxSchema = z.object({
  nextReminder: z.string().optional(),
  items: z.array(z.union([rowInboxItemSchema, chatReminderSchema])),
  open: z.number(),
});
export type Inbox = z.infer<typeof inboxSchema>;

const dailyCreditsSchema = z.number().int().min(1).nullable();
export const assignmentLimitsSchema = z.object({
  workspace: z.number().int().min(1),
  timeZone: z.string().min(1).max(64),
  dailyCredits: dailyCreditsSchema,
  creditsPerUsd: z.number().positive().default(100),
  agents: z.array(
    z.object({
      agentId: z.uuid(),
      name: z.string(),
      concurrent: z.number().int().min(1),
      dailyRuns: z.number().int().min(1).nullable(),
      dailyCredits: dailyCreditsSchema,
    }),
  ),
});
const inboxKinds = ['assigned', 'waiting', 'finished', 'failed', 'mention', 'reminder'] as const;
const inboxKindsSchema = z.object(
  Object.fromEntries(inboxKinds.map(kind => [kind, z.boolean()])) as Record<(typeof inboxKinds)[number], z.ZodBoolean>,
);
const inboxKindsInputSchema = z.strictObject({
  kinds: inboxKindsSchema.extend({ reminder: z.boolean().optional(), failed: z.boolean().optional() }).strict(),
});

export const inboxSlackSchema = z.object({
  connected: z.boolean(),
  kinds: inboxKindsSchema,
});
export type InboxSlack = z.infer<typeof inboxSlackSchema>;
export const inboxSlackInputSchema = inboxKindsInputSchema;

export const inboxPushSchema = z.object({
  subscribed: z.boolean(),
  subscriptionCount: z.number().int().nonnegative(),
  endpoints: z.array(z.string()),
  recentDeliveries: z
    .array(
      z.object({
        kind: z.enum(inboxKinds),
        updatedAt: z.string(),
        accepted: z.number().int(),
        sending: z.number().int(),
        retry: z.number().int(),
        failed: z.number().int(),
        skipped: z.number().int(),
      }),
    )
    .optional(),
  kinds: inboxKindsSchema,
});
export type InboxPush = z.infer<typeof inboxPushSchema>;
export const inboxPushInputSchema = inboxKindsInputSchema;

export const webPushSubscriptionInputSchema = z.strictObject({
  endpoint: z
    .url()
    .max(2048)
    .refine(value => new URL(value).protocol === 'https:', { message: 'Push endpoint must use HTTPS' }),
  p256dh: z.string().min(1).max(512),
  auth: z.string().min(1).max(256),
  userAgent: z.string().max(500).optional(),
});

export const webPushUnsubscribeInputSchema = z.strictObject({
  endpoint: z.url().max(2048),
});

export const assignmentLimitsInputSchema = z.strictObject({
  workspace: assignmentLimitsSchema.shape.workspace,
  timeZone: assignmentLimitsSchema.shape.timeZone.optional(),
  dailyCredits: dailyCreditsSchema.optional(),
  agents: z.array(
    z.strictObject({
      agentId: z.uuid(),
      concurrent: z.number().int().min(1),
      dailyRuns: z.number().int().min(1).nullable(),
      dailyCredits: dailyCreditsSchema.optional(),
    }),
  ),
});
export type AssignmentLimits = z.infer<typeof assignmentLimitsSchema>;

const iso = (value: unknown) => (value instanceof Date ? value.toISOString() : String(value));

export async function installedResultReadable(
  tx: AgentTransaction,
  actor: HumanActor,
  runId: string,
  stepId: string,
  output: unknown,
) {
  const sourceType =
    stepId === 'publish' || stepId === 'deliver'
      ? {
          minimum: 166,
          workflow: stepId === 'publish' ? 'marketing-campaign-publish' : 'software-delivery-deliver',
          outcomes: relation(tx, 'tf_journey_outcomes'),
          table: stepId === 'publish' ? 'briefs' : 'changes',
          name: stepId === 'publish' ? 'marketing-campaign' : 'software-delivery',
          version: '1.0.0',
        }
      : stepId === 'execute'
        ? {
            minimum: 165,
            workflow: 'sales-execution-order',
            outcomes: relation(tx, 'tf_sales_outcomes'),
            table: 'opportunities',
            name: 'sales-execution',
            version: '1.0.0',
          }
        : stepId === 'readiness'
          ? {
              minimum: 163,
              workflow: 'employee-onboarding-readiness',
              outcomes: relation(tx, 'tf_employee_outcomes'),
              table: 'hires',
              name: 'employee-onboarding',
              version: '1.0.0',
            }
          : stepId === 'triage'
            ? {
                minimum: 161,
                workflow: 'support-desk-triage',
                outcomes: relation(tx, 'tf_support_outcomes'),
                table: 'tickets',
                name: 'support-desk',
                version: '1.2.0',
              }
            : null;
  if (!sourceType || !('commonVersion' in tx) || !(Number(tx.commonVersion) >= sourceType.minimum)) return false;
  const { workflow, outcomes, table, name, version } = sourceType;
  const parsed = z.strictObject({ result: z.string() }).safeParse(output);
  if (!parsed.success) return false;
  const source = (
    await tx.client.query(
      `SELECT r.input->>'tableId' AS table_id, o.record_id, o.outcome, i.id, r.revision
     FROM ${relation(tx, 'tf_workflow_runs')} r
     JOIN LATERAL (SELECT * FROM ${outcomes} WHERE run_id=r.id ORDER BY id DESC LIMIT 1) o ON o.record_id::text=r.input->>'recordId'
     JOIN ${relation(tx, 'tf_system_package_installations')} i ON i.id=o.installation_id
     WHERE r.id=$1 AND r.membership_id=$2 AND i.identities->>$3::text=r.input->>'tableId'
       ${
         stepId === 'publish' || stepId === 'deliver' || stepId === 'execute'
           ? `AND o.membership_id=r.membership_id AND i.status='completed' AND o.outcome->'input'=r.input->'values'`
           : ''
       }
       ${
         stepId === 'execute'
           ? `AND o.outcome->'events'=(SELECT jsonb_agg(e.event ORDER BY e.id) FROM ${relation(tx, 'tf_sales_events')} e
            WHERE e.operation=o.outcome->'order'->>'operation' OR (e.event->>'kind'='order' AND e.event->'offer'->>'lead-ref'=o.outcome->'order'->'offer'->>'lead-ref'))`
           : ''
       }
       AND r.trigger_id='row' AND r.input->>'event'='created'
       AND i.package->'package'->>'name'=$4 AND i.package->'package'->>'version'=$5
       AND i.identities->>$6::text=r.workflow_id::text`,
      [runId, actor.membershipId, table, name, version, workflow],
    )
  ).rows[0];
  if (
    !source ||
    source.outcome?.status !== 'verified' ||
    source.revision !== packageIdentity(source.id, `revision:${workflow}`)
  )
    return false;
  try {
    if (!isDeepStrictEqual(JSON.parse(parsed.data.result), source.outcome)) return false;
    await requireRow(tx, actor, z.uuid().parse(source.table_id), z.uuid().parse(source.record_id));
    return true;
  } catch (error) {
    if (error instanceof AccessDenied || error instanceof SyntaxError || error instanceof z.ZodError) return false;
    throw error;
  }
}

export async function requireRow(tx: AgentTransaction, actor: HumanActor, tableId: string, rowId: string) {
  await requireTablePermission(tx, actor, tableId, 'table.row.read');
  if (!(await rowExists(tx, tableId, rowId))) throw new AccessDenied();
  if (!(await privateTaskVisible(tx, actor.membershipId, tableId, rowId))) throw new AccessDenied();
}

async function rowReaders(
  tx: AgentTransaction,
  tableId: string,
  rowId: string,
  among: readonly string[] | null = null,
): Promise<string[]> {
  const granted = await humanTableGrantPredicate(tx, {
    membershipId: 'm.id',
    assetId: '$1::uuid',
    permissions: `ARRAY['table.row.read']`,
  });
  const visible = (await visibleTaskSqlPredicate(tx, '$1::uuid', 'm.id')) ?? 'true';
  return (
    await tx.client.query(
      `SELECT m.id FROM ${relation(tx, 'tf_memberships')} m
        WHERE m.removed_at IS NULL AND ($3::uuid[] IS NULL OR m.id=ANY($3)) AND (m.role='admin' OR ${granted})
          AND EXISTS (SELECT 1 FROM (SELECT $2::uuid AS id) target WHERE ${visible})
        ORDER BY m.id`,
      [tableId, rowId, among],
    )
  ).rows.map(row => row.id);
}

async function threadEvent(
  tx: AgentTransaction,
  actor: HumanActor,
  tableId: string,
  rowId: string,
  type: string,
  details: Record<string, unknown> = {},
) {
  await tx.client.query(
    `INSERT INTO ${relation(tx, 'tf_row_thread_items')}(id,table_id,row_id,kind,author_membership_id,event) VALUES($1,$2,$3,'event',$4,$5)`,
    [randomUUID(), tableId, rowId, actor.membershipId, JSON.stringify({ ...details, type })],
  );
}

export const requirementInputSchema = z
  .strictObject({
    description: z.string().trim().min(1).max(500),
    verifier: requirementVerifierSchema,
    target: readbackTargetSchema.optional(),
  })
  .refine(input => (input.verifier === 'readback') === (input.target !== undefined), { path: ['target'] });
const nextActor = z.enum(['reconcile', 'person', 'agent']);
export const assignmentEvidenceSchema = z.object({
  id: z.uuid().optional(),
  requirements: z.array(
    z.object({
      id: z.uuid(),
      description: z.string(),
      verifier: requirementVerifierSchema,
      target: readbackTargetSchema.nullable(),
      satisfied: z.boolean(),
    }),
  ),
  held: z.array(
    z.object({
      kind: z.enum(['approval', 'approved', 'effect', 'conflict', 'requirement']),
      operationId: z.uuid().optional(),
      tool: z.string().optional(),
      state: z.string().optional(),
      requirementId: z.uuid().optional(),
      description: z.string().optional(),
      verifier: requirementVerifierSchema.optional(),
      next: nextActor,
    }),
  ),
  next: nextActor.nullable(),
  reason: z.string().nullable(),
});
export const attestationInputSchema = z.strictObject({
  summary: z.string().trim().min(1).max(2000),
  recordId: z.string().trim().min(1).max(500).optional(),
});
export const reconciliationInputSchema = z
  .strictObject({
    resolveConflict: z.boolean().optional(),
    operationId: z.uuid(),
    observation: reconciliationObservationSchema,
    providerRecordId: z.string().trim().min(1).max(500).optional(),
    notes: z.string().trim().min(1).max(8192),
  })
  .refine(input => !input.resolveConflict || input.observation !== 'still-unknown', { path: ['observation'] })
  .refine(input => input.observation !== 'completed' || input.providerRecordId !== undefined, {
    path: ['providerRecordId'],
  });

async function requireEvidenceWrite(tx: AgentTransaction, actor: HumanActor, tableId: string, rowId: string) {
  if (!hasAssignmentEvidence(tx)) throw new TaskTableError('tasks-unavailable');
  await requireRowWrite(tx, actor, tableId, rowId);
  await requireTablePermission(tx, actor, tableId, 'table.row.update');
  const assignment = z
    .object({ generation: z.coerce.number(), completion_hold: z.string().nullable() })
    .optional()
    .parse(
      (
        await tx.client.query(
          `SELECT generation,CASE WHEN run_state='waiting' THEN completion_hold END AS completion_hold FROM ${relation(tx, 'tf_row_assignments')} WHERE table_id=$1 AND row_id=$2 FOR UPDATE`,
          [tableId, rowId],
        )
      ).rows[0],
    );
  if (!assignment) throw new AccessDenied();
  return { table_id: tableId, row_id: rowId, ...assignment };
}

async function readAssignmentEvidence(tx: AgentTransaction, tableId: string, rowId: string) {
  const assignment = z
    .object({ generation: z.coerce.number() })
    .optional()
    .parse(
      (
        await tx.client.query(
          `SELECT generation FROM ${relation(tx, 'tf_row_assignments')} WHERE table_id=$1 AND row_id=$2`,
          [tableId, rowId],
        )
      ).rows[0],
    );
  if (!hasAssignmentEvidence(tx) || !assignment) return { requirements: [], held: [], next: null, reason: null };
  return completionGate(tx, { table_id: tableId, row_id: rowId, generation: assignment.generation });
}

async function requireRowWrite(tx: AgentTransaction, actor: HumanActor, tableId: string, rowId: string) {
  await requireRow(tx, actor, tableId, rowId);
  if (!(await canWriteTask(tx, actor.membershipId, tableId, rowId))) throw new AccessDenied();
}

async function canEditRow(tx: AgentTransaction, actor: HumanActor, tableId: string, rowId?: string) {
  const tableAllowed = await requireTablePermission(tx, actor, tableId, 'table.row.update').then(
    () => true,
    error => {
      if (error instanceof AccessDenied) return false;
      throw error;
    },
  );
  if (!tableAllowed) return false;
  if (rowId) return canWriteTask(tx, actor.membershipId, tableId, rowId);
  return true;
}

const namedSubtaskNote = new RegExp(
  `^(Subtask .+?) assigned to ${defaultAssistantName} (?=needs input:|finished:|failed:)`,
);
const progressText = (body: string, authorAgentId: string | null) =>
  isBudAgent(authorAgentId) ? body.replace(namedSubtaskNote, '$1 ') : body;

async function readThread(tx: AgentTransaction, actor: HumanActor, tableId: string, rowId: string): Promise<RowThread> {
  const { comments } = await listRowAttachments(tx, tableId, rowId);
  const items = (
    await tx.client.query(
      `SELECT * FROM ${relation(tx, 'tf_row_thread_items')} WHERE table_id=$1 AND row_id=$2 ORDER BY created_at,id LIMIT 500`,
      [tableId, rowId],
    )
  ).rows.map(row => ({
    id: row.id,
    kind: row.kind,
    author: row.author_membership_id
      ? { type: 'member' as const, id: row.author_membership_id }
      : row.author_agent_id
        ? { type: 'agent' as const, id: row.author_agent_id }
        : null,
    body: row.deleted_at ? null : row.kind === 'progress' ? progressText(row.body, row.author_agent_id) : row.body,
    event: row.event,
    mentions: row.deleted_at ? [] : row.mentions,
    createdAt: iso(row.created_at),
    editedAt: row.edited_at ? iso(row.edited_at) : null,
    deleted: Boolean(row.deleted_at),
    mine: row.author_membership_id === actor.membershipId,
    attachments: row.deleted_at ? [] : (comments.get(row.id) ?? []),
  }));
  const assignment = (
    await tx.client.query(`SELECT * FROM ${relation(tx, 'tf_row_assignments')} WHERE table_id=$1 AND row_id=$2`, [
      tableId,
      rowId,
    ])
  ).rows[0];
  const runs = (
    await tx.client.query(
      `SELECT * FROM ${relation(tx, 'tf_row_assignment_runs')} WHERE table_id=$1 AND row_id=$2 ORDER BY started_at DESC LIMIT 20`,
      [tableId, rowId],
    )
  ).rows.map(run => ({
    taskId: run.task_id,
    agentId: run.agent_id,
    startedAt: iso(run.started_at),
    endedAt: run.ended_at ? iso(run.ended_at) : null,
    outcome: run.outcome,
  }));
  return rowThreadSchema.parse({
    items,
    assignment:
      assignment && assignment.run_state !== 'stopped'
        ? {
            agentId: assignment.agent_id,
            sponsorMembershipId: assignment.sponsor_membership_id,
            runState: assignment.run_state,
            reason: assignment.reason,
            wakeAt: assignment.wake_at ? iso(assignment.wake_at) : null,
            canRunNow:
              (await canEditRow(tx, actor, tableId, rowId)) && (await canInvokeAgent(tx, actor, assignment.agent_id)),
          }
        : null,
    runs,
  });
}

async function notifyMentions(
  tx: AgentTransaction,
  actor: HumanActor,
  tableId: string,
  rowId: string,
  itemId: string,
  mentions: readonly string[],
) {
  await tx.client.query(
    `INSERT INTO ${relation(tx, 'tf_inbox_items')} AS item(id,membership_id,kind,table_id,row_id,source_id,summary)
      SELECT gen_random_uuid(),mentioned.id,'mention',$2,$3,$4,'You were mentioned in a comment'
        FROM unnest($1::uuid[]) AS mentioned(id) WHERE mentioned.id<>$5
      ON CONFLICT (membership_id,kind,source_id) DO UPDATE SET resolved_at=NULL WHERE item.resolved_at IS NOT NULL`,
    [mentions, tableId, rowId, itemId, actor.membershipId],
  );
}

type Runtime = {
  transaction<T>(
    workspaceId: string,
    compatibility: unknown,
    operation: (tx: AgentTransaction) => Promise<T>,
  ): Promise<T>;
};

export function createRowWork(
  runtime: Runtime,
  compatibility: unknown,
  options: {
    removeObjects?: (workspaceId: string, objectKeys: readonly string[]) => Promise<void>;
    direct?: boolean;
  } = {},
) {
  const direct = options.direct ?? false;
  const as = <T>(
    workspaceId: string,
    userId: string,
    operation: (tx: AgentTransaction, actor: HumanActor) => Promise<T>,
  ) =>
    runtime.transaction(z.uuid().parse(workspaceId), compatibility, async tx => {
      return operation(tx, await lockAndResolveHuman(tx, userId));
    });
  async function detaching<T>(
    workspaceId: string,
    userId: string,
    operation: (tx: AgentTransaction, actor: HumanActor, removed: string[]) => Promise<T>,
  ) {
    const removed: string[] = [];
    const result = await as(workspaceId, userId, (tx, actor) => operation(tx, actor, removed));
    if (removed.length) await options.removeObjects?.(workspaceId, removed);
    return result;
  }

  async function ownComment(tx: AgentTransaction, actor: HumanActor, tableId: string, rowId: string, itemId: string) {
    await requireRow(tx, actor, tableId, rowId);
    const item = (
      await tx.client.query(
        `SELECT * FROM ${relation(tx, 'tf_row_thread_items')} WHERE id=$1 AND table_id=$2 AND row_id=$3 FOR UPDATE`,
        [itemId, tableId, rowId],
      )
    ).rows[0];
    if (!item || item.kind !== 'comment' || item.author_membership_id !== actor.membershipId || item.deleted_at)
      throw new AccessDenied();
    return item;
  }

  return {
    tasksTable: (workspaceId: string, userId: string) =>
      as(workspaceId, userId, async tx => {
        const row = (
          await tx.client.query<{ table_id: string }>(
            `SELECT table_id FROM ${relation(tx, 'tf_system_tables')} WHERE kind='tasks'`,
          )
        ).rows[0];
        return tasksTableSchema.parse({ tableId: row?.table_id ?? null });
      }),

    taskActivity: (workspaceId: string, userId: string) =>
      as(workspaceId, userId, async (tx, actor) => {
        const tableId = (
          await tx.client.query<{ table_id: string }>(
            `SELECT table_id FROM ${relation(tx, 'tf_system_tables')} WHERE kind='tasks'`,
          )
        ).rows[0]?.table_id;
        if (!tableId)
          return taskActivitySchema.parse({ tableId: null, tasks: [], comments: [], me: actor.membershipId });
        await requireTablePermission(tx, actor, tableId, 'table.row.read');
        const tasks = (
          await tx.client.query(
            `SELECT a.row_id,a.agent_id,a.sponsor_membership_id,a.run_state,a.reason,a.wake_at,a.updated_at,
               r.task_id,r.started_at,r.ended_at,r.outcome,n.body AS note,n.author_agent_id AS note_author,n.created_at AS note_at,
               CASE WHEN r.task_id IS NULL THEN 0 ELSE (
                 SELECT count(*)::int FROM ${relation(tx, 'tf_agent_tool_calls')} c
                 JOIN ${relation(tx, 'tf_agent_task_runs')} b ON b.run_id=c.run_id WHERE b.task_id=r.task_id
               ) END AS steps
             FROM ${relation(tx, 'tf_row_assignments')} a
             LEFT JOIN LATERAL (
               SELECT * FROM ${relation(tx, 'tf_row_assignment_runs')} x
               WHERE x.table_id=a.table_id AND x.row_id=a.row_id ORDER BY x.started_at DESC LIMIT 1
             ) r ON true
             LEFT JOIN LATERAL (
               SELECT body,author_agent_id,created_at FROM ${relation(tx, 'tf_row_thread_items')} t
               WHERE t.table_id=a.table_id AND t.row_id=a.row_id AND t.kind='progress' AND t.deleted_at IS NULL
               ORDER BY t.created_at DESC,t.id DESC LIMIT 1
             ) n ON true
             WHERE a.table_id=$1 AND a.run_state<>'stopped'
             ORDER BY a.updated_at DESC LIMIT 500`,
            [tableId],
          )
        ).rows.map(row => ({
          rowId: row.row_id,
          agentId: row.agent_id,
          sponsorMembershipId: row.sponsor_membership_id,
          runState: row.run_state,
          reason: row.reason,
          wakeAt: row.wake_at ? iso(row.wake_at) : null,
          updatedAt: iso(row.updated_at),
          run: row.task_id
            ? {
                taskId: row.task_id,
                startedAt: iso(row.started_at),
                endedAt: row.ended_at ? iso(row.ended_at) : null,
                outcome: row.outcome,
                steps: row.steps,
              }
            : null,
          note: row.note ? { body: progressText(row.note, row.note_author), createdAt: iso(row.note_at) } : null,
        }));
        const hidden = await hiddenPrivateTaskIds(tx, actor.membershipId, tableId);
        const visibleTasks = hidden.size ? tasks.filter(task => !hidden.has(task.rowId)) : tasks;
        const comments = (
          await tx.client.query(
            `SELECT row_id,count(*)::int AS count FROM ${relation(tx, 'tf_row_thread_items')}
             WHERE table_id=$1 AND kind='comment' AND deleted_at IS NULL GROUP BY row_id LIMIT 2000`,
            [tableId],
          )
        ).rows
          .filter(row => !hidden.has(row.row_id))
          .map(row => ({ rowId: row.row_id, count: row.count }));
        const accessMap = await readTaskAccessSummaries(tx, tableId, actor.membershipId);
        const access: Record<string, z.infer<typeof taskAccessSummarySchema>> = {};
        for (const [rowId, summary] of accessMap) {
          if (!hidden.has(rowId)) access[rowId] = summary;
        }
        const watchersMap = await readTaskWatchersMap(tx, tableId);
        const watchers: Record<string, string[]> = {};
        for (const [rowId, list] of watchersMap) {
          if (!hidden.has(rowId)) watchers[rowId] = list;
        }
        const needsMe: Record<string, boolean> = {};
        const hasInbox = await relationInstalled(tx.client, relation(tx, 'tf_inbox_items'));
        const openWaitingRows = hasInbox
          ? new Set(
              (
                await tx.client.query<{ row_id: string }>(
                  `SELECT DISTINCT row_id FROM ${relation(tx, 'tf_inbox_items')}
                   WHERE table_id=$1 AND kind='waiting' AND resolved_at IS NULL`,
                  [tableId],
                )
              ).rows.map(row => row.row_id),
            )
          : null;
        for (const task of visibleTasks) {
          if (task.runState !== 'waiting') continue;
          if (openWaitingRows && !openWaitingRows.has(task.rowId)) {
            needsMe[task.rowId] = false;
            continue;
          }
          const resolved = await resolveTaskWaitingRecipients(tx, {
            tableId,
            rowId: task.rowId,
            sponsorMembershipId: task.sponsorMembershipId,
            agentId: task.agentId,
          });
          needsMe[task.rowId] = resolved.recipients.includes(actor.membershipId);
        }
        return taskActivitySchema.parse({
          tableId,
          tasks: visibleTasks,
          comments,
          access,
          watchers,
          needsMe,
          me: actor.membershipId,
        });
      }),

    taskKeys: (workspaceId: string, userId: string) =>
      as(workspaceId, userId, async (tx, actor) => {
        const tableId = await tasksTableId(tx);
        if (!tableId) return taskKeysSchema.parse({ tableId: null, keys: [] });
        await requireTablePermission(tx, actor, tableId, 'table.row.read');
        const hidden = await hiddenPrivateTaskIds(tx, actor.membershipId, tableId);
        const all = await allTaskKeys(tx, tableId);
        return taskKeysSchema.parse({ tableId, keys: hidden.size ? all.filter(item => !hidden.has(item.rowId)) : all });
      }),

    taskByKey: (workspaceId: string, userId: string, key: string) =>
      as(workspaceId, userId, async (tx, actor) => {
        const number = parseTaskKey(key);
        const tableId = await tasksTableId(tx);
        if (number === null || !tableId) throw new AccessDenied();
        if (!(await taskKeysReady(tx))) throw new TaskReminderError('tasks-upgrading');
        await requireTablePermission(tx, actor, tableId, 'table.row.read');
        const rowId = await rowOfTaskNumber(tx, tableId, number);
        if (!rowId) throw new AccessDenied();
        return readTaskDetail(tx, actor, tableId, rowId);
      }),

    reminders: (workspaceId: string, userId: string, tableId: string, rowId: string) =>
      as(workspaceId, userId, async (tx, actor) => {
        await requireRow(tx, actor, tableId, rowId);
        return listReminders(tx, actor, tableId, rowId);
      }),

    createReminder: (workspaceId: string, userId: string, tableId: string, rowId: string, value: unknown) =>
      as(workspaceId, userId, async (tx, actor) => {
        await requireRow(tx, actor, tableId, rowId);
        await createReminder(tx, actor, tableId, rowId, value);
        return listReminders(tx, actor, tableId, rowId);
      }),

    cancelReminder: (workspaceId: string, userId: string, tableId: string, rowId: string, reminderId: string) =>
      as(workspaceId, userId, async (tx, actor) => {
        await requireRow(tx, actor, tableId, rowId);
        await cancelReminder(tx, actor, tableId, rowId, reminderId);
        return listReminders(tx, actor, tableId, rowId);
      }),

    thread: (workspaceId: string, userId: string, tableId: string, rowId: string) =>
      as(workspaceId, userId, async (tx, actor) => {
        await requireRow(tx, actor, tableId, rowId);
        return readThread(tx, actor, tableId, rowId);
      }),

    mentionable: (workspaceId: string, userId: string, tableId: string, rowId: string) =>
      as(workspaceId, userId, async (tx, actor) => {
        await requireRow(tx, actor, tableId, rowId);
        return { membershipIds: await rowReaders(tx, tableId, rowId) };
      }),

    comment: (
      workspaceId: string,
      userId: string,
      tableId: string,
      rowId: string,
      value: unknown,
      agentCall?: { id: string; agentId: string | null },
    ) =>
      as(workspaceId, userId, async (tx, actor) => {
        const posted =
          agentCall &&
          (await tx.client.query(`SELECT 1 FROM ${relation(tx, 'tf_row_thread_items')} WHERE id=$1`, [agentCall.id]))
            .rowCount;
        if (!posted)
          await postComment(
            tx,
            actor,
            tableId,
            rowId,
            commentInputSchema.parse(value),
            { agentId: agentCall?.agentId ?? null, typed: direct && !agentCall },
            agentCall?.id,
          );
        return readThread(tx, actor, tableId, rowId);
      }),

    editComment: (
      workspaceId: string,
      userId: string,
      tableId: string,
      rowId: string,
      itemId: string,
      value: unknown,
    ) =>
      detaching(workspaceId, userId, async (tx, actor, removed) => {
        const input = commentEditSchema.parse(value);
        await ownComment(tx, actor, tableId, rowId, itemId);
        if (input.attachmentIds) {
          const target = { tableId, rowId, itemId };
          const current = (await listRowAttachments(tx, tableId, rowId)).comments.get(itemId) ?? [];
          const change = await changeRowAttachments(tx, actor.membershipId, target, {
            add: input.attachmentIds,
            remove: current.map(file => file.id).filter(id => !input.attachmentIds!.includes(id)),
          });
          removed.push(...change.removed);
          await deliverRowFiles(tx, tableId, rowId, { membershipId: actor.membershipId, typed: direct }, change.added);
        }
        const mentions = await rowReaders(tx, tableId, rowId, input.mentions);
        const previous: string[] = (
          await tx.client.query(`SELECT mentions FROM ${relation(tx, 'tf_row_thread_items')} WHERE id=$1 FOR UPDATE`, [
            itemId,
          ])
        ).rows[0].mentions;
        await tx.client.query(
          `UPDATE ${relation(tx, 'tf_row_thread_items')} SET body=$2,mentions=$3,edited_at=clock_timestamp() WHERE id=$1`,
          [itemId, input.body, mentions],
        );
        await tx.client.query(
          `UPDATE ${relation(tx, 'tf_inbox_items')} SET resolved_at=clock_timestamp()
            WHERE kind='mention' AND source_id=$1 AND resolved_at IS NULL AND NOT membership_id=ANY($2::uuid[])`,
          [itemId, mentions],
        );
        await notifyMentions(
          tx,
          actor,
          tableId,
          rowId,
          itemId,
          mentions.filter(id => !previous.includes(id)),
        );
        return readThread(tx, actor, tableId, rowId);
      }),

    deleteComment: (workspaceId: string, userId: string, tableId: string, rowId: string, itemId: string) =>
      detaching(workspaceId, userId, async (tx, actor, removed) => {
        await ownComment(tx, actor, tableId, rowId, itemId);
        removed.push(...(await setRowAttachments(tx, actor.membershipId, { tableId, rowId, itemId }, [])));
        await tx.client.query(
          `UPDATE ${relation(tx, 'tf_row_thread_items')} SET body=NULL,mentions='{}',deleted_at=clock_timestamp() WHERE id=$1`,
          [itemId],
        );
        await tx.client.query(
          `UPDATE ${relation(tx, 'tf_inbox_items')} SET resolved_at=clock_timestamp() WHERE kind='mention' AND source_id=$1 AND resolved_at IS NULL`,
          [itemId],
        );
        return readThread(tx, actor, tableId, rowId);
      }),

    setAttachments: (workspaceId: string, userId: string, tableId: string, rowId: string, value: unknown) =>
      detaching(workspaceId, userId, async (tx, actor, removed) => {
        const input = rowAttachmentsInputSchema.parse(value);
        await requireRowWrite(tx, actor, tableId, rowId);
        await requireTablePermission(tx, actor, tableId, 'table.row.update');
        const change = await changeRowAttachments(tx, actor.membershipId, { tableId, rowId, itemId: null }, input);
        removed.push(...change.removed);
        await deliverRowFiles(tx, tableId, rowId, { membershipId: actor.membershipId, typed: direct }, change.added);
        return rowAttachmentsSchema.parse({ attachments: (await listRowAttachments(tx, tableId, rowId)).description });
      }),

    prerequisites: (workspaceId: string, userId: string, tableId: string, rowId: string) =>
      as(workspaceId, userId, async (tx, actor) => {
        await requireRow(tx, actor, tableId, rowId);
        return readPrerequisites(tx, actor.membershipId, tableId, rowId);
      }),
    changePrerequisite: (workspaceId: string, userId: string, tableId: string, rowId: string, value: unknown) =>
      as(workspaceId, userId, async (tx, actor) => {
        if (!prerequisitesInstalled(tx)) throw new TaskTableError('tasks-unavailable');
        const input = prerequisiteInputSchema.parse(value);
        await tx.client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 648301))', [
          `${tx.schema}:assignments`,
        ]);
        await requireEvidenceWrite(tx, actor, tableId, rowId);
        const number = parseTaskKey(input.requiredRowId);
        const requiredRowId =
          number === null
            ? z.uuid().parse(input.requiredRowId).toLowerCase()
            : await rowOfTaskNumber(tx, tableId, number);
        if (!requiredRowId || requiredRowId === rowId.toLowerCase()) throw new AccessDenied();
        await requireRow(tx, actor, tableId, requiredRowId);
        await editPrerequisite(tx, actor.membershipId, tableId, rowId, { ...input, requiredRowId });
        await coordinate(tx, { tableId, rowId });
        await threadEvent(
          tx,
          actor,
          tableId,
          rowId,
          input.action === 'require' ? 'prerequisite-added' : 'prerequisite-removed',
        );
        return readPrerequisites(tx, actor.membershipId, tableId, rowId);
      }),
    checkpoint: (workspaceId: string, userId: string, tableId: string, rowId: string) =>
      as(workspaceId, userId, async (tx, actor) => {
        await requireRow(tx, actor, tableId, rowId);
        return readCheckpoint(tx, actor.membershipId, tableId, rowId);
      }),
    setCheckpoint: (workspaceId: string, userId: string, tableId: string, rowId: string, input: unknown) =>
      as(workspaceId, userId, async (tx, actor) => {
        await requireEvidenceWrite(tx, actor, tableId, rowId);
        return setCheckpoint(tx, actor.membershipId, tableId, rowId, input);
      }),
    assignmentEvidence: (workspaceId: string, userId: string, tableId: string, rowId: string) =>
      as(workspaceId, userId, async (tx, actor) => {
        await requireRow(tx, actor, tableId, rowId);
        return readAssignmentEvidence(tx, tableId, rowId);
      }),

    addRequirement: (workspaceId: string, userId: string, tableId: string, rowId: string, input: unknown) =>
      as(workspaceId, userId, async (tx, actor) => {
        const { description, verifier, target } = requirementInputSchema.parse(input);
        const assignment = await requireEvidenceWrite(tx, actor, tableId, rowId);
        const id = randomUUID();
        await tx.client.query(
          `INSERT INTO ${relation(tx, 'tf_row_assignment_requirements')}(id,table_id,row_id,generation,description,verifier,created_by_membership_id,target)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,
          [
            id,
            tableId,
            rowId,
            assignment.generation,
            description,
            verifier,
            actor.membershipId,
            target ? JSON.stringify(target) : null,
          ],
        );
        await threadEvent(tx, actor, tableId, rowId, 'requirement-added', { requirementId: id, verifier });
        return { id, ...(await readAssignmentEvidence(tx, tableId, rowId)) };
      }),

    withdrawRequirement: (workspaceId: string, userId: string, tableId: string, rowId: string, requirementId: string) =>
      as(workspaceId, userId, async (tx, actor) => {
        const assignment = await requireEvidenceWrite(tx, actor, tableId, rowId);
        const withdrawn = await tx.client.query(
          `UPDATE ${relation(tx, 'tf_row_assignment_requirements')} SET withdrawn_at=clock_timestamp(),withdrawn_by_membership_id=$4
          WHERE id=$1 AND table_id=$2 AND row_id=$3 AND generation=$5 AND withdrawn_at IS NULL`,
          [z.uuid().parse(requirementId), tableId, rowId, actor.membershipId, assignment.generation],
        );
        if (!withdrawn.rowCount) throw new AccessDenied();
        await threadEvent(tx, actor, tableId, rowId, 'requirement-withdrawn', { requirementId });
        await releaseHeldRow(tx, assignment);
        return readAssignmentEvidence(tx, tableId, rowId);
      }),

    attestRequirement: (
      workspaceId: string,
      userId: string,
      tableId: string,
      rowId: string,
      requirementId: string,
      input: unknown,
    ) =>
      as(workspaceId, userId, async (tx, actor) => {
        const { summary, recordId } = attestationInputSchema.parse(input);
        const assignment = await requireEvidenceWrite(tx, actor, tableId, rowId);
        const requirement = await tx.client.query(
          `SELECT 1 FROM ${relation(tx, 'tf_row_assignment_requirements')}
          WHERE id=$1 AND table_id=$2 AND row_id=$3 AND generation=$4 AND withdrawn_at IS NULL FOR UPDATE`,
          [z.uuid().parse(requirementId), tableId, rowId, assignment.generation],
        );
        if (!requirement.rowCount) throw new AccessDenied();
        await tx.client.query(
          `INSERT INTO ${relation(tx, 'tf_row_assignment_evidence')}(id,requirement_id,generation,source,membership_id,record_id,summary)
          VALUES($1,$2,$3,'person',$4,$5,$6)`,
          [randomUUID(), requirementId, assignment.generation, actor.membershipId, recordId ?? null, summary],
        );
        await threadEvent(tx, actor, tableId, rowId, 'requirement-verified', { requirementId });
        await releaseHeldRow(tx, assignment);
        return readAssignmentEvidence(tx, tableId, rowId);
      }),

    reconcileOperation: (workspaceId: string, userId: string, tableId: string, rowId: string, input: unknown) =>
      as(workspaceId, userId, async (tx, actor) => {
        const {
          operationId,
          observation,
          providerRecordId,
          notes,
          resolveConflict = false,
        } = reconciliationInputSchema.parse(input);
        const assignment = await requireEvidenceWrite(tx, actor, tableId, rowId);
        if (!(await rowOperationExists(tx, tableId, rowId, operationId))) throw new AccessDenied();
        if (
          resolveConflict &&
          !(await completionGate(tx, assignment)).held.some(
            item => item.kind === 'conflict' && item.operationId === operationId,
          )
        )
          throw new AccessDenied();
        await tx.client.query(
          `INSERT INTO ${relation(tx, 'tf_row_assignment_reconciliations')}(id,table_id,row_id,operation_id,membership_id,observation,provider_record_id,notes,resolves_conflict)
          VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9)`,
          [
            randomUUID(),
            tableId,
            rowId,
            operationId,
            actor.membershipId,
            observation,
            providerRecordId ?? null,
            notes,
            resolveConflict,
          ],
        );
        await threadEvent(tx, actor, tableId, rowId, 'operation-reconciled', {
          operationId,
          observation,
          resolveConflict,
        });
        await releaseHeldRow(tx, assignment);
        return readAssignmentEvidence(tx, tableId, rowId);
      }),

    runNow: (workspaceId: string, userId: string, tableId: string, rowId: string) =>
      as(workspaceId, userId, async (tx, actor) => {
        await requireRowWrite(tx, actor, tableId, rowId);
        const assignment = (
          await tx.client.query(
            `SELECT agent_id FROM ${relation(tx, 'tf_row_assignments')} WHERE table_id=$1 AND row_id=$2 AND run_state<>'stopped' FOR UPDATE`,
            [tableId, rowId],
          )
        ).rows[0];
        if (!assignment) throw new AccessDenied();
        await requireTablePermission(tx, actor, tableId, 'table.row.update');
        if (!(await canInvokeAgent(tx, actor, assignment.agent_id))) throw new AccessDenied();
        await wakeRow(tx, tableId, rowId, actor.membershipId);
        return readThread(tx, actor, tableId, rowId);
      }),

    clearWake: (workspaceId: string, userId: string, tableId: string, rowId: string) =>
      as(workspaceId, userId, async (tx, actor) => {
        await requireRowWrite(tx, actor, tableId, rowId);
        await requireTablePermission(tx, actor, tableId, 'table.row.update');
        await tx.client.query(
          `UPDATE ${relation(tx, 'tf_row_assignments')} SET wake_at=NULL,updated_at=clock_timestamp() WHERE table_id=$1 AND row_id=$2`,
          [tableId, rowId],
        );
        return readThread(tx, actor, tableId, rowId);
      }),

    completeTask: (workspaceId: string, userId: string, tableId: string, rowId: string) =>
      as(workspaceId, userId, async (tx, actor) => {
        await requireRowWrite(tx, actor, tableId, rowId);
        await requireTablePermission(tx, actor, tableId, 'table.row.update');
        const assignment = (
          await tx.client.query<{ current_task_id: string | null; generation: string }>(
            `SELECT current_task_id,generation FROM ${relation(tx, 'tf_row_assignments')} WHERE table_id=$1 AND row_id=$2 AND run_state<>'stopped' FOR UPDATE`,
            [tableId, rowId],
          )
        ).rows[0];
        if (assignment?.current_task_id) throw new TaskTableError('run-state-protected');
        if (
          assignment &&
          (await prerequisiteHold(tx, { table_id: tableId, row_id: rowId, generation: Number(assignment.generation) }))
        )
          throw new TaskTableError('run-state-protected');
        if (assignment)
          await tx.client.query(
            `UPDATE ${relation(tx, 'tf_row_assignments')} SET run_state='done',reason=NULL,wake_at=NULL,pending_wakes=0,updated_at=clock_timestamp() WHERE table_id=$1 AND row_id=$2`,
            [tableId, rowId],
          );
        await writeRunState(tx, { tableId, recordId: rowId, state: 'done' });
        await tx.client.query(
          `UPDATE ${relation(tx, 'tf_inbox_items')} SET resolved_at=clock_timestamp() WHERE kind='waiting' AND table_id=$1 AND row_id=$2 AND resolved_at IS NULL`,
          [tableId, rowId],
        );
        await threadEvent(tx, actor, tableId, rowId, 'marked-done');
        await stopReminders(tx, tableId, rowId, 'done');
        return readThread(tx, actor, tableId, rowId);
      }),

    reopenTask: (workspaceId: string, userId: string, tableId: string, rowId: string) =>
      as(workspaceId, userId, async (tx, actor) => {
        await requireRowWrite(tx, actor, tableId, rowId);
        await requireTablePermission(tx, actor, tableId, 'table.row.update');
        const assigned = await tx.client.query(
          `SELECT 1 FROM ${relation(tx, 'tf_row_assignments')} WHERE table_id=$1 AND row_id=$2 AND run_state<>'stopped' FOR UPDATE`,
          [tableId, rowId],
        );
        if (assigned.rowCount) throw new TaskTableError('run-state-protected');
        await writeRunState(tx, { tableId, recordId: rowId, state: null });
        await threadEvent(tx, actor, tableId, rowId, 'reopened');
        return readThread(tx, actor, tableId, rowId);
      }),

    sharing: (workspaceId: string, userId: string, tableId: string, rowId: string) =>
      as(workspaceId, userId, async (tx, actor) => {
        await requireRow(tx, actor, tableId, rowId);
        const isAdmin = (await currentMember(tx, actor)).role === 'admin';
        return readTaskSharing(tx, tableId, rowId, actor.membershipId, { isAdmin });
      }),

    setSharing: (workspaceId: string, userId: string, tableId: string, rowId: string, value: unknown) =>
      as(workspaceId, userId, async (tx, actor) => {
        await requireRowWrite(tx, actor, tableId, rowId);
        await requireTablePermission(tx, actor, tableId, 'table.row.update');
        const isAdmin = (await currentMember(tx, actor)).role === 'admin';
        const input = taskSharingInputSchema.parse(value);
        return setTaskSharing(tx, {
          tableId,
          rowId,
          actorMembershipId: actor.membershipId,
          allowUnownedClaim: isAdmin,
          visibility: input.visibility,
          workspaceRole: input.workspaceRole,
          grants: input.grants,
        });
      }),

    grantAccess: (workspaceId: string, userId: string, tableId: string, rowId: string, value: unknown) =>
      as(workspaceId, userId, async (tx, actor) => {
        await requireRowWrite(tx, actor, tableId, rowId);
        await requireTablePermission(tx, actor, tableId, 'table.row.update');
        const isAdmin = (await currentMember(tx, actor)).role === 'admin';
        const input = taskGrantMemberInputSchema.parse(value);
        return grantTaskMemberAccess(tx, {
          tableId,
          rowId,
          actorMembershipId: actor.membershipId,
          allowUnownedClaim: isAdmin,
          targetMembershipId: input.membershipId,
          role: input.role,
        });
      }),

    setWatching: (workspaceId: string, userId: string, tableId: string, rowId: string, watching: boolean) =>
      as(workspaceId, userId, async (tx, actor) => {
        await requireRow(tx, actor, tableId, rowId);
        await setTaskWatching(tx, tableId, rowId, actor.membershipId, watching);
        const watchers = await listTaskWatchers(tx, tableId, rowId);
        return taskWatchSchema.parse({ watching: watchers.includes(actor.membershipId), watchers });
      }),

    snooze: (workspaceId: string, userId: string, itemId: string, until: string) =>
      as(workspaceId, userId, async (tx, actor) => {
        if (!hasChatReminders(tx)) return 'unavailable' as const;
        const changed = await tx.client.query(
          `INSERT INTO ${relation(tx, 'tf_inbox_snoozes')} (membership_id,item_id,wake_at)
           SELECT $1,$2,$3::timestamptz WHERE $3::timestamptz BETWEEN now() AND now()+interval '36 hours'
           ON CONFLICT (membership_id,item_id) DO UPDATE SET wake_at=excluded.wake_at`,
          [actor.membershipId, itemId, until],
        );
        return changed.rowCount ? ('snoozed' as const) : ('invalid-time' as const);
      }),

    snoozes: (workspaceId: string, userId: string) =>
      as(workspaceId, userId, async (tx, actor) => {
        if (!hasChatReminders(tx)) return [];
        const result = await tx.client.query(
          `SELECT item_id,wake_at FROM ${relation(tx, 'tf_inbox_snoozes')} WHERE membership_id=$1 AND wake_at>now() ORDER BY wake_at`,
          [actor.membershipId],
        );
        return z.array(z.object({ item_id: z.uuid(), wake_at: z.date() })).parse(result.rows);
      }),

    inbox: (workspaceId: string, userId: string) =>
      as(workspaceId, userId, async (tx, actor) => {
        const rows = (
          await tx.client.query(
            `SELECT i.*,${checkpointsInstalled(tx) ? 'cp.id' : 'NULL::uuid'} AS checkpoint_id,COALESCE(g.definition->>'label',c.display_name) AS table_name FROM ${relation(tx, 'tf_inbox_items')} i
            ${checkpointsInstalled(tx) ? `LEFT JOIN ${relation(tx, 'tf_assignment_checkpoints')} cp ON i.kind='waiting' AND cp.id=i.source_id` : ''}
            JOIN ${relation(tx, 'tf_table_catalog')} c ON c.id=i.table_id AND c.archived_at IS NULL
            LEFT JOIN ${relation(tx, 'tf_table_generations')} g ON g.table_id=i.table_id AND g.state='active'
            WHERE i.membership_id=$1 AND i.done_at IS NULL AND i.resolved_at IS NULL
            ${
              checkpointsInstalled(tx)
                ? `AND (cp.id IS NULL OR (cp.retired_at IS NULL AND EXISTS(SELECT FROM ${relation(tx, 'tf_row_assignments')} a
              WHERE a.table_id=cp.table_id AND a.row_id=cp.row_id AND a.generation=cp.generation AND a.run_state NOT IN ('done','stopped'))))`
                : ''
            }
            ORDER BY i.created_at DESC,i.id LIMIT 200`,
            [actor.membershipId],
          )
        ).rows;
        const keys = new Map<string, string>();
        const tasksId = await tasksTableId(tx);
        if (tasksId)
          for (const [rowId, key] of await taskKeysOf(
            tx,
            tasksId,
            rows.filter(row => row.table_id === tasksId).map(row => String(row.row_id)),
          ))
            keys.set(rowId, key);
        const items = [];
        for (const row of rows) {
          const readable = await requireRow(tx, actor, row.table_id, row.row_id).then(
            () => true,
            () => false,
          );
          if (!readable) continue;
          if (row.checkpoint_id && !(await eligibleResponder(tx, actor.membershipId, row.table_id, row.row_id)))
            continue;
          items.push({
            id: row.id,
            kind: row.kind,
            tableId: row.table_id,
            tableName: row.table_name,
            rowId: row.row_id,
            ...(row.checkpoint_id
              ? { checkpointId: row.checkpoint_id }
              : row.kind === 'waiting' || row.kind === 'failed'
                ? { taskId: row.source_id }
                : {}),
            ...(row.kind === 'reminder' ? { reminderId: row.source_id } : {}),
            ...(row.table_id === tasksId && keys.has(row.row_id) ? { taskKey: keys.get(row.row_id) } : {}),
            summary: row.summary,
            createdAt: iso(row.created_at),
          });
        }
        let nextReminder: string | undefined;
        if (hasChatReminders(tx)) {
          const pending = await tx.client.query(
            `SELECT greatest(due_at,now()+interval '5 seconds') AS wake FROM ${relation(tx, 'tf_follow_ups')}
             WHERE membership_id=$1 AND browser_reminder IS NOT NULL AND status IN ('pending','claimed')
             ORDER BY due_at LIMIT 1`,
            [actor.membershipId],
          );
          if (pending.rows.length) nextReminder = iso(pending.rows[0].wake);
          const reminders = await tx.client.query(
            `SELECT f.id,f.conversation_id,f.browser_reminder,f.finished_at
             FROM ${relation(tx, 'tf_follow_ups')} f
             JOIN ${relation(tx, 'tf_conversations')} c ON c.id=f.conversation_id AND c.deleted_at IS NULL AND c.kind='private'
             WHERE f.membership_id=$1 AND f.status='fired' AND f.browser_reminder IS NOT NULL AND f.reminder_done_at IS NULL
             ORDER BY f.finished_at DESC LIMIT 200`,
            [actor.membershipId],
          );
          for (const row of reminders.rows)
            items.push({
              id: row.id,
              kind: 'reminder',
              chatId: row.conversation_id,
              summary: row.browser_reminder,
              createdAt: iso(row.finished_at),
            });
        }
        return inboxSchema.parse({ items, open: items.length, ...(nextReminder ? { nextReminder } : {}) });
      }),

    markDone: (workspaceId: string, userId: string, itemId: string) =>
      as(workspaceId, userId, async (tx, actor) => {
        const changed = await tx.client.query(
          `UPDATE ${relation(tx, 'tf_inbox_items')} SET done_at=clock_timestamp() WHERE id=$1 AND membership_id=$2 AND done_at IS NULL`,
          [z.uuid().parse(itemId), actor.membershipId],
        );
        if (!changed.rowCount && hasChatReminders(tx)) {
          const reminder = await tx.client.query(
            `UPDATE ${relation(tx, 'tf_follow_ups')} SET reminder_done_at=clock_timestamp()
             WHERE id=$1 AND membership_id=$2 AND status='fired' AND browser_reminder IS NOT NULL AND reminder_done_at IS NULL`,
            [itemId, actor.membershipId],
          );
          if (reminder.rowCount) return;
        }
        if (!changed.rowCount) throw new AccessDenied();
      }),

    slackPreferences: (workspaceId: string, userId: string) =>
      as(workspaceId, userId, (tx, actor) => readSlackPreferences(tx, actor.membershipId)),

    setSlackPreferences: (workspaceId: string, userId: string, value: unknown) =>
      as(workspaceId, userId, async (tx, actor) => {
        const { kinds } = inboxSlackInputSchema.parse(value);
        const taskKeys = await taskKeysReady(tx);
        const hasFailureNotifications = await relationInstalled(
          tx.client,
          relation(tx, 'tf_workflow_failure_notifications'),
        );
        const known = inboxKinds.filter(
          kind =>
            (kind !== 'reminder' || (kinds.reminder !== undefined && taskKeys)) &&
            (kind !== 'failed' || (kinds.failed !== undefined && hasFailureNotifications)),
        );
        await tx.client.query(
          `DELETE FROM ${relation(tx, 'tf_inbox_slack_muted')} WHERE membership_id=$1 AND kind=ANY($2::text[])`,
          [actor.membershipId, known],
        );
        const muted = known.filter(kind => kinds[kind] === false);
        if (muted.length)
          await tx.client.query(
            `INSERT INTO ${relation(tx, 'tf_inbox_slack_muted')}(membership_id,kind) SELECT $1,unnest($2::text[])`,
            [actor.membershipId, muted],
          );
        return readSlackPreferences(tx, actor.membershipId);
      }),

    pushPreferences: (workspaceId: string, userId: string) =>
      as(workspaceId, userId, (tx, actor) => readPushPreferences(tx, actor.membershipId)),

    setPushPreferences: (workspaceId: string, userId: string, value: unknown) =>
      as(workspaceId, userId, async (tx, actor) => {
        const { kinds } = inboxPushInputSchema.parse(value);
        if (!(await relationInstalled(tx.client, relation(tx, 'tf_inbox_push_muted'))))
          return readPushPreferences(tx, actor.membershipId);
        const known = inboxKinds.filter(
          kind =>
            (kind !== 'reminder' || kinds.reminder !== undefined) && (kind !== 'failed' || kinds.failed !== undefined),
        );
        await tx.client.query(
          `DELETE FROM ${relation(tx, 'tf_inbox_push_muted')} WHERE membership_id=$1 AND kind=ANY($2::text[])`,
          [actor.membershipId, known],
        );
        const muted = known.filter(kind => kinds[kind] === false);
        if (muted.length)
          await tx.client.query(
            `INSERT INTO ${relation(tx, 'tf_inbox_push_muted')}(membership_id,kind) SELECT $1,unnest($2::text[])`,
            [actor.membershipId, muted],
          );
        return readPushPreferences(tx, actor.membershipId);
      }),

    upsertPushSubscription: (workspaceId: string, userId: string, value: unknown) =>
      as(workspaceId, userId, async (tx, actor) => {
        const input = webPushSubscriptionInputSchema.parse(value);
        if (!(await relationInstalled(tx.client, relation(tx, 'tf_web_push_subscriptions'))))
          return readPushPreferences(tx, actor.membershipId);
        await tx.client.query(
          `INSERT INTO ${relation(tx, 'tf_web_push_subscriptions')}(id,membership_id,endpoint,p256dh,auth,user_agent)
           VALUES($1,$2,$3,$4,$5,$6)
           ON CONFLICT (membership_id, endpoint) DO UPDATE SET
             p256dh=EXCLUDED.p256dh,
             auth=EXCLUDED.auth,
             user_agent=EXCLUDED.user_agent,
             updated_at=clock_timestamp()`,
          [randomUUID(), actor.membershipId, input.endpoint, input.p256dh, input.auth, input.userAgent ?? null],
        );
        return readPushPreferences(tx, actor.membershipId);
      }),

    deletePushSubscription: (workspaceId: string, userId: string, value: unknown) =>
      as(workspaceId, userId, async (tx, actor) => {
        const input = webPushUnsubscribeInputSchema.parse(value);
        if (await relationInstalled(tx.client, relation(tx, 'tf_web_push_subscriptions'))) {
          await tx.client.query(
            `DELETE FROM ${relation(tx, 'tf_web_push_subscriptions')} WHERE membership_id=$1 AND endpoint=$2`,
            [actor.membershipId, input.endpoint],
          );
        }
        return readPushPreferences(tx, actor.membershipId);
      }),

    limits: (workspaceId: string, userId: string) =>
      as(workspaceId, userId, async (tx, actor) => {
        if ((await currentMember(tx, actor)).role !== 'admin') throw new AccessDenied();
        return readLimits(tx, actor);
      }),

    setLimits: (workspaceId: string, userId: string, value: unknown) =>
      as(workspaceId, userId, async (tx, actor) => {
        if ((await currentMember(tx, actor)).role !== 'admin') throw new AccessDenied();
        const input = assignmentLimitsInputSchema.parse(value);
        if (
          input.timeZone !== undefined &&
          !(await tx.client.query('SELECT 1 FROM pg_timezone_names WHERE name=$1', [input.timeZone])).rowCount
        )
          throw new AssignmentLimitsError('unknown-time-zone');
        await tx.client.query(
          `INSERT INTO ${relation(tx, 'tf_workspace_assignment_limits')}(singleton,concurrent,time_zone,daily_credits) VALUES(true,$1,COALESCE($2,'UTC'),$3)
          ON CONFLICT (singleton) DO UPDATE SET concurrent=EXCLUDED.concurrent,
            time_zone=COALESCE($2,${relation(tx, 'tf_workspace_assignment_limits')}.time_zone),
            daily_credits=CASE WHEN $4 THEN EXCLUDED.daily_credits ELSE ${relation(tx, 'tf_workspace_assignment_limits')}.daily_credits END`,
          [input.workspace, input.timeZone ?? null, input.dailyCredits ?? null, input.dailyCredits !== undefined],
        );
        for (const agent of input.agents)
          await tx.client.query(
            `INSERT INTO ${relation(tx, 'tf_agent_assignment_limits')}(agent_id,concurrent,daily_runs,daily_credits)
            SELECT id,$2,$3,$4 FROM ${relation(tx, 'tf_agents')} WHERE id=$1
            ON CONFLICT (agent_id) DO UPDATE SET concurrent=EXCLUDED.concurrent,daily_runs=EXCLUDED.daily_runs,
              daily_credits=CASE WHEN $5 THEN EXCLUDED.daily_credits ELSE ${relation(tx, 'tf_agent_assignment_limits')}.daily_credits END`,
            [
              agent.agentId,
              agent.concurrent,
              agent.dailyRuns,
              agent.dailyCredits ?? null,
              agent.dailyCredits !== undefined,
            ],
          );
        return readLimits(tx, actor);
      }),
  };
}

export async function readTaskDetail(
  tx: AgentTransaction,
  actor: HumanActor,
  tableId: string,
  rowId: string,
): Promise<TaskDetail> {
  const generation = await activeGeneration(tx, tableId);
  const record = await readRecord(tx, generation, rowId);
  if (!record) throw new AccessDenied();
  const number = await taskNumberOf(tx, tableId, rowId);
  if (number === null) throw new AccessDenied();
  const state = record.values[taskFields.runState];
  const watchers = await listTaskWatchers(tx, tableId, rowId);
  return taskDetailSchema.parse({
    key: formatTaskKey(number),
    number,
    tableId,
    rowId,
    record: { id: record.id, token: record.token, values: record.values },
    runState: runStateOf(state?.kind === 'single-select' ? state.optionId : undefined),
    canEdit: await canEditRow(tx, actor, tableId, rowId),
    watching: watchers.includes(actor.membershipId),
    watchers,
    sharing: await readTaskSharing(tx, tableId, rowId, actor.membershipId, {
      isAdmin: (await currentMember(tx, actor)).role === 'admin',
    }),
    thread: await readThread(tx, actor, tableId, rowId),
    reminders: await listReminders(tx, actor, tableId, rowId),
    attachments: (await listRowAttachments(tx, tableId, rowId)).description,
  });
}

export async function postComment(
  tx: AgentTransaction,
  actor: HumanActor,
  tableId: string,
  rowId: string,
  input: z.infer<typeof commentInputSchema>,
  { agentId, typed }: { agentId: string | null; typed: boolean },
  id: string = randomUUID(),
) {
  await requireRowWrite(tx, actor, tableId, rowId);
  const mentions = await rowReaders(tx, tableId, rowId, input.mentions);
  const marked = typed && recordsTypedWrites(tx);
  await tx.client.query(
    `INSERT INTO ${relation(tx, 'tf_row_thread_items')}(id,table_id,row_id,kind,author_membership_id,author_agent_id,body,mentions${marked ? ',typed' : ''}) VALUES($1,$2,$3,'comment',$4,$5,$6,$7${marked ? ',true' : ''})`,
    [id, tableId, rowId, agentId ? null : actor.membershipId, agentId, input.body, mentions],
  );
  if (!agentId) await autoWatchTask(tx, tableId, rowId, actor.membershipId, 'commented');
  await setRowAttachments(tx, actor.membershipId, { tableId, rowId, itemId: id }, input.attachmentIds);
  await notifyMentions(tx, actor, tableId, rowId, id, mentions);
  await deliverComment(
    tx,
    tableId,
    rowId,
    { membershipId: actor.membershipId, agentId, typed },
    input.body,
    input.attachmentIds,
  );
  await stopReminders(tx, tableId, rowId, 'commented', actor.membershipId);
  return id;
}

async function readLimits(tx: AgentTransaction, viewer: HumanActor): Promise<AssignmentLimits> {
  const workspace = (
    await tx.client.query(
      `SELECT concurrent,time_zone AS "timeZone",daily_credits AS "dailyCredits" FROM ${relation(tx, 'tf_workspace_assignment_limits')}`,
    )
  ).rows[0];
  const builtInColumn = await privateTasksInstalled(tx);
  const agents = (
    await tx.client.query(
      `SELECT a.id,a.display_name AS name,COALESCE(l.concurrent,3) AS concurrent,l.daily_runs AS "dailyRuns",
        l.daily_credits AS "dailyCredits"
      FROM ${relation(tx, 'tf_agents')} a LEFT JOIN ${relation(tx, 'tf_agent_assignment_limits')} l ON l.agent_id=a.id
      WHERE ${await runnableAgentPredicate(tx, 'a')} ORDER BY ${builtInColumn ? `(a.built_in IS NOT DISTINCT FROM 'bud') DESC,` : ''}lower(a.display_name),a.id`,
    )
  ).rows;
  return assignmentLimitsSchema.parse({
    workspace: workspace?.concurrent ?? 10,
    timeZone: workspace?.timeZone ?? 'UTC',
    dailyCredits: workspace?.dailyCredits ?? null,
    creditsPerUsd: Number(creditPricing().unitsPerPicoUsd),
    agents: (await withAssistantName(tx, viewer, agents)).map(({ id, ...agent }) => ({ agentId: id, ...agent })),
  });
}

async function readSlackPreferences(tx: AgentTransaction, membershipId: string): Promise<InboxSlack> {
  const muted = new Set(
    (
      await tx.client.query(`SELECT kind FROM ${relation(tx, 'tf_inbox_slack_muted')} WHERE membership_id=$1`, [
        membershipId,
      ])
    ).rows.map(row => String(row.kind)),
  );
  const connected = Boolean(
    (
      await tx.client.query(
        `SELECT 1 FROM ${relation(tx, 'tf_slack_identities')} i JOIN ${relation(tx, 'tf_slack_installations')} s
          ON s.id=i.installation_id AND s.generation=i.generation AND s.state='active'
        WHERE i.membership_id=$1 AND i.state<>'revoked'`,
        [membershipId],
      )
    ).rowCount,
  );
  return inboxSlackSchema.parse({
    connected,
    kinds: Object.fromEntries(inboxKinds.map(kind => [kind, !muted.has(kind)])),
  });
}

async function readPushPreferences(tx: AgentTransaction, membershipId: string): Promise<InboxPush> {
  const hasPush =
    (await relationInstalled(tx.client, relation(tx, 'tf_inbox_push_muted'))) &&
    (await relationInstalled(tx.client, relation(tx, 'tf_web_push_subscriptions')));
  if (!hasPush) {
    return inboxPushSchema.parse({
      subscribed: false,
      subscriptionCount: 0,
      endpoints: [],
      kinds: Object.fromEntries(inboxKinds.map(kind => [kind, true])),
    });
  }
  const muted = new Set(
    (
      await tx.client.query(`SELECT kind FROM ${relation(tx, 'tf_inbox_push_muted')} WHERE membership_id=$1`, [
        membershipId,
      ])
    ).rows.map(row => String(row.kind)),
  );
  const endpoints = (
    await tx.client.query(
      `SELECT endpoint FROM ${relation(tx, 'tf_web_push_subscriptions')} WHERE membership_id=$1 ORDER BY updated_at DESC`,
      [membershipId],
    )
  ).rows.map(row => String(row.endpoint));
  const recentDeliveries = hasPushDeliveries(tx)
    ? (
        await tx.client.query(
          `SELECT kind, max(updated_at) AS "updatedAt",
                    (count(*) FILTER (WHERE status = 'accepted'))::int AS accepted,
                    (count(*) FILTER (WHERE status = 'sending'))::int AS sending,
                    (count(*) FILTER (WHERE status = 'retry'))::int AS retry,
                    (count(*) FILTER (WHERE status = 'failed'))::int AS failed,
                    (count(*) FILTER (WHERE status = 'skipped'))::int AS skipped
               FROM ${relation(tx, 'tf_push_deliveries')}
              WHERE membership_id = $1 AND kind = ANY($2::text[])
              GROUP BY event_key, kind
              ORDER BY max(updated_at) DESC, event_key, kind
              LIMIT 5`,
          [membershipId, inboxKinds],
        )
      ).rows.map(row => ({ ...row, updatedAt: iso(row.updatedAt) }))
    : undefined;
  return inboxPushSchema.parse({
    subscribed: endpoints.length > 0,
    recentDeliveries,
    subscriptionCount: endpoints.length,
    endpoints,
    kinds: Object.fromEntries(inboxKinds.map(kind => [kind, !muted.has(kind)])),
  });
}

export class AssignmentLimitsError extends Error {
  readonly code: 'unknown-time-zone';
  constructor(code: 'unknown-time-zone') {
    super(code);
    this.code = code;
    this.name = 'AssignmentLimitsError';
  }
}
