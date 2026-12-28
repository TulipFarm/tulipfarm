import { useState } from 'react';
import { Link } from '@tanstack/react-router';
import { MessageResponse } from '@tulipfarm/sprout/message-response';
import { Button } from '@tulipfarm/sprout/button';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@tulipfarm/sprout/collapsible';
import type { TableWorkspace } from '@/features/tables/references';
import { useRowThread } from '@/features/tables/row-thread';
import { AssignmentCheckpoint } from '@/features/tables/assignment-checkpoint';
import { TableRequestError } from '@/features/tables/request-state';
import { GitHubTaskSourceCard } from '@/features/chat/github-investigation-card';
import { taskCredits, type TaskSummary } from '@/features/tasks/api';
import { ExecutionStageBar, executionPhaseFromCard, GroupedExecutionSteps } from '@/features/tasks/execution-steps';
import type { TaskCard } from './api';
import { duration } from '@/lib/elapsed';
import { currentStep, sentence } from './live';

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

type WorkProps = { card: TaskCard; workspace: TableWorkspace; run: TaskSummary | undefined };

function needsApproval(run: TaskSummary | undefined) {
  return run?.status === 'waiting-approval' || (run?.status === 'paused' && run.pauseReason === 'approval');
}

export function CurrentWork({ card, workspace, run, reply }: WorkProps & { reply: () => void }) {
  const activity = card.activity;
  const latest = activity?.run;
  if (card.state === 'waiting') {
    const approval = needsApproval(run);
    const canReply =
      run?.status === 'waiting-clarification' ||
      ((!latest || run?.status === 'completed') && Boolean(activity?.reason));
    return (
      <div className="space-y-3 border-l-2 border-l-warning pl-4">
        <p className="text-base font-medium wrap-anywhere">
          {activity?.reason
            ? sentence(activity.reason)
            : approval
              ? 'Approval needed to continue'
              : run?.status === 'paused'
                ? 'Paused'
                : canReply
                  ? 'Needs answer'
                  : 'Waiting for input'}
        </p>
        {approval && latest ? (
          <Button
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
        ) : canReply ? (
          <div className="flex flex-wrap items-center gap-2">
            <Button variant={card.needsMe ? 'default' : 'outline'} onClick={reply}>
              Reply in thread
            </Button>
            {!card.needsMe && (
              <span className="text-sm text-muted-foreground">Waiting on a task watcher to respond.</span>
            )}
          </div>
        ) : null}
      </div>
    );
  }
  if (card.state === 'done' && activity?.note?.body) return <MessageResponse>{activity.note.body}</MessageResponse>;
  if (card.state === 'working')
    return <p aria-live="polite">{currentStep(run) ?? activity?.reason ?? 'Working on this task…'}</p>;
  if (card.state === 'failed' && activity?.reason)
    return <p className="text-destructive">{sentence(activity.reason)}</p>;
  if (card.state === 'queued') return <p>Waiting for a turn to start.</p>;
  if (!latest && !card.state) return <p>Not started yet.</p>;
  return null;
}

export function AgentWork({
  card,
  tableId,
  workspace,
  run,
  now,
  refresh,
}: WorkProps & {
  tableId: string;
  now: number;
  refresh: () => Promise<void>;
}) {
  const activity = card.activity;
  const latest = activity?.run;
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
  const wallElapsed = latest
    ? (latest.endedAt ? new Date(latest.endedAt).getTime() : now) - new Date(latest.startedAt).getTime()
    : 0;
  const activeMs = run ? Number(run.activeMilliseconds) : 0;
  const displayDuration = activeMs > 0 ? duration(activeMs) : duration(wallElapsed);
  const steps = Math.max(latest?.steps ?? 0, run?.toolCalls ?? 0);
  const completedSteps = run ? run.activity.filter(item => item.status === 'completed').length : 0;
  const credits = run && run.cost.chargedCreditUnits !== '0' ? taskCredits(run.cost.chargedCreditUnits) : null;
  const runs = thread?.runs ?? [];
  const phase = executionPhaseFromCard(card.state, run?.status);
  const waitingApproval = card.state === 'waiting' && needsApproval(run);
  const showRunNow =
    thread?.assignment?.canRunNow && card.state !== 'working' && card.state !== 'queued' && !waitingApproval;

  return (
    <section className="space-y-4" aria-label="Agent work">
      {thread?.assignment && (
        <AssignmentCheckpoint key={card.id} workspaceId={workspace.id} tableId={tableId} rowId={card.id} />
      )}
      {(latest || showRunNow || !card.state) && (
        <div className="space-y-3 border-t pt-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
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
