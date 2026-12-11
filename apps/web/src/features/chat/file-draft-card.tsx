import { DeleteIcon, EditIcon, FolderIcon, ReplyIcon } from '@tulipfarm/icons';
import { ReviewRow, ReviewRows } from '@tulipfarm/sprout/review-card';
import type { FilesProposal } from '@tulipfarm/agents/draft-contracts';
import {
  DraftCardShell,
  DraftTechnicalDetails,
  draftStatusBadges,
  TechnicalDetail,
  type DraftCardSharedProps,
} from './draft-card-shell';

const changes = {
  rename: { verb: 'Rename', done: 'renamed', doing: 'Renaming…', icon: <EditIcon size="md" /> },
  move: { verb: 'Move', done: 'moved', doing: 'Moving…', icon: <FolderIcon size="md" /> },
  trash: { verb: 'Move to Trash', done: 'moved to Trash', doing: 'Moving to Trash…', icon: <DeleteIcon size="md" /> },
  restore: { verb: 'Restore', done: 'restored', doing: 'Restoring…', icon: <ReplyIcon size="md" /> },
} as const;

const place = (name: string | null, parentId: string | null) =>
  parentId === null ? 'Files' : (name ?? 'A folder you can’t open');

export function FileDraftCard({ shared, proposal }: { shared: DraftCardSharedProps; proposal: FilesProposal }) {
  const { id, draft } = shared;
  const { change, items } = proposal.input;
  const copy = changes[change.kind];
  const noun = items.length === 1 ? `“${items[0]!.name}”` : `${items.length} items`;
  const accessChanges = items.filter(item => item.accessChanges);
  const badge = draftStatusBadges({ doing: copy.doing, done: copy.done });
  return (
    <DraftCardShell
      shared={shared}
      label={`Review file ${copy.verb.toLowerCase()}`}
      icon={copy.icon}
      title={`${copy.verb} ${noun}`}
      badge={badge[draft.status]}
      saveLabel={copy.verb}
      saveVariant={change.kind === 'trash' ? 'destructive' : 'default'}
      statusMessages={{
        stale: `${items.length === 1 ? 'This item' : 'One of these items'} changed after this draft. Nothing was ${copy.done}. Ask chat for a fresh draft.`,
        failed: `Nothing was ${copy.done}. Ask chat to retry.`,
        preparing: `Your approval is recorded. ${copy.doing}`,
        saved: `${items.length === 1 ? 'Item' : 'Items'} ${copy.done}.`,
        dismissed: `Draft dismissed. Nothing was ${copy.done}.`,
      }}
    >
      <ReviewRows>
        {change.kind === 'rename' ? (
          <>
            <ReviewRow label="Current name">
              <span className="break-words">{items[0]!.name}</span>
            </ReviewRow>
            <ReviewRow label="New name">
              <span className="break-words">{change.name}</span>
            </ReviewRow>
          </>
        ) : (
          <ReviewRow label={items.length === 1 ? 'Item' : 'Items'}>
            <ul className="space-y-1">
              {items.map(item => (
                <li key={item.id} className="break-words">
                  {item.name}
                  <span className="text-muted-foreground">
                    {' '}
                    · {item.kind === 'folder' ? 'Folder' : 'File'} in {place(item.parentName, item.parentId)}
                  </span>
                </li>
              ))}
            </ul>
          </ReviewRow>
        )}
        {change.kind === 'move' && (
          <ReviewRow label="Move to">
            <span className="break-words">{place(change.parentName, change.parentId)}</span>
          </ReviewRow>
        )}
      </ReviewRows>
      {accessChanges.length > 0 && (
        <p className="text-xs text-muted-foreground">
          Moving changes who can open{' '}
          {accessChanges.length === 1 ? `“${accessChanges[0]!.name}”` : `${accessChanges.length} of these items`}, or
          something inside. People gain or lose access through the new folder’s sharing.
        </p>
      )}
      {change.kind === 'trash' && (
        <p className="text-xs text-muted-foreground">
          Items in Trash stay restorable. Folders take everything inside them to Trash too.
        </p>
      )}
      {change.kind === 'restore' && (
        <p className="text-xs text-muted-foreground">Items return to the folder they were in.</p>
      )}
      <DraftTechnicalDetails id={id} digest={draft.digest}>
        <TechnicalDetail term={items.length === 1 ? 'File ID' : 'File IDs'}>
          {items.map(item => item.id).join(', ')}
        </TechnicalDetail>
      </DraftTechnicalDetails>
    </DraftCardShell>
  );
}
