import { useMemo, useState, type ReactNode } from 'react';
import { useNavigate } from '@tanstack/react-router';
import { z } from 'zod';
import { withheldOutputSchema, type RunDetail, type Step } from '@tulipfarm/workflows/contracts';
import { Button } from '@tulipfarm/sprout/button';
import { CodeBlock } from '@tulipfarm/sprout/code-block';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@tulipfarm/sprout/collapsible';
import { Skeleton } from '@tulipfarm/sprout/skeleton';
import { StatePanel } from '@tulipfarm/sprout/state-panel';
import { useAssistantName } from '@/features/chat/bud-context';
import { Disclosure } from '@/components/disclosure';
import { RefreshingIndicator } from '@/components/read-feedback';
import type { ReadState } from '@/features/tables/request-state';
import { taskApi } from '@/features/tasks/api';
import { taskReads } from '@/features/tasks/queries';
import { taskStatusLabel } from '@/features/tasks/status';
import { useFeatureRead } from '@/lib/query';
import { workspaceRoute } from '@/router';
import { workflowRequest } from './api';
import { useWorkflowDefinition, useWorkflowRun } from './queries';
import { NamedWorkflowViewer } from './named-viewer';
import { runStepProgress, workflowRunStates } from './run-projection';
import { declinedReceipt, inputErrorNote, runErrorNote, runNote, stepNote, stepStatusLabel } from './run-notes';
import { extractStepFailureMessage } from './failure-guidance';
import { startedByPerson } from './triggers';
import { formatWorkflowTime } from './format-time';
import { runStatusLabel } from './workflow-summary';

export type WorkflowReference =
  | { kind: 'draft'; chatId: string; draftId: string }
  | { kind: 'definition'; workflowId: string; revision: string }
  | { kind: 'run'; workflowId: string; runId: string };
export function WorkflowRead<T>({
  state,
  refresh,
  children,
}: {
  state: ReadState<T>;
  refresh: () => Promise<void>;
  children: (value: T, notice: string | undefined) => ReactNode;
}) {
  if (state.kind === 'loading')
    return (
      <div role="status" aria-label="Loading workflow diagram" className="space-y-3 p-4">
        <Skeleton shape="title" />
        <Skeleton shape="panel" />
        <span className="sr-only">Loading workflow diagram...</span>
      </div>
    );
  if (state.kind !== 'ready')
    return (
      <StatePanel
        kind={state.kind}
        title={state.kind === 'unavailable' ? 'Workflow unavailable' : 'Workflow could not load'}
        description={
          state.kind === 'unavailable'
            ? 'It is missing, or your access to this workflow or its sources changed. The diagram has been cleared.'
            : 'The workflow could not be checked. Retry to load the diagram.'
        }
      >
        <Button variant="outline" onClick={() => void refresh()}>
          Retry loading workflow
        </Button>
      </StatePanel>
    );
  return (
    <>
      {state.refreshing && <RefreshingIndicator label="Refreshing workflow…" />}
      {children(
        state.data,
        state.error ? 'Refresh failed. This is the last checked view, not the latest state.' : undefined,
      )}
    </>
  );
}
export function WorkflowDefinition({
  workspaceId,
  workflowId,
  revision = 'saved',
  surface = 'page',
  navigation,
  header,
}: {
  workspaceId: string;
  workflowId: string;
  revision?: string;
  surface?: 'page' | 'canvas';
  navigation?: ReactNode;
  header?: boolean;
}) {
  const read = useWorkflowDefinition(workspaceId, workflowId, revision);
  const navigate = useNavigate(),
    { workspaceSlug } = workspaceRoute.useParams();
  return (
    <WorkflowRead state={read.state} refresh={read.refresh}>
      {(detail, notice) => (
        <NamedWorkflowViewer
          workspaceId={workspaceId}
          surface={surface}
          view={{
            key: `definition:${workflowId}:${detail.revision}`,
            definition: detail.definition,
            labels: {
              actor: startedByPerson(detail.definition.triggers)
                ? 'the person who starts it'
                : (detail.actor?.name ?? 'an unassigned person'),
            },
            source: revision === 'active' ? 'Active' : 'Saved',
            revisionLabel:
              detail.revision === detail.savedRevision
                ? detail.activeRevision === detail.revision
                  ? 'Live version'
                  : 'Draft changes'
                : detail.revision === detail.activeRevision
                  ? 'Live version'
                  : 'Earlier version',
            ...(notice ? { notice } : {}),
          }}
          navigation={navigation}
          header={header ?? true}
          onRefresh={() => void read.refresh()}
          onEdit={
            detail.canManage && !detail.archived
              ? () =>
                  void navigate({
                    to: '/$workspaceSlug',
                    params: { workspaceSlug },
                    search: { intent: 'edit-workflow', workflowId },
                  })
              : undefined
          }
        />
      )}
    </WorkflowRead>
  );
}
function JsonBlock({ value, filename }: { value: unknown; filename: string }) {
  return (
    <div className="min-w-0 max-w-full">
      <CodeBlock
        code={JSON.stringify(value, null, 2)}
        language="json"
        filename={filename}
        variant="inline"
        lineNumbers={false}
      />
    </div>
  );
}

export function WorkflowRun({
  workspaceId,
  workflowId,
  runId,
  surface = 'page',
  navigation,
}: {
  workspaceId: string;
  workflowId: string;
  runId: string;
  surface?: 'page' | 'canvas';
  navigation?: ReactNode;
}) {
  const read = useWorkflowRun(workspaceId, workflowId, runId);
  return (
    <WorkflowRead state={read.state} refresh={read.refresh}>
      {(detail, notice) => {
        const states = workflowRunStates(detail);
        const { run, definition } = detail;
        return (
          <div className="space-y-3">
            {navigation}
            <div className="space-y-1 text-sm">
              <h3 className="font-medium">
                {runStatusLabel[run.status]} · {definition.name}
              </h3>
              <p className="text-xs text-muted-foreground">
                {run.source} · Created {formatWorkflowTime(run.createdAt)}
                {run.scheduledFor && ` · Scheduled ${formatWorkflowTime(run.scheduledFor)}`}
                {run.startedAt && ` · Started ${formatWorkflowTime(run.startedAt)}`}
                {run.finishedAt && ` · Finished ${formatWorkflowTime(run.finishedAt)}`}
              </p>
              {runNote(run) && <p>{runNote(run)}</p>}
              {run.error && run.status !== 'skipped' && <WorkflowRunError run={run} definition={definition} />}
              {(notice || read.delayed) && <p role="status">{notice ?? 'Automatic checks stopped.'}</p>}
            </div>
            <WorkflowRunSteps run={run} definition={definition}>
              <p className="break-all text-xs text-muted-foreground">Run {run.id}</p>
            </WorkflowRunSteps>
            <Disclosure title="Run diagram">
              <NamedWorkflowViewer
                workspaceId={workspaceId}
                surface={surface}
                view={{
                  key: `run:${workflowId}:${runId}:${detail.run.revision}`,
                  source: 'Run',
                  definition: detail.definition,
                  revisionLabel: 'Definition used by this run',
                  labels: { actor: detail.actor ? detail.actor.name : 'an unavailable person' },
                  ...(notice || read.delayed
                    ? { notice: notice ?? 'Automatic checks stopped. Refresh to check this run again.' }
                    : {}),
                  run: {
                    label: runStatusLabel[detail.run.status],
                    status: detail.run.status,
                    states,
                    note: runNote(detail.run) ?? '',
                  },
                }}
                onRefresh={() => void read.refresh()}
                stepContent={id =>
                  id === '$trigger' ? (
                    <Disclosure title="Run input">
                      <JsonBlock value={detail.run.input} filename="input.json" />
                    </Disclosure>
                  ) : (
                    <RunStepDetail
                      workspaceId={workspaceId}
                      workflowId={workflowId}
                      runId={runId}
                      runStatus={detail.run.status}
                      onRetried={() => void read.refresh()}
                      agent={detail.definition.steps.some(step => step.id === id && step.kind === 'agent')}
                      receipt={detail.run.steps.find(step => step.stepId === id)}
                      error={states[id] === 'failed' ? detail.run.error : null}
                      step={detail.definition.steps.find(step => step.id === id)}
                      input={detail.run.input}
                    />
                  )
                }
              />
            </Disclosure>
          </div>
        );
      }}
    </WorkflowRead>
  );
}
function RunStepDetail({
  workspaceId,
  workflowId,
  runId,
  runStatus,
  onRetried,
  agent,
  receipt,
  error,
  step,
  input,
}: {
  workspaceId: string;
  workflowId: string;
  runId: string;
  runStatus: RunDetail['run']['status'];
  onRetried: () => void;
  agent: boolean;
  receipt: RunDetail['run']['steps'][number] | undefined;
  error: string | null;
  step: Step | undefined;
  input: unknown;
}) {
  const assistantName = useAssistantName();
  const navigate = useNavigate();
  const { workspaceSlug } = workspaceRoute.useParams();
  const [retrying, setRetrying] = useState(false);
  const [retryError, setRetryError] = useState<string | null>(null);
  const stepMessage = extractStepFailureMessage(receipt?.output);
  const retryRun = async () => {
    setRetrying(true);
    setRetryError(null);
    try {
      await workflowRequest(`/workspaces/${workspaceId}/workflows/${workflowId}/runs/${runId}/retry`, 'POST', {});
      onRetried();
    } catch {
      setRetryError('Could not queue retry. Check that the workflow is active and try again.');
    } finally {
      setRetrying(false);
    }
  };
  const failure = error && (
    <div role="alert" className="space-y-2 text-destructive">
      <p>
        {inputErrorNote(error, step ? [step] : [], input) ??
          runErrorNote(error) ??
          'This step could not complete. Check its settings and input, then run the workflow again.'}
      </p>
      {stepMessage && <p className="text-xs text-foreground">{stepMessage}</p>}
      <div className="flex flex-wrap items-center gap-2">
        {(runStatus === 'failed' || runStatus === 'blocked') && (
          <Button size="sm" variant="default" disabled={retrying} onClick={() => void retryRun()}>
            {retrying ? 'Retrying…' : 'Retry from failed step'}
          </Button>
        )}
        <Button
          size="sm"
          variant="outline"
          onClick={() =>
            void navigate({
              to: '/$workspaceSlug',
              params: { workspaceSlug },
              search: {
                intent: 'fix-workflow',
                workflowId,
                runId,
                error,
                ...(step ? { stepId: step.id } : {}),
              },
            })
          }
        >
          Fix with {assistantName}
        </Button>
        <span className="font-mono text-xs">{error}</span>
      </div>
      {retryError && <p className="text-xs text-destructive">{retryError}</p>}
    </div>
  );
  if (!receipt) return failure || null;
  if (withheldOutputSchema.safeParse(receipt.output).success)
    return (
      <div className="space-y-2 text-sm">
        {failure}
        <p>Output hidden because its source access changed.</p>
      </div>
    );
  const task = z.object({ taskId: z.uuid() }).safeParse(receipt.output);
  return (
    <div className="space-y-2 text-sm">
      {failure}
      {receipt.prompt && <p className="whitespace-pre-wrap wrap-anywhere">{receipt.prompt}</p>}
      {receipt.dueAt && (
        <p>Due {new Date(receipt.dueAt).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' })}</p>
      )}
      {stepNote(receipt.output) && <p>{stepNote(receipt.output)}</p>}
      {agent && task.success && <WorkflowTask workspaceId={workspaceId} taskId={task.data.taskId} />}
      {receipt.output !== null && (
        <Disclosure title="Recorded output">
          <JsonBlock value={receipt.output} filename="output.json" />
        </Disclosure>
      )}
    </div>
  );
}

export function WorkflowRunDiagnostics({
  workspaceId,
  workflowId,
  run,
}: {
  workspaceId: string;
  workflowId: string;
  run: RunDetail['run'];
}) {
  const read = useWorkflowDefinition(
    workspaceId,
    run.status === 'failed' || (run.error && inputErrorNote(run.error, [], run.input)) ? workflowId : null,
    run.revision,
  );
  const definition = read.state.kind === 'ready' ? read.state.data.definition : undefined;
  return (
    <>
      {run.error && run.status !== 'skipped' && <WorkflowRunError run={run} definition={definition} />}
      {(run.steps.length > 0 || run.status === 'failed') && <WorkflowRunSteps run={run} definition={definition} />}
    </>
  );
}

function WorkflowRunSteps({
  definition,
  run,
  children,
}: {
  definition: RunDetail['definition'] | undefined;
  run: RunDetail['run'];
  children?: ReactNode;
}) {
  const progress = definition ? runStepProgress({ definition, run }) : null;
  const count = progress?.count ?? run.steps.length;
  const failed = progress?.failedStep;
  const title =
    run.status === 'failed' && !progress
      ? 'Recorded workflow steps'
      : `${count} workflow ${count === 1 ? 'step' : 'steps'}${failed ? ` · failed at step ${failed.ordinal + 1}` : ''}`;
  return (
    <Disclosure title={title} defaultOpen={!!children}>
      <ol className="divide-y divide-border">
        {run.steps.map(step => (
          <li key={step.stepId} className="min-w-0 space-y-1 py-2 text-sm">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="font-medium text-foreground">{step.stepId.replaceAll('_', ' ')}</p>
              <span className="text-xs text-muted-foreground">
                {stepStatusLabel(run.status, step.status, step === declinedReceipt(run))}
              </span>
            </div>
            {stepNote(step.output) && <p className="text-xs text-muted-foreground">{stepNote(step.output)}</p>}
            {step.output !== null && (
              <Collapsible>
                <CollapsibleTrigger render={<Button variant="ghost" size="sm" />}>View output</CollapsibleTrigger>
                <CollapsibleContent>
                  <div className="pt-2">
                    <JsonBlock value={step.output} filename={`${step.stepId}.json`} />
                  </div>
                </CollapsibleContent>
              </Collapsible>
            )}
          </li>
        ))}
        {failed && !run.steps.some(step => step.stepId === failed.id) && (
          <li className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-destructive/40 bg-destructive/5 p-3 text-sm">
            <p className="font-medium text-foreground">{failed.id.replaceAll('_', ' ')}</p>
            <span className="text-xs text-destructive">Failed</span>
          </li>
        )}
      </ol>
      {children}
    </Disclosure>
  );
}

function WorkflowRunError({
  definition,
  run,
}: {
  definition: RunDetail['definition'] | undefined;
  run: RunDetail['run'];
}) {
  let note = run.error ? runErrorNote(run.error) : null;
  if (run.error && definition) {
    const states = workflowRunStates({ definition, run });
    const steps = definition.steps.filter(step => states[step.id] === 'failed');
    note = inputErrorNote(run.error, steps, run.input) ?? note;
  }
  return (
    <p role="alert" className="text-sm text-destructive">
      {note ?? 'The run could not complete. Check the recorded steps for details.'}
      {!note && <span className="block font-mono text-xs">{run.error}</span>}
    </p>
  );
}
function WorkflowTask({ workspaceId, taskId }: { workspaceId: string; taskId: string }) {
  const api = useMemo(() => taskApi(workspaceId), [workspaceId]);
  const read = useFeatureRead(taskReads.summary(api, taskId));
  const navigate = useNavigate(),
    { workspaceSlug } = workspaceRoute.useParams();
  return read.state.kind === 'ready' ? (
    <div>
      <p>Agent task: {taskStatusLabel(read.state.data)}</p>
      <Button
        variant="link"
        size="sm"
        onClick={() => void navigate({ to: '/$workspaceSlug/agent-tasks/$taskId', params: { workspaceSlug, taskId } })}
      >
        Open agent task
      </Button>
    </div>
  ) : read.state.kind === 'loading' ? (
    <p role="status" className="sr-only">
      Checking linked task...
    </p>
  ) : (
    <div>
      <p>
        {read.state.kind === 'unavailable'
          ? 'The linked private task is unavailable with your access.'
          : 'The linked task could not load. Retry to check its status.'}
      </p>
      <Button size="sm" variant="ghost" onClick={() => void read.refresh()}>
        Check task access
      </Button>
    </div>
  );
}
