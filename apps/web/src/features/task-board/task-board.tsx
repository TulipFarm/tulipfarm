import { useEffect, useMemo, useRef, useState } from 'react';
import { Link, useNavigate } from '@tanstack/react-router';
import { ChatIcon, LockIcon, TasksIcon, UsersIcon } from '@tulipfarm/icons';
import { Badge } from '@tulipfarm/sprout/badge';
import { Board, type BoardColumn } from '@tulipfarm/sprout/board';
import { Button } from '@tulipfarm/sprout/button';
import { PageHeader } from '@tulipfarm/sprout/page-header';
import { SearchField } from '@tulipfarm/sprout/search-field';
import { Skeleton, SkeletonGroup } from '@tulipfarm/sprout/skeleton';
import { StatePanel } from '@tulipfarm/sprout/state-panel';
import { Status, type StatusState } from '@tulipfarm/sprout/status';
import { toast } from '@tulipfarm/sprout/toast';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@tulipfarm/sprout/select';
import { ToggleGroup, ToggleGroupItem } from '@tulipfarm/sprout/toggle-group';
import { RefreshingIndicator } from '@/components/read-feedback';
import { tableApi } from '@/features/tables/api';
import { useTableChanges } from '@/features/tables/changes';
import type { TableWorkspace } from '@/features/tables/references';
import { ActorName } from '@/features/tables/actors';
import { useTaskApi, useTasks } from '@/features/tasks/queries';
import { useFeatureRead } from '@/lib/query';
import { codeSessionApi } from '@/features/code-sessions/api';
import { useFlag } from '@/lib/feature-flags';
import type { CodeSessionView } from '@tulipfarm/agents/code-session-contracts';
import { lanes, taskCards, type Lane, type TaskCard } from './api';
import { duration, useNow } from '@/lib/elapsed';
import { ago, currentStep, useAssignmentRun, sentence } from './live';
import { taskScopes, taskShows, type TaskBoardSearch, type TaskScope, type TaskShow } from './search';
import { applyTaskMove, moveHints, taskMove } from './moves';
import { TaskFieldsMenu } from './fields-menu';
import { canonicalTaskKey, useTaskKeys } from './task-api';
import { TaskComposer } from './task-composer';
import { keysByRow, taskOptions, useRefreshOnReturn, useTaskActivity, useTaskRows, useTasksTable } from './task-data';

const showLabels: Record<TaskShow, string> = { all: 'All', mine: 'Assigned to me', agents: 'Agents' };
const scopeLabels: Record<TaskScope, string> = { all: 'All', 'only-me': 'Only me', shared: 'Shared' };

export const laneStatus: Record<Lane, StatusState> = {
  todo: 'pending',
  queued: 'paused',
  working: 'running',
  'needs-you': 'warning',
  done: 'success',
};
export const cardStatus = (card: TaskCard): StatusState => (card.state === 'failed' ? 'error' : laneStatus[card.lane]);

function LaneIcon({ lane }: { lane: Lane }) {
  if (lane !== 'working') return <Status state={laneStatus[lane]} size="sm" aria-hidden="true" tooltip={false} />;
  return (
    <svg
      viewBox="0 0 20 20"
      className="size-3 shrink-0 text-info"
      fill="none"
      aria-hidden="true"
      data-lane-icon="working"
    >
      <circle cx="10" cy="10" r="8" stroke="currentColor" strokeWidth="2" />
      <path d="M10 5a5 5 0 0 1 0 10Z" fill="currentColor" />
    </svg>
  );
}

export function TaskBoard({
  workspace,
  tableId,
  search,
  changeSearch,
}: {
  workspace: TableWorkspace;
  tableId: string;
  search: TaskBoardSearch;
  changeSearch: (next: Partial<TaskBoardSearch>) => void;
}) {
  const navigate = useNavigate();
  const api = useMemo(() => tableApi(workspace.id), [workspace.id]);
  const { detail, table, canCreate, canUpdate } = useTasksTable(api, tableId);
  const rows = useTaskRows(api, table);
  const activity = useTaskActivity(workspace.id);
  const progress = activity.state.kind === 'ready' ? activity.state.data : undefined;
  const keys = useTaskKeys(workspace.id);
  const keyOf = useMemo(() => keysByRow(keys.state.kind === 'ready' ? keys.state.data : undefined), [keys.state]);
  const changes = useTableChanges();
  useRefreshOnReturn(() => {
    void rows.refresh();
    void activity.refresh();
    void keys.refresh();
  });
  const seen = useRef<string | null>(null);
  const signature = progress?.tasks.map(task => `${task.rowId}:${task.runState}:${task.updatedAt}`).join('|') ?? null;
  useEffect(() => {
    if (signature !== null && seen.current !== null && seen.current !== signature) void changes.records(tableId);
    seen.current = signature;
  }, [signature, tableId, changes]);
  const [creating, setCreating] = useState(false);
  const taskLink = (key: string) => ({
    to: '/$workspaceSlug/tasks/$key' as const,
    params: { workspaceSlug: workspace.slug, key },
    search: { show: search.show, scope: search.scope, q: search.q },
  });
  const openTask = (key: string) => void navigate(taskLink(key));
  const legacy = search.task ? keyOf.get(search.task) : undefined;
  useEffect(() => {
    if (legacy)
      void navigate({
        to: '/$workspaceSlug/tasks/$key',
        params: { workspaceSlug: workspace.slug, key: legacy },
        replace: true,
      });
  }, [legacy, navigate, workspace.slug]);
  const records = rows.state.kind === 'ready' ? rows.state.data.records : [];
  const [moved, setMoved] = useState<{ id: string; lane: Lane } | null>(null);
  const cards = useMemo(
    () => taskCards(records, progress).map(card => (moved?.id === card.id ? { ...card, lane: moved.lane } : card)),
    [records, progress, moved],
  );
  const keyless = keys.state.kind === 'ready' && cards.some(card => !keyOf.has(card.id));
  const rereadKeys = keys.refresh;
  useEffect(() => {
    if (keyless) void rereadKeys();
  }, [keyless, rereadKeys]);
  const show = search.show ?? 'all';
  const scope = search.scope ?? 'all';
  const query = (search.q ?? '').trim().toLowerCase();
  const queryKey = canonicalTaskKey(query);
  const visible = cards.filter(
    card =>
      (scope === 'all' ||
        (scope === 'only-me' && card.access.scope === 'only-me') ||
        (scope === 'shared' && card.access.scope !== 'only-me')) &&
      (show === 'all' ||
        (show === 'agents' && card.assignee?.type === 'agent') ||
        (show === 'mine' && card.assignee?.type === 'member' && card.assignee.id === progress?.me)) &&
      (!query ||
        card.title.toLowerCase().includes(query) ||
        (queryKey ? keyOf.get(card.id) === queryKey : keyOf.get(card.id)?.toLowerCase().includes(query))),
  );
  const filtered = show !== 'all' || scope !== 'all' || query.length > 0;
  const working = visible.filter(card => card.lane === 'working').length;
  const needsYou = visible.filter(card => card.needsMe).length;
  const now = useNow(visible.some(card => card.lane === 'working' || card.lane === 'queued'));
  const agentRunsRead = useTasks(useTaskApi(workspace.id), undefined, '');
  const agentRunCount = agentRunsRead.state.kind === 'ready' ? agentRunsRead.state.data.tasks.length : 0;
  const codeSessionsEnabled = useFlag('code-sessions');
  const codeSessionsRead = useFeatureRead({
    key: ['code-sessions', 'workspace-board', workspace.id] as const,
    enabled: codeSessionsEnabled,
    load: signal => codeSessionApi(workspace.id).list({ scope: 'workspace' }, signal),
    pollWhile: () => codeSessionsEnabled,
    interval: 10_000,
    maxChecks: 2000,
  });
  const codeSessionByRow = useMemo(() => {
    const map = new Map<string, CodeSessionView>();
    if (codeSessionsRead.state.kind !== 'ready') return map;
    for (const session of codeSessionsRead.state.data.sessions) {
      if (session.rowId && !map.has(session.rowId)) map.set(session.rowId, session);
    }
    return map;
  }, [codeSessionsRead.state]);
  const [media] = useState(() => window.matchMedia('(width < 640px)'));
  const [compact, setCompact] = useState(media.matches);
  useEffect(() => {
    const update = () => setCompact(media.matches);
    update();
    media.addEventListener('change', update);
    return () => media.removeEventListener('change', update);
  }, [media]);
  const columns = useMemo<BoardColumn[]>(
    () =>
      lanes.map(lane => ({
        id: lane.id,
        title: lane.title,
        icon: <LaneIcon lane={lane.id} />,
      })),
    [],
  );
  const items = useMemo(() => visible.map(card => ({ ...card, columnId: card.lane })), [visible]);
  const drop = async (card: TaskCard, lane: Lane) => {
    const move = taskMove(card, lane);
    if (!move) return;
    setMoved({ id: card.id, lane });
    const failure = await applyTaskMove(workspace.id, tableId, card, move);
    if (failure) toast.add({ title: failure, type: 'error' });
    await refresh().catch(() => undefined);
    setMoved(null);
  };
  const refresh = async () => {
    await changes.records(tableId);
    await activity.refresh();
  };

  if (detail.state.kind === 'error' || rows.state.kind === 'error')
    return (
      <StatePanel
        heading="h1"
        kind="error"
        title="Tasks could not be loaded"
        description="Check your connection and try again."
      >
        <Button onClick={() => void (detail.state.kind === 'error' ? detail.refresh() : rows.refresh())}>
          Try again
        </Button>
      </StatePanel>
    );
  if (!table || rows.state.kind !== 'ready') return <TaskBoardSkeleton />;

  const secondaryActions = (
    <>
      <TaskFieldsMenu table={table} />
      <Button
        variant="outline"
        nativeButton={false}
        render={<Link to="/$workspaceSlug/agent-tasks" params={{ workspaceSlug: workspace.slug }} />}
      >
        {agentRunCount > 0 ? `Agent runs (${agentRunCount})` : 'Agent runs'}
      </Button>
    </>
  );
  const renderBody = (card: TaskCard) => {
    const codeSession = codeSessionByRow.get(card.id);
    return hasCardBody(card) || codeSession ? (
      <TaskCardBody card={card} codeSession={codeSession} workspace={workspace} me={progress?.me} now={now} />
    ) : null;
  };
  return (
    <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-3 overflow-y-auto">
      <PageHeader
        title="Tasks"
        description={
          cards.length === 0
            ? 'Assign work to a person or an agent and follow it here.'
            : filtered
              ? `Showing ${visible.length} of ${cards.length} ${cards.length === 1 ? 'task' : 'tasks'} · ${working} working · ${needsYou} ${needsYou === 1 ? 'needs' : 'need'} you`
              : `${cards.length} ${cards.length === 1 ? 'task' : 'tasks'} · ${working} working · ${needsYou} ${needsYou === 1 ? 'needs' : 'need'} you`
        }
        actions={
          <div className="flex flex-wrap items-center gap-2">
            {!compact && secondaryActions}
            {canCreate && (
              <Button onClick={() => setCreating(true)} disabled={creating}>
                New task
              </Button>
            )}
          </div>
        }
      />
      <div className={compact ? 'flex flex-wrap items-end gap-2' : 'flex flex-wrap items-center gap-3'}>
        {compact ? (
          <>
            <TaskFilter
              label="Assignee"
              values={taskShows}
              labels={showLabels}
              value={show}
              onChange={next => changeSearch({ show: next === 'all' ? undefined : next })}
            />
            <TaskFilter
              label="Visibility"
              values={taskScopes}
              labels={scopeLabels}
              value={scope}
              onChange={next => changeSearch({ scope: next === 'all' ? undefined : next })}
            />
          </>
        ) : (
          <>
            <ToggleGroup
              variant="outline"
              spacing={0}
              value={[scope]}
              onValueChange={value => {
                const next = value[0] as TaskScope | undefined;
                if (next) changeSearch({ scope: next === 'all' ? undefined : next });
              }}
              aria-label="Filter by visibility"
            >
              {taskScopes.map(item => (
                <ToggleGroupItem key={item} value={item}>
                  {scopeLabels[item]}
                </ToggleGroupItem>
              ))}
            </ToggleGroup>
            <ToggleGroup
              variant="outline"
              spacing={0}
              value={[show]}
              onValueChange={value => {
                const next = value[0] as TaskShow | undefined;
                if (next) changeSearch({ show: next === 'all' ? undefined : next });
              }}
              aria-label="Show tasks"
            >
              {taskShows.map(item => (
                <ToggleGroupItem key={item} value={item}>
                  {showLabels[item]}
                </ToggleGroupItem>
              ))}
            </ToggleGroup>
          </>
        )}
        <div className="w-full sm:w-64">
          <SearchField
            label="Search tasks"
            placeholder="Search tasks"
            value={search.q ?? ''}
            onChange={value => changeSearch({ q: value || undefined })}
          />
        </div>
        {compact && secondaryActions}
        {rows.state.data.more && (
          <span className="text-xs text-muted-foreground">
            Showing the newest tasks. Search by key, such as TUL-042, to open an older one.
          </span>
        )}
        {((detail.state.kind === 'ready' && detail.state.refreshing) ||
          rows.state.refreshing ||
          (keys.state.kind === 'ready' && keys.state.refreshing)) && (
          <RefreshingIndicator label="Refreshing tasks…" inline />
        )}
      </div>
      {cards.length === 0 ? (
        <StatePanel
          kind="empty"
          icon={TasksIcon}
          title="No tasks yet"
          description="Create a task and assign it to an agent. Its progress shows here as it works."
        >
          {canCreate && <Button onClick={() => setCreating(true)}>New task</Button>}
        </StatePanel>
      ) : compact ? (
        <section aria-label="Tasks by status" className="space-y-4 pb-4 text-sm">
          {[...lanes]
            .sort((a, b) => Number(b.id === 'needs-you') - Number(a.id === 'needs-you'))
            .map(lane => {
              const group = visible.filter(card => card.lane === lane.id);
              if (!group.length) return null;
              return (
                <div key={lane.id} className="space-y-2">
                  <h2 className="flex items-center gap-2 font-medium">
                    <LaneIcon lane={lane.id} />
                    {lane.title} ({group.length})
                  </h2>
                  {group.map(card => {
                    const key = keyOf.get(card.id);
                    const link = key ? taskLink(key) : null;
                    return (
                      <article key={card.id} className="relative rounded-lg border border-border p-3 wrap-anywhere">
                        {link ? (
                          <Link aria-label={card.title} to={link.to} params={link.params} search={link.search}>
                            <span className="absolute inset-0 rounded-lg" />
                            <TaskTitle card={card} taskKey={key} />
                          </Link>
                        ) : (
                          <TaskTitle card={card} taskKey={key} />
                        )}
                        {renderBody(card)}
                      </article>
                    );
                  })}
                </div>
              );
            })}
          {!visible.length && (
            <div className="space-y-2">
              <p>No matching tasks</p>
              <Button
                variant="outline"
                onClick={() => changeSearch({ show: undefined, scope: undefined, q: undefined })}
              >
                Clear filters
              </Button>
            </div>
          )}
        </section>
      ) : (
        <div data-task-board="" className="flex min-h-0 flex-1 flex-col">
          <Board
            label="Tasks by status"
            columns={columns}
            items={items}
            columnText={{ empty: 'No tasks' }}
            renamable={false}
            canDrag={card => canUpdate && card.access.canEdit && card.lane !== 'working'}
            canDrop={(card, to) => taskMove(card, to.columnId as Lane) !== null}
            dropText={(card, to) => {
              const move = taskMove(card, to.columnId as Lane);
              return move && moveHints[move];
            }}
            onItemsChange={
              canUpdate
                ? next => {
                    const card = next.find(item => item.columnId !== item.lane);
                    if (card) void drop(card, card.columnId as Lane);
                  }
                : undefined
            }
            onItemOpen={card => {
              const key = keyOf.get(card.id);
              if (key) openTask(key);
            }}
            renderTitle={card => <TaskTitle card={card} taskKey={keyOf.get(card.id)} />}
            renderBody={renderBody}
          />
        </div>
      )}
      {creating && (
        <TaskComposer
          workspace={workspace}
          table={table}
          api={api}
          me={progress?.me}
          tasks={taskOptions(cards, keyOf)}
          close={() => setCreating(false)}
        />
      )}
    </div>
  );
}

function TaskFilter<T extends string>({
  label,
  values,
  labels,
  value,
  onChange,
}: {
  label: string;
  values: readonly T[];
  labels: Record<T, string>;
  value: T;
  onChange: (value: T) => void;
}) {
  return (
    <div className="flex min-w-0 flex-1 flex-col gap-1">
      <span className="text-xs text-muted-foreground">{label}</span>
      <Select
        items={labels}
        value={value}
        onValueChange={next => {
          if (next) onChange(next);
        }}
      >
        <SelectTrigger aria-label={label}>
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {values.map(item => (
            <SelectItem key={item} value={item}>
              {labels[item]}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  );
}

function TaskTitle({ card, taskKey }: { card: TaskCard; taskKey: string | undefined }) {
  return (
    <span className="flex flex-col gap-1 font-medium">
      <span>{card.title}</span>
      <span className="flex items-center gap-1.5 text-xs font-normal whitespace-nowrap text-muted-foreground tabular-nums">
        {taskKey}
        {card.access.scope === 'only-me' && (
          <span className="text-muted-foreground" title="Only me" aria-label="Only me">
            <LockIcon size="xs" aria-hidden="true" />
          </span>
        )}
        {card.access.scope === 'shared' && (
          <span className="text-muted-foreground" title="Shared with specific people or teams" aria-label="Shared">
            <UsersIcon size="xs" aria-hidden="true" />
          </span>
        )}
      </span>
    </span>
  );
}

export function TaskBoardSkeleton() {
  return (
    <SkeletonGroup label="Loading tasks" gap="lg" data-task-board-skeleton="">
      <div className="flex items-start justify-between gap-4">
        <div className="flex w-72 max-w-full flex-col gap-2">
          <Skeleton shape="title" />
          <Skeleton />
        </div>
        <div className="flex gap-2">
          <div className="w-24">
            <Skeleton shape="action" />
          </div>
          <div className="w-24">
            <Skeleton shape="action" />
          </div>
        </div>
      </div>
      <div className="flex items-center gap-3">
        <div className="w-56">
          <Skeleton shape="action" />
        </div>
        <div className="w-64 max-w-full">
          <Skeleton shape="action" />
        </div>
      </div>
      <div className="flex min-h-0 gap-3 overflow-hidden">
        {lanes.map((lane, index) => (
          <div key={lane.id} className="flex w-72 shrink-0 flex-col gap-3 rounded-lg bg-muted/40 p-3">
            <div className="w-24">
              <Skeleton />
            </div>
            {Array.from({ length: 3 - (index % 2) }, (_, card) => (
              <div key={card} className="flex flex-col gap-2 rounded-md border border-border bg-background p-3">
                <Skeleton />
                <div className="w-2/3">
                  <Skeleton />
                </div>
              </div>
            ))}
          </div>
        ))}
      </div>
    </SkeletonGroup>
  );
}

const hasFooter = (card: TaskCard) => !!card.assignee || card.comments > 0 || card.state === 'failed';

const hasCardBody = (card: TaskCard) => {
  const activity = card.activity;
  return (
    hasFooter(card) ||
    (card.lane === 'working' && !!activity?.run) ||
    (card.lane === 'queued' && !!activity) ||
    (card.lane === 'needs-you' && !!activity?.reason) ||
    (card.lane === 'done' && !!activity?.note)
  );
};

function TaskCardBody({
  card,
  codeSession,
  workspace,
  me,
  now,
}: {
  card: TaskCard;
  codeSession?: CodeSessionView | undefined;
  workspace: TableWorkspace;
  me: string | undefined;
  now: number;
}) {
  const activity = card.activity;
  const run = useAssignmentRun(workspace.id, card.lane === 'working' ? activity : null, me);
  const step = currentStep(run);
  const steps = Math.max(activity?.run?.steps ?? 0, run?.toolCalls ?? 0);
  const footer = hasFooter(card);
  return (
    <div className="w-full space-y-2 pt-1">
      {codeSession && (
        <div className="flex flex-wrap items-center gap-1.5 text-xs">
          <Badge variant={codeSession.stage === 'failed' ? 'destructive' : 'outline'}>{codeSession.stageLabel}</Badge>
          <span className="truncate font-mono text-muted-foreground">{codeSession.repository}</span>
          {codeSession.pullRequestNumber && <Badge variant="secondary">PR #{codeSession.pullRequestNumber}</Badge>}
        </div>
      )}
      {card.lane === 'working' && activity?.run && (
        <div className="space-y-0.5 rounded-md bg-info-subtle px-2 py-1.5 text-foreground">
          <p className="truncate font-medium" aria-live="polite">
            {step ?? 'Working…'}
          </p>
          <p className="text-muted-foreground">
            {duration(now - new Date(activity.run.startedAt).getTime())} · {steps} {steps === 1 ? 'step' : 'steps'}
          </p>
        </div>
      )}
      {card.lane === 'queued' && activity && <p>Waiting for a turn · queued {ago(activity.updatedAt, now)}</p>}
      {card.lane === 'needs-you' && activity?.reason && (
        <p className="rounded-md bg-warning-subtle px-2 py-1.5 wrap-anywhere text-warning sm:line-clamp-2">
          {sentence(activity.reason)}
          {activity.wakeAt &&
            ` Checks again ${new Date(activity.wakeAt).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}.`}
        </p>
      )}
      {card.lane === 'needs-you' && !card.needsMe && (
        <p className="text-xs text-muted-foreground">Waiting on another watcher</p>
      )}
      {card.lane === 'done' && activity?.note && <p className="line-clamp-2">{plain(activity.note.body)}</p>}
      {footer && (
        <div className="flex items-center gap-2">
          <span className="min-w-0 flex-1">
            {card.assignee && <ActorName workspaceId={workspace.id} actor={card.assignee} compact />}
          </span>
          {card.state === 'failed' && <Badge variant="destructive">Failed</Badge>}
          {card.comments > 0 && (
            <span className="flex items-center gap-1" aria-label={`${card.comments} comments`}>
              <ChatIcon size="xs" aria-hidden="true" />
              {card.comments}
            </span>
          )}
        </div>
      )}
    </div>
  );
}

const plain = (markdown: string) =>
  markdown
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/[#>*_`~[\]]|\(https?:[^)]*\)/g, '')
    .replace(/\s+/g, ' ')
    .trim();
