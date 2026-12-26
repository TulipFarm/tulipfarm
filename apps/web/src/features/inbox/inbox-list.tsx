import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link } from '@tanstack/react-router';
import { Badge } from '@tulipfarm/sprout/badge';
import { ClockIcon, MoreIcon } from '@tulipfarm/icons';
import { Button } from '@tulipfarm/sprout/button';
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
} from '@tulipfarm/sprout/dropdown-menu';
import { useAssistantName } from '@/features/chat/bud-context';
import { RefreshingIndicator } from '@/components/read-feedback';
import { TableRequestError } from '@/features/tables/request-state';
import { tableApi } from '@/features/tables/api';
import { useRowTitles } from '@/features/tables/hooks';
import { codeSessionApi, type OpenCodeSessionRequestItem } from '@/features/code-sessions/api';
import { useFlag } from '@/lib/feature-flags';
import { CodeSessionRequestCard } from '@/features/code-sessions/CodeSessionRequestCard';
import { isPreparedReply, isWorkflowInboxItem, markDone, snoozeItem, useInbox, type Inbox } from './inbox';
import { PreparedReplyRow } from './prepared-reply';
import type { CoachCard } from '@tulipfarm/recommendations/coach-contracts';

const kindLabels: Record<Inbox['items'][number]['kind'], string> = {
  assigned: 'Assigned to you',
  waiting: 'Waiting for you',
  finished: 'Agent finished',
  failed: 'Agent failed',
  mention: 'Mentioned you',
  reminder: 'Reminder',
  action_required: 'Action required',
  prepared_reply: 'Reply ready',
};

function RowTitles({
  workspaceId,
  tableId,
  rowIds,
  report,
}: {
  workspaceId: string;
  tableId: string;
  rowIds: string[];
  report: (titles: Record<string, string>) => void;
}) {
  const api = useMemo(() => tableApi(workspaceId), [workspaceId]);
  const read = useRowTitles(api, tableId, rowIds);
  const titles = read.state.kind === 'ready' ? read.state.data : null;
  useEffect(() => {
    if (titles) report(titles);
  }, [titles, report]);
  return null;
}

export function useCodeSessionRequests(workspaceId: string, enabled = true) {
  const codeSessionsEnabled = useFlag('code-sessions');
  const active = enabled && codeSessionsEnabled;
  const codeApi = useMemo(() => codeSessionApi(workspaceId), [workspaceId]);
  const [codeRequests, setCodeRequests] = useState<OpenCodeSessionRequestItem[]>([]);
  const refresh = useCallback(
    async (signal?: AbortSignal) => {
      try {
        const result = await codeApi.openRequests(signal);
        setCodeRequests(result.items);
      } catch {}
    },
    [codeApi],
  );
  useEffect(() => {
    if (!active) return;
    const controller = new AbortController();
    void refresh(controller.signal);
    const timer = window.setInterval(() => {
      if (document.visibilityState === 'visible') void refresh(controller.signal);
    }, 4000);
    const onFocus = () => void refresh(controller.signal);
    window.addEventListener('focus', onFocus);
    return () => {
      window.clearInterval(timer);
      window.removeEventListener('focus', onFocus);
      controller.abort();
    };
  }, [active, refresh]);
  return { codeApi, codeRequests, refresh };
}

export function useAttention(workspaceId: string, cards: CoachCard[], pollCodeRequests = true) {
  const [expanded, setExpanded] = useState({ decisions: false, blocked: false, activity: false });
  const read = useInbox(workspaceId);
  const code = useCodeSessionRequests(workspaceId, pollCodeRequests);
  const items = read.state.kind === 'ready' ? read.state.data.items : [];
  const decisions = items.filter(
    item =>
      item.kind === 'waiting' || item.kind === 'assigned' || item.kind === 'reminder' || item.kind === 'prepared_reply',
  );
  const blocked = items.filter(item => item.kind === 'failed' || item.kind === 'action_required');
  const activity = items.filter(item => item.kind === 'finished' || item.kind === 'mention');
  const failures = new Set(blocked.filter(isWorkflowInboxItem).map(item => `ops-workflow-failed-${item.workflowId}`));
  const attentionCards = cards.filter(card => !failures.has(card.id));
  const decisionCount = decisions.length + code.codeRequests.length;
  const blockedCount = blocked.length + attentionCards.length;
  const count = decisionCount + blockedCount;
  const visible = count > 0 || activity.length > 0 || read.state.kind !== 'ready';
  return {
    read,
    code,
    decisions,
    blocked,
    activity,
    decisionCount,
    blockedCount,
    expanded,
    setExpanded,
    attentionCards: expanded.blocked ? attentionCards : attentionCards.slice(0, Math.max(0, 1 - blocked.length)),
    count,
    visible,
  };
}

export function AttentionList({
  queue,
  workspaceId,
  workspaceSlug,
  onNavigate,
  activityOnly = false,
  children,
}: {
  queue: ReturnType<typeof useAttention>;
  workspaceId: string;
  workspaceSlug: string;
  onNavigate?: () => void;
  activityOnly?: boolean;
  children?: React.ReactNode;
}) {
  const { read, code, decisions, blocked, activity, decisionCount, blockedCount } = queue;
  const compact = !!onNavigate;
  const groups = [
    { key: 'decisions', title: 'Needs a decision', items: decisions, count: decisionCount, limit: 2 },
    { key: 'blocked', title: 'Blocked', items: blocked, count: blockedCount, limit: 1 },
    { key: 'activity', title: 'Activity', items: activity, count: activity.length, limit: 0 },
  ] as const;
  if (activityOnly && !activity.length) return null;
  return (
    <div className={compact ? 'flex min-w-0 flex-col gap-2' : 'flex min-w-0 flex-col gap-5'}>
      {!activityOnly && (
        <>
          {(read.state.kind === 'error' || read.state.kind === 'unavailable') && (
            <Button variant="outline" onClick={() => void read.refresh()}>
              Retry loading Inbox
            </Button>
          )}
          {read.state.kind === 'loading' && <p role="status">Loading Inbox…</p>}
          {read.state.kind === 'ready' && read.state.refreshing && <RefreshingIndicator label="Refreshing inbox…" />}
        </>
      )}
      {groups.map(
        ({ key, title, items, count, limit }) =>
          (key === 'activity') === activityOnly &&
          count > 0 && (
            <section key={title} aria-label={title} className="flex min-w-0 flex-col gap-2">
              <div className="flex items-center justify-between">
                <h2 className="flex items-center gap-2 text-sm font-semibold">
                  {title}
                  <span className="font-normal tabular-nums text-muted-foreground">{count}</span>
                </h2>
                {count > limit && (
                  <Button
                    size="sm"
                    variant="ghost"
                    aria-expanded={queue.expanded[key]}
                    onClick={() => queue.setExpanded(current => ({ ...current, [key]: !current[key] }))}
                  >
                    {queue.expanded[key] ? 'Show less' : activityOnly ? 'Show activity' : `Show ${count - limit} more`}
                  </Button>
                )}
              </div>
              {(!activityOnly || queue.expanded.activity) && (items.length > 0 || key === 'decisions') && (
                <InboxItemsList
                  workspaceId={workspaceId}
                  workspaceSlug={workspaceSlug}
                  compact={compact}
                  maxItems={queue.expanded[key] ? undefined : limit}
                  onNavigate={onNavigate}
                  allItems={items}
                  code={key === 'decisions' ? code : undefined}
                  read={read}
                />
              )}
              {key === 'blocked' && children}
            </section>
          ),
      )}
    </div>
  );
}

function InboxItemsList({
  workspaceId,
  workspaceSlug,
  compact = false,
  maxItems,
  allItems,
  code,
  read,
  onNavigate,
}: {
  workspaceId: string;
  workspaceSlug: string;
  compact?: boolean;
  maxItems: number | undefined;
  allItems: Inbox['items'];
  code: ReturnType<typeof useCodeSessionRequests> | undefined;
  read: ReturnType<typeof useInbox>;
  onNavigate: (() => void) | undefined;
}) {
  const assistantName = useAssistantName();
  const codeRequests = code?.codeRequests.slice(0, maxItems) ?? [];
  const [moreId, setMoreId] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [titles, setTitles] = useState<Record<string, string>>({});
  const report = useCallback((found: Record<string, string>) => setTitles(current => ({ ...current, ...found })), []);
  const tables = useMemo(() => {
    const byTable = new Map<string, string[]>();
    for (const item of allItems)
      if ('tableId' in item)
        byTable.set(item.tableId, [...new Set([...(byTable.get(item.tableId) ?? []), item.rowId])]);
    return [...byTable].map(([tableId, rowIds]) => ({ tableId, rowIds: rowIds.sort() }));
  }, [allItems]);

  const visibleItems = maxItems ? allItems.slice(0, maxItems - codeRequests.length) : allItems;

  const snooze = (itemId: string) => (
    <DropdownMenu>
      <DropdownMenuTrigger render={<Button size="sm" variant="ghost" disabled={busy === itemId} />}>
        <ClockIcon size="sm" aria-hidden="true" /> Snooze
      </DropdownMenuTrigger>
      <DropdownMenuContent size="menu" align="end">
        {(['5 minutes', '1 hour', 'Tomorrow'] as const).map(label => (
          <DropdownMenuItem
            key={label}
            onClick={() => {
              setBusy(itemId);
              setError(null);
              void snoozeItem(workspaceId, itemId, label)
                .then(() => read.refresh())
                .catch(() => setError('Could not snooze this item. Try again.'))
                .finally(() => setBusy(null));
            }}
          >
            <ClockIcon size="sm" aria-hidden="true" />
            {label}
          </DropdownMenuItem>
        ))}
      </DropdownMenuContent>
    </DropdownMenu>
  );

  return (
    <div className="flex flex-col gap-3">
      {tables.map(table => (
        <RowTitles
          key={table.tableId}
          workspaceId={workspaceId}
          tableId={table.tableId}
          rowIds={table.rowIds}
          report={report}
        />
      ))}
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      {code && codeRequests.length > 0 && (
        <ul className="divide-y rounded-xl border border-border bg-card">
          {codeRequests.map(item => (
            <CodeSessionRequestCard
              key={item.request.id}
              item={item}
              busy={busy === item.request.id}
              onAnswer={async answer => {
                setBusy(item.request.id);
                setError(null);
                try {
                  await code.codeApi.answerRequest(
                    item.session.id,
                    item.request.id,
                    answer,
                    item.request.decisionDigest ?? undefined,
                  );
                  await code.refresh();
                } catch (failure: unknown) {
                  setError(failure instanceof Error ? failure.message : 'Could not submit response.');
                } finally {
                  setBusy(null);
                }
              }}
            />
          ))}
        </ul>
      )}
      {visibleItems.length > 0 && (
        <ul className="divide-y divide-border">
          {visibleItems.map(item =>
            isPreparedReply(item) ? (
              <PreparedReplyRow
                key={item.id}
                workspaceId={workspaceId}
                workspaceSlug={workspaceSlug}
                item={item}
                snooze={snooze(item.id)}
                refresh={read.refresh}
                onNavigate={onNavigate}
              />
            ) : isWorkflowInboxItem(item) ? (
              <li
                key={item.id}
                className={
                  item.kind === 'action_required' && compact
                    ? 'flex flex-col gap-2 py-2'
                    : 'flex flex-wrap items-center gap-2 py-2 sm:gap-3'
                }
              >
                <div
                  className={
                    compact && item.kind === 'action_required' ? 'min-w-0 space-y-1' : 'min-w-0 grow basis-28 space-y-1'
                  }
                >
                  {(!maxItems || item.autoPaused || (item.failureCount ?? 0) > 1) && (
                    <div className="flex flex-wrap items-center gap-1.5 text-xs">
                      <Badge size="chip" variant={item.kind === 'action_required' ? 'destructive' : 'warning'}>
                        {item.kind === 'waiting'
                          ? 'Approval needed'
                          : item.autoPaused
                            ? 'Workflow paused'
                            : kindLabels[item.kind]}
                      </Badge>
                      {item.failureCount && item.failureCount > 1 && (
                        <Badge size="chip" variant="secondary">
                          Failed ×{item.failureCount}
                        </Badge>
                      )}
                      <span className="text-muted-foreground">Workflow</span>
                      <span className="text-muted-foreground">
                        {new Date(item.createdAt).toLocaleString(undefined, {
                          dateStyle: 'medium',
                          timeStyle: 'short',
                        })}
                      </span>
                    </div>
                  )}
                  <p className="truncate text-sm font-medium text-foreground">{item.workflowName}</p>
                  {item.summary && (
                    <p
                      className={
                        compact && maxItems
                          ? 'truncate text-xs text-muted-foreground'
                          : 'line-clamp-2 text-xs text-muted-foreground'
                      }
                    >
                      {item.summary}
                    </p>
                  )}
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {snooze(item.id)}
                  {item.kind === 'action_required' && (
                    <Button
                      size="sm"
                      variant="outline"
                      nativeButton={false}
                      render={
                        <Link
                          to="/$workspaceSlug"
                          params={{ workspaceSlug }}
                          search={{
                            intent: 'fix-workflow',
                            workflowId: item.workflowId,
                            runId: item.runId,
                            ...(item.error ? { error: item.error } : {}),
                            ...(item.stepId ? { stepId: item.stepId } : {}),
                          }}
                        />
                      }
                      onClick={onNavigate}
                    >
                      Fix with {assistantName}
                    </Button>
                  )}
                  {(item.kind === 'action_required' || item.taskId) && (
                    <Button
                      size="icon-sm"
                      variant="ghost"
                      aria-label={`More actions for ${item.workflowName}`}
                      aria-expanded={moreId === item.id}
                      onClick={() => setMoreId(current => (current === item.id ? null : item.id))}
                    >
                      <MoreIcon size="sm" aria-hidden="true" />
                    </Button>
                  )}
                  {(item.kind === 'waiting' || moreId === item.id) && (
                    <Button
                      size="sm"
                      variant="outline"
                      nativeButton={false}
                      render={
                        <Link
                          to="/$workspaceSlug/workflows/$workflowId"
                          params={{ workspaceSlug, workflowId: item.workflowId }}
                          search={{ view: 'runs', run: item.runId }}
                        />
                      }
                      onClick={onNavigate}
                    >
                      {item.kind === 'waiting' ? 'Review run' : 'Open run'}
                    </Button>
                  )}
                  {item.taskId && moreId === item.id && (
                    <Button
                      size="sm"
                      variant="outline"
                      nativeButton={false}
                      render={
                        <Link
                          to="/$workspaceSlug/agent-tasks/$taskId"
                          params={{ workspaceSlug, taskId: item.taskId }}
                        />
                      }
                      onClick={onNavigate}
                    >
                      Review task
                    </Button>
                  )}
                  {item.kind === 'action_required' && moreId === item.id && (
                    <Button
                      size="sm"
                      variant="ghost"
                      disabled={busy === item.id}
                      onClick={() => {
                        setBusy(item.id);
                        setError(null);
                        void markDone(workspaceId, item.id)
                          .then(() => read.refresh())
                          .catch((failure: unknown) =>
                            setError(
                              failure instanceof TableRequestError
                                ? failure.message
                                : 'The item could not be marked done.',
                            ),
                          )
                          .finally(() => setBusy(null));
                      }}
                    >
                      Mark done
                    </Button>
                  )}
                </div>
              </li>
            ) : (
              <li
                key={item.id}
                className={
                  compact
                    ? 'flex flex-col gap-2 px-3 py-2'
                    : 'flex flex-col gap-2 px-3 py-2 sm:flex-row sm:items-center sm:justify-between sm:gap-3'
                }
              >
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="flex flex-wrap items-center gap-1.5 text-xs">
                    <Badge
                      size="chip"
                      variant={
                        item.kind === 'failed' ? 'destructive' : item.kind === 'waiting' ? 'warning' : 'secondary'
                      }
                    >
                      {kindLabels[item.kind]}
                    </Badge>
                    <span className="text-muted-foreground">
                      {'chatId' in item ? 'Chat' : (item.taskKey ?? item.tableName)}
                    </span>
                    <span className="text-muted-foreground">
                      {new Date(item.createdAt).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}
                    </span>
                  </div>
                  {'rowId' in item && titles[item.rowId] && (
                    <p className="truncate text-sm font-medium text-foreground">{titles[item.rowId]}</p>
                  )}
                  {item.summary && <p className="line-clamp-2 text-xs text-muted-foreground">{item.summary}</p>}
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {snooze(item.id)}
                  {item.kind === 'failed' && item.taskId && (
                    <Button
                      size="sm"
                      variant="default"
                      nativeButton={false}
                      render={
                        <Link
                          to="/$workspaceSlug"
                          params={{ workspaceSlug }}
                          search={{ intent: 'fix-task', taskId: item.taskId }}
                        />
                      }
                      onClick={onNavigate}
                    >
                      Fix with {assistantName}
                    </Button>
                  )}
                  <Button
                    size="sm"
                    variant="outline"
                    nativeButton={false}
                    render={
                      'chatId' in item ? (
                        <Link to="/$workspaceSlug/chat/$chatId" params={{ workspaceSlug, chatId: item.chatId }} />
                      ) : item.taskKey ? (
                        <Link to="/$workspaceSlug/tasks/$key" params={{ workspaceSlug, key: item.taskKey }} />
                      ) : (
                        <Link
                          to="/$workspaceSlug/tables/$tableId"
                          params={{ workspaceSlug, tableId: item.tableId }}
                          search={{ row: item.rowId }}
                        />
                      )
                    }
                    onClick={onNavigate}
                  >
                    {'chatId' in item ? 'Open chat' : item.taskKey ? 'Open task' : 'Open record'}
                  </Button>
                  {'taskId' in item && item.taskId && (
                    <Button
                      size="sm"
                      variant="outline"
                      nativeButton={false}
                      render={
                        <Link
                          to="/$workspaceSlug/agent-tasks/$taskId"
                          params={{ workspaceSlug, taskId: item.taskId }}
                        />
                      }
                      onClick={onNavigate}
                    >
                      Open run
                    </Button>
                  )}
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={busy === item.id}
                    onClick={() => {
                      setBusy(item.id);
                      setError(null);
                      void markDone(workspaceId, item.id)
                        .then(() => read.refresh())
                        .catch((failure: unknown) =>
                          setError(
                            failure instanceof TableRequestError
                              ? failure.message
                              : 'The item could not be marked done.',
                          ),
                        )
                        .finally(() => setBusy(null));
                    }}
                  >
                    Mark done
                  </Button>
                </div>
              </li>
            ),
          )}
        </ul>
      )}
    </div>
  );
}
