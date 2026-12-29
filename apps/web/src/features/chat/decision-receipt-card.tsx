import { Link } from '@tanstack/react-router';
import { CheckCircleIcon, InfoIcon } from '@tulipfarm/icons';
import { Button } from '@tulipfarm/sprout/button';
import { ReviewCard } from '@tulipfarm/sprout/review-card';
import type { DecisionReceipt, DraftOutcome, DraftView } from '@tulipfarm/agents/draft-contracts';
import { workspaceRoute } from '@/router';
import { draftStatusBadges } from './draft-card-shell';

type Input = DecisionReceipt['input'];

const nouns: Record<Input['of'], [one: string, many: string]> = {
  agent: ['Agent', 'Agents'],
  'agent-archive': ['Agent', 'Agents'],
  'agent-restore': ['Agent', 'Agents'],
  skill: ['Skill', 'Skills'],
  'skill-archive': ['Skill', 'Skills'],
  'skill-restore': ['Skill', 'Skills'],
  workflow: ['Workflow', 'Workflows'],
  'workflow-activation': ['Workflow', 'Workflows'],
  'workflow-archive': ['Workflow', 'Workflows'],
  'workflow-restore': ['Workflow', 'Workflows'],
  'workflow-run-retry': ['Workflow run', 'Workflow runs'],
  'workflow-run-start': ['Workflow run', 'Workflow runs'],
  'workflow-run-cancel': ['Workflow run', 'Workflow runs'],
  project: ['Project', 'Projects'],
  files: ['File', 'Files'],
  'file-share': ['File', 'Files'],
  knowledge: ['Knowledge entry', 'Knowledge entries'],
  memory: ['Memory', 'Memories'],
  'task-comment': ['Comment', 'Comments'],
  row: ['Row', 'Rows'],
};

const changes: Record<Input['change'], [done: string, doing: string]> = {
  create: ['created', 'Creating…'],
  update: ['updated', 'Updating…'],
  delete: ['deleted', 'Deleting…'],
  activate: ['activated', 'Activating…'],
  disable: ['disabled', 'Disabling…'],
  archive: ['archived', 'Archiving…'],
  restore: ['restored', 'Restoring…'],
  retry: ['retried', 'Retrying…'],
  start: ['started', 'Starting…'],
  cancel: ['cancelled', 'Cancelling…'],
  rename: ['renamed', 'Renaming…'],
  move: ['moved', 'Moving…'],
  trash: ['moved to trash', 'Moving to trash…'],
  share: ['shared', 'Sharing…'],
  add: ['added', 'Adding…'],
  remove: ['removed', 'Removing…'],
  edit: ['updated', 'Updating…'],
  forget: ['forgotten', 'Forgetting…'],
};

function countOf(outcome: DraftOutcome | null) {
  switch (outcome?.kind) {
    case 'row':
      return outcome.recordIds?.length ?? 1;
    case 'files':
      return outcome.fileIds.length;
    case 'agent-archive':
    case 'agent-restore':
      return outcome.agentIds.length;
    case 'skill-archive':
    case 'skill-restore':
      return outcome.skillIds.length;
    case 'workflow-archive':
    case 'workflow-restore':
      return outcome.workflowIds.length;
    case 'workflow-run-retry':
      return outcome.runs.length;
    case 'workflow-run-cancel':
      return outcome.runIds.length;
    default:
      return 1;
  }
}

export function DecisionReceiptCard({ draft, receipt }: { draft: DraftView; receipt: DecisionReceipt }) {
  const { workspaceSlug } = workspaceRoute.useParams();
  const { outcome, status } = draft;
  const [done, doing] = changes[receipt.input.change];
  const noun = nouns[receipt.input.of][countOf(outcome) === 1 ? 0 : 1];
  const applied = status === 'saved' || status === 'active';
  const messages: Partial<Record<DraftView['status'], string>> = {
    saved: `${noun} ${done}.`,
    active: `${noun} ${done} and active.`,
    continued: `You continued this ${noun.toLowerCase()} in the builder.`,
    preparing: `Your approval is recorded. ${doing}`,
    dismissed: `Draft dismissed. Nothing was ${done}.`,
    stale: `The ${noun.toLowerCase()} changed after this draft. Nothing was ${done}.`,
    failed: `The ${noun.toLowerCase()} could not be ${done}.`,
  };
  return (
    <ReviewCard
      label={`${noun} change`}
      icon={applied ? <CheckCircleIcon size="md" /> : <InfoIcon size="md" />}
      title={applied ? `${noun} ${done}` : `${noun} change`}
      badge={draftStatusBadges({ doing, done })[status]}
      settled={status !== 'preparing'}
      status={
        <div className="text-sm">
          <p role="status">{messages[status]}</p>
          {outcome?.kind === 'project' && (
            <Button
              variant="link"
              nativeButton={false}
              render={
                <Link
                  to="/$workspaceSlug/projects/$projectId"
                  params={{ workspaceSlug, projectId: outcome.projectId }}
                />
              }
            >
              Open project
            </Button>
          )}
        </div>
      }
    >
      <p className="text-xs text-muted-foreground">
        The details are hidden because you can no longer open something this change used.
      </p>
    </ReviewCard>
  );
}
