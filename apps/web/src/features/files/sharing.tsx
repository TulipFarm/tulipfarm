import { useMemo, useState, type ReactNode } from 'react';
import {
  fileRoleSchema,
  type FileDirectory,
  type FileRole,
  type FileSharingContribution,
  type FileSharingSnapshot,
  type FileSubject,
} from '@tulipfarm/files/contracts';
import { Alert, AlertDescription } from '@tulipfarm/sprout/alert';
import { Button } from '@tulipfarm/sprout/button';
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@tulipfarm/sprout/dialog';
import { RefreshingIndicator } from '@/components/read-feedback';
import { SearchField } from '@tulipfarm/sprout/search-field';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
} from '@tulipfarm/sprout/select';
import { Skeleton } from '@tulipfarm/sprout/skeleton';
import { StatePanel } from '@tulipfarm/sprout/state-panel';
import { AudienceAvatar, AudiencePicker, GeneralAccess, type AudienceOption } from '@/components/sharing';
import { failedWrite } from '@/features/tables/request-state';
import { useFeatureRead } from '@/lib/query';
import { fileKeys, fileUrl, roleLabels, useFilesChanges, type FilesApi, type FileSummary } from './api';

type Item = Pick<FileSummary, 'id' | 'name' | 'kind'>;
type Feedback = { kind: 'done' | 'failed'; text: string } | null;
export type FinalFocus = () => HTMLElement | boolean | null;

export function directoryNames(directory: FileDirectory | undefined, self: string) {
  const people = new Map(directory?.members.map(member => [member.membershipId, member]));
  const teams = new Map(directory?.teams.map(team => [team.id, team.name]));
  const person = (id: string) => {
    const name = people.get(id)?.name ?? (directory ? 'Former member' : undefined);
    return id === self ? `${name ?? 'You'} (you)` : name;
  };
  return {
    person,
    subject: (subject: FileSubject) =>
      subject.kind === 'team'
        ? `${teams.get(subject.id) ?? 'Removed team'} (team)`
        : (person(subject.id) ?? 'Workspace member'),
    email: (id: string) => people.get(id)?.email ?? '',
  };
}
type Names = ReturnType<typeof directoryNames>;
const key = (subject: FileSubject) => `${subject.kind}:${subject.id}`;
const abilities: Record<FileRole, string> = { viewer: 'view', editor: 'edit', manager: 'manage' };

export function useDirectory(api: FilesApi, id: string | undefined) {
  return useFeatureRead({
    key: fileKeys.directory(id ?? 'none'),
    enabled: id !== undefined,
    staleTime: 60_000,
    load: signal => api.directory(id ?? '', signal),
  });
}

export async function copyLink(workspaceSlug: string, item: Pick<FileSummary, 'id' | 'kind'>): Promise<Feedback> {
  const url = fileUrl(workspaceSlug, item);
  try {
    await navigator.clipboard.writeText(url);
    return { kind: 'done', text: 'Link copied. Copying a link doesn’t give anyone access.' };
  } catch {
    return { kind: 'failed', text: `Couldn’t copy the link. Copy it here instead: ${url}` };
  }
}

export type SharingInvite = { reason: string; people: { membershipId: string; name: string }[] };

export function SharingDialog({
  api,
  item,
  membershipId,
  workspaceSlug,
  finalFocus,
  onClose,
  invite,
}: {
  api: FilesApi;
  item: Item;
  membershipId: string;
  workspaceSlug: string;
  finalFocus?: FinalFocus;
  onClose: () => void;
  invite?: SharingInvite;
}) {
  const sharing = useFeatureRead({
    key: fileKeys.sharing(item.id),
    staleTime: 0,
    load: signal => api.sharing(item.id, signal),
  });
  const directory = useDirectory(api, item.id);
  const { changed } = useFilesChanges();
  const [pending, setPending] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<Feedback>(null);
  const names = directoryNames(directory.state.kind === 'ready' ? directory.state.data : undefined, membershipId);

  async function save(subjects: FileSubject | FileSubject[], role: FileRole | null, done: string) {
    const list = Array.isArray(subjects) ? subjects : [subjects];
    setPending(list.map(key).join(','));
    setFeedback(null);
    try {
      for (const subject of list) await api.share(item.id, subject, role);
      await changed();
      setFeedback({ kind: 'done', text: done });
    } catch (error) {
      const outcome = failedWrite(null, error);
      if (outcome.kind === 'rejected' && list.length === 1)
        setFeedback({ kind: 'failed', text: `${outcome.message} Access is unchanged.` });
      else {
        setFeedback({
          kind: 'failed',
          text: 'We couldn’t confirm this change. The list shows the last confirmed access.',
        });
        void sharing.refresh();
      }
    } finally {
      setPending(null);
    }
  }

  let body: ReactNode;
  if (sharing.state.kind === 'unavailable' || directory.state.kind === 'unavailable')
    body = (
      <StatePanel
        kind="unavailable"
        heading="h3"
        title="You can’t manage access to this item"
        description="Only its owner and people who can manage it see who has access. Your access may have changed."
      />
    );
  else if (sharing.state.kind === 'error' || directory.state.kind === 'error')
    body = (
      <StatePanel
        kind="error"
        heading="h3"
        title="Couldn’t load access"
        description="Sharing is unchanged. Check your connection and try again."
      >
        <Button
          variant="outline"
          onClick={() => {
            void sharing.refresh();
            void directory.refresh();
          }}
        >
          Retry loading access
        </Button>
      </StatePanel>
    );
  else if (sharing.state.kind === 'loading' || directory.state.kind === 'loading')
    body = (
      <div role="status" aria-label="Loading access" className="space-y-3 py-2">
        <Skeleton />
        <Skeleton />
        <Skeleton />
        <span className="sr-only">Loading access…</span>
      </div>
    );
  else
    body = (
      <>
        {(sharing.state.refreshing || directory.state.refreshing) && (
          <RefreshingIndicator label="Refreshing access…" inline />
        )}
        {invite && (
          <Invitation
            invite={invite}
            snapshot={sharing.state.data}
            busy={pending !== null}
            grant={people =>
              void save(
                people.map(person => ({ kind: 'individual', id: person.membershipId })),
                'viewer',
                `${who(people)} can now view “${item.name}”.`,
              )
            }
          />
        )}
        <Access
          workspaceSlug={workspaceSlug}
          item={item}
          snapshot={sharing.state.data}
          directory={directory.state.data}
          names={names}
          pending={pending}
          save={(subject, role, done) => void save(subject, role, done)}
        />
      </>
    );

  return (
    <Dialog
      open
      onOpenChange={open => {
        if (!open && pending === null) onClose();
      }}
    >
      <DialogContent size="form" finalFocus={finalFocus}>
        <DialogHeader>
          <DialogTitle>
            <span className="wrap-anywhere">Share “{item.name}”</span>
          </DialogTitle>
          <DialogDescription>
            People and teams you add can open this {item.kind}
            {item.kind === 'folder' ? ' and everything inside it' : ''}. Sharing never changes the owner.
          </DialogDescription>
        </DialogHeader>
        <div className="-mx-4 min-h-0 space-y-4 overflow-y-auto px-4 pb-1">
          {body}
          {pending !== null && (
            <p role="status" className="text-sm text-muted-foreground">
              Saving access…
            </p>
          )}
          {feedback?.kind === 'failed' && (
            <Alert variant="destructive">
              <AlertDescription>{feedback.text}</AlertDescription>
            </Alert>
          )}
          {feedback?.kind === 'done' && (
            <p role="status" className="text-sm text-foreground">
              {feedback.text}
            </p>
          )}
        </div>
        <DialogFooter>
          <Button variant="outline" onClick={() => void copyLink(workspaceSlug, item).then(setFeedback)}>
            Copy link
          </Button>
          <Button disabled={pending !== null} onClick={onClose}>
            Done
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

const who = (people: SharingInvite['people']) =>
  people.length === 1
    ? (people[0]?.name ?? '1 person')
    : people.length === 2
      ? `${people[0]?.name} and ${people[1]?.name}`
      : `${people.length} people`;

function Invitation({
  invite,
  snapshot,
  busy,
  grant,
}: {
  invite: SharingInvite;
  snapshot: FileSharingSnapshot;
  busy: boolean;
  grant: (people: SharingInvite['people']) => void;
}) {
  const open = new Set(snapshot.effectiveAudience.map(member => member.membershipId));
  const remaining = invite.people.filter(person => !open.has(person.membershipId));
  if (!remaining.length)
    return (
      <p role="status" className="text-sm text-foreground">
        Everyone {invite.reason} can open it now.
      </p>
    );
  return (
    <section aria-labelledby="sharing-invite" className="space-y-2 rounded-lg border px-3 py-3">
      <h3 id="sharing-invite" className="text-sm font-medium text-foreground">
        {remaining.length === 1 ? '1 person' : `${remaining.length} people`} {invite.reason} can’t open it
      </h3>
      <p className="text-sm text-muted-foreground wrap-anywhere">{remaining.map(person => person.name).join(', ')}</p>
      <Button variant="outline" size="sm" disabled={busy} onClick={() => grant(remaining)}>
        {remaining.length === 1 ? `Let ${remaining[0]?.name} view it` : `Let all ${remaining.length} view it`}
      </Button>
    </section>
  );
}

const filterThreshold = 5;
const removeValue = '__remove__';

function Access({
  workspaceSlug,
  item,
  snapshot,
  directory,
  names,
  pending,
  save,
}: {
  workspaceSlug: string;
  item: Item;
  snapshot: FileSharingSnapshot;
  directory: FileDirectory;
  names: Names;
  pending: string | null;
  save: (subject: FileSubject, role: FileRole | null, done: string) => void;
}) {
  const busy = pending !== null;
  const [filterQuery, setFilterQuery] = useState('');

  const pickerOptions = useMemo<AudienceOption[]>(() => {
    const taken = new Set(snapshot.directGrants.map(grant => key(grant.subject)));
    taken.add(key({ kind: 'individual', id: snapshot.creator.membershipId }));
    const teamOptions: AudienceOption[] = directory.teams
      .filter(team => !taken.has(key({ kind: 'team', id: team.id })))
      .map(team => ({
        key: `team:${team.id}`,
        id: team.id,
        kind: 'team',
        label: team.name,
      }));
    const memberOptions: AudienceOption[] = directory.members
      .filter(member => !taken.has(key({ kind: 'individual', id: member.membershipId })))
      .map(member => ({
        key: `person:${member.membershipId}`,
        id: member.membershipId,
        kind: 'person',
        label: member.name,
        subtitle: member.email ?? undefined,
      }));
    return [...teamOptions, ...memberOptions];
  }, [directory.members, directory.teams, snapshot.creator.membershipId, snapshot.directGrants]);

  const directRows = useMemo(() => {
    const teamMap = new Map(directory.teams.map(team => [team.id, team.name]));
    return snapshot.directGrants.map(grant => {
      if (grant.subject.kind === 'team') {
        const name = teamMap.get(grant.subject.id) ?? 'Removed team';
        return { key: key(grant.subject), name, subtitle: 'Team', grant };
      }
      const name = names.person(grant.subject.id) ?? 'Workspace member';
      const email = names.email(grant.subject.id);
      return { key: key(grant.subject), name, subtitle: email || 'Person', grant };
    });
  }, [directory.teams, names, snapshot.directGrants]);

  const visibleDirectRows = useMemo(() => {
    const needle = filterQuery.trim().toLowerCase();
    if (!needle) return directRows;
    return directRows.filter(
      row => row.name.toLowerCase().includes(needle) || row.subtitle.toLowerCase().includes(needle),
    );
  }, [directRows, filterQuery]);

  const groups = snapshot.inherited.reduce<FileSharingContribution[][]>((all, entry) => {
    if (entry.kind === 'ownership') all.push([entry]);
    else all.at(-1)?.push(entry);
    return all;
  }, []);

  const ownerEmail = names.email(snapshot.creator.membershipId);

  return (
    <div className="space-y-5">
      {pickerOptions.length > 0 && (
        <AudiencePicker
          workspaceId={workspaceSlug}
          options={pickerOptions}
          onSelect={option => {
            const subject: FileSubject =
              option.kind === 'team' ? { kind: 'team', id: option.id } : { kind: 'individual', id: option.id };
            save(subject, 'viewer', `Shared with ${option.label}.`);
          }}
          disabled={busy}
        />
      )}

      <section aria-labelledby="direct-access" className="space-y-3">
        <div className="flex items-center justify-between gap-2">
          <h3 id="direct-access" className="text-sm font-medium text-foreground">
            People with access
          </h3>
          {directRows.length > filterThreshold && (
            <div className="w-48">
              <SearchField
                label="Filter people with access"
                placeholder="Filter"
                value={filterQuery}
                onChange={setFilterQuery}
              />
            </div>
          )}
        </div>
        <ul className="space-y-1">
          <li className="flex min-w-0 items-center justify-between gap-3 py-1.5">
            <div className="flex min-w-0 items-center gap-3">
              <AudienceAvatar
                kind="person"
                id={snapshot.creator.membershipId ?? 'owner'}
                name={names.person(snapshot.creator.membershipId) ?? 'Owner'}
              />
              <div className="min-w-0">
                <p className="truncate text-sm font-medium text-foreground">
                  {names.person(snapshot.creator.membershipId)}
                </p>
                {ownerEmail && <p className="truncate text-xs text-muted-foreground">{ownerEmail}</p>}
              </div>
            </div>
            <span className="shrink-0 text-sm text-muted-foreground">Owner</span>
          </li>
          {visibleDirectRows.map(row => (
            <li key={row.key} className="flex min-w-0 items-center justify-between gap-3 py-1.5">
              <div className="flex min-w-0 items-center gap-3">
                <AudienceAvatar
                  kind={row.grant.subject.kind === 'team' ? 'team' : 'person'}
                  id={row.grant.subject.id}
                  name={row.name}
                />
                <div className="min-w-0">
                  <p className="truncate text-sm font-medium text-foreground" title={row.name}>
                    {row.name}
                  </p>
                  <p className="truncate text-xs text-muted-foreground">{row.subtitle}</p>
                </div>
              </div>
              <div className="shrink-0">
                <Select<string>
                  value={row.grant.role}
                  disabled={busy}
                  onValueChange={value => {
                    if (!value) return;
                    if (value === removeValue) {
                      save(row.grant.subject, null, `Removed access for ${row.name}.`);
                      return;
                    }
                    const next = fileRoleSchema.parse(value);
                    save(row.grant.subject, next, `${row.name} can now ${abilities[next]}.`);
                  }}
                >
                  <SelectTrigger size="sm" aria-label={`Access for ${row.name}`}>
                    <SelectValue>{roleLabels[row.grant.role]}</SelectValue>
                  </SelectTrigger>
                  <SelectContent>
                    {fileRoleSchema.options.map(option => (
                      <SelectItem key={option} value={option}>
                        {roleLabels[option]}
                      </SelectItem>
                    ))}
                    <SelectSeparator />
                    <SelectItem value={removeValue}>Remove access</SelectItem>
                  </SelectContent>
                </Select>
              </div>
            </li>
          ))}
        </ul>
        {directRows.length > 0 && visibleDirectRows.length === 0 && (
          <p className="text-sm text-muted-foreground">No people or teams match your filter.</p>
        )}
      </section>

      {groups.length > 0 && (
        <section aria-labelledby="inherited-access" className="space-y-2">
          <h3 id="inherited-access" className="text-sm font-medium text-foreground">
            Inherited from folders
          </h3>
          {groups.map((group, index) => {
            const source = group[0]?.source;
            return (
              <div key={source?.kind === 'readable' ? source.id : `restricted-${index}`} className="rounded-lg border">
                <p className="truncate border-b px-3 py-2 text-xs font-medium text-muted-foreground">
                  {source?.kind === 'readable' ? `From “${source.name}”` : 'From a folder you can’t open'}
                </p>
                <ul className="divide-y">
                  {group.map(entry => {
                    const label =
                      entry.kind === 'ownership'
                        ? (names.person(entry.owner.membershipId) ?? 'Workspace member')
                        : names.subject(entry.grant.subject);
                    return (
                      <li
                        key={entry.kind === 'ownership' ? 'owner' : key(entry.grant.subject)}
                        className="flex min-w-0 items-center justify-between gap-3 px-3 py-2"
                      >
                        <span className="min-w-0 truncate text-sm text-foreground" title={label}>
                          {label}
                        </span>
                        <span className="shrink-0 text-xs text-muted-foreground">
                          {entry.kind === 'ownership' ? 'Folder owner' : roleLabels[entry.grant.role]}
                        </span>
                      </li>
                    );
                  })}
                </ul>
              </div>
            );
          })}
        </section>
      )}

      <GeneralAccess
        restrictedDescription={`Only people and teams with access can open this ${item.kind}. Copying the link doesn’t grant access.`}
      />
    </div>
  );
}
