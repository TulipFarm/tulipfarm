import { useCallback, useMemo, useState } from 'react';
import { Link } from '@tanstack/react-router';
import {
  AgentIcon,
  AppsIcon,
  DatabaseIcon,
  ExternalLinkIcon,
  FilesIcon,
  FolderIcon,
  GlobeIcon,
  LockIcon,
  MoreIcon,
  ShareIcon,
  SparklesIcon,
  UsersIcon,
  WorkflowIcon,
} from '@tulipfarm/icons';
import { Alert, AlertDescription } from '@tulipfarm/sprout/alert';
import { AvatarGroup, AvatarGroupCount, EntityAvatar } from '@tulipfarm/sprout/avatar';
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
import { SearchField } from '@tulipfarm/sprout/search-field';
import { StatePanel } from '@tulipfarm/sprout/state-panel';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@tulipfarm/sprout/tabs';
import type { GovernanceSnapshot } from '@tulipfarm/workspaces/governance-contracts';
import type { FileSummary } from '@tulipfarm/files/contracts';
import { workspaceRoute } from '@/router';
import { useFeatureRead } from '@/lib/query';
import { governanceError, governancePath, governanceRequest } from '@/lib/governance';
import { useGovernanceChanges } from '@/features/governance/changes';
import { useGovernance } from '@/features/governance/queries';
import { teamLabel } from '@/features/governance/team-labels';
import { presets, presetOf } from '@/features/access/policies';
import { AssetShareDialog, type ShareableAsset } from '@/features/access/asset-sharing-dialogs';
import { WorkspaceCapabilitiesTab } from '@/features/access/workspace-capabilities';
import { agentApi } from '@/features/agents/api';
import { useWorkflows } from '@/features/workflows/queries';
import { filesApi } from '@/features/files/api';
import { appApi } from '@/features/apps/api';
import { useAppChanges, useApps } from '@/features/apps/queries';
import { skillApi } from '@/features/skills/api';
import { useSkills } from '@/features/skills/queries';

type AssetFilter = 'all' | 'table' | 'file' | 'agent' | 'workflow' | 'app' | 'skill';
type AssetKind = Exclude<AssetFilter, 'all'>;

type DirectPerson = {
  id: string;
  name: string;
  image: string | null;
};

type DirectTeam = {
  id: string;
  name: string;
};

type AccessVisual = {
  general: 'everyone' | 'restricted' | 'public' | 'custom';
  generalLabel: string;
  people: DirectPerson[];
  teams: DirectTeam[];
};

type AssetRow = {
  key: string;
  kind: AssetKind;
  kindLabel: string;
  id: string;
  slug?: string;
  name: string;
  subtitle: string;
  accessSummary: string;
  access: AccessVisual;
  canShare: boolean;
  canBulkGeneral: boolean;
  isFolder: boolean;
  asset: ShareableAsset;
};

const filterOrder: readonly AssetFilter[] = ['all', 'table', 'file', 'agent', 'workflow', 'app', 'skill'];
const groupOrder: readonly AssetKind[] = ['table', 'file', 'agent', 'workflow', 'app', 'skill'];

const filterLabels: Record<AssetFilter, string> = {
  all: 'All',
  table: 'Tables',
  file: 'Files & folders',
  agent: 'Agents',
  workflow: 'Workflows',
  app: 'Apps',
  skill: 'Skills',
};

function AssetIcon({ kind, isFolder }: { kind: AssetKind; isFolder?: boolean }) {
  if (kind === 'table') return <DatabaseIcon size="sm" aria-hidden="true" />;
  if (kind === 'agent') return <AgentIcon size="sm" aria-hidden="true" />;
  if (kind === 'workflow') return <WorkflowIcon size="sm" aria-hidden="true" />;
  if (kind === 'file') {
    return isFolder ? <FolderIcon size="sm" aria-hidden="true" /> : <FilesIcon size="sm" aria-hidden="true" />;
  }
  if (kind === 'app') return <AppsIcon size="sm" aria-hidden="true" />;
  return <SparklesIcon size="sm" aria-hidden="true" />;
}

function buildTableAccess(
  tableId: string,
  governance: GovernanceSnapshot,
  teamNames: Map<string, string>,
  membersById: Map<string, GovernanceSnapshot['directory'][number]>,
): { summary: string; visual: AccessVisual } {
  const everyonePerms = governance.grants
    .filter(
      grant =>
        grant.teamId === governance.everyoneTeamId && grant.target.kind === 'table' && grant.target.id === tableId,
    )
    .map(grant => grant.target.permission);
  const everyone = everyonePerms.length > 0;
  const everyonePreset = everyone ? presetOf(everyonePerms) : 'restricted';

  const teamIds = [
    ...new Set(
      governance.grants
        .filter(
          grant =>
            grant.target.kind === 'table' &&
            grant.target.id === tableId &&
            grant.teamId !== governance.everyoneTeamId &&
            grant.teamId !== governance.adminTeamId,
        )
        .map(grant => grant.teamId),
    ),
  ];
  const teams: DirectTeam[] = teamIds.map(id => ({ id, name: teamNames.get(id) ?? 'Team' }));

  const personIds = [
    ...new Set(
      governance.personGrants
        .filter(grant => grant.target.kind === 'table' && grant.target.id === tableId)
        .map(grant => grant.membershipId),
    ),
  ];
  const people: DirectPerson[] = personIds.map(id => {
    const member = membersById.get(id);
    return {
      id,
      name: member?.name || member?.email || 'Member',
      image: member?.image ?? null,
    };
  });

  const generalLabel = everyone
    ? `Everyone · ${everyonePreset === 'editor' ? 'Edit' : 'View'}`
    : teams.length === 0 && people.length === 0
      ? 'Admins only'
      : 'Restricted';

  const parts: string[] = [];
  if (everyone) parts.push(generalLabel);
  if (teams.length > 0) parts.push(`${teams.length} ${teams.length === 1 ? 'team' : 'teams'}`);
  if (people.length > 0) parts.push(`${people.length} ${people.length === 1 ? 'person' : 'people'}`);

  return {
    summary: parts.length > 0 ? parts.join(', ') : 'Admins only',
    visual: {
      general: everyone ? 'everyone' : 'restricted',
      generalLabel,
      people,
      teams,
    },
  };
}

function AccessCell({ access }: { access: AccessVisual }) {
  const showGeneralBadge =
    access.general === 'everyone' ||
    access.general === 'public' ||
    access.general === 'custom' ||
    (access.people.length === 0 && access.teams.length === 0);
  const extraPeople = Math.max(0, access.people.length - 3);
  const extraTeams = Math.max(0, access.teams.length - 2);

  return (
    <div className="flex flex-wrap items-center gap-1.5">
      {showGeneralBadge && (
        <Badge variant={access.general === 'everyone' || access.general === 'public' ? 'secondary' : 'outline'}>
          {access.general === 'everyone' || access.general === 'public' ? (
            <GlobeIcon size="xs" aria-hidden="true" />
          ) : access.general === 'restricted' ? (
            <LockIcon size="xs" aria-hidden="true" />
          ) : (
            <UsersIcon size="xs" aria-hidden="true" />
          )}
          {access.generalLabel}
        </Badge>
      )}
      {access.people.length > 0 && (
        <AvatarGroup>
          {access.people.slice(0, 3).map(person => (
            <EntityAvatar
              key={person.id}
              seed={person.id}
              name={person.name}
              image={person.image}
              size="sm"
              title={person.name}
            />
          ))}
          {extraPeople > 0 && <AvatarGroupCount>+{extraPeople}</AvatarGroupCount>}
        </AvatarGroup>
      )}
      {access.teams.slice(0, 2).map(team => (
        <Badge key={team.id} variant="outline">
          <UsersIcon size="xs" aria-hidden="true" />
          {team.name}
        </Badge>
      ))}
      {extraTeams > 0 && <Badge variant="outline">+{extraTeams} teams</Badge>}
    </div>
  );
}

function AssetLink({
  row,
  workspaceSlug,
  children,
}: {
  row: AssetRow;
  workspaceSlug: string;
  children: React.ReactNode;
}) {
  if (row.kind === 'table') {
    return (
      <Link to="/$workspaceSlug/tables/$tableId" params={{ workspaceSlug, tableId: row.id }}>
        {children}
      </Link>
    );
  }
  if (row.kind === 'agent') {
    return (
      <Link to="/$workspaceSlug/agents/$agentId" params={{ workspaceSlug, agentId: row.id }}>
        {children}
      </Link>
    );
  }
  if (row.kind === 'workflow') {
    return (
      <Link to="/$workspaceSlug/workflows/$workflowId" params={{ workspaceSlug, workflowId: row.id }}>
        {children}
      </Link>
    );
  }
  if (row.kind === 'file') {
    if (row.isFolder) {
      return (
        <Link to="/$workspaceSlug/files" params={{ workspaceSlug }}>
          {children}
        </Link>
      );
    }
    return (
      <Link to="/$workspaceSlug/files/$fileId" params={{ workspaceSlug, fileId: row.id }}>
        {children}
      </Link>
    );
  }
  if (row.kind === 'app') {
    return (
      <Link to="/$workspaceSlug/apps/$appSlug" params={{ workspaceSlug, appSlug: row.slug ?? row.id }}>
        {children}
      </Link>
    );
  }
  return (
    <Link to="/$workspaceSlug/skills" params={{ workspaceSlug }}>
      {children}
    </Link>
  );
}

function assetOpenElement(row: AssetRow, workspaceSlug: string) {
  if (row.kind === 'table') {
    return <Link to="/$workspaceSlug/tables/$tableId" params={{ workspaceSlug, tableId: row.id }} />;
  }
  if (row.kind === 'agent') {
    return <Link to="/$workspaceSlug/agents/$agentId" params={{ workspaceSlug, agentId: row.id }} />;
  }
  if (row.kind === 'workflow') {
    return <Link to="/$workspaceSlug/workflows/$workflowId" params={{ workspaceSlug, workflowId: row.id }} />;
  }
  if (row.kind === 'file') {
    return row.isFolder ? (
      <Link to="/$workspaceSlug/files" params={{ workspaceSlug }} />
    ) : (
      <Link to="/$workspaceSlug/files/$fileId" params={{ workspaceSlug, fileId: row.id }} />
    );
  }
  if (row.kind === 'app') {
    return <Link to="/$workspaceSlug/apps/$appSlug" params={{ workspaceSlug, appSlug: row.slug ?? row.id }} />;
  }
  return <Link to="/$workspaceSlug/skills" params={{ workspaceSlug }} />;
}

export function SharingSettingsPage() {
  const { workspace } = workspaceRoute.useRouteContext();
  const [tab, setTab] = useState<'assets' | 'capabilities'>('assets');
  const [filter, setFilter] = useState<AssetFilter>('all');
  const [query, setQuery] = useState('');
  const [sharing, setSharing] = useState<ShareableAsset | null>(null);
  const [selectedKeys, setSelectedKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [bulkBusy, setBulkBusy] = useState(false);
  const [bulkNotice, setBulkNotice] = useState<string | null>(null);
  const [bulkError, setBulkError] = useState<string | null>(null);

  const governanceRead = useGovernance(workspace.id);
  const governanceChanges = useGovernanceChanges();
  const appChanges = useAppChanges();
  const appsClient = useMemo(() => appApi(workspace.id), [workspace.id]);
  const governance =
    governanceRead.administration.state.kind === 'ready' ? governanceRead.administration.state.data : null;
  const membership = governanceRead.membership.state.kind === 'ready' ? governanceRead.membership.state.data : null;
  const admin = membership?.role === 'admin';
  const membershipId = governance?.actorMembershipId ?? membership?.membershipId ?? '';

  const agentsApi = useMemo(() => agentApi(workspace.id), [workspace.id]);
  const agentsRead = useFeatureRead({
    key: ['sharing-settings', 'agents'],
    load: async signal => {
      const response = await agentsApi.list(signal);
      return response.agents;
    },
  });

  const workflowsRead = useWorkflows(workspace.id);

  const fileApi = useMemo(() => filesApi(workspace.id), [workspace.id]);
  const filesRead = useFeatureRead({
    key: ['sharing-settings', 'files'],
    load: async signal => {
      const queryInput = {
        location: { kind: 'root' as const },
        query: '',
        sort: { key: 'name' as const, direction: 'asc' as const },
        filters: {},
      };
      const [mine, shared] = await Promise.all([
        fileApi.library({ section: 'mine', ...queryInput }, signal),
        fileApi.library({ section: 'shared', ...queryInput }, signal),
      ]);
      const byId = new Map<string, FileSummary>();
      for (const item of [...mine.items, ...shared.items]) {
        if (!byId.has(item.id)) byId.set(item.id, item);
      }
      return [...byId.values()];
    },
  });

  const appsRead = useApps(workspace.id);

  const skillsApi = useMemo(() => skillApi(workspace.id), [workspace.id]);
  const skillsRead = useSkills(skillsApi, undefined, '', 'visible');

  const teamNames = useMemo(
    () =>
      governance
        ? new Map([...governance.teamNames, ...governance.teams].map(team => [team.id, teamLabel(team.name)]))
        : new Map<string, string>(),
    [governance],
  );

  const rows = useMemo<AssetRow[]>(() => {
    const items: AssetRow[] = [];

    if (governance) {
      const membersById = new Map(governance.directory.map(member => [member.id, member]));
      for (const table of governance.tables) {
        const owner = teamNames.get(table.owningTeamId);
        const tableAccess = buildTableAccess(table.id, governance, teamNames, membersById);
        items.push({
          key: `table:${table.id}`,
          kind: 'table',
          kindLabel: 'Table',
          id: table.id,
          name: table.name,
          subtitle: owner ? `Owned by ${owner}` : 'Workspace table',
          accessSummary: tableAccess.summary,
          access: tableAccess.visual,
          canShare: admin,
          canBulkGeneral: admin && Boolean(governance.everyoneTeamId),
          isFolder: false,
          asset: { kind: 'table', id: table.id, name: table.name, owningTeamId: table.owningTeamId },
        });
      }
    }

    if (agentsRead.state.kind === 'ready') {
      for (const agent of agentsRead.state.data) {
        const owner = agent.owningTeamId ? teamNames.get(agent.owningTeamId) : undefined;
        items.push({
          key: `agent:${agent.id}`,
          kind: 'agent',
          kindLabel: 'Agent',
          id: agent.id,
          name: agent.name,
          subtitle: owner ? `Owned by ${owner}` : 'Workspace agent',
          accessSummary: 'Per-agent policy',
          access: { general: 'custom', generalLabel: 'Per-agent policy', people: [], teams: [] },
          canShare: true,
          canBulkGeneral: false,
          isFolder: false,
          asset: { kind: 'agent', id: agent.id, name: agent.name },
        });
      }
    }

    if (workflowsRead.state.kind === 'ready') {
      for (const workflow of workflowsRead.state.data) {
        const label = workflow.capabilities.manage ? 'Can manage sharing' : 'View / run access';
        items.push({
          key: `workflow:${workflow.id}`,
          kind: 'workflow',
          kindLabel: 'Workflow',
          id: workflow.id,
          name: workflow.definition.name,
          subtitle: workflow.enabled ? 'Enabled' : 'Paused',
          accessSummary: label,
          access: { general: 'custom', generalLabel: label, people: [], teams: [] },
          canShare: workflow.capabilities.manage,
          canBulkGeneral: false,
          isFolder: false,
          asset: { kind: 'workflow', id: workflow.id, name: workflow.definition.name, workflow },
        });
      }
    }

    if (filesRead.state.kind === 'ready') {
      for (const file of filesRead.state.data) {
        const label = file.role === 'manager' ? 'Manager' : file.role === 'editor' ? 'Editor' : 'Viewer';
        items.push({
          key: `file:${file.id}`,
          kind: 'file',
          kindLabel: file.kind === 'folder' ? 'Folder' : 'File',
          id: file.id,
          name: file.name,
          subtitle: file.kind === 'folder' ? 'Folder' : 'File',
          accessSummary: label,
          access: { general: 'custom', generalLabel: label, people: [], teams: [] },
          canShare: file.role === 'manager',
          canBulkGeneral: false,
          isFolder: file.kind === 'folder',
          asset: {
            kind: 'file',
            id: file.id,
            name: file.name,
            file: { id: file.id, name: file.name, kind: file.kind },
          },
        });
      }
    }

    if (appsRead.state.kind === 'ready') {
      for (const app of appsRead.state.data) {
        const canEdit = app.role === 'edit' || app.role === null;
        const label =
          app.kind === 'public'
            ? 'Public link'
            : app.role === null
              ? 'Workspace admin'
              : app.role === 'edit'
                ? 'Can edit'
                : 'Can use';
        items.push({
          key: `app:${app.id}`,
          kind: 'app',
          kindLabel: 'App',
          id: app.id,
          slug: app.slug,
          name: app.title,
          subtitle: app.kind === 'public' ? 'Public app' : 'Private app',
          accessSummary: label,
          access: {
            general: app.kind === 'public' ? 'public' : 'custom',
            generalLabel: label,
            people: [],
            teams: [],
          },
          canShare: canEdit,
          canBulkGeneral: canEdit && app.kind !== 'public',
          isFolder: false,
          asset: { kind: 'app', id: app.id, name: app.title, app },
        });
      }
    }

    if (skillsRead.state.kind === 'ready') {
      for (const skill of skillsRead.state.data.workspace) {
        items.push({
          key: `skill:${skill.id}`,
          kind: 'skill',
          kindLabel: 'Skill',
          id: skill.id,
          name: skill.name,
          subtitle: skill.status === 'enabled' ? 'Enabled skill' : skill.status,
          accessSummary: 'Per-skill policy',
          access: { general: 'custom', generalLabel: 'Per-skill policy', people: [], teams: [] },
          canShare: true,
          canBulkGeneral: false,
          isFolder: false,
          asset: { kind: 'skill', id: skill.id, name: skill.name },
        });
      }
    }

    return items.sort((a, b) => a.name.localeCompare(b.name));
  }, [
    governance,
    teamNames,
    admin,
    agentsRead.state,
    workflowsRead.state,
    filesRead.state,
    appsRead.state,
    skillsRead.state,
  ]);

  const filtered = useMemo(() => {
    const needle = query.trim().toLowerCase();
    return rows.filter(row => {
      if (filter !== 'all' && row.kind !== filter) return false;
      if (!needle) return true;
      return (
        row.name.toLowerCase().includes(needle) ||
        row.kindLabel.toLowerCase().includes(needle) ||
        row.subtitle.toLowerCase().includes(needle) ||
        row.accessSummary.toLowerCase().includes(needle)
      );
    });
  }, [rows, filter, query]);

  const counts = useMemo(() => {
    const map: Record<AssetFilter, number> = {
      all: rows.length,
      table: 0,
      agent: 0,
      workflow: 0,
      file: 0,
      app: 0,
      skill: 0,
    };
    for (const row of rows) map[row.kind] += 1;
    return map;
  }, [rows]);

  const refreshAll = useCallback(async () => {
    await Promise.all([
      governanceRead.refresh(),
      agentsRead.refresh(),
      workflowsRead.refresh(),
      filesRead.refresh(),
      appsRead.refresh(),
      skillsRead.refresh(),
    ]);
  }, [governanceRead, agentsRead, workflowsRead, filesRead, appsRead, skillsRead]);

  const loadingInitial =
    governanceRead.administration.state.kind === 'loading' &&
    agentsRead.state.kind === 'loading' &&
    workflowsRead.state.kind === 'loading' &&
    filesRead.state.kind === 'loading' &&
    appsRead.state.kind === 'loading' &&
    skillsRead.state.kind === 'loading';

  const grouped = useMemo(() => {
    const map = new Map<AssetKind, AssetRow[]>();
    for (const row of filtered) {
      const list = map.get(row.kind) ?? [];
      list.push(row);
      map.set(row.kind, list);
    }
    return groupOrder.map(kind => ({ kind, rows: map.get(kind) ?? [] })).filter(section => section.rows.length > 0);
  }, [filtered]);

  const selectedRows = useMemo(
    () => rows.filter(row => selectedKeys.has(row.key) && row.canBulkGeneral),
    [rows, selectedKeys],
  );

  function toggleRow(key: string, checked: boolean) {
    setSelectedKeys(prev => {
      const next = new Set(prev);
      if (checked) next.add(key);
      else next.delete(key);
      return next;
    });
  }

  function toggleGroup(groupRows: AssetRow[], checked: boolean) {
    setSelectedKeys(prev => {
      const next = new Set(prev);
      for (const row of groupRows) {
        if (!row.canBulkGeneral) continue;
        if (checked) next.add(row.key);
        else next.delete(row.key);
      }
      return next;
    });
  }

  async function applyGeneralAccess(targets: AssetRow[], mode: 'everyone' | 'restricted') {
    if (bulkBusy || targets.length === 0) return;
    setBulkBusy(true);
    setBulkError(null);
    setBulkNotice(null);
    let touchedTables = false;
    let mutated = 0;
    try {
      for (const target of targets) {
        if (target.kind === 'table' && governance?.everyoneTeamId) {
          await governanceRequest(`${governancePath(workspace.id)}/policies`, 'PUT', {
            subject: { kind: 'team', id: governance.everyoneTeamId },
            scope: { kind: 'table', id: target.id },
            permissions: mode === 'everyone' ? [...presets.reader.permissions] : [],
          });
          touchedTables = true;
          mutated += 1;
        } else if (target.kind === 'app') {
          if (mode === 'everyone') {
            await appsClient.grant(target.id, { kind: 'workspace' }, 'use');
          } else {
            await appsClient.revoke(target.id, { kind: 'workspace' });
          }
          await appChanges.grants(target.id);
          mutated += 1;
        }
      }
      setSelectedKeys(new Set());
      setBulkNotice(
        mode === 'everyone'
          ? `Shared ${targets.length} ${targets.length === 1 ? 'asset' : 'assets'} with everyone in this workspace.`
          : `Restricted ${targets.length} ${targets.length === 1 ? 'asset' : 'assets'} to listed people and teams.`,
      );
    } catch (failure) {
      setBulkError(governanceError(failure));
    } finally {
      if (mutated > 0) {
        if (touchedTables) {
          await governanceChanges.saved('/policies', 'PUT');
        }
        await refreshAll();
      }
      setBulkBusy(false);
    }
  }

  return (
    <PageContent>
      <PageHeader
        title="Permissions & sharing"
        description="See who has access across every asset category, bulk-update visibility, or open the share drawer to manage grants."
      />

      <Tabs value={tab} onValueChange={value => setTab(value as 'assets' | 'capabilities')}>
        <TabsList variant="line">
          <TabsTrigger value="assets">Asset sharing</TabsTrigger>
          <TabsTrigger value="capabilities">Workspace capabilities</TabsTrigger>
        </TabsList>

        <TabsContent value="assets">
          <div className="flex flex-col gap-4 pt-4">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex flex-wrap items-center gap-1.5">
                {filterOrder.map(key => {
                  const active = filter === key;
                  return (
                    <Button key={key} variant={active ? 'default' : 'outline'} size="sm" onClick={() => setFilter(key)}>
                      {key !== 'all' && <AssetIcon kind={key} />}
                      <span>{filterLabels[key]}</span>
                      <span className="opacity-70">{counts[key]}</span>
                    </Button>
                  );
                })}
              </div>
              <div className="w-full sm:w-64">
                <SearchField
                  label="Search assets"
                  placeholder="Search assets…"
                  value={query}
                  maxLength={120}
                  onChange={setQuery}
                />
              </div>
            </div>

            {selectedRows.length > 0 && (
              <div
                role="region"
                aria-label="Bulk sharing actions"
                className="fixed bottom-6 left-1/2 z-40 flex -translate-x-1/2 flex-wrap items-center gap-3 rounded-xl border border-border bg-popover px-4 py-2.5 shadow-lg"
              >
                <div className="flex items-center gap-2">
                  <span className="text-sm font-medium text-foreground">
                    {selectedRows.length} {selectedRows.length === 1 ? 'asset' : 'assets'} selected
                  </span>
                  <Button variant="ghost" size="sm" disabled={bulkBusy} onClick={() => setSelectedKeys(new Set())}>
                    Clear
                  </Button>
                </div>
                <div className="h-4 w-px bg-border" aria-hidden="true" />
                <div className="flex items-center gap-2">
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={bulkBusy}
                    onClick={() => void applyGeneralAccess(selectedRows, 'everyone')}
                  >
                    <GlobeIcon size="sm" aria-hidden="true" />
                    Share with Everyone
                  </Button>
                  <Button
                    variant="outline"
                    size="sm"
                    disabled={bulkBusy}
                    onClick={() => void applyGeneralAccess(selectedRows, 'restricted')}
                  >
                    <LockIcon size="sm" aria-hidden="true" />
                    Make Restricted
                  </Button>
                </div>
              </div>
            )}

            {bulkNotice && (
              <p role="status" className="text-sm text-muted-foreground">
                {bulkNotice}
              </p>
            )}
            {bulkError && (
              <Alert variant="destructive">
                <AlertDescription>{bulkError}</AlertDescription>
              </Alert>
            )}

            {loadingInitial ? (
              <div
                role="status"
                aria-label="Loading workspace assets"
                className="divide-y divide-border rounded-xl border border-border"
              >
                {[0, 1, 2, 3].map(item => (
                  <div key={item} className="flex items-center justify-between gap-4 px-4 py-3.5">
                    <div className="space-y-2">
                      <div className="h-4 w-44 animate-pulse rounded bg-muted" />
                      <div className="h-3 w-32 animate-pulse rounded bg-muted/60" />
                    </div>
                    <div className="h-7 w-20 animate-pulse rounded bg-muted" />
                  </div>
                ))}
              </div>
            ) : grouped.length === 0 ? (
              <StatePanel
                kind="empty"
                title={rows.length === 0 ? 'No shareable assets yet' : 'No matching assets'}
                description={
                  rows.length === 0
                    ? 'Tables, agents, workflows, files, apps, and skills you can access will appear here.'
                    : 'Try a different search term or asset type filter.'
                }
              >
                {(filter !== 'all' || query.trim()) && (
                  <Button
                    variant="outline"
                    onClick={() => {
                      setFilter('all');
                      setQuery('');
                    }}
                  >
                    Clear filters
                  </Button>
                )}
              </StatePanel>
            ) : (
              <div className="flex flex-col gap-4">
                {grouped.map(section => {
                  const selectable = section.rows.filter(row => row.canBulkGeneral);
                  const allSelected = selectable.length > 0 && selectable.every(row => selectedKeys.has(row.key));
                  const someSelected = !allSelected && selectable.some(row => selectedKeys.has(row.key));

                  return (
                    <section key={section.kind} className="overflow-hidden rounded-xl border border-border bg-card">
                      <div className="flex items-center gap-3 border-b border-border bg-muted/40 px-4 py-2.5">
                        <div className="flex w-6 shrink-0 items-center justify-center">
                          {selectable.length > 0 ? (
                            <Checkbox
                              checked={allSelected}
                              indeterminate={someSelected}
                              disabled={bulkBusy}
                              aria-label={`Select all ${filterLabels[section.kind]}`}
                              onCheckedChange={checked => toggleGroup(selectable, Boolean(checked))}
                            />
                          ) : null}
                        </div>
                        <div className="flex min-w-0 flex-1 items-center gap-2 text-xs font-semibold text-muted-foreground">
                          <AssetIcon kind={section.kind} isFolder={section.kind === 'file'} />
                          <span>{filterLabels[section.kind]}</span>
                          <span className="font-normal">({section.rows.length})</span>
                        </div>
                        <div className="hidden min-w-0 flex-1 text-xs font-medium text-muted-foreground md:block">
                          Who has access
                        </div>
                        <div className="w-28 shrink-0">
                          <span className="sr-only">Actions</span>
                        </div>
                      </div>

                      <div className="divide-y divide-border/60">
                        {section.rows.map(row => {
                          const checked = selectedKeys.has(row.key);
                          return (
                            <div
                              key={row.key}
                              className="flex flex-wrap items-center gap-3 px-4 py-3 transition-colors hover:bg-muted/30 md:flex-nowrap"
                            >
                              <div className="flex w-6 shrink-0 items-center justify-center">
                                {row.canBulkGeneral ? (
                                  <Checkbox
                                    checked={checked}
                                    disabled={bulkBusy}
                                    aria-label={`Select ${row.name}`}
                                    onCheckedChange={next => toggleRow(row.key, Boolean(next))}
                                  />
                                ) : null}
                              </div>

                              <div className="flex min-w-0 flex-1 items-center gap-2.5">
                                <span className="flex size-8 shrink-0 items-center justify-center rounded-lg border border-border bg-muted/40 text-muted-foreground">
                                  <AssetIcon kind={row.kind} isFolder={row.isFolder} />
                                </span>
                                <div className="min-w-0">
                                  <div className="truncate text-sm font-medium text-foreground">
                                    <AssetLink row={row} workspaceSlug={workspace.slug}>
                                      {row.name}
                                    </AssetLink>
                                  </div>
                                  <div className="truncate text-xs text-muted-foreground">{row.subtitle}</div>
                                </div>
                              </div>

                              <div className="min-w-0 flex-1">
                                <AccessCell access={row.access} />
                              </div>

                              <div className="flex w-28 shrink-0 items-center justify-end gap-1">
                                <Button
                                  variant="outline"
                                  size="sm"
                                  disabled={!row.canShare}
                                  onClick={() => setSharing(row.asset)}
                                >
                                  <ShareIcon size="sm" aria-hidden="true" />
                                  Share
                                </Button>
                                <DropdownMenu>
                                  <DropdownMenuTrigger
                                    render={
                                      <Button
                                        variant="ghost"
                                        size="icon-sm"
                                        aria-label={`More actions for ${row.name}`}
                                      />
                                    }
                                  >
                                    <MoreIcon size="sm" aria-hidden="true" />
                                  </DropdownMenuTrigger>
                                  <DropdownMenuContent size="menu" align="end">
                                    <DropdownMenuGroup>
                                      <DropdownMenuItem disabled={!row.canShare} onClick={() => setSharing(row.asset)}>
                                        <ShareIcon size="sm" aria-hidden="true" />
                                        Manage access
                                      </DropdownMenuItem>
                                      <DropdownMenuItem render={assetOpenElement(row, workspace.slug)}>
                                        <ExternalLinkIcon size="sm" aria-hidden="true" />
                                        Open
                                      </DropdownMenuItem>
                                    </DropdownMenuGroup>
                                    {row.canBulkGeneral && (
                                      <>
                                        <DropdownMenuSeparator />
                                        <DropdownMenuGroup>
                                          <DropdownMenuItem
                                            disabled={bulkBusy}
                                            onClick={() => void applyGeneralAccess([row], 'restricted')}
                                          >
                                            <LockIcon size="sm" aria-hidden="true" />
                                            Make restricted
                                          </DropdownMenuItem>
                                        </DropdownMenuGroup>
                                      </>
                                    )}
                                  </DropdownMenuContent>
                                </DropdownMenu>
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    </section>
                  );
                })}
              </div>
            )}
          </div>
        </TabsContent>

        <TabsContent value="capabilities">
          {governanceRead.administration.state.kind === 'loading' && (
            <div
              role="status"
              aria-label="Loading workspace capabilities"
              className="divide-y divide-border rounded-lg border border-border pt-4"
            >
              {[0, 1, 2, 3].map(item => (
                <div key={item} className="flex items-center justify-between gap-4 px-4 py-3.5">
                  <div className="space-y-2">
                    <div className="h-4 w-48 animate-pulse rounded bg-muted" />
                    <div className="h-3 w-64 animate-pulse rounded bg-muted/60" />
                  </div>
                  <div className="h-8 w-28 animate-pulse rounded bg-muted" />
                </div>
              ))}
            </div>
          )}
          {governanceRead.administration.state.kind === 'error' && (
            <div className="pt-4">
              <StatePanel
                kind="error"
                title="Couldn’t load workspace capabilities"
                description={governanceRead.administration.state.message}
              >
                <Button variant="outline" onClick={() => void governanceRead.refresh()}>
                  Try again
                </Button>
              </StatePanel>
            </div>
          )}
          {governance && <WorkspaceCapabilitiesTab workspaceId={workspace.id} data={governance} admin={admin} />}
        </TabsContent>
      </Tabs>

      {sharing && (
        <AssetShareDialog
          asset={sharing}
          workspaceId={workspace.id}
          workspaceSlug={workspace.slug}
          membershipId={membershipId}
          governance={governance}
          admin={admin}
          onClose={() => setSharing(null)}
          onChanged={refreshAll}
        />
      )}
    </PageContent>
  );
}
