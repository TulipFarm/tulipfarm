import { BranchIcon } from '@tulipfarm/icons';
import { ReviewRow, ReviewRows } from '@tulipfarm/sprout/review-card';
import type { WorkflowRunProposal } from '@tulipfarm/agents/draft-contracts';
import {
  DraftCardShell,
  DraftTechnicalDetails,
  draftStatusBadges,
  TechnicalDetail,
  type DraftCardSharedProps,
} from './draft-card-shell';

export function WorkflowRunDraftCard({
  shared,
  proposal,
}: {
  shared: DraftCardSharedProps;
  proposal: WorkflowRunProposal;
}) {
  const { id, draft } = shared;
  if (proposal.kind === 'workflow-run-start') {
    const badge = draftStatusBadges({ doing: 'Starting…', done: 'started' });
    const inputEntries = Object.entries(proposal.input.input);
    return (
      <DraftCardShell
        shared={shared}
        label="Review workflow run"
        icon={<BranchIcon size="md" />}
        title={`Run “${proposal.input.workflowName}”`}
        badge={badge[draft.status]}
        saveLabel="Start run"
        statusMessages={{
          stale: 'This workflow is no longer active. Nothing was started. Ask chat for a fresh draft.',
          failed: 'The workflow run could not be started. Ask chat to retry.',
          preparing: 'Your approval is recorded. Starting run…',
          saved:
            draft.outcome?.kind === 'workflow-run-start'
              ? `Run ${draft.outcome.runId} started.`
              : 'Workflow run started.',
          dismissed: 'Draft dismissed. No run was started.',
        }}
      >
        <ReviewRows>
          <ReviewRow label="Workflow">
            <span className="break-words">{proposal.input.workflowName}</span>
          </ReviewRow>
          {inputEntries.length ? (
            <ReviewRow label="Input">
              <span className="break-words">{JSON.stringify(proposal.input.input)}</span>
            </ReviewRow>
          ) : null}
        </ReviewRows>
        <p className="text-xs text-muted-foreground">
          Starting this workflow runs its active steps with your workspace access.
        </p>
        <DraftTechnicalDetails id={id} digest={draft.digest}>
          <TechnicalDetail term="Workflow ID">{proposal.targetId}</TechnicalDetail>
          {draft.outcome?.kind === 'workflow-run-start' ? (
            <TechnicalDetail term="Run ID">{draft.outcome.runId}</TechnicalDetail>
          ) : null}
        </DraftTechnicalDetails>
      </DraftCardShell>
    );
  }
  const retrying = proposal.kind === 'workflow-run-retry';
  const runs = proposal.input.runs;
  const count = runs.length === 1 ? '1 run' : `${runs.length} runs`;
  const badge = draftStatusBadges(
    retrying ? { doing: 'Retrying…', done: 'retried' } : { doing: 'Cancelling…', done: 'cancelled' },
  );
  const willEnable = retrying && proposal.input.willEnableWorkflow;
  return (
    <DraftCardShell
      shared={shared}
      label={retrying ? 'Review workflow retry' : 'Review workflow cancellation'}
      icon={<BranchIcon size="md" />}
      title={
        retrying
          ? `Retry ${count} of “${proposal.input.workflowName}”`
          : `Cancel ${count} of “${proposal.input.workflowName}”`
      }
      badge={badge[draft.status]}
      saveLabel={retrying ? `Retry ${count}` : `Cancel ${count}`}
      saveVariant={retrying ? 'default' : 'destructive'}
      statusMessages={{
        stale: retrying
          ? 'A run or workflow state changed after this draft. Nothing was retried. Ask chat for a fresh draft.'
          : 'A run finished or changed after this draft. Nothing was cancelled. Ask chat for a fresh draft.',
        failed: retrying
          ? 'The workflow runs could not be retried. Ask chat to try again.'
          : 'The workflow runs could not be cancelled. Ask chat to try again.',
        preparing: retrying ? 'Your approval is recorded. Retrying…' : 'Your approval is recorded. Cancelling…',
        saved: retrying
          ? `${runs.length === 1 ? 'Run retried.' : `${count} retried.`} New runs resume from each run’s last completed step.`
          : `${runs.length === 1 ? 'Run cancelled.' : `${count} cancelled.`}`,
        dismissed: retrying ? 'Draft dismissed. Nothing was retried.' : 'Draft dismissed. Nothing was cancelled.',
      }}
    >
      <ReviewRows>
        <ReviewRow label="Workflow">
          <span className="break-words">{proposal.input.workflowName}</span>
        </ReviewRow>
        {runs.map(item => (
          <ReviewRow key={item.id} label={`Run (${item.status})`}>
            <span className="break-words">
              {item.id}
              {'error' in item && item.error ? ` · ${item.error}` : ''}
            </span>
          </ReviewRow>
        ))}
      </ReviewRows>
      <p className="text-xs text-muted-foreground">
        {retrying
          ? willEnable
            ? 'Retrying resumes each run from its last completed step and will re-enable this disabled workflow.'
            : 'Retrying resumes each failed or blocked run from its last completed step against the current revision.'
          : 'Cancelling stops these unfinished runs. Completed steps are not undone.'}
      </p>
      <DraftTechnicalDetails id={id} digest={draft.digest}>
        <TechnicalDetail term="Workflow ID">{proposal.targetId}</TechnicalDetail>
        {runs.map(item => (
          <TechnicalDetail key={item.id} term={item.id}>
            {`${item.status} · ${item.createdAt}`}
          </TechnicalDetail>
        ))}
        {draft.outcome?.kind === 'workflow-run-retry'
          ? draft.outcome.runs.map(item => (
              <TechnicalDetail key={item.runId} term={`New run for ${item.sourceRunId}`}>
                {item.runId}
              </TechnicalDetail>
            ))
          : null}
      </DraftTechnicalDetails>
    </DraftCardShell>
  );
}
