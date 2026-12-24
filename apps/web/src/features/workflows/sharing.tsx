import { useCallback, useEffect, useState } from 'react';
import { z } from 'zod';
import { CloseIcon } from '@tulipfarm/icons';
import {
  grantsSchema,
  isUnattendedTrigger,
  sharingCandidatesSchema,
  workflowSchema,
} from '@tulipfarm/workflows/contracts';
import { Button } from '@tulipfarm/sprout/button';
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
import { AudienceAvatar, AudiencePicker, GeneralAccess, type AudienceOption } from '@/components/sharing';
import { useAutoReview } from '@/features/settings/use-auto-review';
import { activateSavedWorkflow } from './activation-feedback';
import { workflowRequest, WorkflowRequestError } from './api';

type Candidates = z.infer<typeof sharingCandidatesSchema>;
type Workflow = z.infer<typeof workflowSchema>;
export const recordSourceDenied =
  'You or someone who sees run history cannot read this workflow’s table. Grant table read access or choose someone else.';
const denied = (error: unknown) => error instanceof WorkflowRequestError && error.code === 'record-source-denied';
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
  const { auto } = useAutoReview(workspaceId);
  const staysOn = auto && !!workflow?.enabled && workflow.activeRevision === workflow.revision;
  const base = `/workspaces/${workspaceId}/workflows`;
  const path = `${base}/${provider ? 'provider-integrations/' : ''}${id}`;
  const [state, setState] = useState<State>({ kind: 'loading' });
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
  async function save(suffix: string, body: unknown, success: string | ((result: unknown) => Promise<string>)) {
    if (busy) return;
    setBusy(true);
    setError('');
    setMessage('');
    setRefreshWarning('');
    try {
      const result = await workflowRequest(`${path}/${suffix}`, 'PUT', body);
      setMessage(typeof success === 'string' ? success : await success(result));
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
          const shareOptions: AudienceOption[] = [
            ...state.candidates.teams
              .filter(team => !holders.has(`team:${team.id}`))
              .map(team => ({ key: `team:${team.id}`, id: team.id, label: team.name, kind: 'team' as const })),
            ...state.candidates.people
              .filter(person => !holders.has(`person:${person.id}`))
              .map(person => ({
                key: `person:${person.id}`,
                id: person.id,
                label: personName(person),
                kind: 'person' as const,
              })),
          ];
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
          const availableAudienceOptions: AudienceOption[] = state.candidates.people
            .filter(person => !audienceSet.has(person.id))
            .map(person => ({
              key: `person:${person.id}`,
              id: person.id,
              kind: 'person',
              label: personName(person),
            }));

          return (
            <>
              <div className="space-y-5">
                {shareOptions.length > 0 && (
                  <AudiencePicker
                    workspaceId={workspaceId}
                    options={shareOptions}
                    onSelect={option => share(option.key, levels[0]!.value)}
                    disabled={busy}
                  />
                )}
                <div className="space-y-3">
                  <div className="flex items-center justify-between gap-2">
                    <h2 className="text-sm font-medium">People with access</h2>
                    {holders.size > filterThreshold && (
                      <div className="w-48">
                        <SearchField
                          id={`filter-access-${id}`}
                          label="Filter people with access"
                          placeholder="Filter"
                          value={holderQuery}
                          onChange={setHolderQuery}
                        />
                      </div>
                    )}
                  </div>
                  {holders.size > 0 ? (
                    visibleHolders.length > 0 ? (
                      <ul aria-label="People with access" className="space-y-1">
                        {visibleHolders.map(([key, holder]) => (
                          <li key={key} className="flex items-center justify-between gap-3 py-1.5">
                            <div className="flex min-w-0 items-center gap-3">
                              <AudienceAvatar
                                kind={holder.kind === 'team' ? 'team' : 'person'}
                                id={key}
                                name={holder.name}
                              />
                              <div className="min-w-0">
                                <p className="truncate text-sm font-medium">{holder.name}</p>
                                <p className="truncate text-xs text-muted-foreground">
                                  {holder.kind === 'team' ? 'Team' : 'Person'}
                                </p>
                              </div>
                            </div>
                            <div className="shrink-0">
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
                                  <SelectSeparator />
                                  <SelectItem value="remove">Remove access</SelectItem>
                                </SelectContent>
                              </Select>
                            </div>
                          </li>
                        ))}
                      </ul>
                    ) : (
                      <p className="text-sm text-muted-foreground">No matching people or teams with access.</p>
                    )
                  ) : (
                    <p className="text-sm text-muted-foreground">
                      {provider ? 'Credentials stay private.' : 'Each person’s run history stays private.'}
                    </p>
                  )}
                </div>

                <GeneralAccess
                  restrictedDescription={
                    provider
                      ? 'Only people and teams with access can use this connection'
                      : 'Only people and teams with access can view or run this workflow'
                  }
                />
              </div>
              {workflow && workflow.definition.triggers.some(isUnattendedTrigger) && (
                <section aria-label="Scheduled runs" className="space-y-4 border-t border-border pt-6">
                  <div className="space-y-0.5">
                    <h2 className="text-sm font-medium">Scheduled runs</h2>
                    <p className="text-xs text-muted-foreground">
                      Scheduled runs use the access of the person who turns the workflow on. Saving here makes that you
                      {staysOn ? '.' : ' and pauses the workflow until it is activated again.'}
                    </p>
                  </div>
                  <div className="space-y-3">
                    {availableAudienceOptions.length > 0 && (
                      <AudiencePicker
                        workspaceId={workspaceId}
                        options={availableAudienceOptions}
                        onSelect={option => {
                          if (!audienceSet.has(option.id)) setAudience(previous => [...previous, option.id]);
                        }}
                        disabled={busy}
                        label="Add someone to see scheduled runs"
                        placeholder="Add people to scheduled runs"
                      />
                    )}
                    <div className="flex items-center justify-between gap-2">
                      <h3 className="text-sm font-medium">People who see scheduled runs</h3>
                      {audience.length > filterThreshold && (
                        <div className="w-48">
                          <SearchField
                            id={`filter-audience-${id}`}
                            label="Filter people who see scheduled runs"
                            placeholder="Filter"
                            value={audienceQuery}
                            onChange={setAudienceQuery}
                          />
                        </div>
                      )}
                    </div>
                    {visibleAudience.length > 0 ? (
                      <ul aria-label="Who sees scheduled runs" className="space-y-1">
                        {visibleAudience.map(person => (
                          <li key={person.id} className="flex items-center justify-between gap-3 py-1.5 text-sm">
                            <div className="flex min-w-0 items-center gap-3">
                              <AudienceAvatar kind="person" id={person.id} name={person.name} />
                              <span className="min-w-0 truncate font-medium">{person.name}</span>
                            </div>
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
                      <p className="text-sm text-muted-foreground">
                        {audience.length === 0 ? 'Add at least one person.' : 'No matching people.'}
                      </p>
                    )}
                  </div>
                  <Button
                    variant="outline"
                    disabled={busy || !audience.length}
                    aria-busy={busy}
                    onClick={() =>
                      void save(
                        'sponsorship',
                        { historyAudience: audience },
                        staysOn
                          ? async result => {
                              const { workflow: current, notice } = await activateSavedWorkflow(
                                workspaceId,
                                workflowSchema.parse(result),
                              );
                              return current.enabled ? 'Scheduled runs saved.' : notice;
                            }
                          : 'Scheduled runs saved. Activate the saved revision to start scheduled runs.',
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
