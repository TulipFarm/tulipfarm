import { useEffect, useMemo, useState } from 'react';
import { Link, useLocation, useNavigate } from '@tanstack/react-router';
import { FolderIcon, PinIcon, WorkflowIcon } from '@tulipfarm/icons';
import { Button } from '@tulipfarm/sprout/button';
import { SidebarGroup, SidebarMenuButton, SidebarMenuSkeleton, useSidebar } from '@tulipfarm/sprout/sidebar';
import { Spinner } from '@tulipfarm/sprout/spinner';
import { toast } from '@tulipfarm/sprout/toast';
import { agentApi } from '@/features/agents/api';
import { agentReads } from '@/features/agents/queries';
import { conversationApi, type Chat } from '@/features/chat/conversation-api';
import { useConversationChanges, useConversationList } from '@/features/chat/queries';
import { CreateProjectDialog } from '@/features/projects/create-project-dialog';
import { useProjectApi, useProjects } from '@/features/projects/queries';
import { taskApi, taskStatusLabel } from '@/features/tasks/api';
import { taskReads } from '@/features/tasks/queries';
import { workflowQueries } from '@/features/workflows/queries';
import { useFeatureRead } from '@/lib/query';
import {
  SidebarAgentAvatarHoverCard,
  SidebarChatRow,
  SidebarCollapsibleGroup,
  SidebarSearchBox,
  SidebarSectionHeader,
  type SidebarArchiveFilter,
  type SidebarGroupBy,
  type SidebarItemFilters,
  type SidebarOrderBy,
} from './sidebar-shared';
import { OngoingAgentsSidebar } from './ongoing-agents-sidebar';

function formatRelativeAge(iso: string): string {
  const timestamp = Date.parse(iso);
  if (!Number.isFinite(timestamp)) return '';
  const deltaSeconds = Math.floor((Date.now() - timestamp) / 1000);
  const future = deltaSeconds < 0;
  const absSeconds = Math.abs(deltaSeconds);
  if (absSeconds < 60) return 'now';
  const absMinutes = Math.floor(absSeconds / 60);
  const label =
    absMinutes < 60
      ? `${absMinutes}m`
      : absMinutes < 60 * 24
        ? `${Math.floor(absMinutes / 60)}h`
        : absMinutes < 60 * 24 * 30
          ? `${Math.floor(absMinutes / (60 * 24))}d`
          : absMinutes < 60 * 24 * 365
            ? `${Math.floor(absMinutes / (60 * 24 * 30))}mo`
            : `${Math.floor(absMinutes / (60 * 24 * 365))}y`;
  return future ? `in ${label}` : label;
}

function sortChats(chats: Chat[], orderBy: SidebarOrderBy): Chat[] {
  return [...chats].sort((a, b) => {
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
    if (orderBy === 'manual') return a.title.localeCompare(b.title);
    return Date.parse(b.activityAt) - Date.parse(a.activityAt);
  });
}

function chatHref(workspaceSlug: string, chat: Chat): string {
  if (chat.agentId) return `/${workspaceSlug}/agents/${chat.agentId}/chats/${chat.id}`;
  return `/${workspaceSlug}/chat/${chat.id}`;
}

function summarizeAgentInstructions(instructions: string): string {
  const cleaned = instructions
    .replace(/^#+\s*/gm, '')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned || 'Workspace agent';
}

function RealAgentAvatarHoverCard({
  agentId,
  agentName,
  agents,
  isRun = false,
}: {
  agentId: string;
  agentName: string | undefined;
  agents: ReturnType<typeof agentApi>;
  isRun?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const detailRead = useFeatureRead({
    ...agentReads.detail(agents, agentId),
    enabled: open,
  });
  const detail = detailRead.state.kind === 'ready' ? detailRead.state.data : null;
  const displayName = detail?.definition.name ?? agentName ?? 'Agent';
  const description = detail
    ? summarizeAgentInstructions(detail.definition.instructions)
    : detailRead.state.kind === 'loading'
      ? 'Loading agent details...'
      : 'Workspace agent';
  const toolCount = detail?.definition.tools.length ?? 0;

  return (
    <SidebarAgentAvatarHoverCard
      agentId={agentId}
      name={displayName}
      role={toolCount > 0 ? `${toolCount} ${toolCount === 1 ? 'tool' : 'tools'} enabled` : undefined}
      description={description}
      isRun={isRun}
      open={open}
      onOpenChange={setOpen}
    />
  );
}

function RealChatRow({
  chat,
  workspaceSlug,
  agentName,
  agents,
  active,
  indented,
  showAgentAvatar,
  onPin,
  onArchive,
  onRename,
}: {
  chat: Chat;
  workspaceSlug: string;
  agentName: string | undefined;
  agents: ReturnType<typeof agentApi>;
  active: boolean;
  indented: boolean;
  showAgentAvatar: boolean;
  onPin: (chat: Chat) => void;
  onArchive: (chat: Chat) => void;
  onRename: (chat: Chat, title: string) => void;
}) {
  const age = formatRelativeAge(chat.activityAt);
  const renderLink = chat.agentId ? (
    <Link
      to="/$workspaceSlug/agents/$agentId/chats/$chatId"
      params={{ workspaceSlug, agentId: chat.agentId, chatId: chat.id }}
    />
  ) : (
    <Link to="/$workspaceSlug/chat/$chatId" params={{ workspaceSlug, chatId: chat.id }} />
  );

  return (
    <SidebarChatRow
      chatId={chat.id}
      chatTitle={chat.title}
      href={chatHref(workspaceSlug, chat)}
      pinned={chat.pinned}
      archived={chat.archived}
      active={active}
      indented={indented}
      buttonTitle={agentName ? `${chat.title} · ${agentName}` : chat.title}
      lead={
        showAgentAvatar && chat.agentId ? (
          <RealAgentAvatarHoverCard agentId={chat.agentId} agentName={agentName} agents={agents} />
        ) : null
      }
      leadAriaHidden={showAgentAvatar && chat.agentId ? undefined : true}
      meta={
        chat.pinned || age ? (
          <>
            {chat.pinned && (
              <span className="sidebar-redesign-pin-indicator">
                <PinIcon size="sm" />
              </span>
            )}
            {age && <span className="sidebar-redesign-time-label">{age}</span>}
          </>
        ) : null
      }
      renderLink={renderLink}
      onPin={() => onPin(chat)}
      onArchive={() => onArchive(chat)}
      onRename={title => onRename(chat, title)}
    />
  );
}

export function WorkspaceSidebarContent({
  workspaceId,
  workspaceSlug,
  workspaceReady,
}: {
  workspaceId: string;
  workspaceSlug: string;
  workspaceReady: boolean;
}) {
  const { isMobile, state: sidebarState, setOpenMobile } = useSidebar();
  const navigate = useNavigate();
  const pathname = useLocation({ select: location => location.pathname });
  const expandedSidebar = isMobile || sidebarState === 'expanded';

  const [groupBy, setGroupBy] = useState<SidebarGroupBy>('project');
  const [orderBy, setOrderBy] = useState<SidebarOrderBy>('updated');
  const [archiveFilter, setArchiveFilter] = useState<SidebarArchiveFilter>('hide-archived');
  const [itemFilters, setItemFilters] = useState<SidebarItemFilters>({
    chats: true,
    agentChats: true,
    agentRuns: false,
    workflowRuns: false,
  });
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [serverSearch, setServerSearch] = useState('');
  const [createProjectOpen, setCreateProjectOpen] = useState(false);
  const [flatExpanded, setFlatExpanded] = useState(false);

  useEffect(() => {
    const trimmed = searchQuery.trim();
    if (!trimmed) {
      setServerSearch('');
      return;
    }
    const timer = window.setTimeout(() => setServerSearch(trimmed), 200);
    return () => window.clearTimeout(timer);
  }, [searchQuery]);

  const projectsApi = useProjectApi(workspaceId);
  const sidebarActive = workspaceReady && expandedSidebar;
  const projectsRead = useProjects(projectsApi, sidebarActive);
  const conversations = useMemo(() => conversationApi(workspaceId, () => {}), [workspaceId]);
  const conversationChanges = useConversationChanges();
  const activeChatsRead = useConversationList(conversations, false, serverSearch, 1, null, null, 'all', sidebarActive);
  const archivedChatsRead = useConversationList(
    conversations,
    true,
    serverSearch,
    1,
    null,
    null,
    'all',
    sidebarActive && archiveFilter !== 'hide-archived',
  );
  const hasAgentChats = useMemo(() => {
    const active = activeChatsRead.state.kind === 'ready' ? activeChatsRead.state.data.chats : [];
    const archived = archivedChatsRead.state.kind === 'ready' ? archivedChatsRead.state.data.chats : [];
    return active.some(chat => Boolean(chat.agentId)) || archived.some(chat => Boolean(chat.agentId));
  }, [activeChatsRead.state, archivedChatsRead.state]);
  const agents = useMemo(() => agentApi(workspaceId), [workspaceId]);
  const agentsRead = useFeatureRead({
    ...agentReads.list(agents),
    enabled: sidebarActive && (itemFilters.agentRuns || hasAgentChats),
  });
  const tasks = useMemo(() => taskApi(workspaceId), [workspaceId]);
  const agentRunsRead = useFeatureRead({
    ...taskReads.list(tasks, undefined, serverSearch),
    enabled: sidebarActive && itemFilters.agentRuns,
  });
  const workflowsRead = useFeatureRead({
    ...workflowQueries.list(workspaceId),
    enabled: sidebarActive && itemFilters.workflowRuns,
  });

  const projects = useMemo(
    () => (projectsRead.state.kind === 'ready' ? projectsRead.state.data.filter(item => !item.archived) : []),
    [projectsRead.state],
  );
  const agentList = useMemo(
    () => (agentsRead.state.kind === 'ready' ? agentsRead.state.data.agents : []),
    [agentsRead.state],
  );
  const agentNames = useMemo(() => new Map(agentList.map(agent => [agent.id, agent.name])), [agentList]);

  const allChats = useMemo(() => {
    const active = activeChatsRead.state.kind === 'ready' ? activeChatsRead.state.data.chats : [];
    const archived = archivedChatsRead.state.kind === 'ready' ? archivedChatsRead.state.data.chats : [];
    if (archiveFilter === 'hide-archived') return active;
    if (archiveFilter === 'archived-only') return archived;
    const seen = new Set<string>();
    const combined: Chat[] = [];
    for (const chat of [...active, ...archived]) {
      if (seen.has(chat.id)) continue;
      seen.add(chat.id);
      combined.push(chat);
    }
    return combined;
  }, [activeChatsRead.state, archivedChatsRead.state, archiveFilter]);

  const query = searchQuery.trim().toLowerCase();
  const filteredChats = useMemo(() => {
    const visibleByType = allChats.filter(chat => (chat.agentId ? itemFilters.agentChats : itemFilters.chats));
    const matches = query
      ? visibleByType.filter(chat => {
          const agentName = chat.agentId ? agentNames.get(chat.agentId) : undefined;
          const project = chat.projectId ? projects.find(item => item.id === chat.projectId) : undefined;
          return (
            chat.title.toLowerCase().includes(query) ||
            (agentName?.toLowerCase().includes(query) ?? false) ||
            (project?.name.toLowerCase().includes(query) ?? false)
          );
        })
      : visibleByType;
    return sortChats(matches, orderBy);
  }, [allChats, agentNames, itemFilters.agentChats, itemFilters.chats, projects, query, orderBy]);

  const visibleAgentRuns = useMemo(() => {
    if (!itemFilters.agentRuns || agentRunsRead.state.kind !== 'ready') return [];
    const items = agentRunsRead.state.data.tasks;
    if (!query) return items;
    return items.filter(task => {
      const name = agentNames.get(task.agentId) ?? '';
      return name.toLowerCase().includes(query) || taskStatusLabel(task).toLowerCase().includes(query);
    });
  }, [agentNames, agentRunsRead.state, itemFilters.agentRuns, query]);

  const visibleWorkflowRuns = useMemo(() => {
    if (!itemFilters.workflowRuns || workflowsRead.state.kind !== 'ready') return [];
    const items = workflowsRead.state.data.filter(workflow => workflow.archivedAt === null);
    if (!query) return items;
    return items.filter(workflow => workflow.definition.name.toLowerCase().includes(query));
  }, [itemFilters.workflowRuns, query, workflowsRead.state]);

  const handlePin = (chat: Chat) => {
    const command = {
      kind: 'pin' as const,
      chatId: chat.id,
      commandId: crypto.randomUUID(),
      pinned: !chat.pinned,
    };
    void conversations
      .command(command, AbortSignal.timeout(15000))
      .then(() => {
        void conversationChanges.command(command);
        toast.add({ title: chat.pinned ? 'Unpinned chat' : 'Pinned chat', type: 'success' });
      })
      .catch(() => {
        toast.add({ title: 'Could not update pin state', type: 'error' });
      });
  };

  const handleArchive = (chat: Chat) => {
    const command = {
      kind: 'archive' as const,
      chatId: chat.id,
      commandId: crypto.randomUUID(),
      archived: !chat.archived,
    };
    void conversations
      .command(command, AbortSignal.timeout(15000))
      .then(() => {
        void conversationChanges.command(command);
        toast.add({ title: chat.archived ? 'Restored chat' : 'Archived chat', type: 'success' });
      })
      .catch(() => {
        toast.add({ title: 'Could not update archive state', type: 'error' });
      });
  };

  const handleRename = (chat: Chat, title: string) => {
    const command = {
      kind: 'rename' as const,
      chatId: chat.id,
      commandId: crypto.randomUUID(),
      title,
      expectedRevision: chat.titleRevision,
    };
    void conversations
      .command(command, AbortSignal.timeout(15000))
      .then(() => {
        void conversationChanges.command(command);
        toast.add({ title: 'Renamed chat', type: 'success' });
      })
      .catch(() => {
        toast.add({ title: 'Could not rename chat', type: 'error' });
      });
  };

  const loading = activeChatsRead.state.kind === 'loading' || projectsRead.state.kind === 'loading';
  const loadError = activeChatsRead.state.kind === 'error';
  const personalChats = filteredChats.filter(chat => !chat.projectId);

  return (
    <div data-sidebar-redesign="true">
      {workspaceReady && expandedSidebar && (
        <OngoingAgentsSidebar
          workspaceId={workspaceId}
          workspaceSlug={workspaceSlug}
          enabled={sidebarActive}
          chats={activeChatsRead.state.kind === 'ready' ? activeChatsRead.state.data.chats : []}
        />
      )}
      {workspaceReady && expandedSidebar && (
        <SidebarGroup>
          <SidebarSectionHeader
            groupBy={groupBy}
            orderBy={orderBy}
            archiveFilter={archiveFilter}
            itemFilters={itemFilters}
            searchOpen={searchOpen}
            searchAriaLabel="Filter chats and projects"
            searchTitle="Filter chats and projects"
            manualOrderLabel="Name"
            onToggleSearch={() => {
              setSearchOpen(current => {
                if (current) setSearchQuery('');
                return !current;
              });
            }}
            onGroupByChange={setGroupBy}
            onOrderByChange={setOrderBy}
            onItemFilterChange={(key, checked) => setItemFilters(current => ({ ...current, [key]: checked }))}
            onArchiveFilterChange={setArchiveFilter}
            onCreateProject={() => setCreateProjectOpen(true)}
          />

          {searchOpen && (
            <SidebarSearchBox
              value={searchQuery}
              onChange={setSearchQuery}
              onEscape={() => {
                setSearchQuery('');
                setSearchOpen(false);
              }}
            />
          )}

          <CreateProjectDialog api={projectsApi} open={createProjectOpen} onOpenChange={setCreateProjectOpen} />

          {loading ? (
            <div className="sidebar-redesign-skeletons" role="status" aria-label="Loading sidebar">
              <SidebarMenuSkeleton />
              <SidebarMenuSkeleton />
              <SidebarMenuSkeleton />
              <SidebarMenuSkeleton />
            </div>
          ) : loadError ? (
            <div className="sidebar-redesign-empty" role="alert">
              <p>Could not load chats.</p>
              <Button variant="ghost" size="sm" onClick={() => activeChatsRead.refresh()}>
                Retry
              </Button>
            </div>
          ) : filteredChats.length === 0 && projects.length === 0 ? (
            <div className="sidebar-redesign-empty">
              {query ? 'No chats match your filter.' : 'No chats yet. Start a new chat above.'}
            </div>
          ) : groupBy === 'flat' ? (
            <ul className="sidebar-redesign-chat-list">
              {(flatExpanded ? filteredChats : filteredChats.slice(0, 10)).map(chat => (
                <RealChatRow
                  key={chat.id}
                  chat={chat}
                  workspaceSlug={workspaceSlug}
                  agentName={chat.agentId ? agentNames.get(chat.agentId) : undefined}
                  agents={agents}
                  active={pathname === chatHref(workspaceSlug, chat)}
                  indented={false}
                  showAgentAvatar={Boolean(chat.agentId)}
                  onPin={handlePin}
                  onArchive={handleArchive}
                  onRename={handleRename}
                />
              ))}
              {filteredChats.length > 10 && (
                <li className="sidebar-redesign-more-row" data-flat="true">
                  <Button variant="ghost" size="sm" onClick={() => setFlatExpanded(current => !current)}>
                    {flatExpanded ? 'Show less' : `Show ${filteredChats.length - 10} more chats`}
                  </Button>
                </li>
              )}
            </ul>
          ) : (
            <div className="sidebar-redesign-groups">
              {projects.map(project => {
                const projectChats = filteredChats.filter(chat => chat.projectId === project.id);
                if (query && projectChats.length === 0 && !project.name.toLowerCase().includes(query)) return null;
                const isActiveFolder =
                  pathname === `/${workspaceSlug}/projects/${project.id}` ||
                  projectChats.some(chat => pathname === chatHref(workspaceSlug, chat));
                return (
                  <SidebarCollapsibleGroup
                    key={project.id}
                    id={project.id}
                    label={project.name}
                    icon={<FolderIcon size="lg" aria-hidden="true" />}
                    activeFolder={isActiveFolder}
                    items={projectChats}
                    isItemActive={chat => pathname === chatHref(workspaceSlug, chat)}
                    renderItem={chat => (
                      <RealChatRow
                        key={chat.id}
                        chat={chat}
                        workspaceSlug={workspaceSlug}
                        agentName={chat.agentId ? agentNames.get(chat.agentId) : undefined}
                        agents={agents}
                        active={pathname === chatHref(workspaceSlug, chat)}
                        indented
                        showAgentAvatar
                        onPin={handlePin}
                        onArchive={handleArchive}
                        onRename={handleRename}
                      />
                    )}
                    onNewChat={() => {
                      setOpenMobile(false);
                      void navigate({
                        to: '/$workspaceSlug/projects/$projectId',
                        params: { workspaceSlug, projectId: project.id },
                      });
                    }}
                  />
                );
              })}

              {(personalChats.length > 0 || projects.length === 0) && (
                <SidebarCollapsibleGroup
                  id="personal-chats"
                  label="Personal"
                  icon={<FolderIcon size="lg" aria-hidden="true" />}
                  activeFolder={personalChats.some(chat => pathname === chatHref(workspaceSlug, chat))}
                  items={personalChats}
                  isItemActive={chat => pathname === chatHref(workspaceSlug, chat)}
                  renderItem={chat => (
                    <RealChatRow
                      key={chat.id}
                      chat={chat}
                      workspaceSlug={workspaceSlug}
                      agentName={chat.agentId ? agentNames.get(chat.agentId) : undefined}
                      agents={agents}
                      active={pathname === chatHref(workspaceSlug, chat)}
                      indented
                      showAgentAvatar
                      onPin={handlePin}
                      onArchive={handleArchive}
                      onRename={handleRename}
                    />
                  )}
                  onNewChat={() => {
                    setOpenMobile(false);
                    void navigate({ to: '/$workspaceSlug/chat', params: { workspaceSlug } });
                  }}
                />
              )}

              {itemFilters.agentRuns && visibleAgentRuns.length > 0 && (
                <div className="sidebar-redesign-folder-block" data-group-id="agent-runs">
                  <div className="sidebar-redesign-section-header">
                    <span className="sidebar-redesign-section-title">Agent runs</span>
                  </div>
                  <ul className="sidebar-redesign-chat-list">
                    {visibleAgentRuns.slice(0, 10).map(task => {
                      const agentName = agentNames.get(task.agentId) ?? 'Agent';
                      const running = task.status === 'pending';
                      const active = pathname === `/${workspaceSlug}/agent-tasks/${task.id}`;
                      return (
                        <li
                          key={task.id}
                          className="sidebar-redesign-chat-item"
                          data-active={active ? 'true' : 'false'}
                          data-indented="false"
                        >
                          <div className="sidebar-redesign-chat-main">
                            <SidebarMenuButton
                              nativeButton={false}
                              render={
                                <Link
                                  to="/$workspaceSlug/agent-tasks/$taskId"
                                  params={{ workspaceSlug, taskId: task.id }}
                                />
                              }
                              isActive={active}
                              onClick={() => setOpenMobile(false)}
                            >
                              <span className="sidebar-redesign-chat-inner">
                                <span className="sidebar-redesign-chat-lead" data-running={running ? 'true' : 'false'}>
                                  <RealAgentAvatarHoverCard
                                    agentId={task.agentId}
                                    agentName={agentName}
                                    agents={agents}
                                    isRun
                                  />
                                </span>
                                <span className="sidebar-redesign-chat-title">
                                  {agentName} · {taskStatusLabel(task)}
                                </span>
                                <span className="sidebar-redesign-chat-meta" aria-hidden="true">
                                  {running ? (
                                    <span className="sidebar-redesign-running-label">
                                      <Spinner size="sm" aria-hidden="true" />
                                      <span>Running</span>
                                    </span>
                                  ) : (
                                    <span className="sidebar-redesign-time-label">
                                      {formatRelativeAge(task.createdAt)}
                                    </span>
                                  )}
                                </span>
                              </span>
                            </SidebarMenuButton>
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                </div>
              )}

              {itemFilters.workflowRuns && visibleWorkflowRuns.length > 0 && (
                <div className="sidebar-redesign-folder-block" data-group-id="workflow-runs">
                  <div className="sidebar-redesign-section-header">
                    <span className="sidebar-redesign-section-title">Workflow runs</span>
                  </div>
                  <ul className="sidebar-redesign-chat-list">
                    {visibleWorkflowRuns.slice(0, 10).map(workflow => {
                      const active = pathname.startsWith(`/${workspaceSlug}/workflows/${workflow.id}`);
                      return (
                        <li
                          key={workflow.id}
                          className="sidebar-redesign-chat-item"
                          data-active={active ? 'true' : 'false'}
                          data-indented="false"
                        >
                          <div className="sidebar-redesign-chat-main">
                            <SidebarMenuButton
                              nativeButton={false}
                              render={
                                <Link
                                  to="/$workspaceSlug/workflows/$workflowId"
                                  params={{ workspaceSlug, workflowId: workflow.id }}
                                />
                              }
                              isActive={active}
                              onClick={() => setOpenMobile(false)}
                            >
                              <span className="sidebar-redesign-chat-inner">
                                <span className="sidebar-redesign-chat-lead" aria-hidden="true">
                                  <WorkflowIcon size="md" aria-hidden="true" />
                                </span>
                                <span className="sidebar-redesign-chat-title">{workflow.definition.name}</span>
                                {workflow.nextRunAt && (
                                  <span className="sidebar-redesign-chat-meta" aria-hidden="true">
                                    <span className="sidebar-redesign-time-label">
                                      {formatRelativeAge(workflow.nextRunAt)}
                                    </span>
                                  </span>
                                )}
                              </span>
                            </SidebarMenuButton>
                          </div>
                        </li>
                      );
                    })}
                  </ul>
                </div>
              )}
            </div>
          )}
        </SidebarGroup>
      )}
    </div>
  );
}
