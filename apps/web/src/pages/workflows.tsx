import { lazy, Suspense, useCallback, useEffect, useRef, useState } from 'react';
import { formatWorkflowTime } from '@/features/workflows/format-time';
import { Link, useNavigate, useParams } from '@tanstack/react-router';
import { AddIcon, BranchIcon, RefreshIcon } from '@tulipfarm/icons';
import { z } from 'zod';
import { statusSchema, webhookKeyIssuedSchema, workflowSchema } from '@tulipfarm/workflows/contracts';
import { PageContent } from '@tulipfarm/sprout/page-content';
import { PageHeader } from '@tulipfarm/sprout/page-header';
import { SearchField } from '@tulipfarm/sprout/search-field';
import { Button, jumpTo } from '@tulipfarm/sprout/button';
import { Textarea } from '@tulipfarm/sprout/textarea';
import { Label } from '@tulipfarm/sprout/label';
import { WorkflowsSample, StatePanel } from '@tulipfarm/sprout/state-panel';
import { Alert, AlertDescription, AlertTitle } from '@tulipfarm/sprout/alert';
import {
  AlertDialog,
  AlertDialogContent,
  AlertDialogTitle,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogAction,
  AlertDialogCancel,
} from '@tulipfarm/sprout/alert-dialog';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
} from '@tulipfarm/sprout/select';
import { Status, type StatusState } from '@tulipfarm/sprout/status';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@tulipfarm/sprout/tabs';
import { ToggleGroup, ToggleGroupItem } from '@tulipfarm/sprout/toggle-group';
import { workspaceRoute, workspaceWorkflowsRoute } from '@/router';
import { RefreshingIndicator } from '@/components/read-feedback';
import { apiOrigin } from '@/lib/auth';
import { UnsavedChanges, samePage } from '@/features/tables/feedback';
import { workflowRequest as request, WorkflowRequestError as RequestError } from '@/features/workflows/api';
import type { WorkflowLink } from '@/features/workflows/page-search';
import { useWorkflowEditingSession } from '@/features/workflows/editing-session';
import {
  useWorkflows,
  useArchivedWorkflows,
  useWorkflowRuns,
  useWorkflowChanges,
  useRowTableNames,
  type RunStatus,
} from '@/features/workflows/queries';
import {
  WorkflowDefinition,
  WorkflowRun,
  WorkflowRunError,
  WorkflowRunSteps,
} from '@/features/workflows/workflow-detail';
import { WorkflowRunForm } from '@/features/workflows/run-form';
import { WorkflowSlackAction } from '@/features/workflows/slack-step';
import { AgentStepStatus } from '@/features/workflows/agent-step-status';
import { runIsLive, runNote, runErrorNote } from '@/features/workflows/run-notes';
import { extractStepFailureMessage, workflowFailureGuidance } from '@/features/workflows/failure-guidance';
import { webhookTriggers } from '@/features/workflows/webhook-status';
import { TriggerList } from '@/features/workflows/trigger-list';
import { CodingStepAccounts } from '@/features/workflows/coding-step-accounts';
import {
  knownTriggers,
  liveTriggers,
  runTriggerName,
  triggerName,
  triggerState,
  triggersLine,
} from '@/features/workflows/triggers';
import { workflowLiveMessage } from '@/features/workflows/activation-feedback';
import { WebhookSetup, type IssuedWebhookKey } from '@/features/workflows/webhook-setup';
import { WebhookDeliveries } from '@/features/workflows/webhook-deliveries';
import { RowEventQueue } from '@/features/workflows/row-event-queue';
import { WorkflowSharing, recordSourceDenied } from '@/features/workflows/sharing';
import { TriggerIcon, WorkflowRow, disabledReasons, workflowState } from '@/features/workflows/workflow-summary';

type Workflow = z.infer<typeof workflowSchema>;
type Command = { path: string; method: string; body: unknown };
const WorkflowMock = import.meta.env.DEV ? lazy(() => import('@/features/workflows/workflow-mock')) : null;
export default function WorkflowsPage() {
  const { workspace } = workspaceRoute.useRouteContext();
  const { workflow: legacyWorkflow, ...search } = workspaceWorkflowsRoute.useSearch();
  const { workflowId } = useParams({ strict: false });
  const link: WorkflowLink = { ...search, workflow: workflowId ?? legacyWorkflow };
  const navigate = useNavigate();
  const showLink = useCallback(
    ({ workflow, ...next }: WorkflowLink) =>
      void navigate({
        ...(workflow
          ? {
              to: '/$workspaceSlug/workflows/$workflowId',
              params: { workspaceSlug: workspace.slug, workflowId: workflow },
            }
          : { to: '/$workspaceSlug/workflows', params: { workspaceSlug: workspace.slug } }),
        search: next,
        replace: true,
      }),
    [navigate, workspace.slug],
  );
  useEffect(() => {
    if (legacyWorkflow && !workflowId) showLink(link);
  }, [legacyWorkflow, workflowId]);
  if (WorkflowMock && workspace.slug === 'workflow-mock')
    return (
      <Suspense fallback={<p role="status">Loading workflow mock...</p>}>
        <WorkflowMock />
      </Suspense>
    );
  return <WorkflowPage key={workspace.id} workspaceId={workspace.id} link={link} onLink={showLink} />;
}
function WorkflowPage({
  workspaceId,
  link,
  onLink,
}: {
  workspaceId: string;
  link: WorkflowLink;
  onLink: (link: WorkflowLink) => void;
}) {
  const base = `/workspaces/${workspaceId}/workflows`;
  const {
    workspace: { slug: workspaceSlug },
  } = workspaceRoute.useRouteContext();
  const navigate = useNavigate(),
    read = useWorkflows(workspaceId),
    changes = useWorkflowChanges();
  const [denied, setDenied] = useState(false),
    [shelf, setShelf] = useState<'current' | 'archived'>('current');
  const [archivedOpened, setArchivedOpened] = useState(true),
    [search, setSearch] = useState('');
  const archivedRead = useArchivedWorkflows(workspaceId, archivedOpened);
  const [runFormOpen, setRunFormOpen] = useState(false);
  const [revision, setRevision] = useState<'saved' | 'active'>('saved');
  const [runStatus, setRunStatus] = useState<RunStatus | null>(null),
    [runTrigger, setRunTrigger] = useState<string | null>(null),
    [runPages, setRunPages] = useState(1),
    [runDiagram, setRunDiagram] = useState<string | null>(null);
  const [busy, setBusy] = useState(false),
    [pending, setPending] = useState<Command | null>(null);
  const leaving = useRef(false);
  const [message, setMessage] = useState(''),
    [error, setError] = useState('');
  const [confirmArchive, setConfirmArchive] = useState(false);
  const [focusTarget, setFocusTarget] = useState<
    'workflow-views' | 'workflow-run-diagram' | 'run-input' | 'coding-step-accounts' | `webhook-setup-${string}` | null
  >(null);
  const [webhookKey, setWebhookKey] = useState<IssuedWebhookKey | null>(null);
  const [testRun, setTestRun] = useState<{ workflowId: string; triggerId: string; runId: string } | null>(null);
  const loadMoreStart = useRef<number | null>(null),
    accessVersion = useRef(0);
  const workflows = read.state.kind === 'ready' ? read.state.data : null;
  const archivedWorkflows = archivedRead.state.kind === 'ready' ? archivedRead.state.data : null;
  const filterRuns = (status: RunStatus | null, trigger: string | null = null) => {
    setRunStatus(status);
    setRunTrigger(trigger);
    setRunPages(1);
  };
  const selection = useWorkflowEditingSession({
    initialProvider: false,
    link,
    onLink,
    workflows,
    workflowsRefreshing: read.state.kind === 'ready' && read.state.refreshing,
    archivedWorkflows,
    archivedOpened,
    archivedState: archivedRead.state.kind,
    onArchiveLookup: () => setArchivedOpened(true),
    onArchivedLink: () => setShelf('archived'),
    onMessage: setMessage,
    onRun: id => {
      setRunDiagram(id);
      setFocusTarget('workflow-run-diagram');
      filterRuns(null);
    },
    onOpen: () => {
      setError('');
      setMessage('');
      setWebhookKey(null);
      setTestRun(null);
      setRunDiagram(null);
      setRevision('saved');
      setRunFormOpen(false);
      filterRuns(null);
    },
  });
  const { selected, view, choose, openRun, clear } = selection;
  const setView = selection.showView;
  useEffect(() => {
    if (selected && link.start) {
      setRunFormOpen(true);
      setFocusTarget('run-input');
    }
  }, [selected?.id, link.start]);
  const historyRead = useWorkflowRuns(
    workspaceId,
    selected ? selected.id : null,
    view === 'runs' ? runStatus : null,
    view === 'runs' ? runPages : 1,
    view === 'runs' ? runTrigger : null,
  );
  const runs = historyRead.state.kind === 'ready' ? historyRead.state.data.runs : null;
  const latestFailedRun = !runStatus && !runTrigger && runs && runs[0]?.status === 'failed' ? runs[0] : null;
  const olderRuns = historyRead.state.kind === 'ready' && historyRead.state.data.nextCursor !== null;
  const blocked = busy || pending !== null;
  const deny = useCallback(() => {
    accessVersion.current++;
    setDenied(true);
    setWebhookKey(null);
    setTestRun(null);
    setRunDiagram(null);
    setFocusTarget(null);
    clear();
    setView('list');
    setPending(null);
  }, [clear, setView]);
  const refresh = async () => {
    await read.refresh();
    setDenied(false);
  };
  useEffect(() => {
    const target = focusTarget && document.getElementById(focusTarget);
    if (!target || blocked) return;
    jumpTo((focusTarget === 'workflow-views' && target.querySelector('[aria-pressed="true"]')) || target);
    setFocusTarget(null);
  }, [focusTarget, blocked, view, selected, runDiagram]);
  useEffect(() => {
    if (
      read.state.kind === 'unavailable' ||
      archivedRead.state.kind === 'unavailable' ||
      historyRead.state.kind === 'unavailable'
    )
      deny();
  }, [read.state.kind, archivedRead.state.kind, historyRead.state.kind, deny]);
  useEffect(
    () => () => {
      accessVersion.current++;
    },
    [],
  );
  useEffect(() => {
    if (
      loadMoreStart.current === null ||
      historyRead.state.kind !== 'ready' ||
      historyRead.state.refreshing ||
      olderRuns
    )
      return;
    const first = historyRead.state.data.runs[loadMoreStart.current];
    jumpTo(first ? `workflow-run-${first.id}` : 'workflow-run-history');
    setMessage('You have reached the end of run history.');
    loadMoreStart.current = null;
  }, [historyRead.state, olderRuns]);
  async function execute(command: Command) {
    if (busy) return;
    const access = accessVersion.current;
    leaving.current = false;
    setBusy(true);
    setError('');
    setMessage('');
    setPending(command);
    try {
      const result = await request(command.path, command.method, command.body);
      leaving.current = command.path.endsWith('/archive');
      await changes.saved(command.path.slice(base.length + 1).split('/')[0]!);
      if (access !== accessVersion.current) return;
      let notice = 'Workflow updated.';
      if (command.path.endsWith('/webhook-key')) {
        const issued = webhookKeyIssuedSchema.parse(result);
        const triggerId = command.path.split('/').at(-2)!;
        const state = issued.workflow.triggers.find(item => item.id === triggerId)?.webhook;
        selection.observed(issued.workflow);
        setWebhookKey({ workflowId: issued.workflow.id, triggerId, key: issued.key });
        notice =
          state?.mode === 'stripe' && !issued.key
            ? 'Stripe signing secret saved encrypted.'
            : !issued.key
              ? 'Webhook key replaced by an earlier attempt.'
              : state?.previous
                ? 'Webhook key created. Copy it now. The previous key keeps working until its grace period ends.'
                : 'Webhook key created. Copy it now.';
      } else if (command.path.endsWith('/webhook-test')) {
        const sent = z.object({ runId: z.string() }).parse(result);
        setTestRun({
          workflowId: command.path.slice(base.length + 1).split('/')[0]!,
          triggerId: command.path.split('/').at(-2)!,
          runId: sent.runId,
        });
        notice = 'Test event sent. Open its run from the webhook panel.';
      } else if (command.path.endsWith('/revoke-previous')) {
        selection.observed(workflowSchema.parse(result));
        notice = 'Previous webhook key revoked. Only the current key works now.';
      } else if (command.path.endsWith('/switch')) {
        selection.observed(workflowSchema.parse(result));
        notice = 'Trigger updated.';
      } else if (command.path.endsWith('/activation')) {
        const workflow = workflowSchema.parse(result);
        selection.observed(workflow);
        notice = workflow.enabled ? workflowLiveMessage(workflow) : 'Workflow disabled. It will not start new runs.';
      } else if (command.path.endsWith('/cancel')) notice = 'Cancellation requested. Check the run status.';
      else if (command.path.endsWith('/retry')) {
        openRun(z.object({ runId: z.string() }).parse(result).runId);
        notice = 'Retry queued from the last completed step. Follow its progress below.';
      } else if (command.path.endsWith('/input')) notice = 'Your response was recorded. The run can now resume.';
      else if (command.path.endsWith('/runs')) {
        openRun(z.object({ runId: z.string() }).parse(result).runId);
        notice = 'Run requested. Follow its progress below.';
      } else if (command.path.endsWith('/archive')) {
        selection.archived();
        setShelf('current');
        setWebhookKey(null);
        setFocusTarget('workflow-views');
        notice =
          'Workflow archived. Its schedule, webhook, and connected-app triggers stopped, and unfinished runs were stopped. Run history is kept.';
      } else if (command.path.endsWith('/restore')) {
        selection.observed(workflowSchema.parse(result));
        setShelf('current');
        notice = 'Workflow restored. It is disabled; activate it when it should run again.';
      }
      setPending(null);
      setMessage(notice);
    } catch (failure) {
      if (access !== accessVersion.current) return;
      if (failure instanceof RequestError && [401, 403, 404].includes(failure.status)) {
        deny();
        return;
      }
      if (failure instanceof RequestError && failure.status < 500) {
        setPending(null);
        setError(commandError(failure));
      } else setError('The result is unconfirmed. Retry the exact request below before making another change.');
    } finally {
      setBusy(false);
    }
  }
  const refreshList = (
    <Button
      variant="ghost"
      size="icon"
      aria-label="Refresh workflows"
      title="Refresh workflows"
      onClick={() => void (shelf === 'archived' ? archivedRead.refresh() : refresh())}
    >
      <RefreshIcon aria-hidden="true" />
    </Button>
  );
  const create = () =>
    void navigate({ to: '/$workspaceSlug', params: { workspaceSlug }, search: { intent: 'create-workflow' } });
  const showShelf = (next: 'current' | 'archived') => {
    if (next !== shelf) setSearch('');
    setShelf(next);
    if (next === 'archived') setArchivedOpened(true);
  };
  const shelfWorkflows = shelf === 'archived' ? archivedWorkflows : workflows;
  const matches = (workflow: Workflow) => workflow.definition.name.toLowerCase().includes(search.trim().toLowerCase());
  const shownWorkflows = shelfWorkflows?.filter(matches);
  const tableNames = useRowTableNames(
    workspaceId,
    [...(shownWorkflows ?? []), ...(selected ? [selected] : [])].flatMap(knownTriggers),
  );
  const detail = view !== 'list' ? selected : null;
  const listHref = `/${encodeURIComponent(workspaceSlug)}/workflows`;
  const unavailable = denied || read.state.kind === 'unavailable';
  const triggerChoices = selected ? knownTriggers(selected) : [];
  return (
    <PageContent>
      <UnsavedChanges dirty={pending !== null} allowNavigation={leaving} keepsEdits={samePage} />
      <AlertDialog open={confirmArchive} onOpenChange={setConfirmArchive}>
        <AlertDialogContent>
          <AlertDialogTitle>Archive {selected?.definition.name ?? 'this workflow'}?</AlertDialogTitle>
          <AlertDialogDescription>
            Its schedule, webhook and connected-app triggers stop. Unfinished runs stop. History is kept. You can
            restore it from Archived later; it comes back disabled and needs a new webhook key.
          </AlertDialogDescription>
          <AlertDialogFooter>
            <AlertDialogCancel>Keep workflow</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              onClick={() => {
                setConfirmArchive(false);
                if (selected)
                  void execute({
                    path: `${base}/${selected.id}/archive`,
                    method: 'POST',
                    body: { commandId: crypto.randomUUID(), expectedGeneration: selected.generation },
                  });
              }}
            >
              Archive workflow
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
      <PageHeader
        title={detail ? detail.definition.name : 'Workflows'}
        description={
          detail
            ? undefined
            : 'Automate repeatable work with schedules, webhooks, and agent steps. New workflows open in chat.'
        }
        actions={detail ? refreshList : undefined}
        parent={
          detail
            ? {
                label: 'Workflows',
                link: (
                  <a
                    href={listHref}
                    aria-disabled={blocked || undefined}
                    onClick={event => {
                      if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0)
                        return;
                      event.preventDefault();
                      if (!blocked) setView('list');
                    }}
                  />
                ),
              }
            : undefined
        }
      />
      {((read.state.kind === 'ready' && read.state.refreshing) ||
        (shelf === 'archived' && archivedRead.state.kind === 'ready' && archivedRead.state.refreshing)) && (
        <RefreshingIndicator label="Refreshing workflows…" />
      )}
      {read.state.kind === 'loading' && (
        <StatePanel kind="loading" title="Loading workflows" description="Checking your workspace access." />
      )}
      {(unavailable || read.state.kind === 'error') && (
        <StatePanel
          kind={unavailable ? 'unavailable' : 'error'}
          title={unavailable ? 'Workflow access unavailable' : 'Workflows could not load'}
          description={
            unavailable
              ? 'A workflow manager can share access with you. The previous view has been cleared.'
              : 'Retry to load your workflows.'
          }
        >
          <Button variant="outline" onClick={() => void refresh()}>
            Retry loading
          </Button>
        </StatePanel>
      )}
      {!unavailable && read.state.kind === 'ready' && (
        <div className="space-y-6">
          {read.state.error && (
            <Alert variant="destructive" role="alert">
              <AlertDescription>Refresh failed. These are your last checked workflows.</AlertDescription>
            </Alert>
          )}
          {(error || message || (pending && !busy)) && (
            <div className="space-y-2">
              {error && (
                <Alert variant="destructive" role="alert">
                  <AlertDescription>{error}</AlertDescription>
                </Alert>
              )}
              {message && (
                <p role="status" className="text-sm text-muted-foreground">
                  {message}
                </p>
              )}
              {pending && !busy && (
                <div id="workflow-retry">
                  <Button variant="outline" onClick={() => void execute(pending)}>
                    Retry exact request
                  </Button>
                </div>
              )}
            </div>
          )}
          {!detail && (
            <section aria-label="Workflow selection" className="space-y-4">
              <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
                {(!!shelfWorkflows?.length || !!search) && (
                  <div className="sm:w-80">
                    <SearchField
                      id="workflow-search"
                      label="Find workflows"
                      placeholder={shelf === 'archived' ? 'Search archived workflows' : 'Search current workflows'}
                      value={search}
                      onChange={setSearch}
                    />
                  </div>
                )}
                <div id="workflow-views" className="shrink-0">
                  <ToggleGroup
                    aria-label="Workflow filter"
                    variant="outline"
                    spacing={0}
                    value={[shelf]}
                    onValueChange={value => {
                      const next = value[0];
                      if (next === 'current' || next === 'archived') showShelf(next);
                    }}
                  >
                    <ToggleGroupItem value="current">
                      Current <Count value={workflows?.length} />
                    </ToggleGroupItem>
                    <ToggleGroupItem value="archived">
                      Archived <Count value={archivedWorkflows?.length} />
                    </ToggleGroupItem>
                  </ToggleGroup>
                </div>
                <div className="flex shrink-0 gap-2 sm:ml-auto">
                  {refreshList}
                  <Button disabled={blocked} onClick={create}>
                    <AddIcon size="md" aria-hidden="true" />
                    New workflow
                  </Button>
                </div>
              </div>
              {!!shownWorkflows?.length && (
                <ul
                  aria-label={shelf === 'archived' ? 'Archived workflows' : 'Workflows'}
                  className="divide-y divide-border overflow-hidden rounded-xl border border-border bg-card"
                >
                  {shownWorkflows.map(workflow => (
                    <li key={workflow.id}>
                      <WorkflowRow
                        workflow={workflow}
                        state={workflowState(workflow)}
                        href={`${listHref}/${encodeURIComponent(workflow.id)}`}
                        disabled={blocked}
                        tableNames={tableNames}
                        onOpen={() => choose(workflow)}
                      />
                    </li>
                  ))}
                </ul>
              )}
              {shelf === 'archived' && archivedRead.state.kind === 'loading' && (
                <StatePanel
                  kind="loading"
                  title="Loading archived workflows"
                  description="Checking which archived workflows you can read."
                />
              )}
              {shelf === 'archived' &&
                (archivedRead.state.kind === 'error' ||
                  (archivedRead.state.kind === 'ready' && archivedRead.state.error)) && (
                  <StatePanel
                    kind="error"
                    title="Archived workflows could not load"
                    description="Your current workflows are unaffected."
                  >
                    <Button variant="outline" onClick={() => void archivedRead.refresh()}>
                      Retry loading archived workflows
                    </Button>
                  </StatePanel>
                )}
              {shelfWorkflows?.length === 0 && (
                <StatePanel
                  kind="empty"
                  icon={BranchIcon}
                  title={shelf === 'archived' ? 'No archived workflows' : 'No workflows yet'}
                  description={
                    shelf === 'archived'
                      ? 'Archived workflows keep their run history here.'
                      : 'Describe the work in chat, review its diagram, then save and activate it.'
                  }
                  sample={shelf === 'current' ? <WorkflowsSample /> : undefined}
                >
                  <Button variant="outline" onClick={shelf === 'current' ? create : () => showShelf('current')}>
                    {shelf === 'current' ? 'New workflow' : 'Show current workflows'}
                  </Button>
                </StatePanel>
              )}
              {search && !!shelfWorkflows?.length && !shownWorkflows?.length && (
                <StatePanel
                  kind="empty"
                  title="No matching workflows"
                  description="Try another name or clear your search."
                >
                  <Button variant="outline" onClick={() => setSearch('')}>
                    Clear search
                  </Button>
                </StatePanel>
              )}
            </section>
          )}
          {selected && detail && (
            <div className="space-y-5">
              <section
                aria-label="Workflow summary"
                className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between"
              >
                <div className="flex min-w-0 flex-1 items-center gap-3">
                  <TriggerIcon triggers={liveTriggers(selected)} size="md" />
                  <div className="min-w-0 flex-1 space-y-0.5">
                    <p className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-sm font-medium text-foreground">
                      <span className="inline-flex items-center gap-1.5">
                        <Status state={workflowState(selected).mark} size="sm" aria-hidden="true" tooltip={false} />
                        {workflowState(selected).label}
                      </span>
                      <span className="text-muted-foreground">·</span>
                      <span className="font-normal text-muted-foreground">
                        {pendingChanges(selected) ? 'Live: ' : ''}
                        {triggersLine(liveTriggers(selected), tableNames)}
                      </span>
                    </p>
                    {(workflowState(selected).detail || pendingSchedule(selected, tableNames)) && (
                      <p className="text-xs text-muted-foreground">
                        {[
                          workflowState(selected).detail,
                          pendingSchedule(selected, tableNames) && `Saved: ${pendingSchedule(selected, tableNames)}`,
                        ]
                          .filter(Boolean)
                          .join(' · ')}
                      </p>
                    )}
                  </div>
                </div>
                {!selected.archivedAt && (selected.capabilities.manage || selected.capabilities.invoke) && (
                  <div className="flex shrink-0 flex-wrap gap-2">
                    {selected.capabilities.invoke && (
                      <Button
                        variant="outline"
                        state={
                          blocked
                            ? { kind: 'blocked', reason: 'Finish or retry the current request first.' }
                            : !selected.enabled
                              ? {
                                  kind: 'blocked',
                                  reason: selected.capabilities.manage
                                    ? 'Activate the workflow to start runs.'
                                    : 'Ask a workflow manager to activate this workflow.',
                                }
                              : { kind: 'ready' }
                        }
                        onClick={() => {
                          setRunFormOpen(true);
                          setView('runs');
                          setFocusTarget('run-input');
                        }}
                      >
                        Start a run
                      </Button>
                    )}
                    {selected.capabilities.manage && (
                      <Button
                        variant={
                          selected.enabled && selected.activeRevision === selected.revision ? 'outline' : 'default'
                        }
                        state={
                          blocked
                            ? { kind: 'blocked', reason: 'Finish or retry the current request first.' }
                            : { kind: 'ready' }
                        }
                        onClick={() =>
                          void execute({
                            path: `${base}/${selected.id}/activation`,
                            method: 'POST',
                            body: {
                              commandId: crypto.randomUUID(),
                              expectedGeneration: selected.generation,
                              revision: selected.revision,
                              enabled: !selected.enabled || selected.activeRevision !== selected.revision,
                            },
                          })
                        }
                      >
                        {selected.enabled && selected.activeRevision === selected.revision
                          ? 'Disable workflow'
                          : selected.enabled
                            ? 'Activate saved revision'
                            : 'Activate workflow'}
                      </Button>
                    )}
                  </div>
                )}
              </section>
              {selected.archivedAt ? (
                <div className="flex flex-col gap-3 sm:flex-row sm:items-center">
                  <div className="min-w-0 flex-1">
                    <Alert>
                      <AlertDescription>
                        Archived {formatTime(selected.archivedAt)}. Its definition and run history are read-only.
                        {selected.capabilities.manage
                          ? ' Restore it to edit or run it again; it comes back disabled.'
                          : ' Ask a workflow manager to restore it.'}
                      </AlertDescription>
                    </Alert>
                  </div>
                  {selected.capabilities.manage && (
                    <Button
                      variant="outline"
                      pendingLabel="Restoring workflow..."
                      state={
                        pending?.path === `${base}/${selected.id}/restore` && busy
                          ? { kind: 'busy' }
                          : blocked
                            ? { kind: 'blocked', reason: 'Finish or retry the current request first.' }
                            : { kind: 'ready' }
                      }
                      onClick={() =>
                        void execute({
                          path: `${base}/${selected.id}/restore`,
                          method: 'POST',
                          body: { commandId: crypto.randomUUID(), expectedGeneration: selected.generation },
                        })
                      }
                    >
                      Restore workflow
                    </Button>
                  )}
                </div>
              ) : (
                <>
                  {!selected.enabled &&
                    selected.disabledReason !== 'consecutive-failures' &&
                    (selected.disabledReason ? (
                      <Alert variant="destructive">
                        <AlertDescription>{disabledExplanation(selected)}</AlertDescription>
                      </Alert>
                    ) : (
                      <Alert>
                        <AlertDescription>{disabledExplanation(selected)}</AlertDescription>
                      </Alert>
                    ))}
                  {(selected.disabledReason === 'consecutive-failures' || latestFailedRun) &&
                    (() => {
                      const failedStep = latestFailedRun?.steps
                        .slice()
                        .reverse()
                        .find(step => extractStepFailureMessage(step.output) !== null);
                      const stepMessage = failedStep ? extractStepFailureMessage(failedStep.output) : null;
                      const guidance = workflowFailureGuidance(latestFailedRun?.error, stepMessage);
                      const autoPaused = selected.disabledReason === 'consecutive-failures';
                      return (
                        <Alert variant="destructive" role="alert">
                          <AlertTitle>
                            {autoPaused
                              ? 'Paused after 3 consecutive failed runs'
                              : (guidance?.headline ?? 'Latest run failed')}
                          </AlertTitle>
                          <AlertDescription>
                            <div className="space-y-3">
                              <p>
                                {autoPaused ? `${disabledExplanation(selected)} ` : ''}
                                {(latestFailedRun?.error && runErrorNote(latestFailedRun.error)) ||
                                  stepMessage ||
                                  'Open the failed run or ask Bud to diagnose and fix the issue.'}
                              </p>
                              {stepMessage && latestFailedRun?.error && runErrorNote(latestFailedRun.error) && (
                                <p className="text-xs text-foreground">{stepMessage}</p>
                              )}
                              <div className="flex flex-wrap gap-2">
                                <Button
                                  size="sm"
                                  variant="default"
                                  onClick={() =>
                                    void navigate({
                                      to: '/$workspaceSlug',
                                      params: { workspaceSlug },
                                      search: {
                                        intent: 'fix-workflow',
                                        workflowId: selected.id,
                                        ...(latestFailedRun ? { runId: latestFailedRun.id } : {}),
                                        ...(latestFailedRun?.error ? { error: latestFailedRun.error } : {}),
                                        ...(failedStep ? { stepId: failedStep.stepId } : {}),
                                      },
                                    })
                                  }
                                >
                                  Fix with Bud
                                </Button>
                                {guidance?.directAction?.target === 'coding-accounts' &&
                                  selected.capabilities.manage && (
                                    <Button
                                      size="sm"
                                      variant="outline"
                                      onClick={() => {
                                        setView('settings');
                                        setFocusTarget('coding-step-accounts');
                                      }}
                                    >
                                      {guidance.directAction.label}
                                    </Button>
                                  )}
                                {guidance?.directAction?.target === 'integrations' && (
                                  <Button
                                    size="sm"
                                    variant="outline"
                                    nativeButton={false}
                                    render={<Link to="/$workspaceSlug/integrations" params={{ workspaceSlug }} />}
                                  >
                                    {guidance.directAction.label}
                                  </Button>
                                )}
                                {latestFailedRun && (
                                  <Button size="sm" variant="outline" onClick={() => openRun(latestFailedRun.id)}>
                                    Inspect failed run
                                  </Button>
                                )}
                              </div>
                            </div>
                          </AlertDescription>
                        </Alert>
                      );
                    })()}
                </>
              )}
              <Tabs
                value={view}
                onValueChange={value => setView(value === 'runs' || value === 'settings' ? value : 'definition')}
              >
                <div className="max-w-full overflow-x-auto border-b border-border">
                  <TabsList variant="line" aria-label="Workflow views">
                    <TabsTrigger value="definition">Overview</TabsTrigger>
                    <TabsTrigger value="runs">Runs</TabsTrigger>
                    {!selected.archivedAt && <TabsTrigger value="settings">Settings</TabsTrigger>}
                  </TabsList>
                </div>
                <TabsContent value="definition">
                  <div className="space-y-8 pt-6">
                    <section aria-label="Workflow definition" className="min-w-0">
                      <WorkflowDefinition
                        workspaceId={workspaceId}
                        workflowId={selected.id}
                        revision={revision}
                        header={false}
                        navigation={
                          selected.activeRevision && selected.activeRevision !== selected.revision ? (
                            <div className="flex items-center gap-2">
                              <span className="text-xs text-muted-foreground">Version</span>
                              <ToggleGroup
                                aria-label="Displayed revision"
                                variant="outline"
                                size="sm"
                                spacing={0}
                                value={[revision]}
                                onValueChange={value => {
                                  if (value[0] === 'saved' || value[0] === 'active') setRevision(value[0]);
                                }}
                              >
                                <ToggleGroupItem value="saved" title="Unpublished changes saved in this workflow">
                                  Draft changes
                                </ToggleGroupItem>
                                <ToggleGroupItem value="active" title="Currently running live version">
                                  Live
                                </ToggleGroupItem>
                              </ToggleGroup>
                            </div>
                          ) : undefined
                        }
                      />
                    </section>
                    <div className="space-y-6">
                      <TriggerList
                        key={`${selected.id}/${selected.revision}`}
                        workspaceId={workspaceId}
                        workflow={selected}
                        blocked={blocked}
                        onDenied={deny}
                        onCreateKey={triggerId => {
                          setView('settings');
                          setFocusTarget(`webhook-setup-${triggerId}`);
                        }}
                        onSaved={(workflow, notice) => {
                          selection.observed(workflow);
                          void changes.saved(workflow.id);
                          setError('');
                          setMessage(notice);
                        }}
                        onSwitched={workflow => {
                          selection.observed(workflow);
                          void changes.saved(workflow.id);
                          setError('');
                          setMessage('Trigger updated.');
                        }}
                      />
                      <div className="empty:hidden">
                        <CodingStepAccounts
                          key={`${selected.id}/${selected.revision}`}
                          workspaceId={workspaceId}
                          workflow={selected}
                          blocked={blocked}
                          onDenied={deny}
                          onSaved={workflow => {
                            selection.observed(workflow);
                            void changes.saved(workflow.id);
                            setError('');
                            setMessage(
                              workflow.enabled
                                ? 'Account choice saved. Activate the saved revision to use it.'
                                : 'Account choice saved.',
                            );
                          }}
                        />
                      </div>
                    </div>
                  </div>
                </TabsContent>
                <TabsContent value="runs">
                  <div className="space-y-6 pt-6">
                    {selected.enabled && selected.activeTriggers?.some(trigger => trigger.kind === 'record') && (
                      <section aria-label="Upcoming record dates" className="space-y-1">
                        <h3 className="text-sm font-medium">Upcoming record dates</h3>
                        {selected.upcomingRecords === null ? (
                          <Alert>
                            <AlertDescription>
                              Upcoming record dates are hidden because you cannot read this table.
                            </AlertDescription>
                          </Alert>
                        ) : selected.upcomingRecords.length ? (
                          <ul className="space-y-1 text-sm">
                            {selected.upcomingRecords.slice(0, 10).map(item => (
                              <li key={`${item.recordId}/${item.dueAt}`}>
                                Record {item.recordId.slice(0, 8)} / {formatTime(item.dueAt)}
                              </li>
                            ))}
                          </ul>
                        ) : (
                          <p className="text-sm">No upcoming record dates. Future dates appear after the next sweep.</p>
                        )}
                      </section>
                    )}
                    {runDiagram && (
                      <section
                        id="workflow-run-diagram"
                        tabIndex={-1}
                        aria-label="Selected run diagram"
                        className="space-y-3"
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <p className="text-sm font-medium text-foreground">Run details</p>
                          <Button variant="outline" size="sm" onClick={() => setRunDiagram(null)}>
                            Close run diagram
                          </Button>
                        </div>
                        <WorkflowRun
                          key={runDiagram}
                          workspaceId={workspaceId}
                          workflowId={selected.id}
                          runId={runDiagram}
                        />
                      </section>
                    )}
                    {(!!selected.activeTriggers?.some(trigger => trigger.kind === 'row') ||
                      (!!selected.rowQueue &&
                        selected.rowQueue.pending + selected.rowQueue.blocked + selected.rowQueue.cancelled > 0)) && (
                      <RowEventQueue
                        key={selected.id}
                        workspaceId={workspaceId}
                        workflow={selected}
                        onRefresh={refresh}
                      />
                    )}
                    {selected.archivedAt ? (
                      <p className="text-sm text-muted-foreground">
                        Archived {formatTime(selected.archivedAt)}. Its run history is read-only.
                      </p>
                    ) : (
                      runFormOpen &&
                      selected.capabilities.invoke && (
                        <WorkflowRunForm
                          key={`${selected.id}/${selected.activeRevision}`}
                          workspaceId={workspaceId}
                          workflowId={selected.id}
                          revision={selected.activeRevision ?? selected.revision}
                          blocked={blocked}
                          enabled={selected.enabled}
                          onRun={input =>
                            void execute({
                              path: `${base}/${selected.id}/runs`,
                              method: 'POST',
                              body: { requestId: crypto.randomUUID(), input },
                            })
                          }
                          onClose={() => setRunFormOpen(false)}
                        />
                      )
                    )}
                    <section aria-label="Run history" className="space-y-3">
                      <div className="flex flex-wrap items-center gap-2">
                        <h2 id="workflow-run-history" tabIndex={-1} className="me-auto font-medium">
                          Run history
                        </h2>
                        <p role="status" className="text-xs text-muted-foreground">
                          {historyRead.state.kind === 'ready' && historyRead.state.refreshing
                            ? runStatus
                              ? 'Loading filtered run history...'
                              : 'Refreshing run history...'
                            : ''}
                        </p>
                        <Label htmlFor="workflow-run-status">Show</Label>
                        <Select
                          value={runStatus ?? ''}
                          onValueChange={value => filterRuns(value ? statusSchema.parse(value) : null, runTrigger)}
                        >
                          <SelectTrigger id="workflow-run-status" size="sm">
                            <SelectValue>
                              {runStatus ? (
                                <>
                                  <Status state={runMark[runStatus]} size="sm" aria-hidden="true" tooltip={false} />
                                  {runStatusLabel[runStatus]}
                                </>
                              ) : (
                                'All runs'
                              )}
                            </SelectValue>
                          </SelectTrigger>
                          <SelectContent>
                            <SelectItem value="">All runs</SelectItem>
                            <SelectSeparator />
                            {statusSchema.options.map(status => (
                              <SelectItem key={status} value={status}>
                                <Status state={runMark[status]} size="sm" aria-hidden="true" tooltip={false} />
                                {runStatusLabel[status]}
                              </SelectItem>
                            ))}
                          </SelectContent>
                        </Select>
                        {(triggerChoices.length > 0 || runTrigger !== null) && (
                          <Select
                            value={runTrigger ?? ''}
                            onValueChange={value => filterRuns(runStatus, value || null)}
                          >
                            <SelectTrigger aria-label="Filter runs by trigger" size="sm">
                              <SelectValue>
                                {runTrigger === null
                                  ? 'Any trigger'
                                  : runTriggerName(runTrigger, triggerChoices, tableNames)}
                              </SelectValue>
                            </SelectTrigger>
                            <SelectContent>
                              <SelectItem value="">Any trigger</SelectItem>
                              {triggerChoices.map(trigger => (
                                <SelectItem key={trigger.id} value={trigger.id}>
                                  {triggerName(trigger, tableNames)}
                                </SelectItem>
                              ))}
                            </SelectContent>
                          </Select>
                        )}
                        <Button variant="outline" size="sm" onClick={() => void historyRead.refresh()}>
                          <RefreshIcon data-icon="inline-start" aria-hidden="true" />
                          Check run history
                        </Button>
                      </div>
                      {(historyRead.state.kind === 'error' ||
                        (historyRead.state.kind === 'ready' && historyRead.state.error)) && (
                        <Alert variant="destructive" role="alert">
                          <AlertDescription>
                            Run history could not refresh. Your previous history and input remain available.
                          </AlertDescription>
                        </Alert>
                      )}
                      {runs === null ? (
                        <p role="status" className="text-sm text-muted-foreground">
                          Run history has not loaded.
                        </p>
                      ) : !runs.length && (runStatus || runTrigger) ? (
                        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-dashed border-border p-4 text-sm">
                          <p>No runs in your history for this workflow match these filters.</p>
                          <Button variant="outline" size="sm" onClick={() => filterRuns(null)}>
                            Clear filter
                          </Button>
                        </div>
                      ) : !runs.length ? (
                        <p className="rounded-xl border border-dashed border-border p-4 text-sm text-muted-foreground">
                          {selected.archivedAt
                            ? 'No runs in your history for this workflow.'
                            : selected.enabled
                              ? 'No runs yet. Choose Start a run.'
                              : 'No runs yet. Activate the workflow, then choose Start a run.'}
                        </p>
                      ) : (
                        runs.map(run => (
                          <article
                            key={run.id}
                            id={`workflow-run-${run.id}`}
                            tabIndex={-1}
                            className="space-y-3 rounded-xl border border-border bg-card p-4"
                          >
                            <div className="flex flex-wrap items-start justify-between gap-x-4 gap-y-2">
                              <div className="min-w-0 space-y-1">
                                <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                                  <h3 role="status" className="flex items-center gap-1.5 text-sm font-medium">
                                    <Status state={runMark[run.status]} size="sm" aria-hidden="true" tooltip={false} />
                                    {runStatusLabel[run.status]}
                                  </h3>
                                  <span className="text-xs text-muted-foreground">
                                    {run.triggerId === null
                                      ? runSourceLabel[run.source]
                                      : runTriggerName(run.triggerId, triggerChoices, tableNames)}
                                    {run.firedTriggerIds.length > 1 && ` (+${run.firedTriggerIds.length - 1} more)`}
                                  </span>
                                  {run.startedAt && run.finishedAt && (
                                    <span className="rounded-md bg-muted px-1.5 py-0.5 text-xs tabular-nums text-muted-foreground">
                                      {formatDuration(run.startedAt, run.finishedAt)}
                                    </span>
                                  )}
                                </div>
                                <div className="flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted-foreground">
                                  <time dateTime={run.createdAt}>Created {formatTime(run.createdAt)}</time>
                                  {run.scheduledFor && (
                                    <>
                                      <span aria-hidden="true">·</span>
                                      <time dateTime={run.scheduledFor}>Scheduled {formatTime(run.scheduledFor)}</time>
                                    </>
                                  )}
                                  {run.startedAt && (
                                    <>
                                      <span aria-hidden="true">·</span>
                                      <time dateTime={run.startedAt}>Started {formatTime(run.startedAt)}</time>
                                    </>
                                  )}
                                  {run.finishedAt && (
                                    <>
                                      <span aria-hidden="true">·</span>
                                      <time dateTime={run.finishedAt}>Finished {formatTime(run.finishedAt)}</time>
                                    </>
                                  )}
                                </div>
                              </div>
                              <div className="flex flex-wrap gap-2">
                                {(run.status === 'failed' || run.status === 'blocked') && !selected.archivedAt && (
                                  <Button
                                    variant="default"
                                    size="sm"
                                    disabled={blocked || !selected.capabilities.invoke}
                                    onClick={() =>
                                      void execute({
                                        path: `${base}/${selected.id}/runs/${run.id}/retry`,
                                        method: 'POST',
                                        body: {},
                                      })
                                    }
                                  >
                                    Retry from failed step
                                  </Button>
                                )}
                                {['queued', 'running', 'waiting'].includes(run.status) && !selected.archivedAt && (
                                  <Button
                                    variant="ghost"
                                    size="sm"
                                    disabled={blocked || !selected.capabilities.invoke}
                                    onClick={() =>
                                      void execute({
                                        path: `${base}/${selected.id}/runs/${run.id}/cancel`,
                                        method: 'POST',
                                        body: {},
                                      })
                                    }
                                  >
                                    Cancel run
                                  </Button>
                                )}
                                <Button variant="outline" size="sm" onClick={() => openRun(run.id)}>
                                  View run diagram
                                </Button>
                              </div>
                            </div>
                            {runNote(run) && <p className="text-sm">{runNote(run)}</p>}
                            {run.error && run.status !== 'skipped' && (
                              <WorkflowRunError workspaceId={workspaceId} workflowId={selected.id} run={run} />
                            )}
                            {run.steps
                              .filter(step => step.status === 'waiting' && runIsLive(run.status))
                              .map(step => (
                                <div key={step.stepId} className="space-y-3 rounded-lg bg-muted/50 p-3">
                                  <AgentStepStatus output={step.output} />
                                  {step.prompt && (
                                    <>
                                      <p className="font-medium">{step.prompt}</p>
                                      <HumanResponse
                                        disabled={
                                          blocked ||
                                          !selected.capabilities.invoke ||
                                          run.status !== 'waiting' ||
                                          !!selected.archivedAt
                                        }
                                        submit={output =>
                                          void execute({
                                            path: `${base}/${selected.id}/runs/${run.id}/input`,
                                            method: 'POST',
                                            body: { stepId: step.stepId, responseId: crypto.randomUUID(), output },
                                          })
                                        }
                                      />
                                    </>
                                  )}
                                  {step.dueAt && (
                                    <p className="text-sm text-muted-foreground">
                                      Waiting until {formatTime(step.dueAt)}
                                    </p>
                                  )}
                                </div>
                              ))}
                            <WorkflowRunSteps workspaceId={workspaceId} workflowId={selected.id} run={run}>
                              <Button
                                role="link"
                                variant="link"
                                size="sm"
                                nativeButton={false}
                                render={
                                  <Link
                                    to="/$workspaceSlug/workflows/$workflowId"
                                    params={{ workspaceSlug, workflowId: selected.id }}
                                    search={{ view: 'runs', run: run.id }}
                                    replace
                                    onClick={() => openRun(run.id)}
                                  />
                                }
                              >
                                Run {run.id}
                              </Button>
                            </WorkflowRunSteps>
                          </article>
                        ))
                      )}
                      {olderRuns && (
                        <Button
                          variant="outline"
                          disabled={historyRead.older === 'loading'}
                          aria-busy={historyRead.older === 'loading'}
                          onClick={() => {
                            if (historyRead.older === 'failed') void historyRead.retryOlder();
                            else {
                              loadMoreStart.current =
                                historyRead.state.kind === 'ready' ? historyRead.state.data.runs.length : 0;
                              setRunPages(pages => pages + 1);
                            }
                          }}
                        >
                          {historyRead.older === 'loading'
                            ? 'Loading older runs...'
                            : historyRead.older === 'failed'
                              ? 'Retry loading older runs'
                              : 'Load older runs'}
                        </Button>
                      )}
                    </section>
                    {runs?.flatMap(run =>
                      run.steps
                        .filter(
                          step =>
                            step.output &&
                            typeof step.output === 'object' &&
                            'provider' in step.output &&
                            step.output.provider === 'slack' &&
                            'actionId' in step.output,
                        )
                        .map(step => (
                          <section
                            key={`${run.id}:${step.stepId}`}
                            aria-label={`Slack action for run ${run.id}`}
                            className="space-y-2 rounded-xl border border-border bg-card p-4"
                          >
                            <h3 className="font-medium">{step.stepId.replaceAll('_', ' ')} / Slack action</h3>
                            <WorkflowSlackAction
                              workspaceId={workspaceId}
                              output={step.output}
                              refresh={async () => {
                                await historyRead.refresh();
                              }}
                            />
                          </section>
                        )),
                    )}
                    <p className="max-w-prose text-xs text-muted-foreground">
                      Shows your own runs and scheduled runs shared with you. Other people’s runs stay private.
                    </p>
                    {historyRead.delayed && (
                      <div className="space-y-2">
                        <p role="status" className="text-sm">
                          Automatic progress checks stopped. Workflow runs continue on the server.
                        </p>
                        <Button variant="outline" onClick={() => void historyRead.refresh()}>
                          Check run status
                        </Button>
                      </div>
                    )}
                  </div>
                </TabsContent>
                <TabsContent value="settings">
                  {!selected.archivedAt && (
                    <div className="max-w-3xl space-y-6 pt-6">
                      {selected.capabilities.manage && (
                        <div className="rounded-xl border border-border bg-card p-4">
                          <WorkflowSharing
                            key={selected.id}
                            workspaceId={workspaceId}
                            id={selected.id}
                            workflow={selected}
                            changed={refresh}
                          />
                        </div>
                      )}
                      {selected.capabilities.manage &&
                        webhookTriggers(selected).map(trigger => {
                          const state = triggerState(selected, trigger.id);
                          const triggerPath = `${base}/${selected.id}/triggers/${trigger.id}`;
                          return (
                            <div key={trigger.id} className="rounded-xl border border-border bg-card p-4">
                              <WebhookSetup
                                key={`${selected.id}/${trigger.id}`}
                                hidden={false}
                                workflow={selected}
                                triggerId={trigger.id}
                                title={triggerName(trigger, tableNames)}
                                url={`${apiOrigin}/v1${triggerPath}/webhook`}
                                blocked={blocked}
                                issued={webhookKey}
                                onRotate={(mode, secret) =>
                                  void execute({
                                    path: `${triggerPath}/webhook-key`,
                                    method: 'PUT',
                                    body: {
                                      commandId: crypto.randomUUID(),
                                      expectedGeneration: selected.generation,
                                      mode,
                                      ...(secret ? { secret } : {}),
                                    },
                                  })
                                }
                                onRevokePrevious={() =>
                                  void execute({
                                    path: `${triggerPath}/webhook-key/revoke-previous`,
                                    method: 'POST',
                                    body: { commandId: crypto.randomUUID(), expectedGeneration: selected.generation },
                                  })
                                }
                                onCopied={() =>
                                  setMessage('Webhook key copied. Save it in your sender before leaving.')
                                }
                                onCopyFailed={() => setError('Clipboard access failed. Select and copy the key.')}
                              >
                                <WebhookDeliveries
                                  workspaceId={workspaceId}
                                  workflow={selected}
                                  triggerId={trigger.id}
                                  testRun={
                                    testRun?.workflowId === selected.id && testRun.triggerId === trigger.id
                                      ? testRun.runId
                                      : null
                                  }
                                  onDenied={deny}
                                  onOpenRun={openRun}
                                  test={
                                    blocked
                                      ? { kind: 'blocked', reason: 'Finish or retry the current request first.' }
                                      : !selected.enabled || !state
                                        ? {
                                            kind: 'blocked',
                                            reason: 'Activate the revision with this webhook to send a test event.',
                                          }
                                        : !state.enabled
                                          ? { kind: 'blocked', reason: 'Switch this trigger on to send a test event.' }
                                          : { kind: 'ready' }
                                  }
                                  onTest={() =>
                                    void execute({
                                      path: `${triggerPath}/webhook-test`,
                                      method: 'POST',
                                      body: { requestId: crypto.randomUUID() },
                                    })
                                  }
                                />
                              </WebhookSetup>
                            </div>
                          );
                        })}
                      {selected.capabilities.manage && (
                        <section
                          aria-label="Danger zone"
                          className="flex flex-col gap-4 rounded-xl border border-destructive/40 p-4 sm:flex-row sm:items-center"
                        >
                          <div className="min-w-0 flex-1 space-y-0.5">
                            <h2 className="font-medium">Archive workflow</h2>
                            <p className="text-sm text-muted-foreground">
                              Stops future runs and keeps its run history read-only.
                            </p>
                          </div>
                          <Button
                            variant="destructive"
                            pendingLabel="Archiving workflow..."
                            state={
                              blocked
                                ? { kind: 'blocked', reason: 'Finish or retry the current request first.' }
                                : { kind: 'ready' }
                            }
                            onClick={() => setConfirmArchive(true)}
                          >
                            Archive workflow
                          </Button>
                        </section>
                      )}
                      {!selected.capabilities.manage && (
                        <p className="text-sm text-muted-foreground">
                          Ask a workflow manager to change sharing, webhooks or archiving.
                        </p>
                      )}
                    </div>
                  )}
                </TabsContent>
              </Tabs>
            </div>
          )}
        </div>
      )}
    </PageContent>
  );
}
function commandError(error: RequestError) {
  const errors: Record<string, string> = {
    'sponsorship-required': 'You need access to run this workflow before it can be activated.',
    'sponsor-access-lost':
      'You don’t have the access this workflow needs to run on its own. Ask for that access, then activate again.',
    'schedule-in-past': 'A one-time trigger is in the past. Change or remove it before activating.',
    'invalid-schedule': 'The schedule is invalid. Check its expression and time zone in chat.',
    'record-trigger-unavailable': 'Record date triggers are unavailable until this workspace finishes updating.',
    'record-field-unavailable': 'The table, fields or filter are no longer available. Edit the trigger in chat.',
    'record-source-denied': recordSourceDenied,
    'code-steps-unavailable': 'Code steps cannot run until an execution backend is configured.',
    'coding-steps-unavailable': 'Coding steps cannot run until an execution backend is configured.',
    'workflow-archived': 'This workflow is archived. Restore it from Archived before changing it.',
    'workflow-not-archived': 'This workflow was already restored. Refresh workflows.',
    'workflow-archive-unavailable':
      'Archiving is unavailable until the storage update finishes. Disable the workflow to stop it now.',
    'webhook-signing-unavailable':
      'Signed webhook keys are unavailable until the storage update finishes. Create a bearer key for now.',
    'workflow-inactive': 'Activate the webhook revision before sending a test event.',
    'trigger-disabled': 'Switch this trigger on before sending a test event.',
    'trigger-not-found': 'The active revision has no such trigger. Refresh workflows.',
    'too-many-triggers': 'A workflow can have at most 20 triggers.',
    'trigger-kind-changed': 'A trigger cannot change kind. Remove it and add a new one.',
    'sponsor-required': 'This trigger runs on its own. Turn the workflow on first.',
    'sponsor-must-be-self': 'Scheduled runs always use the access of the person who turns the workflow on.',
    'stale-generation': 'This workflow changed. Refresh workflows and try again.',
    'github-repository-not-connected':
      'This GitHub repository is not in your GitHub Knowledge. Connect it in the GitHub Knowledge picker, then try again.',
    'github-trigger-unavailable': 'GitHub event triggers are unavailable here. Activate the workflow from chat.',
    'limit-reached': 'A workflow or run limit was reached. Cancel or wait for unfinished runs, or reuse a workflow.',
  };
  return errors[error.code] ?? 'The server rejected this change. Refresh and review your input before retrying.';
}
const runStatusLabel = {
  queued: 'Queued',
  running: 'Running workflow',
  waiting: 'Waiting to continue',
  completed: 'Completed',
  failed: 'Failed',
  cancelled: 'Cancelled',
  blocked: 'Access denied',
  skipped: 'Skipped',
} as const;
const runSourceLabel = {
  manual: 'Started by hand',
  webhook: 'Started by webhook',
  schedule: 'Started by schedule',
  event: 'Started by event',
  provider: 'Started by connected app',
  github: 'Started by GitHub event',
  gmail: 'Started by Gmail message',
  record: 'Started by record date',
  row: 'Started by row change',
  retry: 'Retried from failed run',
} as const;
const formatTime = (value: string) => formatWorkflowTime(value);
function formatDuration(startedAt: string, finishedAt: string) {
  const seconds = Math.max(0, Math.round((Date.parse(finishedAt) - Date.parse(startedAt)) / 1000));
  if (seconds < 60) return `${seconds} sec`;
  const minutes = Math.floor(seconds / 60),
    remainingSeconds = seconds % 60;
  if (minutes < 60) return `${minutes} min ${remainingSeconds} sec`;
  return `${Math.floor(minutes / 60)} hr ${minutes % 60} min`;
}
function disabledExplanation(workflow: Workflow) {
  if (!workflow.disabledReason && !workflow.activeRevision) return "Draft. It won't run until you activate it.";
  if (!workflow.disabledReason) return 'Disabled. Saving does not activate it.';
  const reason = disabledReasons[workflow.disabledReason];
  return `Disabled automatically because ${reason.explanation(workflow)}. ${workflow.capabilities.manage ? reason.recovery : 'Ask a workflow manager to restore access or update its trigger.'}`;
}
const pendingChanges = (workflow: Workflow) =>
  workflow.enabled && !!workflow.activeRevision && workflow.activeRevision !== workflow.revision;
function pendingSchedule(workflow: Workflow, tableNames: ReadonlyMap<string, string>) {
  if (!pendingChanges(workflow) || !workflow.activeTriggers) return undefined;
  const saved = triggersLine(workflow.definition.triggers, tableNames);
  return saved === triggersLine(workflow.activeTriggers, tableNames) ? undefined : saved;
}
function Count({ value }: { value: number | undefined }) {
  return <span className="min-w-4 text-muted-foreground tabular-nums">{value ?? ''}</span>;
}
const runMark: Record<RunStatus, StatusState> = {
  queued: 'pending',
  running: 'running',
  waiting: 'paused',
  completed: 'success',
  failed: 'error',
  cancelled: 'stopped',
  blocked: 'error',
  skipped: 'skipped',
};
function HumanResponse({ disabled, submit }: { disabled: boolean; submit: (output: unknown) => void }) {
  const [text, setText] = useState(''),
    [advanced, setAdvanced] = useState(false),
    [error, setError] = useState(false);
  return (
    <div className="space-y-2">
      <Label>
        {advanced ? 'Response JSON' : 'Decision or comment'}
        <Textarea value={text} disabled={disabled} onChange={event => setText(event.target.value)} />
      </Label>
      {error && <p role="alert">Enter a valid JSON response.</p>}
      <div className="flex flex-wrap gap-2">
        {!advanced && (
          <>
            <Button disabled={disabled} onClick={() => submit({ approved: true, comment: text })}>
              Approve request
            </Button>
            <Button variant="outline" disabled={disabled} onClick={() => submit({ approved: false, comment: text })}>
              Decline request
            </Button>
          </>
        )}
        <Button
          variant="outline"
          disabled={disabled || !text.trim()}
          onClick={() => {
            try {
              const output: unknown = advanced ? JSON.parse(text) : { response: text };
              setError(false);
              submit(output);
            } catch {
              setError(true);
            }
          }}
        >
          Submit response
        </Button>
        <Button
          variant="ghost"
          disabled={disabled}
          onClick={() => {
            setAdvanced(!advanced);
            setError(false);
          }}
        >
          {advanced ? 'Use ordinary response' : 'Advanced JSON response'}
        </Button>
      </div>
    </div>
  );
}
