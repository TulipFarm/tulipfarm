import { useMemo, useState } from 'react';
import { BellIcon, BellOffIcon, CloseIcon, GlobeIcon, LockIcon, UsersIcon } from '@tulipfarm/icons';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogTitle,
} from '@tulipfarm/sprout/alert-dialog';
import { Button } from '@tulipfarm/sprout/button';
import { Popover, PopoverContent, PopoverTrigger } from '@tulipfarm/sprout/popover';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@tulipfarm/sprout/select';
import { Separator } from '@tulipfarm/sprout/separator';
import { AccessList, AccessListRow } from '@tulipfarm/sprout/share';
import { toast } from '@tulipfarm/sprout/toast';
import { AudiencePicker, GeneralAccess, type AudienceOption } from '@/components/sharing';
import { Chip } from '@/components/ui/chip';
import { useSharingCandidates } from '@/features/agents/sharing';
import { TableRequestError } from '@/features/tables/request-state';
import type { TaskGrant, TaskRole, TaskSharing, TaskVisibility } from './api';
import { taskSharingApi, taskWatchApi } from './task-api';

export type TaskSharingDraft = {
  visibility: TaskVisibility;
  workspaceRole: TaskRole;
  grants: TaskGrant[];
};

type TaskPrincipal = Pick<TaskGrant, 'principalType' | 'principalId'>;

function principalKey(principal: TaskPrincipal): string {
  return `${principal.principalType}:${principal.principalId}`;
}

function roleLabel(role: TaskRole): string {
  return role === 'write' ? 'Can edit' : 'Can view';
}

function draftFromSharing(sharing: TaskSharing): TaskSharingDraft {
  return {
    visibility: sharing.visibility,
    workspaceRole: sharing.workspaceRole,
    grants: sharing.grants,
  };
}

function RoleSelect({
  value,
  ariaLabel,
  disabled,
  onChange,
}: {
  value: TaskRole;
  ariaLabel: string;
  disabled: boolean;
  onChange: (next: TaskRole) => void;
}) {
  return (
    <Select
      value={value}
      onValueChange={next => {
        if (next === 'read' || next === 'write') onChange(next);
      }}
      disabled={disabled}
    >
      <SelectTrigger size="sm" aria-label={ariaLabel}>
        <SelectValue>{roleLabel(value)}</SelectValue>
      </SelectTrigger>
      <SelectContent>
        <SelectItem value="write">Can edit</SelectItem>
        <SelectItem value="read">Can view</SelectItem>
      </SelectContent>
    </Select>
  );
}

export function sharingLabel(sharing: Pick<TaskSharing, 'visibility' | 'grants'>): string {
  if (sharing.visibility === 'workspace') return 'Everyone';
  if (sharing.grants.length === 0) return 'Only me';
  return `Shared (${sharing.grants.length})`;
}

export function SharingIcon({ visibility, grantCount }: { visibility: TaskVisibility; grantCount: number }) {
  if (visibility === 'workspace') return <GlobeIcon size="xs" aria-hidden="true" />;
  if (grantCount > 0) return <UsersIcon size="xs" aria-hidden="true" />;
  return <LockIcon size="xs" aria-hidden="true" />;
}

function SharingEditorBody({
  workspaceId,
  value,
  ownerMembershipId,
  editable,
  busy,
  onChange,
}: {
  workspaceId: string;
  value: TaskSharingDraft;
  ownerMembershipId: string | null;
  editable: boolean;
  busy: boolean;
  onChange: (next: TaskSharingDraft) => void;
}) {
  const candidatesRead = useSharingCandidates(workspaceId);
  const candidates = candidatesRead.state.kind === 'ready' ? candidatesRead.state.data : { people: [], teams: [] };

  const peopleById = useMemo(
    () => new Map(candidates.people.map(person => [person.membershipId, person])),
    [candidates.people],
  );
  const teamsById = useMemo(() => new Map(candidates.teams.map(team => [team.id, team])), [candidates.teams]);

  const grantedMembers = useMemo(
    () => new Set(value.grants.filter(g => g.principalType === 'member').map(g => g.principalId)),
    [value.grants],
  );
  const grantedTeams = useMemo(
    () => new Set(value.grants.filter(g => g.principalType === 'team').map(g => g.principalId)),
    [value.grants],
  );

  const pickerOptions = useMemo<AudienceOption[]>(() => {
    const teamOptions: AudienceOption[] = candidates.teams
      .filter(team => !grantedTeams.has(team.id))
      .map(team => ({ key: `team:${team.id}`, id: team.id, kind: 'team', label: team.name }));
    const personOptions: AudienceOption[] = candidates.people
      .filter(person => person.membershipId !== ownerMembershipId && !grantedMembers.has(person.membershipId))
      .map(person => ({
        key: `person:${person.membershipId}`,
        id: person.membershipId,
        kind: 'person',
        label: person.name,
        subtitle: person.email ?? undefined,
      }));
    return [...teamOptions, ...personOptions];
  }, [candidates.people, candidates.teams, grantedMembers, grantedTeams, ownerMembershipId]);

  const addGrant = (option: AudienceOption) => {
    const principal: TaskPrincipal = {
      principalType: option.kind === 'team' ? 'team' : 'member',
      principalId: option.id,
    };
    const key = principalKey(principal);
    const next: TaskGrant = { ...principal, role: 'write' };
    onChange({
      ...value,
      grants: [...value.grants.filter(g => principalKey(g) !== key), next],
    });
  };

  const updateRole = (principal: TaskPrincipal, role: TaskRole) => {
    const key = principalKey(principal);
    onChange({
      ...value,
      grants: value.grants.map(g => (principalKey(g) === key ? { ...g, role } : g)),
    });
  };

  const removeGrant = (principal: TaskPrincipal) => {
    const key = principalKey(principal);
    onChange({
      ...value,
      grants: value.grants.filter(g => principalKey(g) !== key),
    });
  };

  const owner = ownerMembershipId ? peopleById.get(ownerMembershipId) : undefined;

  return (
    <div className="w-80 space-y-3 p-3">
      {editable && (
        <AudiencePicker
          workspaceId={workspaceId}
          options={pickerOptions}
          onSelect={addGrant}
          disabled={busy || candidatesRead.state.kind !== 'ready'}
          placeholder={candidatesRead.state.kind === 'loading' ? 'Loading people and teams…' : 'Add people or teams…'}
        />
      )}
      {candidatesRead.state.kind === 'error' && (
        <div className="flex items-center justify-between gap-2 rounded-md border border-destructive/30 bg-destructive/5 px-2.5 py-1.5 text-xs text-destructive">
          <span>Could not load people and teams.</span>
          <Button size="sm" variant="ghost" onClick={candidatesRead.refresh}>
            Retry
          </Button>
        </div>
      )}
      <div className="space-y-1.5">
        <p className="text-xs font-medium text-muted-foreground">People and teams with access</p>
        {candidatesRead.state.kind === 'loading' && (ownerMembershipId || value.grants.length > 0) ? (
          <p className="py-1 text-xs text-muted-foreground">Loading access list…</p>
        ) : (
          <AccessList>
            {owner && (
              <AccessListRow
                kind="person"
                entityId={owner.membershipId}
                name={owner.name}
                subtitle={owner.email ?? undefined}
                action={<span className="text-xs text-muted-foreground">Owner</span>}
              />
            )}
            {value.grants.map(grant => {
              const isTeam = grant.principalType === 'team';
              const team = isTeam ? teamsById.get(grant.principalId) : undefined;
              const person = !isTeam ? peopleById.get(grant.principalId) : undefined;
              const name = isTeam ? (team?.name ?? 'Team') : (person?.name ?? 'Member');
              const subtitle = isTeam ? 'Team' : (person?.email ?? undefined);
              return (
                <AccessListRow
                  key={principalKey(grant)}
                  kind={isTeam ? 'team' : 'person'}
                  entityId={grant.principalId}
                  name={name}
                  subtitle={subtitle}
                  action={
                    editable ? (
                      <div className="flex items-center gap-1">
                        <RoleSelect
                          value={grant.role}
                          ariaLabel={`Access level for ${name}`}
                          disabled={busy}
                          onChange={next => updateRole(grant, next)}
                        />
                        <Button
                          size="icon-xs"
                          variant="ghost"
                          aria-label={`Remove ${name}`}
                          disabled={busy}
                          onClick={() => removeGrant(grant)}
                        >
                          <CloseIcon size="xs" aria-hidden="true" />
                        </Button>
                      </div>
                    ) : (
                      <span className="text-xs text-muted-foreground">{roleLabel(grant.role)}</span>
                    )
                  }
                />
              );
            })}
            {!owner && value.grants.length === 0 && (
              <p className="py-1 text-xs text-muted-foreground">
                {value.visibility === 'workspace'
                  ? 'Everyone in this workspace can access this task.'
                  : 'Only you have access.'}
              </p>
            )}
          </AccessList>
        )}
      </div>
      <Separator />
      <GeneralAccess
        value={value.visibility}
        onChange={editable ? visibility => onChange({ ...value, visibility }) : undefined}
        disabled={busy || !editable}
        restrictedLabel={value.grants.length === 0 ? 'Restricted (Only me)' : 'Restricted'}
        restrictedDescription={
          value.grants.length === 0
            ? 'Only you can open this task'
            : 'Only people and teams added above can open this task'
        }
        workspaceLabel="Everyone in workspace"
        workspaceDescription="Anyone in this workspace can find and open this task"
        roleLabel={roleLabel(value.workspaceRole)}
      />
      {value.visibility === 'workspace' && editable && (
        <div className="flex items-center justify-between gap-2">
          <span className="text-xs text-muted-foreground">Workspace access level</span>
          <RoleSelect
            value={value.workspaceRole}
            ariaLabel="Workspace access level"
            disabled={busy}
            onChange={next => onChange({ ...value, workspaceRole: next })}
          />
        </div>
      )}
    </div>
  );
}

export function TaskSharingPopover({
  workspaceId,
  tableId,
  rowId,
  sharing,
  onSaved,
}: {
  workspaceId: string;
  tableId: string;
  rowId: string;
  sharing: TaskSharing;
  onSaved: () => Promise<void>;
}) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [draft, setDraft] = useState<TaskSharingDraft>(() => draftFromSharing(sharing));

  const handleOpenChange = (next: boolean) => {
    if (next) setDraft(draftFromSharing(sharing));
    setOpen(next);
  };

  const commit = async (next: TaskSharingDraft) => {
    setDraft(next);
    setBusy(true);
    try {
      await taskSharingApi(workspaceId, tableId, rowId).save(next);
      await onSaved();
    } catch (failure) {
      toast.add({
        title: failure instanceof TableRequestError ? failure.message : 'Sharing settings could not be updated.',
        type: 'error',
      });
      setDraft(draftFromSharing(sharing));
    } finally {
      setBusy(false);
    }
  };

  return (
    <Popover open={open} onOpenChange={handleOpenChange}>
      <PopoverTrigger
        render={<Button variant="outline" size="sm" aria-label={`Task visibility: ${sharingLabel(sharing)}`} />}
      >
        <SharingIcon visibility={sharing.visibility} grantCount={sharing.grants.length} />
        {sharingLabel(sharing)}
      </PopoverTrigger>
      <PopoverContent size="picker" align="end" sideOffset={4}>
        <SharingEditorBody
          workspaceId={workspaceId}
          value={draft}
          ownerMembershipId={sharing.ownerMembershipId}
          editable={sharing.isOwner}
          busy={busy}
          onChange={next => void commit(next)}
        />
      </PopoverContent>
    </Popover>
  );
}

export function ComposerSharingChip({
  workspaceId,
  me,
  value,
  inheritingParent,
  onChange,
  disabled,
}: {
  workspaceId: string;
  me: string | undefined;
  value: TaskSharingDraft;
  inheritingParent?: boolean;
  onChange: (next: TaskSharingDraft) => void;
  disabled: boolean;
}) {
  const [open, setOpen] = useState(false);
  const label = inheritingParent ? 'Same as parent' : sharingLabel(value);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        render={
          <Chip
            icon={<SharingIcon visibility={value.visibility} grantCount={value.grants.length} />}
            placeholder={false}
            disabled={disabled}
            title="Visibility"
            aria-label={`Visibility: ${label}`}
          />
        }
      >
        {label}
      </PopoverTrigger>
      <PopoverContent size="picker" align="start" sideOffset={4}>
        <SharingEditorBody
          workspaceId={workspaceId}
          value={value}
          ownerMembershipId={me ?? null}
          editable
          busy={disabled}
          onChange={onChange}
        />
      </PopoverContent>
    </Popover>
  );
}

export function TaskWatchButton({
  workspaceId,
  tableId,
  rowId,
  watching,
  watcherCount,
  onChanged,
}: {
  workspaceId: string;
  tableId: string;
  rowId: string;
  watching: boolean;
  watcherCount: number;
  onChanged: () => Promise<void>;
}) {
  const [busy, setBusy] = useState(false);
  const toggle = async () => {
    setBusy(true);
    try {
      const api = taskWatchApi(workspaceId, tableId, rowId);
      if (watching) await api.unwatch();
      else await api.watch();
      await onChanged();
    } catch (failure) {
      toast.add({
        title: failure instanceof TableRequestError ? failure.message : 'Could not update watch preference.',
        type: 'error',
      });
    } finally {
      setBusy(false);
    }
  };
  return (
    <Button
      variant={watching ? 'secondary' : 'outline'}
      size="sm"
      disabled={busy}
      aria-pressed={watching}
      onClick={() => void toggle()}
    >
      {watching ? <BellIcon size="sm" aria-hidden="true" /> : <BellOffIcon size="sm" aria-hidden="true" />}
      {watching ? 'Watching' : 'Watch'}
      {watcherCount > 0 ? ` (${watcherCount})` : ''}
    </Button>
  );
}

export function TaskAccessPrompt({
  open,
  memberName,
  actionLabel,
  busy,
  onCancel,
  onConfirm,
}: {
  open: boolean;
  memberName: string;
  actionLabel: string;
  busy: boolean;
  onCancel: () => void;
  onConfirm: () => void;
}) {
  return (
    <AlertDialog open={open} onOpenChange={next => !next && !busy && onCancel()}>
      <AlertDialogContent>
        <AlertDialogTitle>Share task with {memberName}?</AlertDialogTitle>
        <AlertDialogDescription>
          {memberName} doesn’t have access to this task yet. Share it with edit access so they can view, comment, and
          receive notifications?
        </AlertDialogDescription>
        <AlertDialogFooter>
          <AlertDialogCancel disabled={busy} onClick={onCancel}>
            Cancel
          </AlertDialogCancel>
          <AlertDialogAction disabled={busy} onClick={onConfirm}>
            {busy ? 'Sharing…' : `Share & ${actionLabel}`}
          </AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
