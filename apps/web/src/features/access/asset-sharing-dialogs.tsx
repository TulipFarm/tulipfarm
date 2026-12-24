import { useMemo, useState } from 'react';
import type { GovernanceSnapshot, PolicyPermission } from '@tulipfarm/workspaces/governance-contracts';
import { workflowSchema } from '@tulipfarm/workflows/contracts';
import type { FileSummary } from '@tulipfarm/files/contracts';
import type { z } from 'zod';
import { Alert, AlertDescription } from '@tulipfarm/sprout/alert';
import { Button } from '@tulipfarm/sprout/button';
import { Checkbox } from '@tulipfarm/sprout/checkbox';
import {
  Sheet,
  SheetBody,
  SheetContent,
  SheetDescription,
  SheetFooter,
  SheetHeader,
  SheetTitle,
} from '@tulipfarm/sprout/sheet';
import { Label } from '@tulipfarm/sprout/label';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
} from '@tulipfarm/sprout/select';
import { AccessList, AccessListRow } from '@tulipfarm/sprout/share';
import { Skeleton } from '@tulipfarm/sprout/skeleton';
import { StatePanel } from '@tulipfarm/sprout/state-panel';
import { AudiencePicker, GeneralAccess, type AudienceOption } from '@/components/sharing';
import { governanceError, governancePath, governanceRequest } from '@/lib/governance';
import { useGovernanceChanges } from '@/features/governance/changes';
import { teamLabel } from '@/features/governance/team-labels';
import {
  permissionGroups,
  permissionInfo,
  permissionSummary,
  presetOf,
  presets,
  sortPermissions,
  type TablePermission,
} from '@/features/access/policies';
import { agentApi } from '@/features/agents/api';
import { useAgentPolicy } from '@/features/agents/queries';
import { DefinitionSharing } from '@/features/agents/sharing';
import type { Policy, TeamPermission } from '@/features/agents/administration';
import { WorkflowSharing } from '@/features/workflows/sharing';
import { SharingDialog as FileSharingDialog } from '@/features/files/sharing';
import { filesApi } from '@/features/files/api';
import { appApi, appFailureMessage, type AppGrantee, type AppRole, type AppSummary } from '@/features/apps/api';
import { canEdit } from '@/features/apps/labels';
import { useAppChanges, useAppGrants } from '@/features/apps/queries';
import { skillApi } from '@/features/skills/api';
import { SkillSharing } from '@/features/skills/sharing';

export type ShareableAsset =
  | { kind: 'table'; id: string; name: string; owningTeamId: string }
  | { kind: 'agent'; id: string; name: string }
  | { kind: 'workflow'; id: string; name: string; workflow: z.infer<typeof workflowSchema> }
  | { kind: 'file'; id: string; name: string; file: Pick<FileSummary, 'id' | 'name' | 'kind'> }
  | { kind: 'app'; id: string; name: string; app: AppSummary }
  | { kind: 'skill'; id: string; name: string };

const agentSharingPermissions: readonly TeamPermission[] = ['read', 'invoke', 'edit', 'manage', 'delete'];

export function AssetShareDialog({
  asset,
  workspaceId,
  workspaceSlug,
  membershipId,
  governance,
  admin,
  onClose,
  onChanged,
}: {
  asset: ShareableAsset;
  workspaceId: string;
  workspaceSlug: string;
  membershipId: string;
  governance: GovernanceSnapshot | null;
  admin: boolean;
  onClose: () => void;
  onChanged: () => Promise<void>;
}) {
  if (asset.kind === 'file') {
    const api = filesApi(workspaceId);
    return (
      <FileSharingDialog
        api={api}
        item={asset.file}
        membershipId={membershipId}
        workspaceSlug={workspaceSlug}
        onClose={onClose}
      />
    );
  }
  if (asset.kind === 'table' && governance) {
    return (
      <TableShareDialog
        workspaceId={workspaceId}
        table={asset}
        governance={governance}
        admin={admin}
        onClose={onClose}
        onChanged={onChanged}
      />
    );
  }
  if (asset.kind === 'agent') {
    return <AgentShareDialog workspaceId={workspaceId} agent={asset} onClose={onClose} onChanged={onChanged} />;
  }
  if (asset.kind === 'workflow') {
    return (
      <Sheet open onOpenChange={open => !open && onClose()}>
        <SheetContent side="right" size="lg">
          <SheetHeader>
            <SheetTitle>Share “{asset.name}”</SheetTitle>
            <SheetDescription>Choose which people and teams can view, run, or manage this workflow.</SheetDescription>
          </SheetHeader>
          <SheetBody>
            <WorkflowSharing workspaceId={workspaceId} id={asset.id} workflow={asset.workflow} changed={onChanged} />
          </SheetBody>
          <SheetFooter>
            <Button variant="outline" onClick={onClose}>
              Done
            </Button>
          </SheetFooter>
        </SheetContent>
      </Sheet>
    );
  }
  if (asset.kind === 'app' && governance) {
    return (
      <AppShareDialog
        workspaceId={workspaceId}
        app={asset.app}
        governance={governance}
        onClose={onClose}
        onChanged={onChanged}
      />
    );
  }
  if (asset.kind === 'skill') {
    const api = skillApi(workspaceId);
    return (
      <Sheet open onOpenChange={open => !open && onClose()}>
        <SheetContent side="right" size="lg">
          <SheetHeader>
            <SheetTitle>Share “{asset.name}”</SheetTitle>
            <SheetDescription>Choose which people and teams can read, use, or manage this skill.</SheetDescription>
          </SheetHeader>
          <SheetBody>
            <SkillSharing api={api} id={asset.id} workspaceId={workspaceId} refresh={onChanged} />
          </SheetBody>
          <SheetFooter>
            <Button variant="outline" onClick={onClose}>
              Done
            </Button>
          </SheetFooter>
        </SheetContent>
      </Sheet>
    );
  }
  return null;
}

type TableHolder = {
  key: string;
  kind: 'team' | 'member';
  id: string;
  name: string;
  subtitle: string;
  image: string | null;
  permissions: PolicyPermission[];
};

function TableShareDialog({
  workspaceId,
  table,
  governance,
  admin,
  onClose,
  onChanged,
}: {
  workspaceId: string;
  table: { id: string; name: string; owningTeamId: string };
  governance: GovernanceSnapshot;
  admin: boolean;
  onClose: () => void;
  onChanged: () => Promise<void>;
}) {
  const changes = useGovernanceChanges();
  const [filterQuery, setFilterQuery] = useState('');
  const [pendingKey, setPendingKey] = useState<string | null>(null);
  const [customKey, setCustomKey] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const teamNames = useMemo(
    () => new Map([...governance.teamNames, ...governance.teams].map(team => [team.id, teamLabel(team.name)])),
    [governance.teamNames, governance.teams],
  );
  const membersById = useMemo(
    () => new Map(governance.directory.map(member => [member.id, member])),
    [governance.directory],
  );

  const everyonePermissions = useMemo(() => {
    const perms = governance.grants
      .filter(
        grant =>
          grant.teamId === governance.everyoneTeamId && grant.target.kind === 'table' && grant.target.id === table.id,
      )
      .map(grant => grant.target.permission);
    return sortPermissions(perms);
  }, [governance.grants, governance.everyoneTeamId, table.id]);

  const holders = useMemo<TableHolder[]>(() => {
    const grouped = new Map<string, TableHolder>();
    for (const grant of governance.grants) {
      if (grant.target.kind !== 'table' || grant.target.id !== table.id) continue;
      if (grant.teamId === governance.everyoneTeamId || grant.teamId === governance.adminTeamId) continue;
      const key = `team:${grant.teamId}`;
      const existing = grouped.get(key) ?? {
        key,
        kind: 'team' as const,
        id: grant.teamId,
        name: teamNames.get(grant.teamId) ?? 'Unavailable team',
        subtitle: 'Team',
        image: null,
        permissions: [],
      };
      existing.permissions = sortPermissions([...existing.permissions, grant.target.permission]);
      grouped.set(key, existing);
    }
    for (const grant of governance.personGrants) {
      if (grant.target.kind !== 'table' || grant.target.id !== table.id) continue;
      const member = membersById.get(grant.membershipId);
      const key = `member:${grant.membershipId}`;
      const existing = grouped.get(key) ?? {
        key,
        kind: 'member' as const,
        id: grant.membershipId,
        name: member?.name || member?.email || 'Workspace member',
        subtitle: member?.email ?? 'Person',
        image: member?.image ?? null,
        permissions: [],
      };
      existing.permissions = sortPermissions([...existing.permissions, grant.target.permission]);
      grouped.set(key, existing);
    }
    return [...grouped.values()].sort((a, b) => a.name.localeCompare(b.name));
  }, [
    governance.grants,
    governance.personGrants,
    governance.everyoneTeamId,
    governance.adminTeamId,
    table.id,
    teamNames,
    membersById,
  ]);

  const grantedKeys = useMemo(() => new Set(holders.map(holder => holder.key)), [holders]);
  const pickerOptions = useMemo<AudienceOption[]>(() => {
    const teams: AudienceOption[] = governance.teams
      .filter(
        team =>
          team.id !== governance.adminTeamId &&
          team.id !== governance.everyoneTeamId &&
          !grantedKeys.has(`team:${team.id}`),
      )
      .map(team => ({ key: `team:${team.id}`, id: team.id, kind: 'team', label: teamLabel(team.name) }));
    const people: AudienceOption[] = governance.directory
      .filter(member => !grantedKeys.has(`member:${member.id}`))
      .map(member => ({
        key: `member:${member.id}`,
        id: member.id,
        kind: 'person',
        label: member.name || member.email,
        subtitle: member.email,
        image: member.image ?? undefined,
      }));
    return [...teams, ...people];
  }, [governance.teams, governance.directory, governance.adminTeamId, governance.everyoneTeamId, grantedKeys]);

  const visibleHolders = useMemo(() => {
    const needle = filterQuery.trim().toLowerCase();
    if (!needle) return holders;
    return holders.filter(
      holder => holder.name.toLowerCase().includes(needle) || holder.subtitle.toLowerCase().includes(needle),
    );
  }, [filterQuery, holders]);

  async function savePolicy(
    subject: { kind: 'team' | 'member'; id: string },
    permissions: PolicyPermission[],
    message: string,
  ) {
    const key = `${subject.kind}:${subject.id}`;
    setPendingKey(key);
    setError(null);
    setNotice(null);
    try {
      await governanceRequest(`${governancePath(workspaceId)}/policies`, 'PUT', {
        subject,
        scope: { kind: 'table', id: table.id },
        permissions,
      });
      await changes.saved('/policies', 'PUT');
      await onChanged();
      setNotice(message);
      if (permissions.length === 0 && customKey === key) setCustomKey(null);
    } catch (failure) {
      setError(governanceError(failure));
    } finally {
      setPendingKey(null);
    }
  }

  const everyoneLevel = everyonePermissions.length ? presetOf(everyonePermissions) : 'restricted';

  return (
    <Sheet open onOpenChange={open => !open && onClose()}>
      <SheetContent side="right" size="lg">
        <SheetHeader>
          <SheetTitle>Share “{table.name}”</SheetTitle>
          <SheetDescription>
            {admin
              ? 'Manage which teams and people can read, edit, or manage schema on this table.'
              : 'View who has direct access to this table. Only workspace admins can edit table policies.'}
          </SheetDescription>
        </SheetHeader>
        <SheetBody>
          <div className="space-y-5">
            {admin && pickerOptions.length > 0 && (
              <AudiencePicker
                workspaceId={workspaceId}
                options={pickerOptions}
                disabled={pendingKey !== null}
                onSelect={option =>
                  void savePolicy(
                    { kind: option.kind === 'team' ? 'team' : 'member', id: option.id },
                    [...presets.reader.permissions],
                    `Shared with ${option.label}.`,
                  )
                }
              />
            )}
            <AccessList
              title="People and teams with access"
              count={holders.length + 1}
              filterQuery={filterQuery}
              onFilterQueryChange={setFilterQuery}
              filterThreshold={6}
              filterLabel="Filter people and teams with access"
              filterPlaceholder="Filter"
            >
              <AccessListRow
                kind="team"
                entityId={governance.adminTeamId ?? 'admins'}
                name="Workspace admins"
                subtitle="Full access to all workspace tables"
                action={<span className="text-xs text-muted-foreground">Table editor</span>}
              />
              {visibleHolders.map(holder => {
                const preset = presetOf(holder.permissions);
                const showingCustom = customKey === holder.key || preset === 'custom';
                return (
                  <div key={holder.key} className="space-y-2">
                    <AccessListRow
                      kind={holder.kind === 'team' ? 'team' : 'person'}
                      entityId={holder.id}
                      name={holder.name}
                      subtitle={holder.subtitle}
                      image={holder.image}
                      action={
                        admin ? (
                          <Select<string>
                            value={preset}
                            disabled={pendingKey !== null}
                            onValueChange={value => {
                              if (!value) return;
                              if (value === 'remove') {
                                void savePolicy(
                                  { kind: holder.kind, id: holder.id },
                                  [],
                                  `Removed access for ${holder.name}.`,
                                );
                                return;
                              }
                              if (value === 'custom') {
                                setCustomKey(holder.key);
                                return;
                              }
                              if (value === 'reader' || value === 'editor') {
                                setCustomKey(null);
                                void savePolicy(
                                  { kind: holder.kind, id: holder.id },
                                  [...presets[value].permissions],
                                  `Updated ${holder.name} to ${presets[value].label}.`,
                                );
                              }
                            }}
                          >
                            <SelectTrigger size="sm" aria-label={`Access level for ${holder.name}`}>
                              <SelectValue>{permissionSummary(holder.permissions)}</SelectValue>
                            </SelectTrigger>
                            <SelectContent align="end">
                              <SelectItem value="reader">Table reader</SelectItem>
                              <SelectItem value="editor">Table editor</SelectItem>
                              <SelectItem value="custom">Custom</SelectItem>
                              <SelectSeparator />
                              <SelectItem value="remove">Remove access</SelectItem>
                            </SelectContent>
                          </Select>
                        ) : (
                          <span className="text-xs text-muted-foreground">{permissionSummary(holder.permissions)}</span>
                        )
                      }
                    />
                    {admin && showingCustom && (
                      <div className="ml-11 flex flex-wrap gap-3 pb-1">
                        {permissionGroups.flatMap(group =>
                          group.permissions.map((permission: TablePermission) => {
                            const checked = holder.permissions.includes(permission);
                            return (
                              <div key={permission} className="flex items-center gap-1.5">
                                <Checkbox
                                  id={`${holder.key}-${permission}`}
                                  checked={checked}
                                  disabled={pendingKey !== null}
                                  onCheckedChange={next => {
                                    const updated = sortPermissions(
                                      next
                                        ? [...new Set([...holder.permissions, permission])]
                                        : holder.permissions.filter(item => item !== permission),
                                    );
                                    void savePolicy(
                                      { kind: holder.kind, id: holder.id },
                                      updated,
                                      updated.length
                                        ? `Updated permissions for ${holder.name}.`
                                        : `Removed access for ${holder.name}.`,
                                    );
                                  }}
                                />
                                <Label htmlFor={`${holder.key}-${permission}`}>
                                  {permissionInfo[permission].label}
                                </Label>
                              </div>
                            );
                          }),
                        )}
                      </div>
                    )}
                  </div>
                );
              })}
            </AccessList>
            {governance.everyoneTeamId && (
              <div className="flex items-end justify-between gap-3">
                <div className="min-w-0 flex-1">
                  <GeneralAccess
                    value={everyonePermissions.length > 0 ? 'workspace' : 'restricted'}
                    onChange={
                      admin
                        ? next => {
                            if (!governance.everyoneTeamId) return;
                            void savePolicy(
                              { kind: 'team', id: governance.everyoneTeamId },
                              next === 'workspace' ? [...presets.reader.permissions] : [],
                              next === 'workspace'
                                ? 'Everyone in this workspace can now read this table.'
                                : 'Restricted table access to listed people and teams.',
                            );
                          }
                        : undefined
                    }
                    restrictedDescription="Only workspace admins and people or teams added above can access this table."
                    workspaceDescription="Everyone in this workspace can access this table."
                    disabled={!admin || pendingKey !== null}
                  />
                </div>
                {everyonePermissions.length > 0 && admin && (
                  <div className="shrink-0 pb-1">
                    <Select<string>
                      value={everyoneLevel === 'editor' ? 'editor' : 'reader'}
                      disabled={pendingKey !== null}
                      onValueChange={value => {
                        if ((value !== 'reader' && value !== 'editor') || !governance.everyoneTeamId) return;
                        void savePolicy(
                          { kind: 'team', id: governance.everyoneTeamId },
                          [...presets[value].permissions],
                          `Updated workspace access to ${presets[value].label}.`,
                        );
                      }}
                    >
                      <SelectTrigger size="sm" aria-label="Workspace access level">
                        <SelectValue>{permissionSummary(everyonePermissions)}</SelectValue>
                      </SelectTrigger>
                      <SelectContent align="end">
                        <SelectItem value="reader">Table reader</SelectItem>
                        <SelectItem value="editor">Table editor</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>
                )}
              </div>
            )}
            {notice && (
              <p role="status" className="text-sm text-muted-foreground">
                {notice}
              </p>
            )}
            {error && (
              <Alert variant="destructive">
                <AlertDescription>{error}</AlertDescription>
              </Alert>
            )}
          </div>
        </SheetBody>
        <SheetFooter>
          <Button variant="outline" onClick={onClose}>
            Done
          </Button>
        </SheetFooter>
      </SheetContent>
    </Sheet>
  );
}

function AgentShareDialog({
  workspaceId,
  agent,
  onClose,
  onChanged,
}: {
  workspaceId: string;
  agent: { id: string; name: string };
  onClose: () => void;
  onChanged: () => Promise<void>;
}) {
  const api = useMemo(() => agentApi(workspaceId), [workspaceId]);
  const read = useAgentPolicy(api, agent.id, true);
  return (
    <Sheet open onOpenChange={open => !open && onClose()}>
      <SheetContent side="right" size="lg">
        <SheetHeader>
          <SheetTitle>Share “{agent.name}”</SheetTitle>
          <SheetDescription>Choose which people and teams can view, run, edit, or manage this agent.</SheetDescription>
        </SheetHeader>
        <SheetBody>
          {read.state.kind === 'loading' && (
            <div role="status" className="space-y-3">
              <Skeleton />
              <Skeleton />
            </div>
          )}
          {read.state.kind === 'unavailable' && (
            <StatePanel
              kind="unavailable"
              heading="h3"
              title="You can’t manage access to this agent"
              description="Only people with manage access on this agent can edit its sharing grants."
            />
          )}
          {read.state.kind === 'error' && (
            <StatePanel kind="error" heading="h3" title="Couldn’t load agent sharing" description={read.state.message}>
              <Button variant="outline" onClick={() => void read.refresh()}>
                Try again
              </Button>
            </StatePanel>
          )}
          {read.state.kind === 'ready' && (
            <AgentShareForm
              key={read.state.data.version}
              workspaceId={workspaceId}
              api={api}
              agentId={agent.id}
              policy={read.state.data}
              onSaved={async () => {
                await read.refresh();
                await onChanged();
              }}
              onClose={onClose}
            />
          )}
        </SheetBody>
        {read.state.kind !== 'ready' && (
          <SheetFooter>
            <Button variant="outline" onClick={onClose}>
              Close
            </Button>
          </SheetFooter>
        )}
      </SheetContent>
    </Sheet>
  );
}

function AgentShareForm({
  workspaceId,
  api,
  agentId,
  policy,
  onSaved,
  onClose,
}: {
  workspaceId: string;
  api: ReturnType<typeof agentApi>;
  agentId: string;
  policy: Policy;
  onSaved: () => Promise<void>;
  onClose: () => void;
}) {
  const [people, setPeople] = useState(policy.personGrants);
  const [teams, setTeams] = useState(policy.grants);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const dirty =
    JSON.stringify(people) !== JSON.stringify(policy.personGrants) ||
    JSON.stringify(teams) !== JSON.stringify(policy.grants);

  async function save() {
    if (saving || !dirty) return;
    setSaving(true);
    setError(null);
    setNotice(null);
    try {
      await api.updatePolicy(agentId, {
        version: policy.version,
        owningTeamId: policy.owningTeamId,
        grants: teams,
        personGrants: people,
      });
      await onSaved();
      setNotice('Agent sharing saved.');
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : 'Could not save agent sharing.');
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="space-y-4">
      <DefinitionSharing
        workspaceId={workspaceId}
        permissions={agentSharingPermissions}
        people={people}
        teams={teams}
        setPeople={setPeople}
        setTeams={setTeams}
        disabled={saving}
      />
      {notice && (
        <p role="status" className="text-sm text-muted-foreground">
          {notice}
        </p>
      )}
      {error && (
        <Alert variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
      <SheetFooter>
        <Button variant="outline" disabled={saving} onClick={onClose}>
          Close
        </Button>
        <Button disabled={saving || !dirty} aria-busy={saving} onClick={() => void save()}>
          {saving ? 'Saving…' : 'Save sharing'}
        </Button>
      </SheetFooter>
    </div>
  );
}

function AppShareDialog({
  workspaceId,
  app,
  governance,
  onClose,
  onChanged,
}: {
  workspaceId: string;
  app: AppSummary;
  governance: GovernanceSnapshot;
  onClose: () => void;
  onChanged: () => Promise<void>;
}) {
  const api = useMemo(() => appApi(workspaceId), [workspaceId]);
  const appChanges = useAppChanges();
  const editor = canEdit(app);
  const grantsRead = useAppGrants(workspaceId, app.id, editor);
  const [filterQuery, setFilterQuery] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const membersById = useMemo(
    () => new Map(governance.directory.map(member => [member.id, member])),
    [governance.directory],
  );
  const grants = grantsRead.state.kind === 'ready' ? grantsRead.state.data : [];
  const workspaceGrant = grants.find(grant => grant.grantee.kind === 'workspace') ?? null;
  const directGrants = grants.filter(
    (grant): grant is typeof grant & { grantee: Exclude<AppGrantee, { kind: 'workspace' }> } =>
      grant.grantee.kind !== 'workspace',
  );

  const grantedKeys = useMemo(
    () =>
      new Set(
        directGrants.map(grant =>
          grant.grantee.kind === 'team' ? `team:${grant.grantee.teamId}` : `person:${grant.grantee.membershipId}`,
        ),
      ),
    [directGrants],
  );

  const pickerOptions = useMemo<AudienceOption[]>(() => {
    const teams: AudienceOption[] = governance.teams
      .filter(
        team =>
          team.id !== governance.adminTeamId &&
          team.id !== governance.everyoneTeamId &&
          !grantedKeys.has(`team:${team.id}`),
      )
      .map(team => ({ key: `team:${team.id}`, id: team.id, kind: 'team', label: teamLabel(team.name) }));
    const people: AudienceOption[] = governance.directory
      .filter(member => !grantedKeys.has(`person:${member.id}`))
      .map(member => ({
        key: `person:${member.id}`,
        id: member.id,
        kind: 'person',
        label: member.name || member.email,
        subtitle: member.email,
        image: member.image ?? undefined,
      }));
    return [...teams, ...people];
  }, [governance.teams, governance.directory, governance.adminTeamId, governance.everyoneTeamId, grantedKeys]);

  const rows = useMemo(() => {
    const items = directGrants.map(grant => {
      if (grant.grantee.kind === 'team') {
        return {
          key: `team:${grant.grantee.teamId}`,
          kind: 'team' as const,
          id: grant.grantee.teamId,
          name: teamLabel(grant.grantee.name),
          subtitle: 'Team',
          image: null as string | null,
          grantee: grant.grantee,
          role: grant.role,
        };
      }
      const member = membersById.get(grant.grantee.membershipId);
      return {
        key: `person:${grant.grantee.membershipId}`,
        kind: 'person' as const,
        id: grant.grantee.membershipId,
        name: member?.name || member?.email || 'Workspace member',
        subtitle: member?.email ?? 'Person',
        image: member?.image ?? null,
        grantee: grant.grantee,
        role: grant.role,
      };
    });
    const needle = filterQuery.trim().toLowerCase();
    if (!needle) return items;
    return items.filter(
      item => item.name.toLowerCase().includes(needle) || item.subtitle.toLowerCase().includes(needle),
    );
  }, [directGrants, membersById, filterQuery]);

  async function mutate(run: () => Promise<unknown>, success: string) {
    if (busy) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      await run();
      await appChanges.grants(app.id);
      await grantsRead.refresh();
      await onChanged();
      setNotice(success);
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : appFailureMessage('apps-unavailable'));
    } finally {
      setBusy(false);
    }
  }

  return (
    <Sheet open onOpenChange={open => !open && onClose()}>
      <SheetContent side="right" size="lg">
        <SheetHeader>
          <SheetTitle>Share “{app.title}”</SheetTitle>
          <SheetDescription>Choose which people and teams can open or edit this app.</SheetDescription>
        </SheetHeader>
        <SheetBody>
          {!editor && (
            <StatePanel
              kind="unavailable"
              heading="h3"
              title="You can’t manage access to this app"
              description="Only editors of this app can change who has access."
            />
          )}
          {editor && grantsRead.state.kind === 'loading' && (
            <div role="status" className="space-y-3">
              <Skeleton />
              <Skeleton />
            </div>
          )}
          {editor && grantsRead.state.kind === 'error' && (
            <StatePanel
              kind="error"
              heading="h3"
              title="Couldn’t load app sharing"
              description={grantsRead.state.message}
            >
              <Button variant="outline" onClick={() => void grantsRead.refresh()}>
                Try again
              </Button>
            </StatePanel>
          )}
          {editor && grantsRead.state.kind === 'ready' && (
            <div className="space-y-5">
              {pickerOptions.length > 0 && (
                <AudiencePicker
                  workspaceId={workspaceId}
                  options={pickerOptions}
                  disabled={busy}
                  onSelect={option => {
                    const grantee: AppGrantee =
                      option.kind === 'team'
                        ? { kind: 'team', teamId: option.id, name: option.label }
                        : { kind: 'member', membershipId: option.id };
                    void mutate(() => api.grant(app.id, grantee, 'use'), `Shared with ${option.label}.`);
                  }}
                />
              )}
              <AccessList
                title="People and teams with access"
                count={rows.length + 1}
                filterQuery={filterQuery}
                onFilterQueryChange={setFilterQuery}
                filterThreshold={6}
                filterLabel="Filter people and teams with access"
                filterPlaceholder="Filter"
              >
                <AccessListRow
                  kind="team"
                  entityId={governance.adminTeamId ?? 'admins'}
                  name="Workspace admins"
                  subtitle="Can open every app. They need “Can edit” to change one."
                  action={<span className="text-xs text-muted-foreground">Can open</span>}
                />
                {rows.map(row => (
                  <AccessListRow
                    key={row.key}
                    kind={row.kind}
                    entityId={row.id}
                    name={row.name}
                    subtitle={row.subtitle}
                    image={row.image}
                    action={
                      <Select<string>
                        value={row.role}
                        disabled={busy}
                        onValueChange={value => {
                          if (!value) return;
                          if (value === 'remove') {
                            void mutate(() => api.revoke(app.id, row.grantee), `Removed access for ${row.name}.`);
                            return;
                          }
                          if (value === 'use' || value === 'edit') {
                            void mutate(
                              () => api.grant(app.id, row.grantee, value as AppRole),
                              `Updated ${row.name} to ${value === 'edit' ? 'Can edit' : 'Can use'}.`,
                            );
                          }
                        }}
                      >
                        <SelectTrigger size="sm" aria-label={`Access level for ${row.name}`}>
                          <SelectValue>{row.role === 'edit' ? 'Can edit' : 'Can use'}</SelectValue>
                        </SelectTrigger>
                        <SelectContent align="end">
                          <SelectItem value="use">Can use</SelectItem>
                          <SelectItem value="edit">Can edit</SelectItem>
                          <SelectSeparator />
                          <SelectItem value="remove">Remove access</SelectItem>
                        </SelectContent>
                      </Select>
                    }
                  />
                ))}
              </AccessList>
              <div className="flex items-end justify-between gap-3">
                <div className="min-w-0 flex-1">
                  <GeneralAccess
                    value={workspaceGrant ? 'workspace' : 'restricted'}
                    onChange={next => {
                      const workspaceGrantee: AppGrantee = { kind: 'workspace' };
                      void mutate(
                        () =>
                          next === 'workspace'
                            ? api.grant(app.id, workspaceGrantee, 'use')
                            : api.revoke(app.id, workspaceGrantee),
                        next === 'workspace'
                          ? 'Everyone in this workspace can now use this app.'
                          : 'Restricted app access to listed people and teams.',
                      );
                    }}
                    restrictedDescription="Only workspace admins and people or teams added above can open this app."
                    workspaceDescription="Everyone in this workspace can access this app."
                    disabled={busy}
                  />
                </div>
                {workspaceGrant && (
                  <div className="shrink-0 pb-1">
                    <Select<string>
                      value={workspaceGrant.role}
                      disabled={busy}
                      onValueChange={value => {
                        if (value !== 'use' && value !== 'edit') return;
                        void mutate(
                          () => api.grant(app.id, { kind: 'workspace' }, value),
                          `Updated workspace access to ${value === 'edit' ? 'Can edit' : 'Can use'}.`,
                        );
                      }}
                    >
                      <SelectTrigger size="sm" aria-label="Workspace access level">
                        <SelectValue>{workspaceGrant.role === 'edit' ? 'Can edit' : 'Can use'}</SelectValue>
                      </SelectTrigger>
                      <SelectContent align="end">
                        <SelectItem value="use">Can use</SelectItem>
                        <SelectItem value="edit">Can edit</SelectItem>
                      </SelectContent>
                    </Select>
                  </div>
                )}
              </div>
              {notice && (
                <p role="status" className="text-sm text-muted-foreground">
                  {notice}
                </p>
              )}
              {error && (
                <Alert variant="destructive">
                  <AlertDescription>{error}</AlertDescription>
                </Alert>
              )}
            </div>
          )}
        </SheetBody>
        <SheetFooter>
          <Button variant="outline" onClick={onClose}>
            Done
          </Button>
        </SheetFooter>
      </SheetContent>
    </Sheet>
  );
}
