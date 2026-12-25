import { useEffect, useMemo, useRef, useState } from 'react';
import { useAtlassianGrants, useIntegrationChanges } from '@/features/integrations/queries';
import type { IntegrationCollaborators } from '@/lib/integrations';
import { accountProtocolSchema, type AccountProtocol } from '@tulipfarm/atlassian/account-contracts';
import { Alert, AlertDescription } from '@tulipfarm/sprout/alert';
import { Badge } from '@tulipfarm/sprout/badge';
import { Button } from '@tulipfarm/sprout/button';
import { Checkbox } from '@tulipfarm/sprout/checkbox';
import { Label } from '@tulipfarm/sprout/label';
import { SearchField } from '@tulipfarm/sprout/search-field';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
} from '@tulipfarm/sprout/select';
import { StatePanel } from '@tulipfarm/sprout/state-panel';
import { Spinner } from '@tulipfarm/sprout/spinner';
import { AudienceAvatar, AudiencePicker, GeneralAccess, type AudienceOption } from '@/components/sharing';
import { atlassianApi, atlassianError, rejected, type Account, type AccountList, type Grants } from '@/lib/atlassian';
import { accountConnectionState } from '@/features/integrations/connection-state';
import { useAutoReview } from '@/features/settings/use-auto-review';

export const protocolNames: Record<AccountProtocol, string> = {
  'atlassian-mcp': 'Jira and Confluence',
  'atlassian-rest': 'Confluence page deletion',
  trello: 'Trello',
};
type Authorization = { kind: 'idle' } | { kind: 'pending' } | { kind: 'error'; message: string; uncertain: boolean };
export function consentUrl(value: string) {
  const url = new URL(value);
  if (
    url.username ||
    url.password ||
    url.hash ||
    !['https://mcp.atlassian.com/v1/authorize', 'https://auth.atlassian.com/authorize'].includes(
      `${url.origin}${url.pathname}`,
    )
  )
    throw new Error('Invalid consent URL');
  return url.href;
}

export function AccountSetup({
  workspaceId,
  data,
  onChanged,
  selectedProtocol,
}: {
  workspaceId: string;
  data: AccountList;
  onChanged: () => void;
  selectedProtocol: AccountProtocol | undefined;
}) {
  const changes = useIntegrationChanges();
  const [chosenProtocol, setProtocol] = useState<AccountProtocol>(selectedProtocol ?? 'atlassian-mcp');
  const protocol = selectedProtocol ?? chosenProtocol;
  const [business, setBusiness] = useState(false);
  const [authorization, setAuthorization] = useState<Authorization>({ kind: 'idle' });
  const lock = useRef(false);
  const configured = data.providers.find(provider => provider.protocol === protocol)?.configured === true;
  const current = useRef({ mounted: true, configured });
  current.current.configured = configured;
  useEffect(() => {
    current.current.mounted = true;
    return () => {
      current.current.mounted = false;
    };
  }, []);
  async function begin() {
    if (lock.current || !configured) return;
    lock.current = true;
    setAuthorization({ kind: 'pending' });
    try {
      const ownership = business ? 'business' : 'personal';
      const unfinished = data.accounts.find(
        account =>
          account.protocol === protocol &&
          account.ownership === ownership &&
          account.capabilities.manage &&
          ['authorizing', 'reconnect-required', 'disconnected'].includes(account.state),
      );
      const value = unfinished
        ? await atlassianApi.reconnect(workspaceId, unfinished.id)
        : await atlassianApi.begin(workspaceId, { protocol, ownership: { kind: ownership } });
      if (current.current.mounted && current.current.configured) window.location.assign(consentUrl(value.url));
      void changes.atlassianAccounts();
    } catch (error) {
      setAuthorization({ kind: 'error', message: atlassianError(error), uncertain: !rejected(error) });
    } finally {
      lock.current = false;
    }
  }
  return (
    <section className="space-y-4" aria-labelledby="atlassian-connect-heading">
      <h3 id="atlassian-connect-heading" className="text-base font-medium">
        Connect an account
      </h3>
      <p className="text-base text-muted-foreground">
        {protocol === 'atlassian-mcp'
          ? 'Sign in with Atlassian to connect Jira and Confluence together.'
          : `Sign in to connect ${protocolNames[protocol]}.`}{' '}
        Your personal account is private to you.
      </p>
      <div className="flex flex-wrap items-end gap-4">
        {!selectedProtocol && (
          <div className="space-y-2">
            <Label htmlFor="atlassian-protocol">Provider</Label>
            <Select
              value={protocol}
              disabled={authorization.kind === 'pending'}
              onValueChange={value => {
                setProtocol(accountProtocolSchema.parse(value));
                setAuthorization({ kind: 'idle' });
              }}
            >
              <SelectTrigger id="atlassian-protocol" width="full">
                <SelectValue>{protocolNames[protocol]}</SelectValue>
              </SelectTrigger>
              <SelectContent>
                {data.providers.map(provider => (
                  <SelectItem key={provider.protocol} value={provider.protocol}>
                    {protocolNames[provider.protocol]}
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </div>
        )}
        <Label>
          <Checkbox
            checked={business}
            disabled={authorization.kind === 'pending'}
            onCheckedChange={checked => setBusiness(checked === true)}
          />
          Shared business account
        </Label>
        <Button
          disabled={
            !configured ||
            authorization.kind === 'pending' ||
            (authorization.kind === 'error' && authorization.uncertain)
          }
          aria-busy={authorization.kind === 'pending'}
          onClick={() => void begin()}
        >
          {authorization.kind === 'pending' && <Spinner aria-hidden="true" />}
          {authorization.kind === 'pending' ? 'Opening sign-in…' : 'Connect account'}
        </Button>
      </div>
      {!configured && (
        <p role="status">
          This provider is not configured on TulipFarm yet. Contact your workspace admin, then check the integration
          again.
        </p>
      )}
      {authorization.kind === 'error' && (
        <>
          <Alert variant="destructive">
            <AlertDescription>
              {authorization.message}
              {authorization.uncertain && ' Check the account list, then finish connecting the unfinished account.'}
            </AlertDescription>
          </Alert>
          <Button variant="outline" onClick={onChanged}>
            Check integration status
          </Button>
        </>
      )}
    </section>
  );
}

export function AccountRow({
  workspaceId,
  account,
  governance,
  onChanged,
}: {
  workspaceId: string;
  account: Account;
  governance: IntegrationCollaborators | null;
  onChanged: () => void;
}) {
  const changes = useIntegrationChanges();
  const [authorization, setAuthorization] = useState<Authorization>({ kind: 'idle' });
  const { auto } = useAutoReview(workspaceId);
  const [disconnect, setDisconnect] = useState<'idle' | 'confirm' | 'pending' | 'uncertain' | 'done'>('idle');
  const [message, setMessage] = useState<string | null>(null);
  const [grantsOpen, setGrantsOpen] = useState(false);
  const lock = useRef(false);
  const current = useRef({ mounted: true, permitted: account.capabilities.manage && account.configured });
  current.current.permitted = account.capabilities.manage && account.configured;
  useEffect(() => {
    current.current.mounted = true;
    return () => {
      current.current.mounted = false;
    };
  }, []);
  async function change(action: 'reconnect' | 'disconnect') {
    if (lock.current || !account.capabilities.manage) return;
    lock.current = true;
    setMessage(null);
    if (action === 'reconnect') setAuthorization({ kind: 'pending' });
    else setDisconnect('pending');
    try {
      if (action === 'reconnect') {
        const value = await atlassianApi.reconnect(workspaceId, account.id);
        if (current.current.mounted && current.current.permitted) window.location.assign(consentUrl(value.url));
      } else {
        await atlassianApi.disconnect(workspaceId, account.id);
        setDisconnect('done');
        setAuthorization({ kind: 'idle' });
      }
      await changes.atlassianAccounts();
    } catch (error) {
      setMessage(atlassianError(error));
      if (action === 'reconnect')
        setAuthorization({ kind: 'error', message: atlassianError(error), uncertain: !rejected(error) });
      else setDisconnect(rejected(error) ? 'confirm' : 'uncertain');
    } finally {
      lock.current = false;
    }
  }
  const busy = authorization.kind === 'pending' || disconnect === 'pending';
  const connection = accountConnectionState(account);
  return (
    <li className="space-y-3 py-4">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="min-w-0 space-y-1">
          <h3 className="break-words font-medium">{account.identity?.label ?? protocolNames[account.protocol]}</h3>
          <p className="text-muted-foreground">
            {account.ownership === 'personal' ? 'Personal account' : 'Business account'}
            {account.state === 'active' && !account.capabilities.use ? ' · Ask an integration manager for access' : ''}
          </p>
        </div>
        <Badge variant={account.state === 'active' ? 'success' : 'secondary'}>
          {
            {
              connected: 'Connected',
              pending: 'Sign-in incomplete',
              refreshing: 'Refreshing',
              attention: 'Reconnect needed',
              disconnected: 'Disconnected',
            }[connection]
          }
        </Badge>
      </div>
      {!account.configured && (
        <p>This account's provider is not configured. Ask your operator to restore configuration.</p>
      )}
      {connection === 'pending' && (
        <p className="text-muted-foreground">Sign-in was not completed. Finish connecting to use this account.</p>
      )}
      {account.capabilities.manage && (
        <div className="flex flex-wrap gap-2">
          <Button
            variant="outline"
            disabled={busy || !account.configured}
            aria-busy={authorization.kind === 'pending'}
            onClick={() => void change('reconnect')}
          >
            {connection === 'pending' || (connection === 'disconnected' && !account.identity)
              ? 'Finish connecting'
              : 'Reconnect'}
          </Button>
          <Button
            variant="outline"
            disabled={busy || account.state === 'disconnected' || disconnect === 'uncertain'}
            onClick={() => (auto ? void change('disconnect') : setDisconnect('confirm'))}
          >
            Disconnect
          </Button>
          {account.ownership === 'business' && governance && (
            <Button variant="outline" aria-expanded={grantsOpen} onClick={() => setGrantsOpen(value => !value)}>
              Manage use grants
            </Button>
          )}
        </div>
      )}
      {account.capabilities.manage && (
        <>
          {disconnect === 'confirm' && (
            <div className="space-y-2">
              <p>
                Disconnect clears stored credentials and stops future use. Pending writes become invalid. Remote
                provider consent must be revoked separately.
              </p>
              <div className="flex flex-wrap gap-2">
                <Button variant="destructive" onClick={() => void change('disconnect')}>
                  Confirm disconnect
                </Button>
                <Button variant="ghost" onClick={() => setDisconnect('idle')}>
                  Cancel disconnect
                </Button>
              </div>
            </div>
          )}
          {disconnect === 'pending' && <p role="status">Disconnecting account…</p>}
          {disconnect === 'done' && (
            <p role="status">
              Account disconnected. Revoke the application's access in the provider account settings if remote
              revocation is needed.
            </p>
          )}
          {disconnect === 'uncertain' && (
            <p>
              Disconnect is unconfirmed. Refresh Atlassian integrations to check the account state before another
              change.
            </p>
          )}
          {message && (
            <Alert variant="destructive">
              <AlertDescription>{message}</AlertDescription>
            </Alert>
          )}
        </>
      )}
      {grantsOpen && account.capabilities.manage && governance && (
        <BusinessGrants workspaceId={workspaceId} account={account} governance={governance} onChanged={onChanged} />
      )}
    </li>
  );
}

function BusinessGrants({
  workspaceId,
  account,
  governance,
}: {
  workspaceId: string;
  account: Account;
  governance: IntegrationCollaborators;
  onChanged: () => void;
}) {
  const read = useAtlassianGrants(workspaceId, account.id, true);
  const changes = useIntegrationChanges();
  const [edited, setDraft] = useState<Grants | null>(null);
  const draft = edited ?? read.data;
  const [command, setStatus] = useState<'ready' | 'saving' | 'error' | 'uncertain'>('ready');
  const status = read.busy && !draft ? 'loading' : read.error ? 'error' : command;
  const [message, setMessage] = useState<string | null>(null);
  const lock = useRef(false);
  const reload = async () => {
    if (lock.current) return;
    lock.current = true;
    setMessage(null);
    try {
      const saved = await read.refresh();
      if (!saved) throw new Error('Grants unavailable');
      setDraft(saved);
      setStatus('ready');
    } catch (error) {
      setMessage(atlassianError(error));
      setStatus('error');
    } finally {
      lock.current = false;
    }
  };
  const conflict = draft !== null && draft.expectedVersion !== account.grantsVersion;
  async function save() {
    if (!draft || lock.current || conflict) return;
    lock.current = true;
    setStatus('saving');
    setMessage(null);
    try {
      const saved = await atlassianApi.saveGrants(workspaceId, account.id, draft);
      await changes.atlassianAccounts();
      setDraft({ ...draft, expectedVersion: saved.grantsVersion });
      setMessage('Use grants saved. Source selection and write approval remain separate.');
      setStatus('ready');
    } catch (error) {
      setMessage(atlassianError(error));
      setStatus('uncertain');
    } finally {
      lock.current = false;
    }
  }
  const [filterQuery, setFilterQuery] = useState('');
  const removeValue = '__remove__';

  function addRecipient(option: AudienceOption) {
    if (!draft) return;
    if (option.kind === 'team') {
      if (!draft.teamIds.includes(option.id)) setDraft({ ...draft, teamIds: [...draft.teamIds, option.id] });
      return;
    }
    if (!draft.memberIds.includes(option.id)) setDraft({ ...draft, memberIds: [...draft.memberIds, option.id] });
  }

  function updateRecipient(kind: 'member' | 'team', id: string, role: string) {
    if (!draft) return;
    const key = kind === 'team' ? 'teamIds' : 'memberIds';
    const managers = draft.managers ?? { memberIds: [], teamIds: [] };
    if (role === removeValue) {
      setDraft({
        ...draft,
        [key]: draft[key].filter(value => value !== id),
        managers: { ...managers, [key]: managers[key].filter(value => value !== id) },
      });
      return;
    }
    const nextUse = draft[key].includes(id) ? draft[key] : [...draft[key], id];
    const nextManagers =
      role === 'manage'
        ? managers[key].includes(id)
          ? managers[key]
          : [...managers[key], id]
        : managers[key].filter(value => value !== id);
    setDraft({
      ...draft,
      [key]: nextUse,
      managers: { ...managers, [key]: nextManagers },
    });
  }

  const activeRows = useMemo(() => {
    if (!draft) return [];
    const managerMembers = new Set(draft.managers?.memberIds ?? []);
    const managerTeams = new Set(draft.managers?.teamIds ?? []);
    const memberIds = new Set([...draft.memberIds, ...managerMembers]);
    const teamIds = new Set([...draft.teamIds, ...managerTeams]);
    const memberMap = new Map(governance.members.map(member => [member.id, member]));
    const teamMap = new Map(governance.teams.map(team => [team.id, team]));
    return [
      ...[...teamIds].map(id => ({
        key: `team:${id}`,
        kind: 'team' as const,
        id,
        label: teamMap.get(id)?.name ?? 'A team',
        subtitle: 'Team',
        role: managerTeams.has(id) ? ('manage' as const) : ('use' as const),
      })),
      ...[...memberIds].map(id => ({
        key: `person:${id}`,
        kind: 'member' as const,
        id,
        label: memberMap.get(id)?.name ?? 'A member',
        subtitle: 'Person',
        role: managerMembers.has(id) ? ('manage' as const) : ('use' as const),
      })),
    ];
  }, [draft, governance.members, governance.teams]);

  const pickerOptions = useMemo<AudienceOption[]>(() => {
    const activeKeys = new Set(activeRows.map(row => row.key));
    return [
      ...governance.teams
        .filter(team => !activeKeys.has(`team:${team.id}`))
        .map(team => ({ key: `team:${team.id}`, id: team.id, kind: 'team' as const, label: team.name })),
      ...governance.members
        .filter(member => !activeKeys.has(`person:${member.id}`))
        .map(member => ({ key: `person:${member.id}`, id: member.id, kind: 'person' as const, label: member.name })),
    ];
  }, [activeRows, governance.members, governance.teams]);

  const visibleRows = useMemo(() => {
    const needle = filterQuery.trim().toLowerCase();
    if (!needle) return activeRows;
    return activeRows.filter(
      row => row.label.toLowerCase().includes(needle) || row.subtitle.toLowerCase().includes(needle),
    );
  }, [activeRows, filterQuery]);

  return (
    <section className="space-y-4 border-t border-border pt-4" aria-label="Business account use grants">
      {status === 'loading' && (
        <p role="status" className="sr-only">
          Loading use grants…
        </p>
      )}
      {!draft && status === 'error' && (
        <StatePanel kind="error" title="Could not load use grants" description="Reload the grants to recover.">
          <Button variant="outline" onClick={() => void reload()}>
            Retry use grants
          </Button>
        </StatePanel>
      )}
      {draft && (
        <fieldset disabled={status !== 'ready' || conflict} className="space-y-5">
          <legend className="sr-only">Members and teams with use access</legend>
          {pickerOptions.length > 0 && (
            <AudiencePicker
              workspaceId={workspaceId}
              options={pickerOptions}
              onSelect={addRecipient}
              disabled={status !== 'ready' || conflict}
            />
          )}
          <div className="space-y-3">
            <div className="flex items-center justify-between gap-2">
              <h4 className="text-sm font-medium">People with access</h4>
              {activeRows.length > 5 && (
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
            {visibleRows.length > 0 ? (
              <ul className="space-y-1">
                {visibleRows.map(row => (
                  <li key={row.key} className="flex items-center justify-between gap-3 py-1.5">
                    <div className="flex min-w-0 items-center gap-3">
                      <AudienceAvatar kind={row.kind === 'team' ? 'team' : 'person'} id={row.id} name={row.label} />
                      <div className="min-w-0">
                        <p className="truncate text-sm font-medium">{row.label}</p>
                        <p className="truncate text-xs text-muted-foreground">{row.subtitle}</p>
                      </div>
                    </div>
                    <div className="shrink-0">
                      <Select
                        value={row.role}
                        disabled={status !== 'ready' || conflict}
                        onValueChange={next => {
                          if (next) updateRecipient(row.kind, row.id, next);
                        }}
                      >
                        <SelectTrigger size="sm" aria-label={`Access for ${row.label}`}>
                          <SelectValue>{row.role === 'manage' ? 'Can manage' : 'Can use'}</SelectValue>
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="use">Can use</SelectItem>
                          <SelectItem value="manage">Can manage</SelectItem>
                          <SelectSeparator />
                          <SelectItem value={removeValue}>Remove access</SelectItem>
                        </SelectContent>
                      </Select>
                    </div>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="text-sm text-muted-foreground">
                {activeRows.length > 0 ? 'No people or teams match your filter.' : 'No people or teams added yet.'}
              </p>
            )}
          </div>
          <GeneralAccess restrictedDescription="Only people and teams with access can use this business account" />
        </fieldset>
      )}
      {conflict && (
        <Alert variant="destructive">
          <AlertDescription>
            Another manager changed these grants. Your selection is retained. Reload use grants to replace it with the
            saved version.
          </AlertDescription>
        </Alert>
      )}
      {message && (
        <Alert variant={status === 'ready' ? 'default' : 'destructive'}>
          <AlertDescription>{message}</AlertDescription>
        </Alert>
      )}
      <div className="flex flex-wrap gap-2">
        <Button
          disabled={!draft || status !== 'ready' || conflict}
          aria-busy={status === 'saving'}
          onClick={() => void save()}
        >
          Save use grants
        </Button>
        <Button variant="outline" disabled={status === 'loading' || status === 'saving'} onClick={() => void reload()}>
          Reload use grants
        </Button>
      </div>
    </section>
  );
}
