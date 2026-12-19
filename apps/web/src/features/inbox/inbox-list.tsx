import { useCallback, useEffect, useMemo, useState } from 'react';
import { Link } from '@tanstack/react-router';
import { Badge } from '@tulipfarm/sprout/badge';
import { Button } from '@tulipfarm/sprout/button';
import { ClockIcon } from '@tulipfarm/icons';
import {
  DropdownMenu,
  DropdownMenuTrigger,
  DropdownMenuContent,
  DropdownMenuItem,
} from '@tulipfarm/sprout/dropdown-menu';
import { StatePanel } from '@tulipfarm/sprout/state-panel';
import { RefreshingIndicator } from '@/components/read-feedback';
import { TableRequestError } from '@/features/tables/request-state';
import { tableApi } from '@/features/tables/api';
import { useRowTitles } from '@/features/tables/hooks';
import { codeSessionApi, type OpenCodeSessionRequestItem } from '@/features/code-sessions/api';
import { useFlag } from '@/lib/feature-flags';
import { CodeSessionRequestCard } from '@/features/code-sessions/CodeSessionRequestCard';
import { isWorkflowInboxItem, markDone, snoozeItem, useInbox, type Inbox } from './inbox';
import { InboxPushPrompt } from './inbox-push-prompt';

const kindLabels: Record<Inbox['items'][number]['kind'], string> = {
  assigned: 'Assigned to you',
  waiting: 'Waiting for you',
  finished: 'Agent finished',
  failed: 'Agent failed',
  mention: 'Mentioned you',
  reminder: 'Reminder',
  action_required: 'Action required',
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

export function InboxItemsList({
  workspaceId,
  workspaceSlug,
  compact = false,
  maxItems,
  showEmpty = true,
  onNavigate,
}: {
  workspaceId: string;
  workspaceSlug: string;
  compact?: boolean;
  maxItems?: number;
  showEmpty?: boolean;
  onNavigate?: () => void;
}) {
  const read = useInbox(workspaceId);
  const { codeApi, codeRequests, refresh: refreshCodeRequests } = useCodeSessionRequests(workspaceId);
  const [busy, setBusy] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [titles, setTitles] = useState<Record<string, string>>({});
  const report = useCallback((found: Record<string, string>) => setTitles(current => ({ ...current, ...found })), []);
  const tables = useMemo(() => {
    const byTable = new Map<string, string[]>();
    if (read.state.kind === 'ready')
      for (const item of read.state.data.items)
        if ('tableId' in item)
          byTable.set(item.tableId, [...new Set([...(byTable.get(item.tableId) ?? []), item.rowId])]);
    return [...byTable].map(([tableId, rowIds]) => ({ tableId, rowIds: rowIds.sort() }));
  }, [read.state]);

  if (read.state.kind === 'error')
    return (
      <StatePanel
        kind="error"
        title="Your Inbox could not be loaded"
        description="Check your connection and try again."
      >
        <Button size={compact ? 'sm' : 'md'} onClick={() => void read.refresh()}>
          Try again
        </Button>
      </StatePanel>
    );
  if (read.state.kind !== 'ready') return <p className="py-4 text-sm text-muted-foreground">Loading Inbox…</p>;

  const allItems = read.state.data.items;
  const visibleItems = maxItems ? allItems.slice(0, maxItems) : allItems;
  const hiddenCount = Math.max(0, allItems.length - visibleItems.length);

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
  if (allItems.length === 0 && codeRequests.length === 0) {
    if (!showEmpty) return null;
    return (
      <>
        <InboxPushPrompt workspaceId={workspaceId} />
        <StatePanel
          kind="empty"
          title="Nothing needs you"
          description="Workflow approvals, failed runs, tasks assigned to you, agent questions, and mentions show up here."
        />
      </>
    );
  }

  return (
    <div className="flex flex-col gap-3">
      {read.state.refreshing && <RefreshingIndicator label="Refreshing inbox…" />}
      {showEmpty && <InboxPushPrompt workspaceId={workspaceId} />}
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
      {codeRequests.length > 0 && (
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
                  await codeApi.answerRequest(
                    item.session.id,
                    item.request.id,
                    answer,
                    item.request.decisionDigest ?? undefined,
                  );
                  await refreshCodeRequests();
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
        <ul className="divide-y rounded-xl border border-border bg-card">
          {visibleItems.map(item =>
            isWorkflowInboxItem(item) ? (
              <li
                key={item.id}
                className={
                  compact
                    ? 'flex flex-col gap-2 p-3'
                    : 'flex flex-col gap-2.5 p-3.5 sm:flex-row sm:items-center sm:justify-between sm:gap-3'
                }
              >
                <div className="min-w-0 flex-1 space-y-1">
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
                      {new Date(item.createdAt).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}
                    </span>
                  </div>
                  <p className="truncate text-sm font-medium text-foreground">{item.workflowName}</p>
                  {item.summary && <p className="line-clamp-2 text-xs text-muted-foreground">{item.summary}</p>}
                </div>
                <div className="flex flex-wrap gap-1.5">
                  {snooze(item.id)}
                  {item.kind === 'action_required' && (
                    <Button
                      size="sm"
                      variant="default"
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
                      Fix with Bud
                    </Button>
                  )}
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
                  {item.taskId && (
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
                  {item.kind === 'action_required' && (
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
                    ? 'flex flex-col gap-2 p-3'
                    : 'flex flex-col gap-2.5 p-3.5 sm:flex-row sm:items-center sm:justify-between sm:gap-3'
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
                      Fix with Bud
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
      {hiddenCount > 0 && (
        <div className="flex justify-center">
          <Button
            size="sm"
            variant="ghost"
            nativeButton={false}
            render={<Link to="/$workspaceSlug/hello" params={{ workspaceSlug }} />}
            onClick={onNavigate}
          >
            View {hiddenCount} more in Inbox
          </Button>
        </div>
      )}
    </div>
  );
}
