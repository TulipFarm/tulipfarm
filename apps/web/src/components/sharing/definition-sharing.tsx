import { useMemo, useState } from 'react';
import { ChevronDownIcon } from '@tulipfarm/icons';
import { Button } from '@tulipfarm/sprout/button';
import { Checkbox } from '@tulipfarm/sprout/checkbox';
import { Label } from '@tulipfarm/sprout/label';
import { Popover, PopoverContent, PopoverTrigger } from '@tulipfarm/sprout/popover';
import { SearchField } from '@tulipfarm/sprout/search-field';
import { Separator } from '@tulipfarm/sprout/separator';
import { AudienceAvatar } from '@/components/sharing/audience-avatar';
import { AudiencePicker, type AudienceOption } from '@/components/sharing/audience-picker';
import { GeneralAccess } from '@/components/sharing/general-access';

export type SharingCandidates = {
  people: readonly {
    membershipId: string;
    name: string;
    email?: string | null | undefined;
    image?: string | null | undefined;
  }[];
  teams: readonly { id: string; name: string }[];
};

const filterThreshold = 5;

function defaultPermissions<P extends string>(permissions: readonly P[]): P[] {
  const next = new Set<P>();
  const read = permissions.find(item => item === 'read');
  if (read) next.add(read);
  const use = permissions.find(item => item === 'invoke' || item === 'use');
  if (use) next.add(use);
  if (next.size === 0 && permissions[0]) next.add(permissions[0]);
  return [...next].sort();
}

function summarizePermissions<P extends string>(granted: readonly P[]): string {
  if (granted.includes('manage' as P)) return 'Manager';
  if (granted.includes('edit' as P)) return 'Editor';
  if (granted.includes('invoke' as P) || granted.includes('use' as P)) return 'User';
  if (granted.includes('read' as P)) return 'Viewer';
  return granted.length ? `${granted[0]!.charAt(0).toUpperCase()}${granted[0]!.slice(1)}` : 'No access';
}

function togglePermission<P extends string>(permissions: readonly P[], current: P[], permission: P, checked: boolean) {
  const next = new Set(current);
  if (checked) {
    next.add(permission);
    const read = permissions.find(item => item === 'read');
    if (read) next.add(read);
  } else if (permission === 'read') {
    next.clear();
  } else {
    next.delete(permission);
  }
  return [...next];
}

export function DefinitionSharingEditor<P extends string>({
  workspaceId,
  candidates,
  permissions,
  people,
  teams,
  setPeople,
  setTeams,
  disabled,
}: {
  workspaceId: string;
  candidates: SharingCandidates;
  permissions: readonly P[];
  people: { membershipId: string; permissions: P[] }[];
  teams: { teamId: string; permissions: P[] }[];
  setPeople: (value: { membershipId: string; permissions: P[] }[]) => void;
  setTeams: (value: { teamId: string; permissions: P[] }[]) => void;
  disabled: boolean;
}) {
  const [filterQuery, setFilterQuery] = useState('');

  const activePeople = useMemo(() => people.filter(grant => grant.permissions.length > 0), [people]);
  const activeTeams = useMemo(() => teams.filter(grant => grant.permissions.length > 0), [teams]);

  const peopleById = useMemo(
    () => new Map(candidates.people.map(person => [person.membershipId, person])),
    [candidates.people],
  );
  const teamsById = useMemo(() => new Map(candidates.teams.map(team => [team.id, team])), [candidates.teams]);

  const grantedPeopleIds = useMemo(() => new Set(activePeople.map(grant => grant.membershipId)), [activePeople]);
  const grantedTeamIds = useMemo(() => new Set(activeTeams.map(grant => grant.teamId)), [activeTeams]);

  const pickerOptions = useMemo<AudienceOption[]>(() => {
    const teamOptions: AudienceOption[] = candidates.teams
      .filter(team => !grantedTeamIds.has(team.id))
      .map(team => ({
        key: `team:${team.id}`,
        id: team.id,
        kind: 'team',
        label: team.name,
      }));
    const personOptions: AudienceOption[] = candidates.people
      .filter(person => !grantedPeopleIds.has(person.membershipId))
      .map(person => ({
        key: `person:${person.membershipId}`,
        id: person.membershipId,
        kind: 'person',
        label: person.name,
        subtitle: person.email ?? undefined,
        image: person.image ?? undefined,
      }));
    return [...teamOptions, ...personOptions];
  }, [candidates.people, candidates.teams, grantedPeopleIds, grantedTeamIds]);

  const rows = useMemo(() => {
    const teamRows = activeTeams.map(grant => {
      const team = teamsById.get(grant.teamId);
      return {
        key: `team:${grant.teamId}`,
        kind: 'team' as const,
        id: grant.teamId,
        name: team?.name ?? 'Unavailable team',
        subtitle: 'Team',
        image: null as string | null,
        permissions: grant.permissions,
      };
    });
    const personRows = activePeople.map(grant => {
      const person = peopleById.get(grant.membershipId);
      return {
        key: `person:${grant.membershipId}`,
        kind: 'person' as const,
        id: grant.membershipId,
        name: person?.name ?? 'Unavailable person',
        subtitle: person?.email ?? 'Person',
        image: person?.image ?? null,
        permissions: grant.permissions,
      };
    });
    return [...personRows, ...teamRows];
  }, [activePeople, activeTeams, peopleById, teamsById]);

  const visibleRows = useMemo(() => {
    const needle = filterQuery.trim().toLowerCase();
    if (!needle) return rows;
    return rows.filter(row => row.name.toLowerCase().includes(needle) || row.subtitle.toLowerCase().includes(needle));
  }, [filterQuery, rows]);

  function addRecipient(option: AudienceOption) {
    const initial = defaultPermissions(permissions);
    if (option.kind === 'person') {
      setPeople([
        ...people.filter(grant => grant.membershipId !== option.id),
        { membershipId: option.id, permissions: initial },
      ]);
      return;
    }
    setTeams([...teams.filter(grant => grant.teamId !== option.id), { teamId: option.id, permissions: initial }]);
  }

  function removeRecipient(kind: 'person' | 'team', id: string) {
    if (kind === 'person') {
      setPeople(people.filter(grant => grant.membershipId !== id));
      return;
    }
    setTeams(teams.filter(grant => grant.teamId !== id));
  }

  function updatePermission(kind: 'person' | 'team', id: string, permission: P, checked: boolean) {
    if (kind === 'person') {
      const current = people.find(grant => grant.membershipId === id)?.permissions ?? [];
      const next = togglePermission(permissions, current, permission, checked);
      setPeople([
        ...people.filter(grant => grant.membershipId !== id),
        ...(next.length > 0 ? [{ membershipId: id, permissions: next }] : []),
      ]);
      return;
    }
    const current = teams.find(grant => grant.teamId === id)?.permissions ?? [];
    const next = togglePermission(permissions, current, permission, checked);
    setTeams([
      ...teams.filter(grant => grant.teamId !== id),
      ...(next.length > 0 ? [{ teamId: id, permissions: next }] : []),
    ]);
  }

  return (
    <fieldset disabled={disabled} className="space-y-5">
      <legend className="sr-only">Definition access</legend>
      {pickerOptions.length > 0 && (
        <AudiencePicker workspaceId={workspaceId} options={pickerOptions} onSelect={addRecipient} disabled={disabled} />
      )}

      <div className="space-y-3">
        <div className="flex items-center justify-between gap-2">
          <h4 className="text-sm font-medium">People with access</h4>
          {rows.length > filterThreshold && (
            <div className="w-56">
              <SearchField
                label="Filter people with access"
                placeholder="Filter"
                value={filterQuery}
                onChange={setFilterQuery}
              />
            </div>
          )}
        </div>

        <ul aria-label="People with access" className="space-y-1">
          <li className="flex items-center justify-between gap-3 py-1.5">
            <div className="flex min-w-0 items-center gap-3">
              <AudienceAvatar kind="person" id="owner" name="You" />
              <div className="min-w-0">
                <p className="truncate text-sm font-medium">You</p>
              </div>
            </div>
            <span className="shrink-0 text-sm text-muted-foreground">Owner</span>
          </li>
          {visibleRows.map(row => (
            <li key={row.key} className="flex items-center justify-between gap-3 py-1.5">
              <div className="flex min-w-0 items-center gap-3">
                <AudienceAvatar kind={row.kind} id={row.id} name={row.name} image={row.image} />
                <div className="min-w-0">
                  <p className="truncate text-sm font-medium">{row.name}</p>
                  <p className="truncate text-xs text-muted-foreground">{row.subtitle}</p>
                </div>
              </div>
              <Popover>
                <PopoverTrigger
                  render={
                    <Button
                      variant="ghost"
                      size="sm"
                      disabled={disabled}
                      aria-label={`Change access for ${row.name}`}
                    />
                  }
                >
                  {summarizePermissions(row.permissions)}
                  <ChevronDownIcon size="sm" data-icon="inline-end" aria-hidden="true" />
                </PopoverTrigger>
                <PopoverContent align="end">
                  <div className="w-44 space-y-2.5 p-1">
                    <div className="space-y-2">
                      {permissions.map(permission => (
                        <Label key={permission}>
                          <Checkbox
                            disabled={disabled}
                            checked={row.permissions.includes(permission)}
                            onCheckedChange={checked => updatePermission(row.kind, row.id, permission, checked)}
                          />
                          {`${permission.charAt(0).toUpperCase()}${permission.slice(1)}`}
                        </Label>
                      ))}
                    </div>
                    <Separator />
                    <Button
                      variant="ghost-destructive"
                      size="sm"
                      disabled={disabled}
                      onClick={() => removeRecipient(row.kind, row.id)}
                    >
                      Remove access
                    </Button>
                  </div>
                </PopoverContent>
              </Popover>
            </li>
          ))}
        </ul>

        {rows.length > 0 && visibleRows.length === 0 && (
          <p className="text-sm text-muted-foreground">No people or teams match your filter.</p>
        )}
      </div>

      <GeneralAccess />
    </fieldset>
  );
}
