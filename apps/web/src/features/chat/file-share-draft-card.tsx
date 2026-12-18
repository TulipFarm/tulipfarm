import { ShareIcon } from '@tulipfarm/icons';
import { ReviewRow, ReviewRows } from '@tulipfarm/sprout/review-card';
import type { FileShareProposal } from '@tulipfarm/agents/draft-contracts';
import {
  DraftCardShell,
  DraftTechnicalDetails,
  draftStatusBadges,
  TechnicalDetail,
  type DraftCardSharedProps,
} from './draft-card-shell';

const roles = { viewer: 'Can view', editor: 'Can edit', manager: 'Can manage' } as const;
const badge = draftStatusBadges({ doing: 'Sharing', done: 'shared' });

function People({ names, count, empty }: { names: string[]; count: number; empty: string }) {
  if (count === 0) return <span className="text-muted-foreground">{empty}</span>;
  const more = count - names.length;
  return (
    <span className="break-words">
      {names.join(', ')}
      {more > 0 && <span className="text-muted-foreground"> and {more} more</span>}
    </span>
  );
}

export function FileShareDraftCard({
  shared,
  proposal,
}: {
  shared: DraftCardSharedProps;
  proposal: FileShareProposal;
}) {
  const { id, draft } = shared;
  const { file, role, subjects, excluded, before, added } = proposal.input;
  return (
    <DraftCardShell
      shared={shared}
      label="Review file sharing"
      icon={<ShareIcon size="md" />}
      title={`Share “${file.name}”`}
      badge={badge[draft.status]}
      saveLabel="Share"
      statusMessages={{
        stale: `Who can open this ${file.kind} changed after this draft. Nothing was shared. Ask chat for a fresh draft.`,
        failed: 'Nothing was shared. Ask chat to retry.',
        preparing: 'Your approval is recorded. Sharing…',
        saved: `Shared. To stop sharing, open the ${file.kind} in Files.`,
        dismissed: 'Draft dismissed. Nothing was shared.',
      }}
    >
      <ReviewRows>
        <ReviewRow label={file.kind === 'folder' ? 'Folder' : 'File'}>
          <span className="break-words">{file.name}</span>
        </ReviewRow>
        <ReviewRow label="Share with">
          <ul className="space-y-1">
            {subjects.map(subject => (
              <li key={subject.id} className="break-words">
                {subject.name}
                <span className="text-muted-foreground">
                  {' '}
                  · {subject.kind === 'team' ? 'Team' : 'Person'}
                  {subject.current && `, already ${roles[subject.current].toLowerCase()}`}
                </span>
              </li>
            ))}
          </ul>
        </ReviewRow>
        <ReviewRow label="Role">{roles[role]}</ReviewRow>
        <ReviewRow label="Can open it now">
          <People names={before.names} count={before.count} empty="No one else" />
        </ReviewRow>
        <ReviewRow label="Gets access">
          <People names={added.names} count={added.count} empty="No one new" />
        </ReviewRow>
        {excluded.length > 0 && (
          <ReviewRow label="Left off">
            <ul className="space-y-1">
              {excluded.map(subject => (
                <li key={subject.id} className="break-words">
                  {subject.name}
                  <span className="text-muted-foreground"> · Can’t see some of the information in this plan</span>
                </li>
              ))}
            </ul>
          </ReviewRow>
        )}
      </ReviewRows>
      <p className="text-xs text-muted-foreground">
        This shares only this {file.kind}, not the chat or the folder it’s in.
      </p>
      <DraftTechnicalDetails id={id} digest={draft.digest}>
        <TechnicalDetail term="File ID">{file.id}</TechnicalDetail>
        {proposal.input.planId && <TechnicalDetail term="Plan ID">{proposal.input.planId}</TechnicalDetail>}
      </DraftTechnicalDetails>
    </DraftCardShell>
  );
}
