import { z } from 'zod';
import { runStateOf, taskFields, type RunState } from '@tulipfarm/tables/tasks-table';
import { apiOrigin } from '@/lib/auth';
import { jsonResponse, readJson, responseError } from '@/lib/http';
import { TableRequestError } from '@/features/tables/request-state';
import type { TableApi, TableDataRow, TableDefinition } from '@/features/tables/api';
import type { Actor } from '@/features/tables/actors';

const runStateSchema = z.enum(['queued', 'working', 'waiting', 'done', 'failed']);

export const taskVisibilitySchema = z.enum(['restricted', 'workspace']);
export type TaskVisibility = z.infer<typeof taskVisibilitySchema>;

export const taskRoleSchema = z.enum(['read', 'write']);
export type TaskRole = z.infer<typeof taskRoleSchema>;

export const taskGrantSchema = z.object({
  principalType: z.enum(['member', 'team']),
  principalId: z.uuid(),
  role: taskRoleSchema,
});
export type TaskGrant = z.infer<typeof taskGrantSchema>;

export const taskAccessSummarySchema = z.object({
  visibility: taskVisibilitySchema,
  scope: z.enum(['only-me', 'shared', 'workspace']),
  workspaceRole: taskRoleSchema,
  ownerMembershipId: z.uuid().nullable(),
  canEdit: z.boolean(),
  isOwner: z.boolean(),
  grantCount: z.number().int().nonnegative(),
});
export type TaskAccessSummary = z.infer<typeof taskAccessSummarySchema>;

export const taskSharingSchema = z.object({
  visibility: taskVisibilitySchema,
  workspaceRole: taskRoleSchema,
  ownerMembershipId: z.uuid().nullable(),
  isOwner: z.boolean(),
  grants: z.array(taskGrantSchema),
});
export type TaskSharing = z.infer<typeof taskSharingSchema>;

export const taskWatchSchema = z.object({
  watching: z.boolean(),
  watchers: z.array(z.uuid()),
});
export type TaskWatch = z.infer<typeof taskWatchSchema>;

export const taskActivitySchema = z.object({
  tableId: z.uuid().nullable(),
  tasks: z.array(
    z.object({
      rowId: z.uuid(),
      agentId: z.uuid(),
      sponsorMembershipId: z.uuid(),
      runState: runStateSchema,
      reason: z.string().nullable(),
      wakeAt: z.string().nullable(),
      updatedAt: z.string(),
      run: z
        .object({
          taskId: z.uuid(),
          startedAt: z.string(),
          endedAt: z.string().nullable(),
          outcome: z.string().nullable(),
          steps: z.number(),
        })
        .nullable(),
      note: z.object({ body: z.string(), createdAt: z.string() }).nullable(),
    }),
  ),
  comments: z.array(z.object({ rowId: z.uuid(), count: z.number() })),
  access: z.record(z.uuid(), taskAccessSummarySchema).default({}),
  watchers: z.record(z.uuid(), z.array(z.uuid())).default({}),
  needsMe: z.record(z.uuid(), z.boolean()).default({}),
  me: z.uuid(),
});
export const taskKeysSchema = z.object({
  tableId: z.uuid().nullable(),
  keys: z.array(z.object({ rowId: z.uuid(), key: z.string(), number: z.number().int().nonnegative() })),
});

export type TaskActivity = z.infer<typeof taskActivitySchema>;
export type AssignmentActivity = TaskActivity['tasks'][number];

export async function readTaskActivity(workspaceId: string, signal: AbortSignal) {
  const response = await jsonResponse(`${apiOrigin}/v1/workspaces/${encodeURIComponent(workspaceId)}/tasks/activity`, {
    method: 'GET',
    signal,
    cache: 'no-store',
  });
  const value = await readJson(response, true);
  if (!response.ok)
    throw new TableRequestError(
      response.status,
      responseError(value, 'tasks-unavailable'),
      'Task progress could not be loaded. Try again.',
    );
  return taskActivitySchema.parse(value);
}

export const taskPageLimit = 300;

export async function readTaskRows(api: TableApi, table: TableDefinition, signal: AbortSignal) {
  const records: TableDataRow[] = [];
  let after: string | undefined;
  do {
    const page = await api.recordPage(table, {}, after, signal);
    records.push(...page.records);
    after = page.nextCursor ?? undefined;
  } while (after && records.length < taskPageLimit);
  return { records, more: Boolean(after) };
}

export type Lane = 'todo' | 'queued' | 'working' | 'needs-you' | 'done';
export const lanes: readonly { id: Lane; title: string; empty: string }[] = [
  { id: 'todo', title: 'To do', empty: 'Nothing waiting to start.' },
  { id: 'queued', title: 'Queued', empty: 'No agent work waiting for a turn.' },
  { id: 'working', title: 'Working', empty: 'No agent is working right now.' },
  { id: 'needs-you', title: 'Needs input', empty: 'Nothing needs a person.' },
  { id: 'done', title: 'Done', empty: 'Finished tasks show here.' },
];

const defaultAccess: TaskAccessSummary = {
  visibility: 'workspace',
  scope: 'workspace',
  workspaceRole: 'write',
  ownerMembershipId: null,
  canEdit: true,
  isOwner: false,
  grantCount: 0,
};

export type TaskCard = {
  id: string;
  record: TableDataRow;
  title: string;
  description: string;
  assignee: Actor | null;
  reporter: Actor | null;
  state: RunState | null;
  lane: Lane;
  activity: AssignmentActivity | null;
  comments: number;
  access: TaskAccessSummary;
  watchers: readonly string[];
  needsMe: boolean;
};

const text = (record: TableDataRow, fieldId: string) => {
  const value = record.values[fieldId];
  return value?.kind === 'text' ? value.value : '';
};
const actor = (record: TableDataRow, fieldId: string): Actor | null => {
  const value = record.values[fieldId];
  return value?.kind === 'actor' ? value.actor : null;
};

const laneOf = (state: RunState | null): Lane =>
  state === 'queued'
    ? 'queued'
    : state === 'working'
      ? 'working'
      : state === 'waiting' || state === 'failed'
        ? 'needs-you'
        : state === 'done'
          ? 'done'
          : 'todo';

export function taskCards(records: readonly TableDataRow[], activity: TaskActivity | undefined): TaskCard[] {
  const assignments = new Map(activity?.tasks.map(task => [task.rowId, task]));
  const comments = new Map(activity?.comments.map(item => [item.rowId, item.count]));
  return records.map(record => {
    const assignee = actor(record, taskFields.assignee);
    const assignment = assignments.get(record.id);
    const live = assignment && assignee?.type === 'agent' && assignee.id === assignment.agentId ? assignment : null;
    const value = record.values[taskFields.runState];
    const state = live?.runState ?? (value?.kind === 'single-select' ? runStateOf(value.optionId) : null);
    const lane = laneOf(state);
    const access = activity?.access?.[record.id] ?? defaultAccess;
    const watchers = activity?.watchers?.[record.id] ?? [];
    const needsMe = lane === 'needs-you' && Boolean(activity?.needsMe?.[record.id]);
    return {
      id: record.id,
      record,
      title: text(record, taskFields.title) || 'Untitled task',
      description: text(record, taskFields.description),
      assignee,
      reporter: actor(record, taskFields.reporter),
      state,
      lane,
      activity: live,
      comments: comments.get(record.id) ?? 0,
      access,
      watchers,
      needsMe,
    };
  });
}
