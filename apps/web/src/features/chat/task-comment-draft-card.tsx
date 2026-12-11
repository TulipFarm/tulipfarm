import { MessageIcon } from '@tulipfarm/icons';
import type { TaskCommentProposal } from '@tulipfarm/agents/draft-contracts';
import { DraftCardShell, draftStatusBadges, type DraftCardSharedProps } from './draft-card-shell';

const badge = draftStatusBadges({ doing: 'Posting', done: 'posted', stale: 'Task gone' });

export function TaskCommentDraftCard({
  shared,
  proposal,
}: {
  shared: DraftCardSharedProps;
  proposal: TaskCommentProposal;
}) {
  const { input } = proposal;
  const files = input.attachments.length;
  return (
    <DraftCardShell
      shared={shared}
      label="Review comment"
      icon={<MessageIcon size="md" />}
      title={`Comment on ${input.key}`}
      badge={badge[shared.draft.status]}
      saveLabel="Post comment"
      staleDismissLabel={null}
      statusMessages={{
        stale: 'The task no longer exists. Nothing was posted.',
        failed: 'Nothing was posted. Ask chat to retry.',
        preparing: 'Posting…',
        saved: `Posted on ${input.key}.`,
        dismissed: 'Nothing was posted.',
      }}
    >
      <div className="max-h-72 overflow-y-auto whitespace-pre-wrap break-words rounded-md border bg-muted/30 p-2 text-sm">
        {input.body}
      </div>
      {files > 0 && (
        <p className="text-xs text-muted-foreground">
          Adds {files === 1 ? 'the file' : `${files} files`} from this chat. Anyone who can see {input.key} can open{' '}
          {files === 1 ? 'it' : 'them'}.
        </p>
      )}
    </DraftCardShell>
  );
}
