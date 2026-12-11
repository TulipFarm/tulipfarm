import { useId, useState } from 'react';
import { GlobeIcon, MoreIcon } from '@tulipfarm/icons';
import { Alert, AlertDescription } from '@tulipfarm/sprout/alert';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogTitle,
} from '@tulipfarm/sprout/alert-dialog';
import { Badge } from '@tulipfarm/sprout/badge';
import { Button } from '@tulipfarm/sprout/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from '@tulipfarm/sprout/dropdown-menu';
import { Input } from '@tulipfarm/sprout/input';
import { PageContent } from '@tulipfarm/sprout/page-content';
import { PageHeader } from '@tulipfarm/sprout/page-header';
import { RefreshingIndicator } from '@/components/read-feedback';
import { RecordList } from '@tulipfarm/sprout/record-list';
import { StatePanel } from '@tulipfarm/sprout/state-panel';
import { workspaceRoute } from '@/router';
import { useFeatureScope } from '@/lib/query';
import { useOwnMembership } from '@/features/governance/queries';
import { describedBy, Labelled } from '@/features/secrets/fields';
import { type People } from '@/features/secrets/grants-editor';
import { useMemberDirectory } from '@/features/secrets/queries';
import { ConfirmDeleteDialog, DialogForm, FormDialog, GrantsSharingDialog } from '@/features/secrets/resource-dialogs';
import {
  browserLoginErrorMessage,
  useBrowserLoginChanges,
  useBrowserLogins,
  useBrowserLoginsApi,
  useBrowserProfile,
  type BrowserLoginSummary,
} from '@/features/browser/logins';

type Action = { kind: 'rename' | 'sharing' | 'delete'; login: BrowserLoginSummary };
type ProfileBusy = { kind: 'share' | 'remove'; site: string };

export function BrowserLoginsSettingsPage() {
  const { workspace } = workspaceRoute.useRouteContext();
  return (
    <PageContent>
      <PageHeader
        titleId="browser-logins-heading"
        focusable
        title="Browser logins"
        description="Your chats automatically remember your sign-ins like a personal browser. Share any site with teammates or manage saved logins for agent runs here."
      />
      <Logins workspaceId={workspace.id} />
    </PageContent>
  );
}

function sharingLabel(login: BrowserLoginSummary, you: string) {
  if (login.grants.some(grant => grant.grantee.kind === 'workspace')) return 'Everyone';
  if (login.grants.length) return `Shared with ${login.grants.length}`;
  return login.ownerMembershipId === you ? 'Just you' : null;
}

function formatDate(value: string) {
  return new Date(value).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
}

function Logins({ workspaceId }: { workspaceId: string }) {
  const scope = useFeatureScope();
  const you = scope.kind === 'workspace' ? scope.membershipId : '';
  const read = useBrowserLogins(workspaceId);
  const profileRead = useBrowserProfile(workspaceId);
  const api = useBrowserLoginsApi(workspaceId);
  const changes = useBrowserLoginChanges();
  const directory = useMemberDirectory(workspaceId);
  const membership = useOwnMembership(workspaceId);
  const [action, setAction] = useState<Action | null>(null);
  const [profileBusy, setProfileBusy] = useState<ProfileBusy | null>(null);
  const [profileError, setProfileError] = useState<string | null>(null);
  const [clearingProfile, setClearingProfile] = useState(false);
  const members = directory.state.kind === 'ready' ? directory.state.data : [];
  const people: People = {
    you,
    name: id => (id === you ? 'You' : (members.find(member => member.id === id)?.name ?? 'A former member')),
    members: members.map(member => ({ id: member.id, name: member.name })),
    teams: membership.state.kind === 'ready' ? membership.state.data.teams : [],
  };
  const logins = read.state.kind === 'ready' ? read.state.data.logins : [];
  const status = read.state.kind === 'loading' ? 'loading' : read.state.kind === 'ready' ? 'ready' : 'error';
  const profileSites = profileRead.state.kind === 'ready' ? profileRead.state.data.sites : [];
  const profileSavedAt = profileRead.state.kind === 'ready' ? profileRead.state.data.savedAt : null;
  const profileStatus =
    profileRead.state.kind === 'loading' ? 'loading' : profileRead.state.kind === 'ready' ? 'ready' : 'error';
  const close = () => setAction(null);

  const runProfileAction = async (busy: ProfileBusy, work: () => Promise<void>) => {
    setProfileBusy(busy);
    setProfileError(null);
    try {
      await work();
      await changes.changed();
    } catch (failure) {
      setProfileError(browserLoginErrorMessage(failure));
    } finally {
      setProfileBusy(null);
    }
  };

  const shareFromProfile = (site: string) =>
    runProfileAction({ kind: 'share', site }, async () => {
      const created = await api.shareProfileSite({ name: `${site} login`, site });
      setAction({ kind: 'sharing', login: created });
    });

  const removeFromProfile = (site: string) =>
    runProfileAction({ kind: 'remove', site }, () => api.removeProfileSite(site).then(() => undefined));

  return (
    <div className="space-y-6 pb-20">
      <section aria-labelledby="personal-browser-heading" className="space-y-3">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div>
            <h2 id="personal-browser-heading" className="text-sm font-medium text-foreground">
              Your personal browser
            </h2>
            <p className="text-xs text-muted-foreground">
              Sites you sign in to in chat are saved automatically for your future chats. Share any site to let
              teammates or agent runs use it.
            </p>
          </div>
          {profileSites.length > 0 && (
            <Button
              variant="outline"
              size="sm"
              disabled={profileBusy !== null}
              onClick={() => setClearingProfile(true)}
            >
              Clear browser data
            </Button>
          )}
        </div>
        {profileError && (
          <Alert variant="destructive">
            <AlertDescription>{profileError}</AlertDescription>
          </Alert>
        )}
        <RecordList
          items={profileSites.map(site => ({ id: site, title: site, site }))}
          label="Personal browser sites"
          status={profileStatus}
          error="Couldn’t load your personal browser sites. Check your connection."
          onRetry={() => void profileRead.refresh()}
          empty={
            <StatePanel
              kind="empty"
              heading="h3"
              icon={GlobeIcon}
              title="No sites saved in your personal browser yet"
              description="Sign in to any website during a chat and it will stay signed in here automatically."
            />
          }
          renderTitle={item => <span className="font-mono text-sm font-medium">{item.site}</span>}
          badges={() => <Badge variant="outline">Just you</Badge>}
          values={() => (profileSavedAt ? [{ label: 'Last updated', value: formatDate(profileSavedAt) }] : [])}
          renderActions={item => {
            const sharing = profileBusy?.kind === 'share' && profileBusy.site === item.site;
            const removing = profileBusy?.kind === 'remove' && profileBusy.site === item.site;
            return (
              <div className="flex items-center gap-2">
                <Button
                  variant="outline"
                  size="sm"
                  disabled={profileBusy !== null}
                  aria-busy={sharing}
                  onClick={() => void shareFromProfile(item.site)}
                >
                  {sharing ? 'Sharing…' : 'Share'}
                </Button>
                <Button
                  variant="ghost"
                  size="sm"
                  disabled={profileBusy !== null}
                  aria-busy={removing}
                  onClick={() => void removeFromProfile(item.site)}
                >
                  {removing ? 'Removing…' : 'Remove'}
                </Button>
              </div>
            );
          }}
        />
      </section>

      <section aria-labelledby="shared-logins-heading" className="space-y-3">
        <div>
          <h2 id="shared-logins-heading" className="text-sm font-medium text-foreground">
            Saved &amp; shared logins
          </h2>
          <p className="text-xs text-muted-foreground">
            Logins you explicitly saved or shared with teammates, teams, or agent runs.
          </p>
        </div>
        {read.state.kind === 'ready' && read.state.refreshing && (
          <RefreshingIndicator label="Refreshing browser logins…" />
        )}
        <RecordList
          items={logins.map(login => ({ ...login, title: login.name }))}
          label="Browser logins"
          status={status}
          error="Couldn’t load your browser logins. Check your connection."
          onRetry={() => void read.refresh()}
          empty={
            <StatePanel
              kind="empty"
              heading="h3"
              icon={GlobeIcon}
              title="No saved or shared logins yet"
              description="Share a site from your personal browser above, or choose Save & share login from a chat’s browser."
            />
          }
          renderTitle={login => (
            <span className="flex min-w-0 flex-wrap items-baseline gap-x-2">
              <span>{login.name}</span>
              <span className="font-mono text-xs font-normal text-muted-foreground">{login.site}</span>
            </span>
          )}
          badges={login => {
            const sharing = sharingLabel(login, you);
            return (
              <>
                {login.status === 'suspended' && <Badge variant="warning">Owner left</Badge>}
                {login.status === 'needs-sign-in' && <Badge variant="warning">Signed out</Badge>}
                {sharing && <Badge variant="outline">{sharing}</Badge>}
              </>
            );
          }}
          values={login => [
            { label: 'Owner', value: people.name(login.ownerMembershipId) },
            { label: 'Last used', value: login.lastUsedAt ? formatDate(login.lastUsedAt) : 'Never' },
            ...(login.status === 'needs-sign-in' && login.canManage
              ? [{ label: 'To fix', value: 'Use it in a chat, sign in again in the browser, then tell the agent' }]
              : []),
          ]}
          renderActions={login =>
            login.canManage ? (
              <DropdownMenu>
                <DropdownMenuTrigger
                  render={<Button variant="ghost" size="icon-sm" aria-label={`Actions for ${login.name}`} />}
                >
                  <MoreIcon size="md" aria-hidden="true" />
                </DropdownMenuTrigger>
                <DropdownMenuContent align="end">
                  <DropdownMenuGroup>
                    <DropdownMenuItem onClick={() => setAction({ kind: 'rename', login })}>Rename</DropdownMenuItem>
                    {login.status !== 'suspended' && (
                      <DropdownMenuItem onClick={() => setAction({ kind: 'sharing', login })}>
                        Change who can use it
                      </DropdownMenuItem>
                    )}
                    <DropdownMenuItem onClick={() => setAction({ kind: 'delete', login })}>Delete</DropdownMenuItem>
                  </DropdownMenuGroup>
                </DropdownMenuContent>
              </DropdownMenu>
            ) : null
          }
        />
      </section>
      {clearingProfile && <ClearProfileDialog workspaceId={workspaceId} close={() => setClearingProfile(false)} />}
      {action?.kind === 'rename' && <RenameDialog workspaceId={workspaceId} login={action.login} close={close} />}
      {action?.kind === 'sharing' && (
        <SharingDialog workspaceId={workspaceId} login={action.login} people={people} close={close} />
      )}
      {action?.kind === 'delete' && <DeleteDialog workspaceId={workspaceId} login={action.login} close={close} />}
    </div>
  );
}

function ClearProfileDialog({ workspaceId, close }: { workspaceId: string; close: () => void }) {
  const api = useBrowserLoginsApi(workspaceId);
  const change = useChange(close);
  return (
    <AlertDialog
      open
      onOpenChange={open => {
        if (!open && !change.sending) close();
      }}
    >
      <AlertDialogContent>
        <AlertDialogTitle>Clear personal browser data</AlertDialogTitle>
        <AlertDialogDescription>
          This signs you out of every site saved in your personal browser. Saved and shared logins are not affected.
        </AlertDialogDescription>
        {change.error && (
          <Alert variant="destructive">
            <AlertDescription>{change.error}</AlertDescription>
          </Alert>
        )}
        <AlertDialogFooter>
          <AlertDialogCancel disabled={change.sending}>Cancel</AlertDialogCancel>
          <AlertDialogAction
            variant="destructive"
            disabled={change.sending}
            aria-busy={change.sending}
            onClick={event => {
              event.preventDefault();
              void change.run(() => api.clearProfile());
            }}
          >
            {change.sending ? 'Clearing…' : 'Clear browser data'}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

function useChange(close: () => void) {
  const changes = useBrowserLoginChanges();
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);
  return {
    sending,
    error,
    clear: () => setError(null),
    run: async (change: () => Promise<unknown>) => {
      if (sending) return;
      setSending(true);
      setError(null);
      try {
        await change();
        await changes.changed();
        close();
      } catch (failure) {
        setError(browserLoginErrorMessage(failure));
      } finally {
        setSending(false);
      }
    },
  };
}

function RenameDialog({
  workspaceId,
  login,
  close,
}: {
  workspaceId: string;
  login: BrowserLoginSummary;
  close: () => void;
}) {
  const api = useBrowserLoginsApi(workspaceId);
  const change = useChange(close);
  const id = useId();
  const [name, setName] = useState(login.name);
  const [checked, setChecked] = useState(false);
  const nameError = checked && !name.trim() ? 'Enter a name.' : null;
  return (
    <FormDialog title={`Rename ${login.name}`} close={close} locked={change.sending}>
      <DialogForm
        submitLabel="Save"
        sending={change.sending}
        error={change.error}
        close={close}
        onSubmit={() => {
          setChecked(true);
          if (name.trim()) void change.run(() => api.rename(login.id, name.trim()));
        }}
      >
        <Labelled id={`${id}-name`} label="Name" error={nameError}>
          <Input
            id={`${id}-name`}
            value={name}
            maxLength={80}
            autoComplete="off"
            aria-invalid={!!nameError}
            aria-describedby={describedBy(`${id}-name`, null, nameError)}
            disabled={change.sending}
            onChange={event => {
              change.clear();
              setName(event.target.value);
            }}
          />
        </Labelled>
      </DialogForm>
    </FormDialog>
  );
}

function SharingDialog({
  workspaceId,
  login,
  people,
  close,
}: {
  workspaceId: string;
  login: BrowserLoginSummary;
  people: People;
  close: () => void;
}) {
  const api = useBrowserLoginsApi(workspaceId);
  const change = useChange(close);
  return (
    <GrantsSharingDialog
      workspaceId={workspaceId}
      name={login.name}
      initialGrants={login.grants}
      owner={login.ownerMembershipId}
      people={people}
      description={`Their agents act on ${login.site} with this account.`}
      roles={{
        use: { label: 'Can use', hint: 'In their chats' },
        manage: { label: 'Can manage', hint: 'Also rename, share or delete it' },
      }}
      sending={change.sending}
      error={change.error}
      locked={change.sending}
      onClearError={change.clear}
      onSave={grants => void change.run(() => api.share(login.id, grants))}
      close={close}
    />
  );
}

function DeleteDialog({
  workspaceId,
  login,
  close,
}: {
  workspaceId: string;
  login: BrowserLoginSummary;
  close: () => void;
}) {
  const api = useBrowserLoginsApi(workspaceId);
  const change = useChange(close);
  return (
    <ConfirmDeleteDialog
      title={`Delete ${login.name}?`}
      description="It’s removed for everyone it’s shared with. Browsers already signed in with it stay signed in until they close."
      cancelLabel="Keep login"
      confirmLabel="Delete login"
      sending={change.sending}
      error={change.error}
      onConfirm={() => void change.run(() => api.remove(login.id))}
      close={close}
    />
  );
}
