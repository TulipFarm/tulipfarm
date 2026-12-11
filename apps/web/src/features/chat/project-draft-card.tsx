import { Link } from '@tanstack/react-router';
import { ArchiveIcon, ArchiveUpIcon, FolderIcon } from '@tulipfarm/icons';
import { ReviewRow, ReviewRows } from '@tulipfarm/sprout/review-card';
import { Button } from '@tulipfarm/sprout/button';
import type { ProjectProposal } from '@tulipfarm/agents/draft-contracts';
import { workspaceRoute } from '@/router';
import {
  DraftCardShell,
  DraftTechnicalDetails,
  draftStatusBadges,
  TechnicalDetail,
  type DraftCardSharedProps,
} from './draft-card-shell';

function changeOf(proposal: ProjectProposal) {
  const { current, settings } = proposal.input;
  if (!current) return { verb: 'Create', done: 'created', doing: 'Creating…', icon: <FolderIcon size="md" /> } as const;
  if (settings.archived && !current.archived)
    return { verb: 'Archive', done: 'archived', doing: 'Archiving…', icon: <ArchiveIcon size="md" /> } as const;
  if (!settings.archived && current.archived)
    return { verb: 'Restore', done: 'restored', doing: 'Restoring…', icon: <ArchiveUpIcon size="md" /> } as const;
  return { verb: 'Update', done: 'updated', doing: 'Updating…', icon: <FolderIcon size="md" /> } as const;
}

function Instructions({ text }: { text: string }) {
  return text ? (
    <span className="whitespace-pre-wrap break-words">{text}</span>
  ) : (
    <span className="text-muted-foreground">None</span>
  );
}

export function ProjectDraftCard({ shared, proposal }: { shared: DraftCardSharedProps; proposal: ProjectProposal }) {
  const { id, draft } = shared;
  const { workspaceSlug } = workspaceRoute.useParams();
  const { current, settings, expectedRevision } = proposal.input;
  const change = changeOf(proposal);
  const renamed = current !== null && current.name !== settings.name;
  const instructionsChanged = (current?.instructions ?? '') !== settings.instructions;
  const badge = draftStatusBadges({ doing: change.doing, done: change.done });
  return (
    <DraftCardShell
      shared={shared}
      label={`Review project ${change.verb.toLowerCase()}`}
      icon={change.icon}
      title={`${change.verb} “${current?.name ?? settings.name}”`}
      badge={badge[draft.status]}
      saveLabel={`${change.verb} project`}
      saveVariant={change.verb === 'Archive' ? 'destructive' : 'default'}
      statusMessages={{
        stale: `${current ? 'The project changed after this draft.' : 'A project with this draft’s ID already exists.'} Nothing was ${change.done}. Ask chat for a fresh draft.`,
        failed: `The project could not be ${change.done}. Ask chat to retry.`,
        preparing: `Your approval is recorded. ${change.doing}`,
        saved: `Project ${change.done}.`,
        savedExtra:
          draft.outcome?.kind === 'project' ? (
            <Button
              variant="link"
              nativeButton={false}
              render={
                <Link
                  to="/$workspaceSlug/projects/$projectId"
                  params={{ workspaceSlug, projectId: draft.outcome.projectId }}
                />
              }
            >
              Open project
            </Button>
          ) : undefined,
        dismissed: `Draft dismissed. Nothing was ${change.done}.`,
      }}
    >
      <ReviewRows>
        {renamed ? (
          <>
            <ReviewRow label="Current name">
              <span className="break-words">{current.name}</span>
            </ReviewRow>
            <ReviewRow label="New name">
              <span className="break-words">{settings.name}</span>
            </ReviewRow>
          </>
        ) : (
          <ReviewRow label="Name">
            <span className="break-words">{settings.name}</span>
          </ReviewRow>
        )}
        {instructionsChanged && current && (
          <ReviewRow label="Current instructions">
            <Instructions text={current.instructions} />
          </ReviewRow>
        )}
        {(instructionsChanged || !current) && (
          <ReviewRow label={current ? 'New instructions' : 'Instructions'}>
            <Instructions text={settings.instructions} />
          </ReviewRow>
        )}
      </ReviewRows>
      {change.verb === 'Archive' && (
        <p className="text-xs text-muted-foreground">
          Archiving hides the project from its members’ project lists. Its chats, knowledge and members stay, and a
          manager can restore it later.
        </p>
      )}
      {change.verb === 'Create' && (
        <p className="text-xs text-muted-foreground">You will manage the new project and can invite members later.</p>
      )}
      <DraftTechnicalDetails id={id} digest={draft.digest}>
        <TechnicalDetail term="Project ID">
          {expectedRevision === null ? proposal.targetId : `${proposal.targetId} · Revision ${expectedRevision}`}
        </TechnicalDetail>
      </DraftTechnicalDetails>
    </DraftCardShell>
  );
}
