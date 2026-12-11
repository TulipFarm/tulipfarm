import { useId, useMemo, useState } from 'react';
import { SearchField } from '@tulipfarm/sprout/search-field';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
} from '@tulipfarm/sprout/select';
import type { SecretGrant } from '@/features/secrets/contracts';
import { AudienceAvatar } from '@/components/sharing/audience-avatar';
import { AudiencePicker, type AudienceOption } from '@/components/sharing/audience-picker';
import { GeneralAccess } from '@/components/sharing/general-access';

export type People = {
  you: string;
  name: (membershipId: string) => string;
  members: { id: string; name: string; email?: string | undefined; image?: string | null | undefined }[];
  teams: { id: string; name: string }[];
};

export const canManage = (grant: SecretGrant) => grant.grantee.kind === 'member';

export type RoleOptions = Record<SecretGrant['role'], { label: string; hint: string }>;
export const roleOptions = {
  use: { label: 'Can use', hint: 'In their chats and tasks' },
  manage: { label: 'Can manage', hint: 'Also replace, change or delete it' },
} as const satisfies RoleOptions;

export function granteeKey(grant: SecretGrant) {
  return grant.grantee.kind === 'workspace'
    ? 'workspace'
    : grant.grantee.kind === 'team'
      ? `team:${grant.grantee.teamId}`
      : `member:${grant.grantee.membershipId}`;
}

const filterThreshold = 5;
const removeValue = '__remove__';

export function GrantsEditor({
  workspaceId = 'default',
  value,
  owner,
  people,
  disabled,
  onChange,
  description,
  roles = roleOptions,
  everyone = true,
  showOwner = true,
  addLabel = 'Add people and teams',
}: {
  workspaceId?: string;
  value: SecretGrant[];
  owner: string;
  people: People;
  disabled: boolean;
  onChange: (value: SecretGrant[]) => void;
  description?: string;
  roles?: RoleOptions;
  everyone?: boolean;
  showOwner?: boolean;
  addLabel?: string;
}) {
  const id = useId();
  const [filterQuery, setFilterQuery] = useState('');

  const hasWorkspaceGrant = useMemo(() => value.some(grant => grant.grantee.kind === 'workspace'), [value]);
  const directGrants = useMemo(() => value.filter(grant => grant.grantee.kind !== 'workspace'), [value]);
  const grantedKeys = useMemo(() => new Set(directGrants.map(granteeKey)), [directGrants]);

  const pickerOptions = useMemo<AudienceOption[]>(() => {
    const teamOptions: AudienceOption[] = people.teams
      .filter(team => !grantedKeys.has(`team:${team.id}`))
      .map(team => ({
        key: `team:${team.id}`,
        id: team.id,
        kind: 'team',
        label: team.name,
      }));
    const memberOptions: AudienceOption[] = people.members
      .filter(member => member.id !== owner && !grantedKeys.has(`member:${member.id}`))
      .map(member => ({
        key: `person:${member.id}`,
        id: member.id,
        kind: 'person',
        label: member.name,
        subtitle: member.email,
        image: member.image,
      }));
    return [...teamOptions, ...memberOptions];
  }, [grantedKeys, owner, people.members, people.teams]);

  const ownerMember = useMemo(() => people.members.find(item => item.id === owner), [owner, people.members]);
  const ownerName = owner === people.you ? 'You' : people.name(owner);

  const rows = useMemo(() => {
    return directGrants.map(grant => {
      if (grant.grantee.kind === 'team') {
        const teamId = grant.grantee.teamId;
        const name = people.teams.find(team => team.id === teamId)?.name ?? 'A team';
        return {
          key: granteeKey(grant),
          kind: 'team' as const,
          id: teamId,
          name,
          subtitle: 'Team',
          image: null as string | null,
          grant,
        };
      }
      const memberId = grant.grantee.kind === 'member' ? grant.grantee.membershipId : '';
      const member = people.members.find(item => item.id === memberId);
      return {
        key: granteeKey(grant),
        kind: 'person' as const,
        id: memberId,
        name: people.name(memberId),
        subtitle: member?.email ?? 'Person',
        image: member?.image ?? null,
        grant,
      };
    });
  }, [directGrants, people]);

  const visibleRows = useMemo(() => {
    const needle = filterQuery.trim().toLowerCase();
    if (!needle) return rows;
    return rows.filter(row => row.name.toLowerCase().includes(needle) || row.subtitle.toLowerCase().includes(needle));
  }, [filterQuery, rows]);

  function addRecipient(option: AudienceOption) {
    const grant: SecretGrant =
      option.kind === 'team'
        ? { grantee: { kind: 'team', teamId: option.id }, role: 'use' }
        : { grantee: { kind: 'member', membershipId: option.id }, role: 'use' };
    onChange([...value, grant]);
  }

  function updateGrantRole(targetKey: string, nextRole: string) {
    if (nextRole === removeValue) {
      onChange(value.filter(grant => granteeKey(grant) !== targetKey));
      return;
    }
    if (nextRole !== 'use' && nextRole !== 'manage') return;
    onChange(value.map(grant => (granteeKey(grant) === targetKey ? { ...grant, role: nextRole } : grant)));
  }

  function setGeneralAccess(mode: 'restricted' | 'workspace') {
    const withoutWorkspace = value.filter(grant => grant.grantee.kind !== 'workspace');
    if (mode === 'workspace') {
      onChange([{ grantee: { kind: 'workspace' }, role: 'use' }, ...withoutWorkspace]);
      return;
    }
    onChange(withoutWorkspace);
  }

  return (
    <div className="space-y-5">
      {description && <p className="text-sm text-muted-foreground">{description}</p>}
      {pickerOptions.length > 0 && (
        <AudiencePicker
          workspaceId={workspaceId}
          options={pickerOptions}
          onSelect={addRecipient}
          disabled={disabled}
          label={addLabel}
          placeholder={addLabel}
        />
      )}

      <div className="space-y-3">
        <div className="flex items-center justify-between gap-2">
          <h4 className="text-sm font-medium">People with access</h4>
          {rows.length > filterThreshold && (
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

        <ul className="space-y-1" aria-label="People with access">
          {showOwner && (
            <li className="flex items-center justify-between gap-3 py-1.5">
              <div className="flex min-w-0 items-center gap-3">
                <AudienceAvatar
                  kind="person"
                  id={owner}
                  name={ownerMember?.name ?? ownerName}
                  image={ownerMember?.image}
                />
                <div className="min-w-0">
                  <p className="truncate text-sm font-medium">{ownerName}</p>
                  {ownerMember?.email && <p className="truncate text-xs text-muted-foreground">{ownerMember.email}</p>}
                </div>
              </div>
              <span className="shrink-0 text-sm text-muted-foreground">Owner</span>
            </li>
          )}
          {visibleRows.map((row, index) => (
            <li key={row.key} className="flex items-center justify-between gap-3 py-1.5">
              <div className="flex min-w-0 items-center gap-3">
                <AudienceAvatar kind={row.kind} id={row.id} name={row.name} image={row.image} />
                <div className="min-w-0">
                  <p className="truncate text-sm font-medium">{row.name}</p>
                  <p className="truncate text-xs text-muted-foreground">{row.subtitle}</p>
                </div>
              </div>
              <div className="shrink-0">
                <Select
                  value={row.grant.role}
                  disabled={disabled}
                  onValueChange={next => {
                    if (next) updateGrantRole(row.key, next);
                  }}
                >
                  <SelectTrigger id={`${id}-${index}`} size="sm" aria-label={`Access for ${row.name}`}>
                    <SelectValue>{roles[row.grant.role].label}</SelectValue>
                  </SelectTrigger>
                  <SelectContent>
                    {(canManage(row.grant) ? (['use', 'manage'] as const) : (['use'] as const)).map(option => (
                      <SelectItem key={option} value={option}>
                        <span className="flex flex-col">
                          <span>{roles[option].label}</span>
                          <span className="text-xs text-muted-foreground">{roles[option].hint}</span>
                        </span>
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

        {rows.length > 0 && visibleRows.length === 0 && (
          <p className="text-sm text-muted-foreground">No people or teams match your filter.</p>
        )}
      </div>

      {everyone && (
        <GeneralAccess
          value={hasWorkspaceGrant ? 'workspace' : 'restricted'}
          onChange={setGeneralAccess}
          disabled={disabled}
          roleLabel={roles.use.label}
        />
      )}
    </div>
  );
}
