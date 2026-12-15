import { useMemo, useState } from 'react';
import { Link } from '@tanstack/react-router';
import { DatabaseIcon } from '@tulipfarm/icons';
import type {
  CapabilitySubject,
  ResourceAccessKind,
  WorkspaceCapability,
} from '@tulipfarm/workspaces/governance-contracts';
import { Badge } from '@tulipfarm/sprout/badge';
import { Label } from '@tulipfarm/sprout/label';
import { SearchField } from '@tulipfarm/sprout/search-field';
import { StatePanel } from '@tulipfarm/sprout/state-panel';
import { Table } from '@tulipfarm/sprout/table';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@tulipfarm/sprout/tabs';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@tulipfarm/sprout/select';
import { formatCapabilitySubjects, resourceKindLabels, workspaceCapabilityList } from '@/features/access/capabilities';
import { tableLabels } from '@/features/governance/table-labels';
import { everyoneLabel, teamLabel, workspaceAdminsLabel } from '@/features/governance/team-labels';
import { permissionSummary, sortPermissions, type PolicyPermission } from '@/features/access/policies';
import { personName } from './access-members';
import type { AccessPage } from './governance';

type Holder = {
  key: string;
  kind: 'team' | 'member' | 'admin';
  id: string;
  name: string;
  grantedBy: string;
  permissions: PolicyPermission[];
  summary: string;
};

const hiddenTeam = 'A team you can’t see';

export function TableAccess({ page }: { page: AccessPage }) {
  const { data, admin, workspaceSlug, busy } = page;
  const [tab, setTab] = useState<'capabilities' | 'resources'>('capabilities');
  const [filter, setFilter] = useState('all');
  const [resourceKind, setResourceKind] = useState<'all' | ResourceAccessKind>('all');
  const [resourceQuery, setResourceQuery] = useState('');
  const labels = tableLabels(data.tables, [...data.teamNames, ...data.teams], data.adminTeamId);
  const teamNameMap = useMemo(
    () => new Map([...data.teamNames, ...data.teams].map(team => [team.id, team.name])),
    [data.teamNames, data.teams],
  );
  const memberNameMap = useMemo(
    () => new Map(data.directory.map(member => [member.id, personName(member)])),
    [data.directory],
  );
  const capabilityMap = useMemo(
    () => new Map(data.capabilities.map(entry => [entry.capability, entry.subjects])),
    [data.capabilities],
  );
  const capabilityValue = (subjects: readonly CapabilitySubject[]) => {
    if (subjects.some(subject => subject.kind === 'everyone')) return 'everyone';
    if (subjects.length === 1 && subjects[0]?.kind === 'admins') return 'admins';
    if (subjects.length === 1 && subjects[0]?.kind === 'team') return `team:${subjects[0].id}`;
    return 'custom';
  };
  const updateCapability = (capability: WorkspaceCapability, label: string, next: string) => {
    if (next === 'custom') return;
    const subjects: CapabilitySubject[] =
      next === 'everyone'
        ? [{ kind: 'everyone' }]
        : next === 'admins'
          ? [{ kind: 'admins' }]
          : next.startsWith('team:')
            ? [{ kind: 'team', id: next.slice(5) }]
            : [{ kind: 'admins' }];
    void page.change(`/capabilities/${capability}`, 'PUT', { subjects }).then(result => {
      if (result === 'saved') {
        const who = formatCapabilitySubjects(subjects, teamNameMap, memberNameMap);
        page.notify(`Updated "${label}" to ${who}.`);
      }
    });
  };
  const filteredResources = useMemo(() => {
    const needle = resourceQuery.trim().toLowerCase();
    return data.resources.filter(entry => {
      if (resourceKind !== 'all' && entry.kind !== resourceKind) return false;
      if (!needle) return true;
      return (
        entry.name.toLowerCase().includes(needle) ||
        resourceKindLabels[entry.kind].toLowerCase().includes(needle) ||
        entry.sharedWith.some(name => name.toLowerCase().includes(needle))
      );
    });
  }, [data.resources, resourceKind, resourceQuery]);
  const teamName = (id: string) =>
    id === data.adminTeamId
      ? workspaceAdminsLabel
      : id === data.everyoneTeamId
        ? everyoneLabel
        : teamLabel(
            data.teams.find(team => team.id === id)?.name ??
              data.teamNames.find(team => team.id === id)?.name ??
              hiddenTeam,
          );
  const teamPhrase = (id: string) => (teamName(id) === hiddenTeam ? 'a team you can’t see' : teamName(id));
  const people = new Map(data.directory.map(member => [member.id, member]));
  function holders(kind: 'table' | 'collection', id: string, owningTeamId?: string) {
    const rows = new Map<string, Holder>();
    const add = (key: string, holder: Omit<Holder, 'permissions' | 'summary'>, permission: PolicyPermission) => {
      const row = rows.get(key) ?? { ...holder, permissions: [], summary: '' };
      row.permissions.push(permission);
      rows.set(key, row);
    };
    const owned = (target: { kind: string; id: string }) =>
      kind === 'table' && target.kind === 'owned' && target.id === owningTeamId;
    const ownedBy = owningTeamId ? `policy on all tables owned by ${teamPhrase(owningTeamId)}` : '';
    for (const grant of data.grants)
      if (owned(grant.target))
        add(
          `owned-team:${grant.teamId}`,
          {
            key: `owned-team:${grant.teamId}`,
            kind: 'team',
            id: grant.teamId,
            name: teamName(grant.teamId),
            grantedBy: `Team ${ownedBy}`,
          },
          grant.target.permission,
        );
      else if (grant.target.kind === kind && grant.target.id === id)
        add(
          `team:${grant.teamId}`,
          grant.teamId === data.adminTeamId
            ? { key: 'admin', kind: 'admin', id: grant.teamId, name: workspaceAdminsLabel, grantedBy: 'Admin role' }
            : {
                key: `team:${grant.teamId}`,
                kind: 'team',
                id: grant.teamId,
                name: teamName(grant.teamId),
                grantedBy: 'Team policy',
              },
          grant.target.permission,
        );
    for (const grant of data.personGrants)
      if (owned(grant.target)) {
        const member = people.get(grant.membershipId);
        add(
          `owned-member:${grant.membershipId}`,
          {
            key: `owned-member:${grant.membershipId}`,
            kind: 'member',
            id: grant.membershipId,
            name: member ? personName(member) : 'Former member',
            grantedBy: `Direct ${ownedBy}`,
          },
          grant.target.permission,
        );
      } else if (grant.target.kind === kind && grant.target.id === id) {
        const member = people.get(grant.membershipId);
        add(
          `member:${grant.membershipId}`,
          {
            key: `member:${grant.membershipId}`,
            kind: 'member',
            id: grant.membershipId,
            name: member ? personName(member) : 'Former member',
            grantedBy: 'Direct policy',
          },
          grant.target.permission,
        );
      }
    return [...rows.values()]
      .map(row => ({
        ...row,
        permissions: sortPermissions(row.permissions),
        summary: permissionSummary(row.permissions),
      }))
      .sort((a, b) => a.name.localeCompare(b.name));
  }
  const holderColumns = [
    {
      key: 'name' as const,
      header: 'Who',
      sort: true,
      cell: (row: Holder) =>
        row.kind === 'team' ? (
          <span className="font-medium underline-offset-4 hover:underline">
            <Link to="/$workspaceSlug/teams/$teamId" params={{ workspaceSlug, teamId: row.id }}>
              {row.name}
            </Link>
          </span>
        ) : row.kind === 'member' ? (
          <span className="font-medium underline-offset-4 hover:underline">
            <Link to="/$workspaceSlug/members/$membershipId" params={{ workspaceSlug, membershipId: row.id }}>
              {row.name}
            </Link>
          </span>
        ) : (
          <span className="font-medium">{row.name}</span>
        ),
    },
    { key: 'summary' as const, header: 'Permissions' },
    { key: 'grantedBy' as const, header: 'Granted by', sort: true },
  ];
  const tables = [...data.tables]
    .sort((a, b) => (labels.get(a.id) ?? a.name).localeCompare(labels.get(b.id) ?? b.name))
    .filter(table => filter === 'all' || table.id === filter);
  const destinations = [
    ...(data.everyoneTeamId ? [{ id: data.everyoneTeamId, name: '_everyone' }] : []),
    ...data.teams,
    ...(data.adminTeamId ? [{ id: data.adminTeamId, name: '_admin' }] : []),
  ]
    .map(team => ({ team, rows: holders('collection', team.id) }))
    .filter(entry => entry.rows.length);
  return (
    <Tabs value={tab} onValueChange={value => setTab((value as 'capabilities' | 'resources') ?? 'capabilities')}>
      <div className="flex flex-col gap-6">
        <TabsList>
          <TabsTrigger value="capabilities">Workspace capabilities</TabsTrigger>
          <TabsTrigger value="resources">Resource access</TabsTrigger>
        </TabsList>

        <TabsContent value="capabilities">
          <section aria-label="Workspace capabilities" className="flex flex-col gap-4">
            <p className="text-sm text-muted-foreground">
              Control who can create workspace resources and manage workspace-level settings. Policies are saved and
              audited here; runtime enforcement across creation endpoints is rolling out next. Item-level read and edit
              permissions are managed on each resource.
            </p>
            <ul className="flex flex-col divide-y rounded-lg border">
              {workspaceCapabilityList.map(item => {
                const subjects = capabilityMap.get(item.id) ?? [{ kind: 'admins' as const }];
                const selected = capabilityValue(subjects);
                const summary = formatCapabilitySubjects(subjects, teamNameMap, memberNameMap);
                return (
                  <li key={item.id} className="flex flex-wrap items-center justify-between gap-3 px-4 py-3">
                    <div className="flex min-w-0 flex-col gap-0.5">
                      <span className="text-sm font-medium">{item.label}</span>
                      <span className="text-xs text-muted-foreground">{item.description}</span>
                    </div>
                    {admin ? (
                      <Select
                        value={selected}
                        disabled={busy}
                        onValueChange={value => {
                          if (value && value !== selected) updateCapability(item.id, item.label, value);
                        }}
                      >
                        <SelectTrigger size="sm" aria-label={`Who can ${item.label.toLowerCase()}`}>
                          <SelectValue>{summary}</SelectValue>
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="everyone">Everyone</SelectItem>
                          <SelectItem value="admins">Admins only</SelectItem>
                          {data.teams.map(team => (
                            <SelectItem key={team.id} value={`team:${team.id}`}>
                              {team.name}
                            </SelectItem>
                          ))}
                          {selected === 'custom' && <SelectItem value="custom">{summary}</SelectItem>}
                        </SelectContent>
                      </Select>
                    ) : (
                      <Badge variant="outline">{summary}</Badge>
                    )}
                  </li>
                );
              })}
            </ul>
          </section>
        </TabsContent>

        <TabsContent value="resources">
          <section aria-label="Resource access" className="flex flex-col gap-6">
            {admin && (
              <div className="flex flex-col gap-4">
                <div className="flex flex-wrap items-end justify-between gap-3">
                  <SearchField
                    id="resource-access-search"
                    label="Search resources"
                    value={resourceQuery}
                    onChange={setResourceQuery}
                    placeholder="Search tables, files, agents, workflows, secrets"
                  />
                  <Select
                    value={resourceKind}
                    onValueChange={value => setResourceKind((value as 'all' | ResourceAccessKind) ?? 'all')}
                  >
                    <SelectTrigger aria-label="Filter by resource type">
                      <SelectValue>
                        {resourceKind === 'all' ? 'All types' : resourceKindLabels[resourceKind]}
                      </SelectValue>
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="all">All types</SelectItem>
                      <SelectItem value="table">Tables</SelectItem>
                      <SelectItem value="file">Files</SelectItem>
                      <SelectItem value="agent">Agents</SelectItem>
                      <SelectItem value="workflow">Workflows</SelectItem>
                      <SelectItem value="secret">Secrets</SelectItem>
                    </SelectContent>
                  </Select>
                </div>
                <Table
                  aria-label="Workspace resource access"
                  narrow="stack"
                  data={filteredResources}
                  getRowId={row => `${row.kind}:${row.id}`}
                  rowLabel={row => row.name}
                  empty={
                    <StatePanel
                      kind="empty"
                      heading="h3"
                      icon={DatabaseIcon}
                      title="No matching resources"
                      description="Share tables, files, agents, workflows, or secrets from each resource to see them here."
                    />
                  }
                  columns={[
                    {
                      key: 'name',
                      header: 'Resource',
                      sort: true,
                      cell: row => <span className="font-medium wrap-anywhere">{row.name}</span>,
                    },
                    {
                      key: 'kind',
                      header: 'Type',
                      sort: true,
                      cell: row => <Badge variant="outline">{resourceKindLabels[row.kind]}</Badge>,
                    },
                    {
                      key: 'generalAccess',
                      header: 'General access',
                      sort: true,
                      cell: row => (
                        <Badge variant={row.generalAccess === 'everyone' ? 'success' : 'secondary'}>
                          {row.generalAccess === 'everyone' ? 'Everyone' : 'Restricted'}
                        </Badge>
                      ),
                    },
                    {
                      key: 'sharedWith',
                      header: 'Shared with',
                      cell: row =>
                        row.sharedWith.length ? (
                          <span className="text-sm text-muted-foreground">{row.sharedWith.join(', ')}</span>
                        ) : (
                          <span className="text-sm text-muted-foreground">Admins only</span>
                        ),
                    },
                  ]}
                />
              </div>
            )}
            <section aria-label="Table access" className="flex flex-col gap-6">
              {data.tables.length > 0 && (
                <div className="flex max-w-sm flex-col gap-2">
                  <Label htmlFor="table-filter">Table</Label>
                  <Select value={filter} onValueChange={value => setFilter(value ?? 'all')}>
                    <SelectTrigger id="table-filter">
                      <SelectValue>{filter === 'all' ? 'All tables' : (labels.get(filter) ?? 'Table')}</SelectValue>
                    </SelectTrigger>
                    <SelectContent>
                      <SelectItem value="all">All tables</SelectItem>
                      {[...data.tables]
                        .sort((a, b) => (labels.get(a.id) ?? a.name).localeCompare(labels.get(b.id) ?? b.name))
                        .map(table => (
                          <SelectItem key={table.id} value={table.id}>
                            {labels.get(table.id) ?? table.name}
                          </SelectItem>
                        ))}
                    </SelectContent>
                  </Select>
                </div>
              )}
              {!data.tables.length && (
                <StatePanel
                  kind="empty"
                  heading="h3"
                  icon={DatabaseIcon}
                  title="No tables yet"
                  description="Once there are tables, you’ll see here who can use each one."
                />
              )}
              {tables.map(table => {
                const name = labels.get(table.id) ?? table.name;
                const rows = holders('table', table.id, table.owningTeamId);
                return (
                  <article
                    key={table.id}
                    aria-labelledby={`table-${table.id}`}
                    className="flex flex-col gap-3 border-t pt-4"
                  >
                    <div className="flex flex-wrap items-end justify-between gap-3">
                      <h2 id={`table-${table.id}`} className="text-base font-medium wrap-anywhere">
                        {name}
                      </h2>
                      {admin ? (
                        <div className="flex items-center gap-2">
                          <Label htmlFor={`owner-${table.id}`}>Owning team</Label>
                          <Select
                            value={table.owningTeamId}
                            disabled={busy}
                            onValueChange={value => {
                              if (value && value !== table.owningTeamId)
                                void page.change(`/tables/${table.id}/owner`, 'PUT', { teamId: value }).then(result => {
                                  if (result === 'saved') page.notify(`${name} is now owned by ${teamName(value)}.`);
                                });
                            }}
                          >
                            <SelectTrigger id={`owner-${table.id}`} size="sm" aria-label={`Owning team for ${name}`}>
                              <SelectValue>{teamName(table.owningTeamId)}</SelectValue>
                            </SelectTrigger>
                            <SelectContent>
                              {[
                                ...(data.everyoneTeamId ? [{ id: data.everyoneTeamId }] : []),
                                ...(data.adminTeamId ? [{ id: data.adminTeamId }] : []),
                                ...data.teams,
                              ].map(team => (
                                <SelectItem key={team.id} value={team.id}>
                                  {teamName(team.id)}
                                </SelectItem>
                              ))}
                            </SelectContent>
                          </Select>
                        </div>
                      ) : (
                        <p className="text-sm text-muted-foreground">Owned by {teamPhrase(table.owningTeamId)}</p>
                      )}
                    </div>
                    {rows.length ? (
                      <Table
                        aria-label={`Who can use ${name}`}
                        narrow="stack"
                        data={rows}
                        getRowId={row => row.key}
                        rowLabel={row => row.name}
                        columns={holderColumns}
                      />
                    ) : (
                      <p className="text-sm text-muted-foreground">
                        {admin ? 'Only admins can use this table.' : 'None of your teams has a policy on this table.'}
                      </p>
                    )}
                  </article>
                );
              })}
              {filter === 'all' && destinations.length > 0 && (
                <section aria-labelledby="create-tables-heading" className="flex flex-col gap-3 border-t pt-4">
                  <h2 id="create-tables-heading" className="text-base font-medium">
                    Who can create tables
                  </h2>
                  {destinations.map(({ team, rows }) => (
                    <Table
                      key={team.id}
                      aria-label={`Who can create tables owned by ${teamName(team.id)}`}
                      caption={`New tables owned by ${teamName(team.id)}`}
                      narrow="stack"
                      data={rows}
                      getRowId={row => row.key}
                      rowLabel={row => row.name}
                      columns={holderColumns}
                    />
                  ))}
                </section>
              )}
            </section>
          </section>
        </TabsContent>
      </div>
    </Tabs>
  );
}
