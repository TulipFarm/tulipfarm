import { useCallback, useEffect, useState } from 'react';
import { z } from 'zod';
import { CloseIcon } from '@tulipfarm/icons';
import {
  grantsSchema,
  isUnattendedTrigger,
  sharingCandidatesSchema,
  workflowSchema,
} from '@tulipfarm/workflows/contracts';
import { Badge } from '@tulipfarm/sprout/badge';
import { Button } from '@tulipfarm/sprout/button';
import {
  Combobox,
  ComboboxContent,
  ComboboxEmpty,
  ComboboxInput,
  ComboboxItem,
  ComboboxList,
} from '@tulipfarm/sprout/combobox';
import { SearchField } from '@tulipfarm/sprout/search-field';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@tulipfarm/sprout/select';
import { StatePanel } from '@tulipfarm/sprout/state-panel';
import { workflowRequest, WorkflowRequestError } from './api';

type Candidates = z.infer<typeof sharingCandidatesSchema>;
type Workflow = z.infer<typeof workflowSchema>;
type CandidateOption = { key: string; label: string; kind: 'person' | 'team' };
export const recordSourceDenied =
  'You or someone who sees run history cannot read this workflow’s table. Grant table read access or choose someone else.';
const denied = (error: unknown) => error instanceof WorkflowRequestError && error.code === 'record-source-denied';
const maxVisibleSuggestions = 50;
const filterThreshold = 5;
const matchesQuery = (label: string, query: string) => {
  const needle = query.trim().toLowerCase();
  return !needle || label.toLowerCase().includes(needle);
};
type State =
  | { kind: 'loading' }
  | { kind: 'error' }
  | { kind: 'ready'; candidates: Candidates; grants: z.infer<typeof grantsSchema> };

export function WorkflowSharing({
  workspaceId,
  id,
  provider = false,
  workflow,
  changed,
}: {
  workspaceId: string;
  id: string;
  provider?: boolean;
  workflow?: Workflow;
  changed: () => Promise<void>;
}) {
  const base = `/workspaces/${workspaceId}/workflows`;
  const path = `${base}/${provider ? 'provider-integrations/' : ''}${id}`;
  const [state, setState] = useState<State>({ kind: 'loading' });
  const [principal, setPrincipal] = useState('');
  const [permissions, setPermissions] = useState<string[]>([]);
  const [holderQuery, setHolderQuery] = useState('');
  const [audience, setAudience] = useState<string[]>(workflow?.historyAudience ?? []);
  const [audienceQuery, setAudienceQuery] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [message, setMessage] = useState('');
  const [refreshWarning, setRefreshWarning] = useState('');
  const load = useCallback(async () => {
    try {
      const [candidates, grants] = await Promise.all([
        workflowRequest(`${base}/sharing-candidates`),
        workflowRequest(`${path}/grants`),
      ]);
      setState({
        kind: 'ready',
        candidates: sharingCandidatesSchema.parse(candidates),
        grants: grantsSchema.parse(grants),
      });
      return true;
    } catch (failure) {
      const accessLost = failure instanceof WorkflowRequestError && [401, 403, 404].includes(failure.status);
      setState(previous => (previous.kind === 'ready' && !accessLost ? previous : { kind: 'error' }));
      return false;
    }
  }, [base, path]);
  useEffect(() => {
    void load();
  }, [load]);
  async function save(suffix: string, body: unknown, success: string) {
    if (busy) return;
    setBusy(true);
    setError('');
    setMessage('');
    setRefreshWarning('');
    try {
      await workflowRequest(`${path}/${suffix}`, 'PUT', body);
      setMessage(success);
      try {
        const [loaded] = await Promise.all([load(), changed()]);
        if (!loaded)
          setRefreshWarning('The change was saved, but the latest access could not load. Reload access to check it.');
      } catch {
        setRefreshWarning('The change was saved, but the latest workflow could not load. Refresh to check it.');
      }
    } catch (failure) {
      setError(
        denied(failure)
          ? `${recordSourceDenied} Your choices are retained.`
          : 'This change could not be confirmed. Your choices are retained. Reload access before retrying.',
      );
    } finally {
      setBusy(false);
    }
  }
  const levels = provider
    ? [
        { value: 'use', label: 'Can use', permissions: ['use'] },
        { value: 'manage', label: 'Can manage', permissions: ['use', 'manage'] },
      ]
    : [
        { value: 'read', label: 'Can view', permissions: ['read'] },
        { value: 'invoke', label: 'Can run', permissions: ['read', 'invoke'] },
        { value: 'manage', label: 'Can manage', permissions: ['read', 'invoke', 'manage'] },
      ];
  const levelOf = (permissions: string[]) =>
    [...levels].reverse().find(level => permissions.includes(level.value))?.value ?? '';
  const share = (key: string, value: string) => {
    const [kind, target] = key.split(':');
    void save(
      'grants',
      { principal: { kind, id: target }, permissions: levels.find(item => item.value === value)?.permissions ?? [] },
      value ? 'Access saved.' : 'Access removed.',
    );
  };
  return (
    <section aria-label={provider ? 'Provider sharing' : 'Workflow sharing'} className="space-y-6">
      {state.kind === 'loading' && (
        <StatePanel kind="loading" title="Loading access" description="Checking who can use this." />
      )}
      {state.kind === 'error' && (
        <StatePanel kind="error" title="Access could not load" description="Check your access and retry.">
          <Button variant="outline" onClick={() => void load()}>
            Reload access
          </Button>
        </StatePanel>
      )}
      {state.kind === 'ready' &&
        (() => {
          const personName = (person: { id: string; name: string }) =>
            person.id === state.candidates.membershipId ? 'You' : person.name;
          const holders = new Map<string, { name: string; kind: 'person' | 'team'; permissions: string[] }>();
          for (const grant of state.grants) {
            const key = grant.membershipId ? `person:${grant.membershipId}` : `team:${grant.teamId}`;
            const person = state.candidates.people.find(item => item.id === grant.membershipId);
            const team = state.candidates.teams.find(item => item.id === grant.teamId);
            const holder = holders.get(key) ?? {
              name: person ? personName(person) : team ? team.name : 'Unavailable recipient',
              kind: grant.teamId ? 'team' : 'person',
              permissions: [],
            };
            holder.permissions.push(grant.permission);
            holders.set(key, holder);
          }
          const shareOptions: CandidateOption[] = [
            ...state.candidates.teams
              .filter(team => !holders.has(`team:${team.id}`))
              .map(team => ({ key: `team:${team.id}`, label: team.name, kind: 'team' as const })),
            ...state.candidates.people
              .filter(person => !holders.has(`person:${person.id}`))
              .map(person => ({ key: `person:${person.id}`, label: personName(person), kind: 'person' as const })),
          ];
          const shareOptionMap = new Map(shareOptions.map(option => [option.key, option]));
          const holderEntries = [...holders.entries()];
          const visibleHolders = holderEntries.filter(([, holder]) => matchesQuery(holder.name, holderQuery));

          const audienceSet = new Set(audience);
          const audiencePeople = audience.map(memberId => {
            const person = state.candidates.people.find(item => item.id === memberId);
            return {
              id: memberId,
              name: person ? personName(person) : 'Unavailable member',
            };
          });
          const visibleAudience = audiencePeople.filter(person => matchesQuery(person.name, audienceQuery));
          const availableAudience = state.candidates.people.filter(person => !audienceSet.has(person.id));
          const availableAudienceMap = new Map(availableAudience.map(person => [person.id, personName(person)]));

          return (
            <>
              <div className="space-y-4">
                <div className="flex flex-wrap items-baseline justify-between gap-2">
                  <div className="space-y-0.5">
                    <h2 className="font-medium">Access</h2>
                    <p className="text-sm text-muted-foreground">
                      {provider ? 'Credentials stay private.' : 'Each person’s run history stays private.'}
                    </p>
                  </div>
                  <span className="text-xs text-muted-foreground">
                    {holders.size} {holders.size === 1 ? 'member' : 'people & teams'}
                  </span>
                </div>
                {shareOptions.length > 0 && (
                  <div className="flex flex-col gap-2 sm:flex-row sm:items-center">
                    <div className="min-w-0 flex-1">
                      <Combobox<string>
                        items={shareOptions.map(option => option.key)}
                        value={principal || null}
                        autoHighlight
                        disabled={busy}
                        itemToStringLabel={key => shareOptionMap.get(key)?.label ?? ''}
                        filter={(key, query) => matchesQuery(shareOptionMap.get(key)?.label ?? '', query)}
                        onValueChange={value => {
                          if (!value) {
                            setPrincipal('');
                            return;
                          }
                          setPrincipal(value);
                          setPermissions(
                            levels.find(level => level.value === levelOf(holders.get(value)?.permissions ?? []))
                              ?.permissions ?? levels[0]!.permissions,
                          );
                        }}
                      >
                        <ComboboxInput
                          id={`share-${id}`}
                          aria-label="Person or team"
                          placeholder="Search people or teams to add…"
                          disabled={busy}
                        />
                        <ComboboxContent>
                          <ComboboxEmpty>No matching people or teams.</ComboboxEmpty>
                          <ComboboxList>
                            {(key: string, index: number) => {
                              if (index >= maxVisibleSuggestions) return null;
                              const option = shareOptionMap.get(key);
                              return (
                                option && (
                                  <ComboboxItem key={key} value={key}>
                                    <span className="flex min-w-0 flex-1 items-center justify-between gap-2">
                                      <span className="truncate">{option.label}</span>
                                      <span className="shrink-0 text-xs text-muted-foreground">
                                        {option.kind === 'team' ? 'Team' : 'Person'}
                                      </span>
                                    </span>
                                  </ComboboxItem>
                                )
                              );
                            }}
                          </ComboboxList>
                        </ComboboxContent>
                      </Combobox>
                    </div>
                    <div className="flex shrink-0 items-center gap-2">
                      <Select
                        items={levels}
                        value={levelOf(permissions)}
                        disabled={busy || !principal}
                        onValueChange={value => {
                          if (value) setPermissions(levels.find(level => level.value === value)?.permissions ?? []);
                        }}
                      >
                        <SelectTrigger aria-label="Access level">
                          <SelectValue placeholder="Access" />
                        </SelectTrigger>
                        <SelectContent>
                          {levels.map(level => (
                            <SelectItem key={level.value} value={level.value}>
                              {level.label}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                      <Button
                        disabled={busy || !principal || !permissions.length}
                        aria-busy={busy}
                        onClick={() => {
                          share(principal, levelOf(permissions));
                          setPrincipal('');
                          setPermissions([]);
                        }}
                      >
                        Share
                      </Button>
                    </div>
                  </div>
                )}
                {holders.size > filterThreshold && (
                  <SearchField
                    id={`filter-access-${id}`}
                    label="Filter people and teams with access"
                    placeholder="Filter people and teams with access"
                    value={holderQuery}
                    onChange={setHolderQuery}
                  />
                )}
                {holders.size > 0 && (
                  <div className="max-h-72 overflow-y-auto rounded-lg border border-border">
                    {visibleHolders.length > 0 ? (
                      <ul aria-label="People with access" className="divide-y divide-border">
                        {visibleHolders.map(([key, holder]) => (
                          <li key={key} className="flex items-center justify-between gap-3 px-3 py-2 text-sm">
                            <span className="flex min-w-0 items-center gap-2">
                              <span className="truncate">{holder.name}</span>
                              {holder.kind === 'team' && <Badge variant="secondary">Team</Badge>}
                            </span>
                            <Select
                              items={[...levels, { value: 'remove', label: 'Remove access' }]}
                              value={levelOf(holder.permissions)}
                              disabled={busy}
                              onValueChange={value => {
                                if (value) share(key, value === 'remove' ? '' : value);
                              }}
                            >
                              <SelectTrigger size="sm" aria-label={`Access for ${holder.name}`}>
                                <SelectValue />
                              </SelectTrigger>
                              <SelectContent>
                                {levels.map(level => (
                                  <SelectItem key={level.value} value={level.value}>
                                    {level.label}
                                  </SelectItem>
                                ))}
                                <SelectItem value="remove">Remove access</SelectItem>
                              </SelectContent>
                            </Select>
                          </li>
                        ))}
                      </ul>
                    ) : (
                      <p className="px-3 py-4 text-center text-sm text-muted-foreground">
                        No matching people or teams with access.
                      </p>
                    )}
                  </div>
                )}
              </div>
              {workflow && workflow.definition.triggers.some(isUnattendedTrigger) && (
                <section aria-label="Scheduled runs" className="space-y-4 border-t border-border pt-6">
                  <div className="flex flex-wrap items-baseline justify-between gap-2">
                    <div className="space-y-0.5">
                      <h2 className="font-medium">Scheduled runs</h2>
                      <p className="text-sm text-muted-foreground">
                        Scheduled runs use the access of the person who turns the workflow on. Saving here makes that
                        you and pauses the workflow until it is activated again.
                      </p>
                    </div>
                    <span className="text-xs text-muted-foreground">
                      {audience.length} {audience.length === 1 ? 'person' : 'people'}
                    </span>
                  </div>
                  <div className="space-y-3">
                    {availableAudience.length > 0 && (
                      <Combobox<string>
                        items={availableAudience.map(person => person.id)}
                        value={null}
                        autoHighlight
                        disabled={busy}
                        itemToStringLabel={memberId => availableAudienceMap.get(memberId) ?? ''}
                        filter={(memberId, query) => matchesQuery(availableAudienceMap.get(memberId) ?? '', query)}
                        onValueChange={memberId => {
                          if (memberId && !audienceSet.has(memberId)) {
                            setAudience(previous => [...previous, memberId]);
                          }
                        }}
                      >
                        <ComboboxInput
                          id={`scheduled-audience-${id}`}
                          aria-label="Add someone to see scheduled runs"
                          placeholder="Search people to add to scheduled runs…"
                          disabled={busy}
                        />
                        <ComboboxContent>
                          <ComboboxEmpty>No matching people.</ComboboxEmpty>
                          <ComboboxList>
                            {(memberId: string, index: number) => {
                              if (index >= maxVisibleSuggestions) return null;
                              const label = availableAudienceMap.get(memberId);
                              return (
                                label && (
                                  <ComboboxItem key={memberId} value={memberId}>
                                    <span className="truncate">{label}</span>
                                  </ComboboxItem>
                                )
                              );
                            }}
                          </ComboboxList>
                        </ComboboxContent>
                      </Combobox>
                    )}
                    {audience.length > filterThreshold && (
                      <SearchField
                        id={`filter-audience-${id}`}
                        label="Filter people who see scheduled runs"
                        placeholder="Filter selected people"
                        value={audienceQuery}
                        onChange={setAudienceQuery}
                      />
                    )}
                    <div className="max-h-60 overflow-y-auto rounded-lg border border-border">
                      {visibleAudience.length > 0 ? (
                        <ul aria-label="Who sees scheduled runs" className="divide-y divide-border">
                          {visibleAudience.map(person => (
                            <li key={person.id} className="flex items-center justify-between gap-3 px-3 py-2 text-sm">
                              <span className="min-w-0 truncate">{person.name}</span>
                              <Button
                                variant="ghost"
                                size="icon-sm"
                                aria-label={`Remove ${person.name} from scheduled runs`}
                                disabled={busy || audience.length <= 1}
                                onClick={() => setAudience(previous => previous.filter(item => item !== person.id))}
                              >
                                <CloseIcon size="md" aria-hidden="true" />
                              </Button>
                            </li>
                          ))}
                        </ul>
                      ) : (
                        <p className="px-3 py-4 text-center text-sm text-muted-foreground">
                          {audience.length === 0 ? 'Add at least one person.' : 'No matching people.'}
                        </p>
                      )}
                    </div>
                  </div>
                  <Button
                    variant="outline"
                    disabled={busy || !audience.length}
                    aria-busy={busy}
                    onClick={() =>
                      void save(
                        'sponsorship',
                        { historyAudience: audience },
                        'Scheduled runs saved. Activate the saved revision to start scheduled runs.',
                      )
                    }
                  >
                    Save scheduled runs
                  </Button>
                </section>
              )}
            </>
          );
        })()}
      {error && (
        <div role="alert" className="flex flex-wrap items-center gap-3 text-sm text-destructive">
          <p>{error}</p>
          <Button variant="outline" size="sm" onClick={() => void load()}>
            Reload access
          </Button>
        </div>
      )}
      {message && (
        <p role="status" className="text-sm text-muted-foreground">
          {message}
        </p>
      )}
      {refreshWarning && (
        <div role="status" className="space-y-2 text-sm text-muted-foreground">
          <p>{refreshWarning}</p>
          <Button
            variant="outline"
            size="sm"
            onClick={() => void load().then(loaded => loaded && setRefreshWarning(''))}
          >
            Reload access
          </Button>
        </div>
      )}
    </section>
  );
}
