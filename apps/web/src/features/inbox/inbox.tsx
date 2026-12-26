import { useEffect } from 'react';
import { z } from 'zod';
import { Badge } from '@tulipfarm/sprout/badge';
import { preparedReplyItemSchema, type PreparedReplyItem } from '@tulipfarm/google-workspace/replies-contracts';
import { apiOrigin } from '@/lib/auth';
import { jsonResponse, readJson, responseError } from '@/lib/http';
import { useFeatureRead } from '@/lib/query';
import { TableRequestError } from '@/features/tables/request-state';

const rowInboxItemSchema = z.object({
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

const workflowInboxItemSchema = z.object({
  id: z.uuid(),
  kind: z.enum(['waiting', 'action_required']),
  workflowId: z.uuid(),
  workflowName: z.string(),
  runId: z.uuid(),
  stepId: z.string().optional(),
  taskId: z.uuid().optional(),
  error: z.string().optional(),
  summary: z.string().nullable(),
  failureCount: z.number().int().positive().optional(),
  autoPaused: z.boolean().optional(),
  createdAt: z.string(),
});

const chatReminderSchema = z.object({
  id: z.uuid(),
  kind: z.literal('reminder'),
  chatId: z.uuid(),
  summary: z.string(),
  createdAt: z.string(),
});
export const inboxSchema = z.object({
  items: z.array(z.union([preparedReplyItemSchema, rowInboxItemSchema, chatReminderSchema, workflowInboxItemSchema])),
  open: z.number(),
  nextWake: z.string().nullish(),
});
export type Inbox = z.infer<typeof inboxSchema>;
export type InboxItem = Inbox['items'][number];
export type WorkflowInboxItem = z.infer<typeof workflowInboxItemSchema>;
export const isWorkflowInboxItem = (item: InboxItem): item is WorkflowInboxItem => 'workflowId' in item;
export const isPreparedReply = (item: InboxItem): item is PreparedReplyItem => item.kind === 'prepared_reply';

const inboxUrl = (workspaceId: string) => `${apiOrigin}/v1/workspaces/${encodeURIComponent(workspaceId)}/inbox`;

async function readInbox(workspaceId: string, signal: AbortSignal) {
  const response = await jsonResponse(`${inboxUrl(workspaceId)}?replies=1`, {
    method: 'GET',
    signal,
    cache: 'no-store',
  });
  const value = await readJson(response, true);
  if (!response.ok)
    throw new TableRequestError(
      response.status,
      responseError(value, 'inbox-unavailable'),
      'Your Inbox could not be loaded. Try again.',
    );
  return inboxSchema.parse(value);
}

export async function markDone(workspaceId: string, itemId: string) {
  const response = await jsonResponse(`${inboxUrl(workspaceId)}/${encodeURIComponent(itemId)}/done`, {
    method: 'POST',
    signal: AbortSignal.timeout(30_000),
    cache: 'no-store',
  });
  if (!response.ok)
    throw new TableRequestError(
      response.status,
      responseError(await readJson(response, true), 'inbox-unavailable'),
      'The item could not be marked done. Try again.',
    );
}

export async function snoozeItem(workspaceId: string, itemId: string, delay: '5 minutes' | '1 hour' | 'Tomorrow') {
  const until = new Date();
  if (delay === 'Tomorrow') {
    until.setDate(until.getDate() + 1);
    until.setHours(9, 0, 0, 0);
  } else until.setTime(until.getTime() + (delay === '5 minutes' ? 5 : 60) * 60000);
  const response = await jsonResponse(`${inboxUrl(workspaceId)}/${encodeURIComponent(itemId)}/snooze`, {
    method: 'POST',
    body: { until: until.toISOString() },
    signal: AbortSignal.timeout(30000),
    cache: 'no-store',
  });
  if (!response.ok) throw new Error('inbox-snooze-failed');
}

export function useInbox(workspaceId: string) {
  const read = useFeatureRead({
    key: ['inbox', workspaceId] as const,
    load: signal => readInbox(workspaceId, signal),
    staleTime: 15_000,
    pollWhile: () => true,
    interval: 15_000,
  });
  const nextWake = read.state.kind === 'ready' ? read.state.data.nextWake : null;
  const { refresh } = read;
  useEffect(() => {
    if (!nextWake) return;
    const timer = window.setTimeout(() => void refresh(), Math.max(1000, Date.parse(nextWake) - Date.now() + 250));
    return () => window.clearTimeout(timer);
  }, [nextWake, refresh]);
  return read;
}

export function InboxCount({ workspaceId }: { workspaceId: string }) {
  const read = useInbox(workspaceId);
  const open = read.state.kind === 'ready' ? read.state.data.open : 0;
  if (!open) return null;
  return (
    <Badge variant="secondary" aria-label={`${open} open`}>
      {open > 99 ? '99+' : open}
    </Badge>
  );
}
