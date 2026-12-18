import { useMemo, useState } from 'react';
import type {
  CapabilitySubject,
  GovernanceSnapshot,
  WorkspaceCapability,
} from '@tulipfarm/workspaces/governance-contracts';
import { Alert, AlertDescription } from '@tulipfarm/sprout/alert';
import { Badge } from '@tulipfarm/sprout/badge';
import {
  Select,
  SelectContent,
  SelectItem,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
} from '@tulipfarm/sprout/select';
import { SettingsGroup, SettingsRow } from '@tulipfarm/sprout/settings-list';
import { governanceError, governancePath, governanceRequest } from '@/lib/governance';
import { useGovernanceChanges } from '@/features/governance/changes';
import { everyoneLabel, teamLabel, workspaceAdminsLabel } from '@/features/governance/team-labels';
import { formatCapabilitySubjects, workspaceCapabilityList, type CapabilityMeta } from '@/features/access/capabilities';

function capabilityValue(subjects: readonly CapabilitySubject[]) {
  if (subjects.some(subject => subject.kind === 'everyone')) return 'everyone';
  if (subjects.length === 0 || (subjects.length === 1 && subjects[0]?.kind === 'admins')) return 'admins';
  if (subjects.length === 1 && subjects[0]?.kind === 'team') return `team:${subjects[0].id}`;
  return 'custom';
}

export function WorkspaceCapabilitiesTab({
  workspaceId,
  data,
  admin,
}: {
  workspaceId: string;
  data: GovernanceSnapshot;
  admin: boolean;
}) {
  const changes = useGovernanceChanges();
  const [saving, setSaving] = useState<WorkspaceCapability | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  const teamNames = useMemo(
    () => new Map([...data.teamNames, ...data.teams].map(team => [team.id, team.name])),
    [data.teamNames, data.teams],
  );
  const memberNames = useMemo(
    () => new Map(data.directory.map(member => [member.id, member.name || member.email])),
    [data.directory],
  );
  const selectableTeams = useMemo(
    () =>
      data.teams
        .filter(team => team.id !== data.adminTeamId && team.id !== data.everyoneTeamId)
        .map(team => ({ id: team.id, name: teamLabel(team.name) }))
        .sort((a, b) => a.name.localeCompare(b.name)),
    [data.teams, data.adminTeamId, data.everyoneTeamId],
  );
  const capabilityMap = useMemo(
    () => new Map(data.capabilities.map(entry => [entry.capability, entry.subjects])),
    [data.capabilities],
  );

  async function updateCapability(item: CapabilityMeta, next: string) {
    if (!admin || saving || next === 'custom') return;
    const subjects: CapabilitySubject[] =
      next === 'everyone'
        ? [{ kind: 'everyone' }]
        : next === 'admins'
          ? [{ kind: 'admins' }]
          : next.startsWith('team:')
            ? [{ kind: 'team', id: next.slice(5) }]
            : [{ kind: 'admins' }];
    setSaving(item.id);
    setError(null);
    setNotice(null);
    try {
      await governanceRequest(`${governancePath(workspaceId)}/capabilities/${item.id}`, 'PUT', { subjects });
      await changes.saved(`/capabilities/${item.id}`, 'PUT');
      setNotice(`Updated "${item.label}" to ${formatCapabilitySubjects(subjects, teamNames, memberNames)}.`);
    } catch (failure) {
      setError(governanceError(failure));
    } finally {
      setSaving(null);
    }
  }

  const createItems = workspaceCapabilityList.filter(item => item.group === 'create');
  const manageItems = workspaceCapabilityList.filter(item => item.group === 'manage');

  const renderGroup = (title: string, titleId: string, items: readonly CapabilityMeta[]) => (
    <SettingsGroup title={title} titleId={titleId}>
      {items.map(item => {
        const subjects = capabilityMap.get(item.id) ?? [{ kind: 'admins' as const }];
        const current = capabilityValue(subjects);
        const label = formatCapabilitySubjects(subjects, teamNames, memberNames);
        return (
          <SettingsRow key={item.id} label={item.label} description={item.description}>
            {admin ? (
              <Select
                value={current}
                disabled={saving !== null}
                onValueChange={value => {
                  if (value) void updateCapability(item, value);
                }}
              >
                <SelectTrigger aria-label={`${item.label} permission`}>
                  <SelectValue>{saving === item.id ? 'Saving…' : label}</SelectValue>
                </SelectTrigger>
                <SelectContent align="end">
                  <SelectItem value="everyone">{everyoneLabel}</SelectItem>
                  <SelectItem value="admins">{workspaceAdminsLabel}</SelectItem>
                  {selectableTeams.length > 0 && <SelectSeparator />}
                  {selectableTeams.map(team => (
                    <SelectItem key={team.id} value={`team:${team.id}`}>
                      {team.name}
                    </SelectItem>
                  ))}
                  {current === 'custom' && (
                    <>
                      <SelectSeparator />
                      <SelectItem value="custom" disabled>
                        {label}
                      </SelectItem>
                    </>
                  )}
                </SelectContent>
              </Select>
            ) : (
              <Badge variant="outline">{label}</Badge>
            )}
          </SettingsRow>
        );
      })}
    </SettingsGroup>
  );

  return (
    <div className="flex flex-col gap-6 pt-4">
      {!admin && (
        <p className="text-sm text-muted-foreground">
          Only workspace admins can change workspace-wide creation and administration permissions.
        </p>
      )}
      {notice && (
        <Alert>
          <AlertDescription>{notice}</AlertDescription>
        </Alert>
      )}
      {error && (
        <Alert variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
      {renderGroup('Creating workspace assets', 'capabilities-create-heading', createItems)}
      {renderGroup('Workspace administration', 'capabilities-manage-heading', manageItems)}
    </div>
  );
}
