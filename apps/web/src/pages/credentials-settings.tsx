import { useEffect, useMemo, useState } from 'react';
import { Link } from '@tanstack/react-router';
import {
  AddIcon,
  CalendarClockIcon,
  CheckIcon,
  DeleteIcon,
  EditIcon,
  GlobeIcon,
  InfoIcon,
  KeyIcon,
  LogoutIcon,
  MoreIcon,
  RefreshIcon,
  ShareIcon,
  UserIcon,
} from '@tulipfarm/icons';
import { Alert, AlertDescription } from '@tulipfarm/sprout/alert';
import { Badge } from '@tulipfarm/sprout/badge';
import { Button } from '@tulipfarm/sprout/button';
import { Checkbox } from '@tulipfarm/sprout/checkbox';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@tulipfarm/sprout/dropdown-menu';
import { PageContent } from '@tulipfarm/sprout/page-content';
import { PageHeader } from '@tulipfarm/sprout/page-header';
import { RecordList } from '@tulipfarm/sprout/record-list';
import { SearchField } from '@tulipfarm/sprout/search-field';
import { StatePanel } from '@tulipfarm/sprout/state-panel';
import { ToggleGroup, ToggleGroupItem } from '@tulipfarm/sprout/toggle-group';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/data-grid';
import { RefreshingIndicator } from '@/components/read-feedback';
import { type People } from '@/components/sharing';
import { workspaceRoute } from '@/router';
import { useFeatureScope } from '@/lib/query';
import { useOwnMembership } from '@/features/governance/queries';
import {
  BulkActionDialog,
  DeleteBrowserLoginDialog,
  RenameBrowserLoginDialog,
  ShareBrowserLoginDialog,
  ShareProfileSiteDialog,
  type BulkConfirm,
} from '@/features/browser/login-dialogs';
import {
  browserLoginErrorMessage,
  useBrowserLoginChanges,
  useBrowserLogins,
  useBrowserLoginsApi,
  useBrowserProfile,
  type BrowserLoginSummary,
} from '@/features/browser/logins';
import { secretErrorMessage } from '@/features/secrets/api';
import { destinationHosts, kindLabels, type SecretGrant, type SecretSummary } from '@/features/secrets/contracts';
import { formatDate } from '@/features/secrets/fields';
import {
  useMemberDirectory,
  useSecrets,
  useSecretsApi,
  useSecretsCapabilities,
  useSecretsChanges,
} from '@/features/secrets/queries';
import { AddSecretDialog, SecretDialog, type SecretAction } from '@/features/secrets/secret-dialogs';
import { useAutoReview } from '@/features/settings/use-auto-review';

type TypeFilter = 'all' | 'keys' | 'browser';

type CredentialItem =
  | { id: string; title: string; kind: 'secret'; secret: SecretSummary }
  | { id: string; title: string; kind: 'browser-login'; login: BrowserLoginSummary }
  | { id: string; title: string; kind: 'personal-site'; site: string };

type BrowserAction =
  | { kind: 'rename' | 'sharing' | 'delete'; login: BrowserLoginSummary }
  | { kind: 'share-profile'; site: string };

type ActiveDialog = { source: 'secret'; action: SecretAction } | { source: 'browser'; action: BrowserAction };

export function CredentialsSettingsPage() {
  const { workspace } = workspaceRoute.useRouteContext();
  const secretsCapabilities = useSecretsCapabilities(workspace.id);
  const secretsEnabled = secretsCapabilities.state.kind === 'ready' && secretsCapabilities.state.data.enabled;
  const [dialog, setDialog] = useState<ActiveDialog | null>(null);
  return (
    <PageContent>
      <PageHeader
        titleId="credentials-heading"
        focusable
        title="Credentials"
        description="API keys, passwords, and browser sign-ins agents can use for you."
        actions={
          secretsEnabled ? (
            <Button size="sm" onClick={() => setDialog({ source: 'secret', action: { kind: 'add' } })}>
              <AddIcon size="md" aria-hidden="true" />
              Add credential
            </Button>
          ) : undefined
        }
      />
      <Credentials workspaceId={workspace.id} secretsEnabled={secretsEnabled} dialog={dialog} setDialog={setDialog} />
    </PageContent>
  );
}

function sharingSummary(grants: readonly SecretGrant[], ownerMembershipId: string, you: string) {
  if (grants.some(grant => grant.grantee.kind === 'workspace')) return 'Everyone';
  if (ownerMembershipId !== you) return 'Shared with you';
  if (grants.length) return `Shared with ${grants.length}`;
  return 'Just you';
}

function expiringSoon(secret: SecretSummary) {
  if (!secret.expiresAt) return false;
  const remaining = Date.parse(secret.expiresAt) - Date.now();
  return remaining > 0 && remaining < 7 * 24 * 60 * 60 * 1000;
}

function SiteFavicon({ site }: { site: string }) {
  const domain = site.trim().toLowerCase();
  const [failedDomain, setFailedDomain] = useState<string | null>(null);
  const failed = failedDomain === domain;
  const src = domain ? `https://www.google.com/s2/favicons?domain=${encodeURIComponent(domain)}&sz=64` : '';
  return (
    <span className="flex size-7 shrink-0 items-center justify-center overflow-hidden rounded-md border border-border/60 bg-muted/40 text-muted-foreground">
      {!failed && src ? (
        <img
          src={src}
          alt=""
          width={18}
          height={18}
          className="size-4.5 rounded-xs object-contain"
          loading="lazy"
          referrerPolicy="no-referrer"
          onLoad={event => {
            if (event.currentTarget.naturalWidth <= 16) setFailedDomain(domain);
          }}
          onError={() => setFailedDomain(domain)}
        />
      ) : (
        <GlobeIcon size="sm" aria-hidden="true" />
      )}
    </span>
  );
}

function browserLoginDetail(login: BrowserLoginSummary, people: People, you: string) {
  const parts: string[] = [];
  if (!login.name.toLowerCase().includes(login.site.toLowerCase())) parts.push(login.site);
  if (login.ownerMembershipId !== you) parts.push(`Shared by ${people.name(login.ownerMembershipId)}`);
  return parts.join(' · ');
}

function secretDetail(secret: SecretSummary, people: People, you: string) {
  const parts: string[] = [];
  const hosts = destinationHosts(secret.destinations);
  if (hosts) parts.push(hosts);
  if (secret.ownerMembershipId !== you) parts.push(`Shared by ${people.name(secret.ownerMembershipId)}`);
  if (secret.expiresAt) parts.push(`Expires ${formatDate(secret.expiresAt)}`);
  return parts.join(' · ');
}

function Credentials({
  workspaceId,
  secretsEnabled,
  dialog,
  setDialog,
}: {
  workspaceId: string;
  secretsEnabled: boolean;
  dialog: ActiveDialog | null;
  setDialog: (next: ActiveDialog | null) => void;
}) {
  const { workspace } = workspaceRoute.useRouteContext();
  const scope = useFeatureScope();
  const you = scope.kind === 'workspace' ? scope.membershipId : '';
  const secretsRead = useSecrets(workspaceId, secretsEnabled);
  const loginsRead = useBrowserLogins(workspaceId);
  const profileRead = useBrowserProfile(workspaceId);
  const loginsApi = useBrowserLoginsApi(workspaceId);
  const loginChanges = useBrowserLoginChanges();
  const secretsApi = useSecretsApi(workspaceId);
  const secretsChanges = useSecretsChanges();
  const directory = useMemberDirectory(workspaceId);
  const membership = useOwnMembership(workspaceId);

  const [filter, setFilter] = useState<TypeFilter>('all');
  const [query, setQuery] = useState('');
  const [removingSite, setRemovingSite] = useState<string | null>(null);
  const [profileError, setProfileError] = useState<string | null>(null);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const { auto } = useAutoReview(workspaceId);
  const [bulkConfirm, setBulkConfirm] = useState<BulkConfirm | null>(null);
  const [bulkRunning, setBulkRunning] = useState(false);
  const [bulkError, setBulkError] = useState<string | null>(null);

  const members = directory.state.kind === 'ready' ? directory.state.data : [];
  const people: People = useMemo(
    () => ({
      you,
      name: id => (id === you ? 'You' : (members.find(member => member.id === id)?.name ?? 'A former member')),
      members: members.map(member => ({ id: member.id, name: member.name })),
      teams: membership.state.kind === 'ready' ? membership.state.data.teams : [],
    }),
    [members, membership.state, you],
  );

  const secrets = secretsEnabled && secretsRead.state.kind === 'ready' ? secretsRead.state.data : [];
  const savedSecrets = useMemo(() => secrets.filter(secret => secret.lifetime === 'saved'), [secrets]);
  const temporarySecrets = useMemo(() => secrets.filter(secret => secret.lifetime === 'conversation'), [secrets]);
  const logins = loginsRead.state.kind === 'ready' ? loginsRead.state.data.logins : [];
  const profileSites = profileRead.state.kind === 'ready' ? profileRead.state.data.sites : [];

  const unsharedProfileSites = useMemo(() => {
    const managedSites = new Set(logins.filter(login => login.canManage).map(login => login.site));
    return profileSites.filter(site => !managedSites.has(site));
  }, [logins, profileSites]);

  const allItems = useMemo<CredentialItem[]>(() => {
    const items: CredentialItem[] = [
      ...savedSecrets.map(secret => ({
        id: `secret:${secret.id}`,
        title: secret.name,
        kind: 'secret' as const,
        secret,
      })),
      ...logins.map(login => ({
        id: `browser:${login.id}`,
        title: login.name,
        kind: 'browser-login' as const,
        login,
      })),
      ...unsharedProfileSites.map(site => ({
        id: `profile:${site}`,
        title: site,
        kind: 'personal-site' as const,
        site,
      })),
    ];
    return items.sort((a, b) => a.title.localeCompare(b.title, undefined, { sensitivity: 'base' }));
  }, [savedSecrets, logins, unsharedProfileSites]);

  const browserCount = logins.length + unsharedProfileSites.length;

  const filteredItems = useMemo(() => {
    const normalized = query.trim().toLowerCase();
    return allItems.filter(item => {
      if (filter === 'keys' && item.kind !== 'secret') return false;
      if (filter === 'browser' && item.kind === 'secret') return false;
      if (!normalized) return true;
      if (item.kind === 'secret') {
        const owner = people.name(item.secret.ownerMembershipId).toLowerCase();
        const hosts = destinationHosts(item.secret.destinations).toLowerCase();
        return (
          item.secret.name.toLowerCase().includes(normalized) ||
          item.secret.variableName.toLowerCase().includes(normalized) ||
          hosts.includes(normalized) ||
          owner.includes(normalized)
        );
      }
      if (item.kind === 'browser-login') {
        const owner = people.name(item.login.ownerMembershipId).toLowerCase();
        return (
          item.login.name.toLowerCase().includes(normalized) ||
          item.login.site.toLowerCase().includes(normalized) ||
          owner.includes(normalized)
        );
      }
      return item.site.toLowerCase().includes(normalized) || 'personal browser'.includes(normalized);
    });
  }, [allItems, filter, query, people]);

  const listStatus = (() => {
    const secretsLoading = secretsEnabled && secretsRead.state.kind === 'loading';
    const loginsLoading = loginsRead.state.kind === 'loading';
    const profileLoading = profileRead.state.kind === 'loading';
    if (secretsLoading || loginsLoading || profileLoading) return 'loading' as const;
    const secretsErrored = secretsEnabled && secretsRead.state.kind === 'error';
    const loginsErrored = loginsRead.state.kind === 'error';
    if (secretsErrored && loginsErrored) return 'error' as const;
    if (!secretsEnabled && loginsErrored) return 'error' as const;
    return 'ready' as const;
  })();

  const partialError =
    listStatus === 'ready' &&
    ((secretsEnabled && secretsRead.state.kind === 'error') || loginsRead.state.kind === 'error');

  const refreshing =
    (secretsRead.state.kind === 'ready' && secretsRead.state.refreshing) ||
    (loginsRead.state.kind === 'ready' && loginsRead.state.refreshing);

  const close = () => setDialog(null);

  const removeFromProfile = async (site: string) => {
    setRemovingSite(site);
    setProfileError(null);
    try {
      await loginsApi.removeProfileSite(site);
      await loginChanges.changed();
    } catch (failure) {
      setProfileError(browserLoginErrorMessage(failure));
    } finally {
      setRemovingSite(null);
    }
  };

  const profileSiteSet = useMemo(() => new Set(profileSites), [profileSites]);

  const isSelectable = (item: CredentialItem) => {
    if (item.kind === 'personal-site') return true;
    if (item.kind === 'secret') return item.secret.canManage;
    return item.login.canManage || profileSiteSet.has(item.login.site);
  };

  const selectableItems = useMemo(() => filteredItems.filter(isSelectable), [filteredItems, profileSiteSet]);

  useEffect(() => {
    setSelectedIds(prev => {
      if (prev.size === 0) return prev;
      const valid = new Set(selectableItems.map(item => item.id));
      const next = new Set([...prev].filter(id => valid.has(id)));
      return next.size === prev.size ? prev : next;
    });
  }, [selectableItems]);

  const selectedItems = useMemo(
    () => selectableItems.filter(item => selectedIds.has(item.id)),
    [selectableItems, selectedIds],
  );
  const allSelected = selectableItems.length > 0 && selectedItems.length === selectableItems.length;
  const someSelected = selectedItems.length > 0 && !allSelected;

  const selectedLogoutSites = useMemo(() => {
    const sites = new Set<string>();
    for (const item of selectedItems) {
      if (item.kind === 'personal-site') sites.add(item.site);
      else if (item.kind === 'browser-login' && profileSiteSet.has(item.login.site)) sites.add(item.login.site);
    }
    return [...sites];
  }, [selectedItems, profileSiteSet]);

  const selectedDeletableSecrets = useMemo(
    () =>
      selectedItems
        .filter(
          (item): item is Extract<CredentialItem, { kind: 'secret' }> =>
            item.kind === 'secret' && item.secret.canManage,
        )
        .map(item => item.secret),
    [selectedItems],
  );

  const selectedDeletableLogins = useMemo(
    () =>
      selectedItems
        .filter(
          (item): item is Extract<CredentialItem, { kind: 'browser-login' }> =>
            item.kind === 'browser-login' && item.login.canManage,
        )
        .map(item => item.login),
    [selectedItems],
  );

  const deletableCount = selectedDeletableSecrets.length + selectedDeletableLogins.length;

  const toggleAll = (checked: boolean) => {
    setSelectedIds(checked ? new Set(selectableItems.map(item => item.id)) : new Set());
  };

  const toggleRow = (id: string, checked: boolean) => {
    setSelectedIds(prev => {
      const next = new Set(prev);
      if (checked) next.add(id);
      else next.delete(id);
      return next;
    });
  };

  const runBulkAction = async (action: BulkConfirm) => {
    if (bulkRunning) return;
    setBulkRunning(true);
    setBulkError(null);
    try {
      if (action.kind === 'logout') {
        const allProfileSelected = profileSites.length > 0 && profileSites.every(site => action.sites.includes(site));
        if (allProfileSelected) {
          await loginsApi.clearProfile();
        } else {
          for (const site of action.sites) {
            await loginsApi.removeProfileSite(site);
          }
        }
        await loginChanges.changed();
      } else {
        for (const secret of action.secrets) {
          await secretsApi.remove(secret.id, secret.version);
        }
        for (const login of action.logins) {
          await loginsApi.remove(login.id);
        }
        if (action.secrets.length > 0) await secretsChanges.changed();
        if (action.logins.length > 0) await loginChanges.changed();
      }
      setSelectedIds(new Set());
      setBulkConfirm(null);
    } catch (failure) {
      setBulkError(
        action.kind === 'logout'
          ? browserLoginErrorMessage(failure)
          : action.secrets.length > 0
            ? secretErrorMessage(failure)
            : browserLoginErrorMessage(failure),
      );
    } finally {
      setBulkRunning(false);
    }
  };

  const confirmBulk = (action: BulkConfirm) => {
    setBulkConfirm(action);
    if (auto) void runBulkAction(action);
  };

  const hasFilters = filter !== 'all' || query.trim().length > 0;

  return (
    <div className="space-y-6 pb-20">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <ToggleGroup
          aria-label="Filter credential type"
          variant="outline"
          spacing={0}
          value={[filter]}
          onValueChange={next => {
            const choice = next[0];
            if (choice === 'all' || choice === 'keys' || choice === 'browser') setFilter(choice);
          }}
        >
          <ToggleGroupItem value="all">All ({allItems.length})</ToggleGroupItem>
          <ToggleGroupItem value="keys">Keys &amp; passwords ({savedSecrets.length})</ToggleGroupItem>
          <ToggleGroupItem value="browser">Browser sessions ({browserCount})</ToggleGroupItem>
        </ToggleGroup>
        <SearchField label="Search credentials" value={query} maxLength={120} onChange={setQuery} />
      </div>

      {partialError && (
        <Alert variant="destructive">
          <AlertDescription>
            Some credentials could not be loaded. Check your connection and try refreshing.
          </AlertDescription>
        </Alert>
      )}

      {profileError && (
        <Alert variant="destructive">
          <AlertDescription>{profileError}</AlertDescription>
        </Alert>
      )}

      {refreshing && <RefreshingIndicator label="Refreshing credentials…" />}

      {listStatus === 'loading' ? (
        <div className="divide-y divide-border rounded-lg border border-border">
          {[0, 1, 2].map(row => (
            <div key={row} className="flex items-center justify-between gap-4 px-4 py-3.5">
              <div className="space-y-2">
                <div className="h-4 w-40 animate-pulse rounded bg-muted" />
                <div className="h-3 w-56 animate-pulse rounded bg-muted/60" />
              </div>
              <div className="h-7 w-20 animate-pulse rounded bg-muted" />
            </div>
          ))}
        </div>
      ) : listStatus === 'error' ? (
        <StatePanel
          kind="error"
          heading="h2"
          title="Couldn’t load your credentials"
          description="Check your connection and try again."
        >
          <Button
            variant="outline"
            size="sm"
            onClick={() => {
              if (secretsEnabled) void secretsRead.refresh();
              void loginsRead.refresh();
              void profileRead.refresh();
            }}
          >
            Try again
          </Button>
        </StatePanel>
      ) : filteredItems.length === 0 ? (
        hasFilters ? (
          <StatePanel
            kind="empty"
            heading="h2"
            icon={KeyIcon}
            title="No matching credentials"
            description="Try a different search term or switch the filter."
          >
            <Button
              variant="outline"
              size="sm"
              onClick={() => {
                setFilter('all');
                setQuery('');
              }}
            >
              Clear filters
            </Button>
          </StatePanel>
        ) : (
          <StatePanel
            kind="empty"
            heading="h2"
            icon={KeyIcon}
            title="No credentials yet"
            description="Add an API key or password, or sign in to a website in chat to share it with your team."
          >
            {secretsEnabled && (
              <Button onClick={() => setDialog({ source: 'secret', action: { kind: 'add' } })}>
                <AddIcon size="md" aria-hidden="true" />
                Add credential
              </Button>
            )}
          </StatePanel>
        )
      ) : (
        <div className="space-y-3">
          {selectedItems.length > 0 && (
            <div
              role="region"
              aria-label="Bulk credential actions"
              className="flex flex-wrap items-center gap-2 rounded-lg border border-border bg-muted/40 px-3 py-2 text-sm"
            >
              <span className="font-medium tabular-nums">{selectedItems.length} selected</span>
              <div className="ms-auto flex flex-wrap items-center gap-2">
                {selectedLogoutSites.length > 0 && (
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={bulkRunning}
                    onClick={() => {
                      setBulkError(null);
                      confirmBulk({ kind: 'logout', sites: selectedLogoutSites });
                    }}
                  >
                    Log out ({selectedLogoutSites.length})
                  </Button>
                )}
                {deletableCount > 0 && (
                  <Button
                    variant="destructive"
                    size="sm"
                    disabled={bulkRunning}
                    onClick={() => {
                      setBulkError(null);
                      confirmBulk({
                        kind: 'delete',
                        secrets: selectedDeletableSecrets,
                        logins: selectedDeletableLogins,
                      });
                    }}
                  >
                    Delete ({deletableCount})
                  </Button>
                )}
                <Button variant="ghost" size="sm" disabled={bulkRunning} onClick={() => setSelectedIds(new Set())}>
                  Clear
                </Button>
              </div>
            </div>
          )}

          <div className="overflow-hidden rounded-lg border border-border">
            <Table aria-label="Credentials">
              <TableHeader>
                <TableRow>
                  <TableHead selection>
                    {selectableItems.length > 0 && (
                      <Checkbox
                        aria-label="Select all credentials"
                        checked={allSelected}
                        indeterminate={someSelected}
                        onCheckedChange={checked => toggleAll(checked)}
                      />
                    )}
                  </TableHead>
                  <TableHead>Credential</TableHead>
                  <TableHead>Type</TableHead>
                  <TableHead>Access</TableHead>
                  <TableHead align="right">
                    <span className="sr-only">Actions</span>
                  </TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {filteredItems.map(item => {
                  const selectable = isSelectable(item);
                  const selected = selectedIds.has(item.id);
                  return (
                    <TableRow key={item.id} data-state={selected ? 'selected' : undefined}>
                      <TableCell selection>
                        {selectable && (
                          <Checkbox
                            aria-label={`Select ${item.title}`}
                            checked={selected}
                            onCheckedChange={checked => toggleRow(item.id, checked)}
                          />
                        )}
                      </TableCell>
                      {item.kind === 'secret' ? (
                        <>
                          <TableCell>
                            <div className="flex min-w-0 items-center gap-3">
                              <span className="flex size-7 shrink-0 items-center justify-center rounded-md border border-border/60 bg-muted/40 text-muted-foreground">
                                <KeyIcon size="sm" aria-hidden="true" />
                              </span>
                              <div className="min-w-0">
                                <div className="flex items-center gap-2">
                                  <span className="truncate font-medium text-foreground">{item.secret.name}</span>
                                  {item.secret.status === 'suspended' && <Badge variant="warning">Owner left</Badge>}
                                  {item.secret.status === 'active' && expiringSoon(item.secret) && (
                                    <Badge variant="warning">Expiring soon</Badge>
                                  )}
                                </div>
                                {secretDetail(item.secret, people, you) && (
                                  <p className="truncate text-xs text-muted-foreground">
                                    {secretDetail(item.secret, people, you)}
                                  </p>
                                )}
                              </div>
                            </div>
                          </TableCell>
                          <TableCell>
                            <span className="whitespace-nowrap text-muted-foreground">
                              {kindLabels[item.secret.kind]}
                            </span>
                          </TableCell>
                          <TableCell>
                            {item.secret.canManage && item.secret.status === 'active' ? (
                              <Button
                                variant="outline"
                                size="sm"
                                onClick={() =>
                                  setDialog({ source: 'secret', action: { kind: 'sharing', secret: item.secret } })
                                }
                              >
                                {sharingSummary(item.secret.grants, item.secret.ownerMembershipId, you)}
                              </Button>
                            ) : (
                              <span className="text-xs text-muted-foreground">
                                {sharingSummary(item.secret.grants, item.secret.ownerMembershipId, you)}
                              </span>
                            )}
                          </TableCell>
                          <TableCell align="right">
                            <SecretActionsMenu
                              secret={item.secret}
                              you={you}
                              onAction={action => setDialog({ source: 'secret', action })}
                            />
                          </TableCell>
                        </>
                      ) : item.kind === 'browser-login' ? (
                        <>
                          <TableCell>
                            <div className="flex min-w-0 items-center gap-3">
                              <SiteFavicon site={item.login.site} />
                              <div className="min-w-0">
                                <div className="flex items-center gap-2">
                                  <span className="truncate font-medium text-foreground">{item.login.name}</span>
                                  {item.login.status === 'suspended' && <Badge variant="warning">Owner left</Badge>}
                                  {item.login.status === 'needs-sign-in' && <Badge variant="warning">Signed out</Badge>}
                                </div>
                                {browserLoginDetail(item.login, people, you) && (
                                  <p className="truncate text-xs text-muted-foreground">
                                    {browserLoginDetail(item.login, people, you)}
                                  </p>
                                )}
                              </div>
                            </div>
                          </TableCell>
                          <TableCell>
                            <span className="whitespace-nowrap text-muted-foreground">Browser session</span>
                          </TableCell>
                          <TableCell>
                            {item.login.canManage && item.login.status !== 'suspended' ? (
                              <Button
                                variant="outline"
                                size="sm"
                                onClick={() =>
                                  setDialog({ source: 'browser', action: { kind: 'sharing', login: item.login } })
                                }
                              >
                                {sharingSummary(item.login.grants, item.login.ownerMembershipId, you)}
                              </Button>
                            ) : (
                              <span className="text-xs text-muted-foreground">
                                {sharingSummary(item.login.grants, item.login.ownerMembershipId, you)}
                              </span>
                            )}
                          </TableCell>
                          <TableCell align="right">
                            {(item.login.canManage || profileSiteSet.has(item.login.site)) && (
                              <DropdownMenu>
                                <DropdownMenuTrigger
                                  render={
                                    <Button
                                      variant="ghost"
                                      size="icon-sm"
                                      aria-label={`Actions for ${item.login.name}`}
                                    />
                                  }
                                >
                                  <MoreIcon size="md" aria-hidden="true" />
                                </DropdownMenuTrigger>
                                <DropdownMenuContent align="end" size="menu">
                                  <DropdownMenuGroup>
                                    {item.login.canManage && item.login.status !== 'suspended' && (
                                      <DropdownMenuItem
                                        onClick={() =>
                                          setDialog({
                                            source: 'browser',
                                            action: { kind: 'sharing', login: item.login },
                                          })
                                        }
                                      >
                                        <ShareIcon size="sm" aria-hidden="true" />
                                        Share
                                      </DropdownMenuItem>
                                    )}
                                    {item.login.canManage && (
                                      <DropdownMenuItem
                                        onClick={() =>
                                          setDialog({
                                            source: 'browser',
                                            action: { kind: 'rename', login: item.login },
                                          })
                                        }
                                      >
                                        <EditIcon size="sm" aria-hidden="true" />
                                        Rename
                                      </DropdownMenuItem>
                                    )}
                                  </DropdownMenuGroup>
                                  {(profileSiteSet.has(item.login.site) || item.login.canManage) && (
                                    <>
                                      {item.login.canManage && <DropdownMenuSeparator />}
                                      <DropdownMenuGroup>
                                        {profileSiteSet.has(item.login.site) && (
                                          <DropdownMenuItem
                                            disabled={removingSite === item.login.site}
                                            onClick={() => void removeFromProfile(item.login.site)}
                                          >
                                            <LogoutIcon size="sm" aria-hidden="true" />
                                            {removingSite === item.login.site
                                              ? 'Logging out…'
                                              : 'Log out personal browser'}
                                          </DropdownMenuItem>
                                        )}
                                        {item.login.canManage && (
                                          <DropdownMenuItem
                                            variant="destructive"
                                            onClick={() =>
                                              setDialog({
                                                source: 'browser',
                                                action: { kind: 'delete', login: item.login },
                                              })
                                            }
                                          >
                                            <DeleteIcon size="sm" aria-hidden="true" />
                                            Delete
                                          </DropdownMenuItem>
                                        )}
                                      </DropdownMenuGroup>
                                    </>
                                  )}
                                </DropdownMenuContent>
                              </DropdownMenu>
                            )}
                          </TableCell>
                        </>
                      ) : (
                        <>
                          <TableCell>
                            <div className="flex min-w-0 items-center gap-3">
                              <SiteFavicon site={item.site} />
                              <div className="min-w-0">
                                <span className="block truncate font-medium text-foreground">{item.site}</span>
                                <p className="truncate text-xs text-muted-foreground">Personal browser</p>
                              </div>
                            </div>
                          </TableCell>
                          <TableCell>
                            <span className="whitespace-nowrap text-muted-foreground">Browser session</span>
                          </TableCell>
                          <TableCell>
                            <Button
                              variant="outline"
                              size="sm"
                              disabled={removingSite === item.site}
                              onClick={() =>
                                setDialog({ source: 'browser', action: { kind: 'share-profile', site: item.site } })
                              }
                            >
                              Just you
                            </Button>
                          </TableCell>
                          <TableCell align="right">
                            <DropdownMenu>
                              <DropdownMenuTrigger
                                render={
                                  <Button variant="ghost" size="icon-sm" aria-label={`Actions for ${item.site}`} />
                                }
                              >
                                <MoreIcon size="md" aria-hidden="true" />
                              </DropdownMenuTrigger>
                              <DropdownMenuContent align="end" size="menu">
                                <DropdownMenuGroup>
                                  <DropdownMenuItem
                                    disabled={removingSite === item.site}
                                    onClick={() =>
                                      setDialog({
                                        source: 'browser',
                                        action: { kind: 'share-profile', site: item.site },
                                      })
                                    }
                                  >
                                    <ShareIcon size="sm" aria-hidden="true" />
                                    Share
                                  </DropdownMenuItem>
                                </DropdownMenuGroup>
                                <DropdownMenuSeparator />
                                <DropdownMenuGroup>
                                  <DropdownMenuItem
                                    variant="destructive"
                                    disabled={removingSite === item.site}
                                    onClick={() => void removeFromProfile(item.site)}
                                  >
                                    <LogoutIcon size="sm" aria-hidden="true" />
                                    {removingSite === item.site ? 'Logging out…' : 'Log out'}
                                  </DropdownMenuItem>
                                </DropdownMenuGroup>
                              </DropdownMenuContent>
                            </DropdownMenu>
                          </TableCell>
                        </>
                      )}
                    </TableRow>
                  );
                })}
              </TableBody>
            </Table>
          </div>
        </div>
      )}

      {temporarySecrets.length > 0 && (
        <section aria-labelledby="temporary-credentials-heading" className="space-y-3">
          <div>
            <h2 id="temporary-credentials-heading" className="text-sm font-medium text-foreground">
              One-time chat credentials
            </h2>
            <p className="text-xs text-muted-foreground">
              Temporary keys or passwords added for a single chat. Save any of them to reuse and share.
            </p>
          </div>
          <RecordList
            items={temporarySecrets.map(secret => ({ ...secret, title: secret.name }))}
            label="One-time chat credentials"
            status="ready"
            empty={null}
            onItemOpen={secret => setDialog({ source: 'secret', action: { kind: 'details', secret } })}
            renderTitle={secret => (
              <span className="flex min-w-0 flex-wrap items-center gap-x-2">
                <KeyIcon size="sm" aria-hidden="true" />
                <span>{secret.name}</span>
                <span className="font-mono text-xs font-normal text-muted-foreground">{secret.variableName}</span>
              </span>
            )}
            badges={secret => (
              <>
                <Badge variant="secondary">{kindLabels[secret.kind]}</Badge>
                {expiringSoon(secret) && <Badge variant="warning">Expiring soon</Badge>}
                <Badge variant="outline">One chat</Badge>
              </>
            )}
            values={secret => [
              { label: 'Used with', value: destinationHosts(secret.destinations) },
              ...(secret.origin
                ? [
                    {
                      label: secret.origin.kind === 'chat' ? 'Chat' : 'Task',
                      value:
                        secret.origin.kind === 'chat' ? (
                          <Link
                            to="/$workspaceSlug/chat/$chatId"
                            params={{ workspaceSlug: workspace.slug, chatId: secret.origin.conversationId }}
                          >
                            Open chat
                          </Link>
                        ) : (
                          'Background run'
                        ),
                    },
                  ]
                : []),
              ...(secret.expiresAt ? [{ label: 'Auto-delete', value: formatDate(secret.expiresAt) }] : []),
            ]}
            renderActions={secret => (
              <SecretActionsMenu
                secret={secret}
                you={you}
                onAction={action => setDialog({ source: 'secret', action })}
              />
            )}
          />
        </section>
      )}

      {dialog?.source === 'secret' && dialog.action.kind === 'add' && (
        <AddSecretDialog workspaceId={workspaceId} people={people} close={close} />
      )}
      {dialog?.source === 'secret' && dialog.action.kind !== 'add' && (
        <SecretDialog workspaceId={workspaceId} action={dialog.action} people={people} close={close} />
      )}
      {dialog?.source === 'browser' && dialog.action.kind === 'rename' && (
        <RenameBrowserLoginDialog workspaceId={workspaceId} login={dialog.action.login} close={close} />
      )}
      {dialog?.source === 'browser' && dialog.action.kind === 'sharing' && (
        <ShareBrowserLoginDialog workspaceId={workspaceId} login={dialog.action.login} people={people} close={close} />
      )}
      {dialog?.source === 'browser' && dialog.action.kind === 'share-profile' && (
        <ShareProfileSiteDialog workspaceId={workspaceId} site={dialog.action.site} people={people} close={close} />
      )}
      {dialog?.source === 'browser' && dialog.action.kind === 'delete' && (
        <DeleteBrowserLoginDialog workspaceId={workspaceId} login={dialog.action.login} close={close} />
      )}
      {bulkConfirm && (!auto || bulkError) && (
        <BulkActionDialog
          action={bulkConfirm}
          running={bulkRunning}
          error={bulkError}
          onConfirm={() => void runBulkAction(bulkConfirm)}
          close={() => {
            if (!bulkRunning) {
              setBulkError(null);
              setBulkConfirm(null);
            }
          }}
        />
      )}
    </div>
  );
}

function SecretActionsMenu({
  secret,
  you,
  onAction,
}: {
  secret: SecretSummary;
  you: string;
  onAction: (action: Exclude<SecretAction, { kind: 'add' }>) => void;
}) {
  const owner = secret.ownerMembershipId === you;
  const saved = secret.lifetime === 'saved';
  const active = secret.status === 'active';
  const item = (kind: Exclude<SecretAction, { kind: 'add' }>['kind'], label: string, Icon: typeof ShareIcon) => (
    <DropdownMenuItem
      key={kind}
      variant={kind === 'delete' ? 'destructive' : 'default'}
      onClick={() => onAction({ kind, secret })}
    >
      <Icon size="sm" aria-hidden="true" />
      {label}
    </DropdownMenuItem>
  );
  const canDelete = secret.canManage || (!saved && owner);
  return (
    <DropdownMenu>
      <DropdownMenuTrigger render={<Button variant="ghost" size="icon-sm" aria-label={`Actions for ${secret.name}`} />}>
        <MoreIcon size="md" aria-hidden="true" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end" size="menu">
        <DropdownMenuGroup>
          {secret.canManage && active && saved && item('sharing', 'Share', ShareIcon)}
          {item('details', 'View details', InfoIcon)}
          {secret.canManage && item('rename', 'Rename', EditIcon)}
          {secret.canManage && active && item('replace', 'Update value', RefreshIcon)}
          {secret.canManage && secret.status === 'suspended' && item('take', 'Take ownership', UserIcon)}
          {secret.canManage && active && item('destinations', 'Allowed sites', GlobeIcon)}
          {active && (saved ? secret.canManage : owner) && item('expiry', 'Set expiration', CalendarClockIcon)}
          {!saved && owner && active && item('save', 'Save credential', CheckIcon)}
        </DropdownMenuGroup>
        {canDelete && (
          <>
            <DropdownMenuSeparator />
            <DropdownMenuGroup>{item('delete', 'Delete', DeleteIcon)}</DropdownMenuGroup>
          </>
        )}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
