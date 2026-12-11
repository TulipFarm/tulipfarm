import { AddIcon, DeleteIcon, EditIcon } from '@tulipfarm/icons';
import { ReviewCard, ReviewRow, ReviewRows } from '@tulipfarm/sprout/review-card';
import type { DraftView, KnowledgeProposal } from '@tulipfarm/agents/draft-contracts';
import {
  DraftCardShell,
  DraftTechnicalDetails,
  draftStatusBadges,
  TechnicalDetail,
  type DraftCardSharedProps,
} from './draft-card-shell';

const operations = {
  add: { verb: 'Add', title: 'Add to Knowledge', done: 'added', doing: 'Adding…', icon: <AddIcon size="md" /> },
  update: { verb: 'Update', title: 'Update', done: 'updated', doing: 'Updating…', icon: <EditIcon size="md" /> },
  remove: {
    verb: 'Remove',
    title: 'Remove from Knowledge',
    done: 'removed',
    doing: 'Removing…',
    icon: <DeleteIcon size="md" />,
  },
} as const;

export function KnowledgeReceiptCard({ draft }: { draft: DraftView }) {
  if (draft.proposal.kind !== 'knowledge-receipt') return null;
  const { operation, entry } = draft.proposal.input;
  const copy = operations[operation];
  return (
    <ReviewCard
      label={`Knowledge ${copy.done}`}
      icon={copy.icon}
      title={entry === 'file' ? 'Knowledge file' : 'Knowledge note'}
      badge={{ label: copy.done[0]!.toUpperCase() + copy.done.slice(1), variant: 'info' }}
      settled
    >
      <p role="status">
        {copy.done[0]!.toUpperCase() + copy.done.slice(1)}
        {operation === 'remove' ? ' from' : ' in'} Knowledge.
      </p>
    </ReviewCard>
  );
}

export function KnowledgeDraftCard({
  shared,
  proposal,
}: {
  shared: DraftCardSharedProps;
  proposal: KnowledgeProposal;
}) {
  const { id, draft } = shared;
  const { input } = proposal;
  const copy = operations[input.operation];
  const name = input.operation === 'update' ? input.previousTitle : input.title;
  const badge = draftStatusBadges({ doing: copy.doing, done: copy.done });
  const content = input.operation === 'remove' ? null : input.content;
  return (
    <DraftCardShell
      shared={shared}
      label={`Review Knowledge ${copy.verb.toLowerCase()}`}
      icon={copy.icon}
      title={input.operation === 'update' ? `Update “${name}”` : `${copy.title}: “${name}”`}
      badge={badge[draft.status]}
      saveLabel={copy.verb}
      saveVariant={input.operation === 'remove' ? 'destructive' : 'default'}
      statusMessages={{
        stale: `This entry or its file changed after this draft. Nothing was ${copy.done}. Ask chat for a fresh draft.`,
        failed: `Nothing was ${copy.done}. Ask chat to retry.`,
        preparing: `Your approval is recorded. ${copy.doing}`,
        saved:
          input.operation === 'remove'
            ? 'Removed from Knowledge.'
            : `${copy.done[0]!.toUpperCase()}${copy.done.slice(1)}. Agents can search it once Knowledge has read it.`,
        dismissed: `Draft dismissed. Nothing was ${copy.done}.`,
      }}
    >
      <ReviewRows>
        {input.operation === 'update' && input.title !== input.previousTitle ? (
          <>
            <ReviewRow label="Current title">
              <span className="break-words">{input.previousTitle}</span>
            </ReviewRow>
            <ReviewRow label="New title">
              <span className="break-words">{input.title}</span>
            </ReviewRow>
          </>
        ) : (
          <ReviewRow label="Title">
            <span className="break-words">{input.title}</span>
          </ReviewRow>
        )}
        {content?.kind === 'file' && (
          <ReviewRow label="File">
            <span className="break-words">{content.fileName}</span>
          </ReviewRow>
        )}
        {content?.kind === 'note' && (
          <ReviewRow label={input.operation === 'update' ? 'New note' : 'Note'}>
            <span className="block max-h-64 overflow-y-auto whitespace-pre-wrap break-words">{content.text}</span>
          </ReviewRow>
        )}
        {input.operation === 'remove' && (
          <ReviewRow label="Kind">{input.entry === 'file' ? 'File from Files' : 'Note'}</ReviewRow>
        )}
      </ReviewRows>
      <p className="text-xs text-muted-foreground">
        {input.operation === 'remove'
          ? input.entry === 'file'
            ? 'Agents stop finding it. The file stays in Files.'
            : 'Agents stop finding this note.'
          : 'Only you and agents acting for you can search your Knowledge.'}
      </p>
      <DraftTechnicalDetails id={id} digest={draft.digest}>
        <TechnicalDetail term="Document ID">{proposal.targetId}</TechnicalDetail>
        {content?.kind === 'file' && <TechnicalDetail term="File ID">{content.fileId}</TechnicalDetail>}
      </DraftTechnicalDetails>
    </DraftCardShell>
  );
}
