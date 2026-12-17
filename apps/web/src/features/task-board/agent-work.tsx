import { useState } from 'react';
import { Link } from '@tanstack/react-router';
import { Badge } from '@tulipfarm/sprout/badge';
import { Button } from '@tulipfarm/sprout/button';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@tulipfarm/sprout/collapsible';
import { Status, type StatusState } from '@tulipfarm/sprout/status';
import type { TableWorkspace } from '@/features/tables/references';
import { useRowThread } from '@/features/tables/row-thread';
import { TableRequestError } from '@/features/tables/request-state';
import { GitHubTaskSourceCard } from '@/features/chat/github-investigation-card';
import { taskCredits, type TaskSummary } from '@/features/tasks/api';
import { ExecutionStageBar, executionPhaseFromCard, GroupedExecutionSteps } from '@/features/tasks/execution-steps';
import type { TaskCard } from './api';
import { currentStep, duration, sentence, useAssignmentRun } from './live';

export const stateLabels = {
  queued: 'Queued',
  working: 'Working',
  waiting: 'Waiting for input',
  done: 'Done',
  failed: 'Failed',
} as const;

export function taskStateLabel(card: Pick<TaskCard, 'state' | 'needsMe'>): string {
  if (!card.state) return 'To do';
  if (card.state === 'waiting') return card.needsMe ? 'Waiting for you' : 'Waiting for input';
  return stateLabels[card.state];
}

function agentStage(
  card: Pick<TaskCard, 'state' | 'needsMe'>,
  run: TaskSummary | undefined,
): { label: string; badge: 'secondary' | 'warning' | 'destructive' | 'success' | 'outline'; status: StatusState } {
  if (card.state === 'working') return { label: 'Working', badge: 'secondary', status: 'running' };
  if (card.state === 'queued') return { label: 'Queued', badge: 'secondary', status: 'paused' };
  if (card.state === 'waiting') {
    if (run?.status === 'waiting-approval') return { label: 'Needs approval', badge: 'warning', status: 'warning' };
    if (run?.status === 'waiting-clarification') return { label: 'Needs answer', badge: 'warning', status: 'warning' };
    if (run?.status === 'paused') return { label: 'Paused', badge: 'warning', status: 'paused' };
    return { label: card.needsMe ? 'Waiting for you' : 'Waiting for input', badge: 'warning', status: 'warning' };
  }
  if (card.state === 'failed') return { label: 'Stopped', badge: 'destructive', status: 'error' };
  if (card.state === 'done') return { label: 'Done', badge: 'success', status: 'success' };
  return { label: 'Not started', badge: 'outline', status: 'pending' };
}

export function AgentWork({
  card,
  tableId,
  workspace,
  me,
  now,
  refresh,
}: {
  card: TaskCard;
  tableId: string;
  workspace: TableWorkspace;
  me: string | undefined;
  now: number;
  refresh: () => Promise<void>;
}) {
  const activity = card.activity;
  const latest = activity?.run;
  const run = useAssignmentRun(workspace.id, activity, me);
  const { api, read } = useRowThread(workspace.id, tableId, card.id);
  const thread = read.state.kind === 'ready' ? read.state.data : null;
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const act = async (operation: () => Promise<unknown>) => {
    setBusy(true);
    setError(null);
    try {
      await operation();
      await read.refresh();
      await refresh();
    } catch (failure) {
      setError(failure instanceof TableRequestError ? failure.message : 'The task could not be updated. Try again.');
    } finally {
      setBusy(false);
    }
  };
  const step = currentStep(run);
  const wallElapsed = latest
    ? (latest.endedAt ? new Date(latest.endedAt).getTime() : now) - new Date(latest.startedAt).getTime()
    : 0;
  const activeMs = run ? Number(run.activeMilliseconds) : 0;
  const displayDuration = activeMs > 0 ? duration(activeMs) : duration(wallElapsed);
  const steps = Math.max(latest?.steps ?? 0, run?.toolCalls ?? 0);
  const completedSteps = run ? run.activity.filter(item => item.status === 'completed').length : 0;
  const credits = run && run.cost.chargedCreditUnits !== '0' ? taskCredits(run.cost.chargedCreditUnits) : null;
  const runs = thread?.runs ?? [];
  const stage = agentStage(card, run);
  const phase = executionPhaseFromCard(card.state, run?.status);
  const waitingApproval = card.state === 'waiting' && run?.status === 'waiting-approval';
  const showRunNow =
    thread?.assignment?.canRunNow && card.state !== 'working' && card.state !== 'queued' && !waitingApproval;

  return (
    <section className="space-y-4" aria-label="Agent work">
      <div className="space-y-3 rounded-lg border bg-card p-4">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex items-center gap-2">
            <Badge variant={stage.badge}>
              <Status state={stage.status} size="sm" tooltip={false} aria-hidden="true" />
              {stage.label}
            </Badge>
            {latest && (
              <span className="text-xs text-muted-foreground tabular-nums">
                {activeMs > 0 ? `${displayDuration} active` : displayDuration}
                {' · '}
                {run && run.activity.length > 0
                  ? `${completedSteps}/${run.activity.length} steps`
                  : `${steps} ${steps === 1 ? 'step' : 'steps'}`}
                {credits ? ` · ${credits} credits` : ''}
              </span>
            )}
          </div>
          <div className="flex items-center gap-1.5">
            {run && latest && (
              <Button
                size="sm"
                variant="outline"
                nativeButton={false}
                render={
                  <Link
                    to="/$workspaceSlug/agent-tasks/$taskId"
                    params={{ workspaceSlug: workspace.slug, taskId: latest.taskId }}
                  />
                }
              >
                Full run
              </Button>
            )}
            {showRunNow && (
              <Button size="sm" variant="outline" disabled={busy} onClick={() => void act(api.runNow)}>
                Run now
              </Button>
            )}
          </div>
        </div>
        <ExecutionStageBar phase={phase} hasCompletedSteps={completedSteps > 0} />
      </div>

      {card.state === 'waiting' && (
        <div className="space-y-2.5 rounded-lg border border-border border-l-2 border-l-warning bg-card p-4">
          <p className="text-sm font-medium">
            {waitingApproval
              ? 'Approval needed to continue'
              : card.needsMe
                ? 'Waiting for your input'
                : 'Waiting for input'}
          </p>
          <p className="text-sm text-muted-foreground">
            {activity?.reason ? `${sentence(activity.reason)} ` : ''}
            {card.needsMe
              ? 'Review the current step or reply in the thread to continue.'
              : 'Waiting on a task watcher to respond.'}
          </p>
          {waitingApproval && latest && (
            <div className="pt-1">
              <Button
                size="sm"
                variant="default"
                nativeButton={false}
                render={
                  <Link
                    to="/$workspaceSlug/agent-tasks/$taskId"
                    params={{ workspaceSlug: workspace.slug, taskId: latest.taskId }}
                  />
                }
              >
                Review &amp; approve
              </Button>
            </div>
          )}
        </div>
      )}

      {card.state === 'failed' && activity?.reason && (
        <div className="space-y-1 rounded-lg border border-border border-l-2 border-l-destructive bg-card p-4">
          <p className="text-sm font-medium text-destructive">Run stopped</p>
          <p className="text-sm text-muted-foreground">{sentence(activity.reason)}</p>
        </div>
      )}

      {card.state === 'queued' && (
        <p className="rounded-lg border bg-card p-3.5 text-sm text-muted-foreground">Waiting for a turn to start.</p>
      )}

      {!latest && !card.state && (
        <p className="rounded-lg border bg-card p-3.5 text-sm text-muted-foreground">Not started yet.</p>
      )}

      {card.state === 'working' && step && (
        <div className="rounded-lg border border-border border-l-2 border-l-info bg-card px-4 py-3">
          <p className="text-xs font-medium text-muted-foreground">Currently running</p>
          <p className="mt-1 text-sm font-medium" aria-live="polite">
            {step}
          </p>
        </div>
      )}

      {run && run.activity.length > 0 ? (
        <GroupedExecutionSteps items={run.activity} />
      ) : (
        latest &&
        !run && (
          <p className="rounded-lg border bg-card p-3.5 text-xs text-muted-foreground">
            Step-by-step activity is shown to the person who assigned this agent.
          </p>
        )
      )}

      {activity?.wakeAt && (
        <div className="flex flex-wrap items-center justify-between gap-2 rounded-lg border bg-card px-3.5 py-2.5 text-xs text-muted-foreground">
          <span>
            Checks again{' '}
            {new Date(activity.wakeAt).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}
          </span>
          <Button size="sm" variant="ghost" disabled={busy} onClick={() => void act(api.clearWake)}>
            Clear
          </Button>
        </div>
      )}

      {run && latest && card.state === 'waiting' && (
        <GitHubTaskSourceCard
          workspaceId={workspace.id}
          chatId={latest.taskId}
          slug={workspace.slug}
          disabled={busy}
          picked={() => void refresh()}
          working={false}
        />
      )}

      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}

      {runs.length > 1 && (
        <Collapsible>
          <CollapsibleTrigger render={<Button variant="ghost" size="sm" />}>
            All runs ({runs.length})
          </CollapsibleTrigger>
          <CollapsibleContent>
            <ul className="mt-1 space-y-1 text-xs text-muted-foreground">
              {runs.map(item => (
                <li key={item.taskId}>
                  <Link
                    to="/$workspaceSlug/agent-tasks/$taskId"
                    params={{ workspaceSlug: workspace.slug, taskId: item.taskId }}
                  >
                    {new Date(item.startedAt).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}
                  </Link>{' '}
                  · {item.endedAt ? (item.outcome ?? 'ended') : 'working'}
                </li>
              ))}
            </ul>
          </CollapsibleContent>
        </Collapsible>
      )}
    </section>
  );
}
