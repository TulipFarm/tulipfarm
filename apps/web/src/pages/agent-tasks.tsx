import { useAssistantName } from '@/features/chat/bud-context';
import { DataList, DataListCell, DataListRow, DataListSecondary } from '@/components/data-list';
import { useMemo, useState, type ReactNode } from 'react';
import { Link } from '@tanstack/react-router';
import { workspaceRoute, agentTaskRoute } from '@/router';
import { Button } from '@tulipfarm/sprout/button';
import { Badge } from '@tulipfarm/sprout/badge';
import { Status } from '@tulipfarm/sprout/status';
import { Accordion, AccordionContent, AccordionItem, AccordionTrigger } from '@tulipfarm/sprout/accordion';
import { ChevronLeftIcon, TasksIcon } from '@tulipfarm/icons';
import { PageContent } from '@tulipfarm/sprout/page-content';
import { PageHeader } from '@tulipfarm/sprout/page-header';
import { SearchField } from '@tulipfarm/sprout/search-field';
import { Skeleton } from '@tulipfarm/sprout/skeleton';
import { AgentTasksSample, StatePanel } from '@tulipfarm/sprout/state-panel';
import { ReadFeedback, ReadError } from '@/components/read-feedback';
import { duration } from '@/features/task-board/live';
import { untitledTask } from '@tulipfarm/agents/task-contracts';
import { ExecutionStageBar, executionPhaseFromRun, GroupedExecutionSteps } from '@/features/tasks/execution-steps';
import {
  useTaskApi,
  useTasks,
  useTaskDetail,
  useTaskHistory,
  useTaskAttachment,
  useTaskSlackActions,
  taskAcceptsMessage,
} from '@/features/tasks/queries';
import type { ReadState } from '@/features/tables/request-state';
import {
  taskApi,
  taskCredits,
  taskShownStatus,
  taskStatusLabel,
  taskStatusStates,
  taskNextStep,
  type TaskSummary,
} from '@/features/tasks/api';
import { TaskRowApprovals } from '@/features/tasks/row-approvals';
import { TaskComposer } from '@/features/tasks/composer';
import { TaskIdentity, taskTime, useTaskIdentity } from '@/features/tasks/identity';
import { conversationApi } from '@/features/chat/conversation-api';
import { agentApi } from '@/features/agents/api';
import { SlackAction } from '@/features/agents/slack-action';
import { useCatalogNavigation } from '@/lib/use-catalog-navigation';
import { McpPrivateContext } from '@/features/workspace-mcp/selection';
import { useMcpAccessLoss } from '@/features/workspace-mcp/state';
import { GitHubTaskSourceCard } from '@/features/chat/github-investigation-card';
import { GitHubBatches } from '@/features/chat/github-batches';
import { TaskApiCalls } from '@/features/api-calls/review-card';
import { TaskSecretRequests } from '@/features/secrets/task-requests';
import { useTaskSecretRequests } from '@/features/secrets/queries';
import { useTaskApiCalls } from '@/features/api-calls/queries';
import { apiOrigin } from '@/lib/auth';
import { isBrowserTool, LiveBrowserCanvas } from '@/features/browser/live-browser';
import { writesAllowed } from '@/lib/http';
import { GitHubChatResponse } from '@/features/chat/github-download';

function TaskRead<T>({
  state,
  refresh,
  children,
}: {
  state: ReadState<T>;
  refresh: () => Promise<void>;
  children: (data: T) => ReactNode;
}) {
  return (
    <ReadFeedback
      state={state}
      errorTitle="Could not load task data"
      retry={
        <Button variant="outline" onClick={() => void refresh()}>
          Retry task data
        </Button>
      }
      loading={
        <div role="status" aria-label="Loading task data" className="space-y-3">
          <Skeleton />
          <Skeleton />
        </div>
      }
      unavailable={() => (
        <StatePanel
          kind="unavailable"
          title="You can’t open this run"
          description="It may belong to someone else, or it may use a table, file or chat you can no longer open."
        >
          <Button variant="outline" onClick={() => void refresh()}>
            Check access again
          </Button>
        </StatePanel>
      )}
      refreshError={message => (
        <ReadError message={message}>
          <Button variant="outline" onClick={() => void refresh()}>
            Retry refresh
          </Button>
        </ReadError>
      )}
      refreshing="Refreshing task data…"
    >
      {children}
    </ReadFeedback>
  );
}

export function AgentTasksPage() {
  const { workspace, user } = workspaceRoute.useRouteContext();
  const api = useTaskApi(workspace.id);
  const pages = useCatalogNavigation(`${user.id}/${workspace.id}/tasks`);
  const { after, search } = pages;
  const read = useTasks(api, after, search);
  return (
    <PageContent>
      <PageHeader
        title="Agent runs"
        description="Private runs you started directly with an agent, plus their history."
        actions={
          <Button
            variant="outline"
            nativeButton={false}
            render={<Link to="/$workspaceSlug/tasks" params={{ workspaceSlug: workspace.slug }} />}
          >
            Tasks board
          </Button>
        }
      />
      <SearchField
        id="task-search"
        label="Find an agent run"
        placeholder="Search runs"
        maxLength={120}
        value={search}
        onChange={pages.setSearch}
      />
      <TaskRead state={read.state} refresh={read.refresh}>
        {data => (
          <>
            {data.tasks.length ? (
              <DataList aria-label="Agent runs" columns="three" headings={['Run', 'Status', 'Started']}>
                {data.tasks.map(task => (
                  <DataListRow key={task.id} align="start">
                    <DataListCell>
                      <TaskIdentity workspaceId={workspace.id} slug={workspace.slug} task={task} />
                    </DataListCell>
                    <DataListCell>
                      <div className="space-y-1.5">
                        <Badge variant={taskBadgeVariant(taskShownStatus(task))}>
                          <Status
                            state={taskStatusStates[taskShownStatus(task)]}
                            size="sm"
                            tooltip={false}
                            aria-hidden="true"
                          />
                          {taskStatusLabel(task)}
                        </Badge>
                        {task.status === 'paused' && (
                          <p className="text-sm text-muted-foreground">{taskNextStep(task)}</p>
                        )}
                      </div>
                    </DataListCell>
                    <DataListSecondary>
                      <time dateTime={task.createdAt} className="tabular-nums whitespace-nowrap">
                        {taskTime(task.createdAt)}
                      </time>
                    </DataListSecondary>
                  </DataListRow>
                ))}
              </DataList>
            ) : search ? (
              <StatePanel
                kind="empty"
                icon={TasksIcon}
                title="No matching agent runs"
                description="Try another phrase or clear the search. Only runs you can still access are included."
              >
                <Button variant="outline" onClick={() => pages.setSearch('')}>
                  Clear search
                </Button>
              </StatePanel>
            ) : (
              <StatePanel
                kind="empty"
                icon={TasksIcon}
                title="No agent runs yet"
                description="Hand a piece of work to an active agent and follow it here. It works within the access you gave it, and may ask you before some changes."
                sample={<AgentTasksSample />}
              >
                <Button
                  nativeButton={false}
                  render={<Link to="/$workspaceSlug/agents" params={{ workspaceSlug: workspace.slug }} />}
                >
                  Choose an agent
                </Button>
              </StatePanel>
            )}
            {(after || data.nextCursor) && (
              <nav aria-label="Task pages" className="flex flex-wrap items-center gap-2">
                {after && (
                  <>
                    <Button variant="outline" onClick={pages.first}>
                      First task page
                    </Button>
                    <Button variant="outline" onClick={pages.previous}>
                      Previous task page
                    </Button>
                  </>
                )}
                <span className="text-sm text-muted-foreground">Page {pages.page}</span>
                {data.nextCursor && (
                  <Button
                    variant="outline"
                    onClick={() => {
                      if (data.nextCursor) pages.next(data.nextCursor);
                    }}
                  >
                    Next task page
                  </Button>
                )}
              </nav>
            )}
          </>
        )}
      </TaskRead>
    </PageContent>
  );
}

export function AgentTaskPage() {
  const { workspace } = workspaceRoute.useRouteContext();
  const { taskId } = agentTaskRoute.useParams();
  const denied = useMcpAccessLoss(workspace.id);
  if (denied)
    return (
      <StatePanel
        kind="unavailable"
        title="Private task access changed"
        description="Previously loaded task history, titles, and MCP results have been removed. Start a new task with clean context."
      >
        <Button
          variant="outline"
          nativeButton={false}
          render={<Link to="/$workspaceSlug/agents" params={{ workspaceSlug: workspace.slug }} />}
        >
          Choose an agent for a new task
        </Button>
      </StatePanel>
    );
  return <TaskDetail key={`${workspace.id}/${taskId}`} workspace={workspace} taskId={taskId} />;
}

function TaskDetail({ workspace, taskId }: { workspace: { id: string; slug: string }; taskId: string }) {
  const { user } = workspaceRoute.useRouteContext();
  const pages = useCatalogNavigation(`${user.id}/${workspace.id}/tasks`);
  const api = useTaskApi(workspace.id);
  const read = useTaskDetail(api, taskId);
  const [pausing, setPausing] = useState(false);
  const [pauseError, setPauseError] = useState(false);
  return (
    <PageContent>
      <nav className="flex flex-wrap items-center justify-between gap-4">
        <Button
          variant="ghost"
          size="sm"
          nativeButton={false}
          onClick={() => pages.setSearch('')}
          render={<Link to="/$workspaceSlug/agent-tasks" params={{ workspaceSlug: workspace.slug }} />}
        >
          <ChevronLeftIcon data-icon="inline-start" aria-hidden="true" />
          Agent runs
        </Button>
      </nav>
      {read.delayed && (
        <div className="flex flex-wrap items-center gap-3">
          <p role="status" className="text-sm text-muted-foreground">
            Automatic checks stopped. Work continues on the server.
          </p>
          <Button variant="outline" size="sm" onClick={() => void read.refresh()}>
            Check again
          </Button>
        </div>
      )}
      {read.state.kind !== 'ready' && read.state.kind !== 'loading' && (
        <GitHubTaskSourceCard
          workspaceId={workspace.id}
          chatId={taskId}
          slug={workspace.slug}
          disabled={false}
          picked={() => void read.refresh()}
        />
      )}
      <TaskRead state={read.state} refresh={read.refresh}>
        {task => (
          <>
            <TaskHeading
              workspaceId={workspace.id}
              task={task}
              actions={
                task.agentLifecycle === 'active' &&
                (task.status === 'pending' || task.status === 'waiting-approval') && (
                  <Button
                    variant="outline"
                    disabled={pausing}
                    onClick={() => {
                      if (pausing) return;
                      setPausing(true);
                      setPauseError(false);
                      void writesAllowed()
                        .then(() =>
                          fetch(`${apiOrigin}/v1/workspaces/${workspace.id}/agent-tasks/${taskId}/pause`, {
                            method: 'POST',
                            credentials: 'include',
                            headers: { 'Content-Type': 'application/json' },
                            body: JSON.stringify({ expectedGeneration: task.generation }),
                            signal: AbortSignal.timeout(30000),
                          }),
                        )
                        .then(async response => {
                          if (!response.ok) throw new Error('unconfirmed');
                          await read.refresh();
                        })
                        .catch(() => setPauseError(true))
                        .finally(() => setPausing(false));
                    }}
                  >
                    {pausing ? 'Pausing run…' : 'Pause run'}
                  </Button>
                )
              }
            />
            {pauseError && <p role="alert">Pause is unconfirmed. Check task status before continuing.</p>}
            <TaskStageAndActions
              key={`stage/${taskId}`}
              api={api}
              taskId={taskId}
              workspaceId={workspace.id}
              workspaceSlug={workspace.slug}
              task={task}
              refreshTask={read.refresh}
              details={
                <AccordionItem value="usage">
                  <AccordionTrigger>Usage and technical details</AccordionTrigger>
                  <AccordionContent keepMounted>
                    <section aria-label="Task accounting" className="space-y-3">
                      <dl className="grid gap-3 sm:grid-cols-2">
                        <div>
                          <dt className="text-xs text-muted-foreground">Credits used</dt>
                          <dd>{taskCredits(task.cost.chargedCreditUnits)}</dd>
                        </div>
                        <div>
                          <dt className="text-xs text-muted-foreground">Credits reserved</dt>
                          <dd>{taskCredits(task.cost.heldCreditUnits)}</dd>
                        </div>
                        <div>
                          <dt className="text-xs text-muted-foreground">Tool calls</dt>
                          <dd>
                            {task.toolCalls} of {task.limits.toolCalls}
                          </dd>
                        </div>
                        <div>
                          <dt className="text-xs text-muted-foreground">Active time</dt>
                          <dd>
                            {duration(Number(task.activeMilliseconds))} of {task.limits.activeMilliseconds / 60000} min
                          </dd>
                        </div>
                      </dl>
                      <p className="break-all text-xs text-muted-foreground">Task ID: {task.id}</p>
                      <p className="break-all text-xs text-muted-foreground">
                        Pinned definition {task.definitionRevision}
                      </p>
                    </section>
                  </AccordionContent>
                </AccordionItem>
              }
            >
              {task.status !== 'completed' &&
                task.status !== 'failed' &&
                task.activity.some(activity => isBrowserTool(activity.tool)) && (
                  <LiveBrowserCanvas workspaceId={workspace.id} target={{ kind: 'run', taskId }} />
                )}
              {task.agentLifecycle === 'active' && (
                <GitHubBatches
                  workspaceId={workspace.id}
                  chatId={taskId}
                  task
                  revision={`${task.status}/${task.toolCalls}/${task.activeMilliseconds}`}
                />
              )}
              <TaskSecretRequests
                workspaceId={workspace.id}
                taskId={taskId}
                revision={`${task.status}/${task.toolCalls}/${task.activeMilliseconds}`}
                onSettled={read.refresh}
              />
              {task.status === 'waiting-approval' && task.agentLifecycle === 'active' && (
                <TaskRowApprovals
                  api={api}
                  taskId={taskId}
                  generation={task.generation}
                  revision={`${task.status}/${task.toolCalls}/${task.activeMilliseconds}`}
                  onSettled={read.refresh}
                />
              )}
              <TaskApiCalls
                workspaceId={workspace.id}
                taskId={taskId}
                revision={`${task.status}/${task.toolCalls}/${task.activeMilliseconds}`}
              />
              <TaskSlackActions workspaceId={workspace.id} taskId={taskId} refresh={read.refresh} />
              {task.suggestedSkill && (
                <Button
                  variant="outline"
                  render={
                    <Link
                      to="/$workspaceSlug/skills/$skillId"
                      params={{ workspaceSlug: workspace.slug, skillId: task.suggestedSkill.id }}
                    />
                  }
                >
                  Review skill: {task.suggestedSkill.name}
                </Button>
              )}
              <GroupedExecutionSteps items={task.activity} />
              {task.agentLifecycle === 'active' && (
                <div className="space-y-3">
                  <GitHubTaskSourceCard
                    workspaceId={workspace.id}
                    chatId={taskId}
                    slug={workspace.slug}
                    requested={task.skills.some(skill => skill.id === 'github-investigation')}
                    disabled={!['paused', 'waiting-clarification', 'failed'].includes(task.status)}
                    working={task.status === 'pending'}
                    picked={() => void read.refresh()}
                  />
                  <McpPrivateContext
                    workspaceId={workspace.id}
                    origin={{ kind: 'task', id: taskId, agentId: task.agentId }}
                  />
                </div>
              )}
            </TaskStageAndActions>
          </>
        )}
      </TaskRead>
    </PageContent>
  );
}

function TaskSlackActions({
  workspaceId,
  taskId,
  refresh,
}: {
  workspaceId: string;
  taskId: string;
  refresh: () => Promise<void>;
}) {
  const api = useMemo(() => agentApi(workspaceId), [workspaceId]);
  const read = useTaskSlackActions(api, taskId);
  if (read.state.kind === 'loading' || read.state.kind === 'unavailable') return null;
  const actions = read.state.kind === 'ready' ? read.state.data.actions : [];
  const failed = read.state.kind === 'error' || !!read.state.error;
  if (!actions.length && !failed) return null;
  return (
    <section aria-label="Task Slack actions" className="space-y-4">
      <h2 className="text-lg font-medium">Slack actions</h2>
      {failed && (
        <ReadError
          message={
            actions.length
              ? 'Slack actions could not refresh. Showing the last loaded actions.'
              : 'Slack actions for this task could not load. The task result is unaffected.'
          }
        >
          <Button variant="outline" onClick={() => void read.refresh()}>
            Retry Slack actions
          </Button>
        </ReadError>
      )}
      {actions.map(action => (
        <SlackAction key={action.id} api={api} id={action.id} refresh={refresh} />
      ))}
    </section>
  );
}

function useTaskWait(workspaceId: string, task: TaskSummary) {
  const revision = `${task.status}/${task.toolCalls}/${task.activeMilliseconds}`;
  const secrets = useTaskSecretRequests(workspaceId, task.id, revision);
  const calls = useTaskApiCalls(workspaceId, task.id, revision);
  if (task.status !== 'waiting-approval' || task.waitingOn === 'browser')
    return { label: taskStatusLabel(task), next: taskNextStep(task) };
  if (secrets.state.kind === 'ready' && secrets.state.data.some(request => request.status === 'waiting'))
    return { label: 'Needs a secret', next: 'Provide or decline the secret request below.' };
  if (calls.state.kind === 'ready' && calls.state.data.some(call => call.status === 'awaiting-approval'))
    return { label: taskStatusLabel(task), next: "Review the request below before it's sent." };
  return { label: taskStatusLabel(task), next: taskNextStep(task) };
}

function taskBadgeVariant(status: TaskSummary['status']): 'success' | 'secondary' | 'destructive' | 'warning' {
  if (status === 'completed') return 'success';
  if (status === 'pending') return 'secondary';
  if (status === 'failed') return 'destructive';
  return 'warning';
}

function TaskHeading({ workspaceId, task, actions }: { workspaceId: string; task: TaskSummary; actions: ReactNode }) {
  const identity = useTaskIdentity(workspaceId, task);
  const wait = useTaskWait(workspaceId, task);
  return (
    <header className="space-y-2">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <h1 className="min-w-0 flex-1 break-words text-2xl font-medium">
          {task.title ?? (identity.state.kind === 'ready' ? identity.state.data.title : untitledTask)}
        </h1>
        {actions && <div className="flex shrink-0 flex-wrap gap-2">{actions}</div>}
      </div>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-1.5 text-sm text-muted-foreground">
        <Badge variant={taskBadgeVariant(taskShownStatus(task))}>
          <Status state={taskStatusStates[taskShownStatus(task)]} size="sm" tooltip={false} aria-hidden="true" />
          {wait.label}
        </Badge>
        {identity.state.kind === 'ready' && (
          <>
            <span className="font-medium text-foreground">{identity.state.data.agent}</span>
            <span aria-hidden="true">·</span>
            <time dateTime={task.createdAt} className="tabular-nums">
              Started {taskTime(task.createdAt)}
            </time>
            <span aria-hidden="true">·</span>
            <span>Only you</span>
          </>
        )}
      </div>
      {identity.state.kind === 'error' && (
        <div className="flex items-center gap-2 text-sm">
          <p role="alert">The run subject could not load.</p>
          <Button size="sm" variant="outline" onClick={() => void identity.refresh()}>
            Retry
          </Button>
        </div>
      )}
    </header>
  );
}

function TaskStageAndActions({
  api,
  taskId,
  workspaceId,
  workspaceSlug,
  task,
  refreshTask,
  details,
  children,
}: {
  api: ReturnType<typeof taskApi>;
  taskId: string;
  workspaceId: string;
  workspaceSlug: string;
  task: TaskSummary;
  refreshTask: () => Promise<void>;
  details: ReactNode;
  children: ReactNode;
}) {
  const assistantName = useAssistantName();
  const [fileError, setFileError] = useState('');
  const [downloading, setDownloading] = useState(false);
  const wait = useTaskWait(workspaceId, task);
  async function download(id: string, filename: string) {
    if (downloading) return;
    setDownloading(true);
    setFileError('');
    try {
      const blob = await api.download(taskId, id);
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      link.download = filename;
      link.click();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch {
      setFileError('The retained file could not be downloaded. Check access and try again.');
    } finally {
      setDownloading(false);
    }
  }
  const read = useTaskHistory(api, taskId, task);
  const completedSteps = task.activity.filter(item => item.status === 'completed').length;
  const activeStep =
    task.activity.find(item => item.status === 'running') ?? task.activity.find(item => item.status !== 'completed');
  const activeMs = Number(task.activeMilliseconds);
  const canReply = task.agentLifecycle === 'active' && taskAcceptsMessage(task.status);
  const shown = taskShownStatus(task);
  const stageTone =
    shown === 'failed'
      ? 'border-l-2 border-l-destructive bg-card'
      : shown === 'waiting-approval' || shown === 'waiting-clarification' || shown === 'paused'
        ? 'border-l-2 border-l-warning bg-card'
        : shown === 'pending'
          ? 'border-l-2 border-l-info bg-card'
          : 'bg-card';
  const stageDescription =
    task.status === 'failed' && task.failureReason === 'authority-revoked'
      ? 'Agent permissions or activation changed before the run could finish.'
      : task.status === 'waiting-approval' && activeStep
        ? `Waiting for approval before continuing with ${activeStep.presentation.label}.`
        : wait.next;
  return (
    <div className="space-y-6">
      <TaskRead state={read.state} refresh={read.refresh}>
        {messages => {
          const latestUpdate = messages
            .filter(message => message.role === 'agent' && message.generation === task.generation)
            .at(-1)?.text;
          const files = [
            ...new Map(
              messages.flatMap(message =>
                message.sources.flatMap(source =>
                  source.kind === 'attachment' ? [[source.attachmentId, source] as const] : [],
                ),
              ),
            ).values(),
          ];
          return (
            <>
              <section aria-label="Latest task update" className={`space-y-3 rounded-lg border p-4 ${stageTone}`}>
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  <h2 role={task.status === 'failed' ? 'alert' : 'status'} className="text-sm font-medium">
                    {wait.label}
                  </h2>
                  <span className="text-xs text-muted-foreground tabular-nums">
                    {task.activity.length > 0
                      ? `${completedSteps} of ${task.activity.length} steps`
                      : `${task.toolCalls} ${task.toolCalls === 1 ? 'step' : 'steps'}`}
                    {activeMs > 0 ? ` · ${duration(activeMs)} active` : ''}
                  </span>
                </div>
                <ExecutionStageBar phase={executionPhaseFromRun(shown)} hasCompletedSteps={completedSteps > 0} />
                {activeStep && task.status !== 'completed' && task.status !== 'failed' && (
                  <p className="text-sm font-medium">
                    {activeStep.status === 'running' ? 'Working on: ' : 'Paused on: '}
                    {activeStep.presentation.label}
                  </p>
                )}
                {task.agentLifecycle === 'active' && (
                  <p className="text-sm text-muted-foreground">{stageDescription}</p>
                )}
                {task.agentLifecycle !== 'active' && (
                  <p role="status" className="text-sm text-muted-foreground">
                    The agent for this task was {task.agentLifecycle}. You can read this task but not continue it.
                  </p>
                )}
                {latestUpdate && (
                  <div className="space-y-1 border-t pt-3">
                    <h3 className="text-xs font-medium text-muted-foreground">
                      {shown === 'completed' ? 'Result' : task.question ? 'Question' : 'Latest update'}
                    </h3>
                    <GitHubChatResponse workspaceId={workspaceId} chatId={taskId} task>
                      {latestUpdate}
                    </GitHubChatResponse>
                  </div>
                )}
                {task.question && task.agentLifecycle === 'active' && (
                  <div>
                    <Button
                      size="sm"
                      nativeButton={false}
                      render={
                        task.question.taskKey ? (
                          <Link
                            to="/$workspaceSlug/tasks/$key"
                            params={{ workspaceSlug, key: task.question.taskKey }}
                          />
                        ) : (
                          <Link
                            to="/$workspaceSlug/tables/$tableId"
                            params={{ workspaceSlug, tableId: task.question.tableId }}
                            search={{ row: task.question.rowId }}
                          />
                        )
                      }
                    >
                      {task.question.taskKey ? 'Answer in the task' : 'Answer in the table row'}
                    </Button>
                  </div>
                )}
                {task.status === 'failed' && (
                  <div>
                    <Button
                      size="sm"
                      variant="default"
                      nativeButton={false}
                      render={
                        <Link
                          to="/$workspaceSlug"
                          params={{ workspaceSlug }}
                          search={{ intent: 'fix-task', taskId: task.id }}
                        />
                      }
                    >
                      Fix with {assistantName}
                    </Button>
                  </div>
                )}
              </section>
              {children}
              {canReply && (
                <TaskComposer
                  api={api}
                  workspaceId={workspaceId}
                  concealed={false}
                  enabled={read.state.kind === 'ready' && !read.state.error && !read.state.refreshing}
                  mode={{
                    kind: 'reply',
                    task,
                    sequence: messages.at(-1)?.sequence ?? 0,
                  }}
                  accepted={() => {
                    void refreshTask();
                    void read.refresh();
                  }}
                />
              )}
              {(files.length > 0 || fileError) && (
                <section aria-label="Retained files" className="space-y-2">
                  {files.map(source => (
                    <RetainedFile
                      key={source.attachmentId}
                      workspaceId={workspaceId}
                      conversationId={source.conversationId}
                      id={source.attachmentId}
                      disabled={downloading}
                      download={filename => void download(source.attachmentId, filename)}
                    />
                  ))}
                  {fileError && <p role="alert">{fileError}</p>}
                </section>
              )}
              <Accordion multiple>
                <AccordionItem value="history">
                  <AccordionTrigger>Request and history</AccordionTrigger>
                  <AccordionContent keepMounted>
                    {messages.length ? (
                      <ol className="space-y-4">
                        {messages.map(message => (
                          <li key={message.sequence} className="space-y-1 break-words">
                            <h3 className="font-medium">{message.role === 'owner' ? 'You' : 'Agent'}</h3>
                            <GitHubChatResponse workspaceId={workspaceId} chatId={taskId} task>
                              {message.text}
                            </GitHubChatResponse>
                            {message.sources.length > 0 && (
                              <p className="text-sm text-muted-foreground">
                                {message.sources.length} explicit source references. Access is checked on each read.
                              </p>
                            )}
                          </li>
                        ))}
                      </ol>
                    ) : (
                      <p>No messages yet.</p>
                    )}
                  </AccordionContent>
                </AccordionItem>
                {details}
              </Accordion>
            </>
          );
        }}
      </TaskRead>
      {read.state.kind !== 'ready' && (
        <>
          {children}
          <Accordion multiple>{details}</Accordion>
        </>
      )}
    </div>
  );
}

function RetainedFile({
  workspaceId,
  conversationId,
  id,
  disabled,
  download,
}: {
  workspaceId: string;
  conversationId: string;
  id: string;
  disabled: boolean;
  download: (filename: string) => void;
}) {
  const api = useMemo(() => conversationApi(workspaceId, () => {}), [workspaceId]);
  const read = useTaskAttachment(api, conversationId, id);
  if (read.state.kind === 'loading')
    return (
      <p role="status" className="sr-only">
        Loading retained file…
      </p>
    );
  if (read.state.kind !== 'ready')
    return (
      <div>
        <p>Retained file unavailable. Check source access.</p>
        <Button variant="outline" onClick={() => void read.refresh()}>
          Retry file details
        </Button>
      </div>
    );
  const filename = read.state.data.filename;
  return (
    <div className="flex min-w-0 flex-wrap items-center gap-2">
      <p className="min-w-0 break-all text-sm">{filename}</p>
      <Button
        variant="outline"
        disabled={disabled}
        aria-label={`Download ${filename}`}
        onClick={() => download(filename)}
      >
        Download file
      </Button>
    </div>
  );
}
