import { useMemo, useState, type ReactNode } from 'react';
import { Link, useLocation, useNavigate } from '@tanstack/react-router';
import {
  AgentIcon,
  AppsIcon,
  ArchiveIcon,
  ArchiveUpIcon,
  ChatIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  ClockIcon,
  ComposeIcon,
  CopyIcon,
  EditIcon,
  ExternalLinkIcon,
  EyeOffIcon,
  FolderAddIcon,
  FolderIcon,
  LayersIcon,
  ListIcon,
  MoreIcon,
  PinIcon,
  PinOffIcon,
  SearchIcon,
  SlidersIcon,
  SortIcon,
} from '@tulipfarm/icons';
import { AgentAvatar } from '@tulipfarm/sprout/agent-avatar';
import { Button } from '@tulipfarm/sprout/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuShortcut,
  DropdownMenuTrigger,
} from '@tulipfarm/sprout/dropdown-menu';
import {
  SidebarGroup,
  SidebarInput,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarMenuSkeleton,
  useSidebar,
} from '@tulipfarm/sprout/sidebar';
import { toast } from '@tulipfarm/sprout/toast';
import { agentApi } from '@/features/agents/api';
import { agentReads } from '@/features/agents/queries';
import { conversationApi, type Chat } from '@/features/chat/conversation-api';
import { useConversationChanges, useConversationList } from '@/features/chat/queries';
import { CreateProjectDialog } from '@/features/projects/create-project-dialog';
import { useProjectApi, useProjects } from '@/features/projects/queries';
import { useFeatureRead } from '@/lib/query';

type GroupBy = 'project' | 'project-and-agent' | 'flat';
type OrderBy = 'manual' | 'updated';
type ArchiveFilter = 'hide-archived' | 'all' | 'archived-only';

const defaultVisiblePerGroup = 5;

function formatRelativeAge(iso: string): string {
  const timestamp = Date.parse(iso);
  if (!Number.isFinite(timestamp)) return '';
  const diffSeconds = Math.max(0, Math.floor((Date.now() - timestamp) / 1000));
  if (diffSeconds < 60) return 'now';
  const diffMinutes = Math.floor(diffSeconds / 60);
  if (diffMinutes < 60) return `${diffMinutes}m`;
  const diffHours = Math.floor(diffMinutes / 60);
  if (diffHours < 24) return `${diffHours}h`;
  const diffDays = Math.floor(diffHours / 24);
  if (diffDays < 30) return `${diffDays}d`;
  const diffMonths = Math.floor(diffDays / 30);
  if (diffMonths < 12) return `${diffMonths}mo`;
  return `${Math.floor(diffDays / 365)}y`;
}

function sortChats(chats: Chat[], orderBy: OrderBy): Chat[] {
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

function RealChatRow({
  chat,
  workspaceSlug,
  agentName,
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
  active: boolean;
  indented: boolean;
  showAgentAvatar: boolean;
  onPin: (chat: Chat) => void;
  onArchive: (chat: Chat) => void;
  onRename: (chat: Chat, title: string) => void;
}) {
  const { setOpenMobile } = useSidebar();
  const [menuOpen, setMenuOpen] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [draftTitle, setDraftTitle] = useState(chat.title);

  const commitRename = () => {
    const trimmed = draftTitle.trim();
    setRenaming(false);
    if (trimmed && trimmed !== chat.title) onRename(chat, trimmed);
    else setDraftTitle(chat.title);
  };

  if (renaming) {
    return (
      <li className="sidebar-redesign-rename-row" data-indented={indented ? 'true' : 'false'}>
        <form
          onSubmit={event => {
            event.preventDefault();
            commitRename();
          }}
        >
          <SidebarInput
            autoFocus
            value={draftTitle}
            aria-label="Rename chat"
            onChange={event => setDraftTitle(event.target.value)}
            onBlur={() => commitRename()}
            onKeyDown={event => {
              if (event.key === 'Escape') {
                setDraftTitle(chat.title);
                setRenaming(false);
              }
            }}
          />
        </form>
      </li>
    );
  }

  const href = chatHref(workspaceSlug, chat);
  const age = formatRelativeAge(chat.activityAt);

  return (
    <li
      className="sidebar-redesign-chat-item"
      data-active={active ? 'true' : 'false'}
      data-menu-open={menuOpen ? 'true' : 'false'}
      data-indented={indented ? 'true' : 'false'}
    >
      <div className="sidebar-redesign-chat-main">
        <SidebarMenuButton
          nativeButton={false}
          render={
            chat.agentId ? (
              <Link
                to="/$workspaceSlug/agents/$agentId/chats/$chatId"
                params={{ workspaceSlug, agentId: chat.agentId, chatId: chat.id }}
              />
            ) : (
              <Link to="/$workspaceSlug/chat/$chatId" params={{ workspaceSlug, chatId: chat.id }} />
            )
          }
          isActive={active}
          aria-current={active ? 'page' : undefined}
          title={agentName ? `${chat.title} · ${agentName}` : chat.title}
          onClick={() => setOpenMobile(false)}
        >
          <span className="sidebar-redesign-chat-inner">
            <span className="sidebar-redesign-chat-lead" aria-hidden="true">
              {showAgentAvatar && chat.agentId ? (
                <AgentAvatar agentId={chat.agentId} name={agentName ?? 'Agent'} size="sm" />
              ) : null}
            </span>
            <span className="sidebar-redesign-chat-title">{chat.title}</span>
            {(chat.pinned || age) && (
              <span className="sidebar-redesign-chat-meta" aria-hidden="true">
                {chat.pinned && (
                  <span className="sidebar-redesign-pin-indicator">
                    <PinIcon size="sm" />
                  </span>
                )}
                {age && <span className="sidebar-redesign-time-label">{age}</span>}
              </span>
            )}
          </span>
        </SidebarMenuButton>
      </div>
      <div className="sidebar-redesign-chat-actions">
        <span className="sidebar-redesign-chat-more">
          <DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}>
            <DropdownMenuTrigger
              render={<Button variant="ghost" size="icon-sm" aria-label={`More actions for ${chat.title}`} />}
            >
              <MoreIcon size="md" aria-hidden="true" />
            </DropdownMenuTrigger>
            <DropdownMenuContent size="menu" side="bottom" align="start">
              <DropdownMenuGroup>
                <DropdownMenuItem onClick={() => onPin(chat)}>
                  {chat.pinned ? <PinOffIcon size="sm" aria-hidden="true" /> : <PinIcon size="sm" aria-hidden="true" />}
                  {chat.pinned ? 'Unpin chat' : 'Pin chat'}
                </DropdownMenuItem>
                <DropdownMenuItem
                  onClick={() => {
                    setDraftTitle(chat.title);
                    setRenaming(true);
                  }}
                >
                  <EditIcon size="sm" aria-hidden="true" />
                  Rename
                  <DropdownMenuShortcut>⌥⌘G</DropdownMenuShortcut>
                </DropdownMenuItem>
              </DropdownMenuGroup>
              <DropdownMenuSeparator />
              <DropdownMenuGroup>
                <DropdownMenuItem
                  onClick={() => {
                    void navigator.clipboard?.writeText(chat.id).catch(() => {});
                    toast.add({ title: 'Copied chat ID', type: 'success' });
                  }}
                >
                  <CopyIcon size="sm" aria-hidden="true" />
                  Copy chat ID
                </DropdownMenuItem>
                <DropdownMenuItem
                  onClick={() => {
                    window.open(href, '_blank', 'noopener,noreferrer');
                  }}
                >
                  <ExternalLinkIcon size="sm" aria-hidden="true" />
                  Open in new tab
                </DropdownMenuItem>
              </DropdownMenuGroup>
              <DropdownMenuSeparator />
              <DropdownMenuGroup>
                <DropdownMenuItem onClick={() => onArchive(chat)}>
                  {chat.archived ? (
                    <ArchiveUpIcon size="sm" aria-hidden="true" />
                  ) : (
                    <ArchiveIcon size="sm" aria-hidden="true" />
                  )}
                  {chat.archived ? 'Unarchive chat' : 'Archive chat'}
                  <DropdownMenuShortcut>⌥⌘A</DropdownMenuShortcut>
                </DropdownMenuItem>
              </DropdownMenuGroup>
            </DropdownMenuContent>
          </DropdownMenu>
        </span>
        <span className="sidebar-redesign-chat-quick">
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label={chat.archived ? `Unarchive ${chat.title}` : `Archive ${chat.title}`}
            title={chat.archived ? 'Unarchive chat' : 'Archive chat'}
            onClick={() => onArchive(chat)}
          >
            {chat.archived ? (
              <ArchiveUpIcon size="md" aria-hidden="true" />
            ) : (
              <ArchiveIcon size="md" aria-hidden="true" />
            )}
          </Button>
          <Button
            variant="ghost"
            size="icon-sm"
            aria-label={chat.pinned ? `Unpin ${chat.title}` : `Pin ${chat.title}`}
            title={chat.pinned ? 'Unpin chat' : 'Pin chat'}
            onClick={() => onPin(chat)}
          >
            {chat.pinned ? <PinOffIcon size="md" aria-hidden="true" /> : <PinIcon size="md" aria-hidden="true" />}
          </Button>
        </span>
      </div>
    </li>
  );
}

function RealCollapsibleGroup({
  id,
  label,
  icon,
  activeFolder,
  chats,
  workspaceSlug,
  agentNames,
  pathname,
  showAgentAvatar,
  onNewChat,
  onPin,
  onArchive,
  onRename,
}: {
  id: string;
  label: string;
  icon: ReactNode;
  activeFolder: boolean;
  chats: Chat[];
  workspaceSlug: string;
  agentNames: Map<string, string>;
  pathname: string;
  showAgentAvatar: boolean;
  onNewChat?: () => void;
  onPin: (chat: Chat) => void;
  onArchive: (chat: Chat) => void;
  onRename: (chat: Chat, title: string) => void;
}) {
  const [open, setOpen] = useState(true);
  const [expanded, setExpanded] = useState(false);
  const activeInHidden = chats.slice(defaultVisiblePerGroup).some(chat => pathname === chatHref(workspaceSlug, chat));
  const showAll = expanded || activeInHidden;
  const visibleChats = showAll ? chats : chats.slice(0, defaultVisiblePerGroup);
  const hiddenCount = chats.length - visibleChats.length;

  return (
    <div className="sidebar-redesign-folder-block" data-group-id={id}>
      <div className="sidebar-redesign-folder-row" data-active-folder={activeFolder ? 'true' : 'false'}>
        <div className="sidebar-redesign-folder-main">
          <SidebarMenuButton icon={icon} aria-expanded={open} onClick={() => setOpen(current => !current)}>
            <span className="truncate">{label}</span>
          </SidebarMenuButton>
        </div>
        {onNewChat && (
          <div className="sidebar-redesign-folder-action">
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label={`New chat in ${label}`}
              title={`New chat in ${label}`}
              onClick={onNewChat}
            >
              <ComposeIcon size="md" aria-hidden="true" />
            </Button>
          </div>
        )}
      </div>
      {open && (
        <ul className="sidebar-redesign-chat-list">
          {visibleChats.map(chat => (
            <RealChatRow
              key={chat.id}
              chat={chat}
              workspaceSlug={workspaceSlug}
              agentName={chat.agentId ? agentNames.get(chat.agentId) : undefined}
              active={pathname === chatHref(workspaceSlug, chat)}
              indented
              showAgentAvatar={showAgentAvatar}
              onPin={onPin}
              onArchive={onArchive}
              onRename={onRename}
            />
          ))}
          {chats.length > defaultVisiblePerGroup && (
            <li className="sidebar-redesign-more-row">
              <Button variant="ghost" size="sm" onClick={() => setExpanded(current => !current)}>
                {showAll ? 'Show less' : `Show ${hiddenCount} more chats`}
              </Button>
            </li>
          )}
        </ul>
      )}
    </div>
  );
}

export function WorkspaceSidebarContent({
  workspaceId,
  workspaceSlug,
  workspaceReady,
  moreContent,
}: {
  workspaceId: string;
  workspaceSlug: string;
  workspaceReady: boolean;
  moreContent: ReactNode;
}) {
  const { isMobile, state: sidebarState, setOpenMobile } = useSidebar();
  const navigate = useNavigate();
  const pathname = useLocation({ select: location => location.pathname });
  const expandedSidebar = isMobile || sidebarState === 'expanded';

  const [moreOpen, setMoreOpen] = useState(false);
  const [groupBy, setGroupBy] = useState<GroupBy>('project');
  const [orderBy, setOrderBy] = useState<OrderBy>('updated');
  const [archiveFilter, setArchiveFilter] = useState<ArchiveFilter>('hide-archived');
  const [searchOpen, setSearchOpen] = useState(false);
  const [searchQuery, setSearchQuery] = useState('');
  const [createProjectOpen, setCreateProjectOpen] = useState(false);
  const [flatExpanded, setFlatExpanded] = useState(false);

  const projectsApi = useProjectApi(workspaceId);
  const projectsRead = useProjects(projectsApi);
  const conversations = useMemo(() => conversationApi(workspaceId, () => {}), [workspaceId]);
  const conversationChanges = useConversationChanges();
  const activeChatsRead = useConversationList(conversations, false, '', 2);
  const archivedChatsRead = useConversationList(conversations, true, '', 1);
  const agents = useMemo(() => agentApi(workspaceId), [workspaceId]);
  const agentsRead = useFeatureRead({
    ...agentReads.list(agents),
    enabled: workspaceReady && expandedSidebar,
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
    const matches = query
      ? allChats.filter(chat => {
          const agentName = chat.agentId ? agentNames.get(chat.agentId) : undefined;
          const project = chat.projectId ? projects.find(item => item.id === chat.projectId) : undefined;
          return (
            chat.title.toLowerCase().includes(query) ||
            (agentName?.toLowerCase().includes(query) ?? false) ||
            (project?.name.toLowerCase().includes(query) ?? false)
          );
        })
      : allChats;
    return sortChats(matches, orderBy);
  }, [allChats, agentNames, projects, query, orderBy]);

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
  const defaultChats = filteredChats.filter(chat => !chat.projectId && !chat.agentId);
  const agentChats = filteredChats.filter(chat => Boolean(chat.agentId));
  const activeChat = allChats.find(chat => pathname === chatHref(workspaceSlug, chat));
  const activeAgentId = activeChat?.agentId ?? null;

  return (
    <nav aria-label="Workspace navigation" data-record-links data-sidebar-redesign="true">
      <SidebarGroup>
        <SidebarMenu>
          <SidebarMenuItem>
            <SidebarMenuButton
              icon={<AppsIcon size="lg" aria-hidden="true" />}
              badge={
                moreOpen ? (
                  <ChevronDownIcon size="xs" aria-hidden="true" />
                ) : (
                  <ChevronRightIcon size="xs" aria-hidden="true" />
                )
              }
              tooltip="More"
              aria-expanded={moreOpen}
              onClick={() => setMoreOpen(current => !current)}
            >
              More
            </SidebarMenuButton>
          </SidebarMenuItem>
          {moreOpen && expandedSidebar && moreContent}
        </SidebarMenu>
      </SidebarGroup>

      {workspaceReady && expandedSidebar && (
        <SidebarGroup>
          <div className="sidebar-redesign-section-header">
            <span className="sidebar-redesign-section-title">{groupBy === 'flat' ? 'Chats' : 'Projects'}</span>
            <div className="sidebar-redesign-header-actions">
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label="Search chats and projects"
                aria-pressed={searchOpen}
                title="Search chats"
                onClick={() => {
                  setSearchOpen(current => {
                    if (current) setSearchQuery('');
                    return !current;
                  });
                }}
              >
                <SearchIcon size="md" aria-hidden="true" />
              </Button>
              <DropdownMenu>
                <DropdownMenuTrigger
                  render={
                    <Button
                      variant="ghost"
                      size="icon-sm"
                      aria-label="View and filter options"
                      title="View and filter"
                    />
                  }
                >
                  <SlidersIcon size="md" aria-hidden="true" />
                </DropdownMenuTrigger>
                <DropdownMenuContent size="menu" side="bottom" align="end">
                  <DropdownMenuGroup>
                    <DropdownMenuLabel>Group by</DropdownMenuLabel>
                    <DropdownMenuRadioGroup
                      value={groupBy}
                      onValueChange={value => {
                        if (value === 'project' || value === 'project-and-agent' || value === 'flat') setGroupBy(value);
                      }}
                    >
                      <DropdownMenuRadioItem value="project">
                        <FolderIcon size="sm" aria-hidden="true" />
                        Project
                      </DropdownMenuRadioItem>
                      <DropdownMenuRadioItem value="project-and-agent">
                        <LayersIcon size="sm" aria-hidden="true" />
                        Project &amp; Agent
                      </DropdownMenuRadioItem>
                      <DropdownMenuRadioItem value="flat">
                        <ListIcon size="sm" aria-hidden="true" />
                        In one list
                      </DropdownMenuRadioItem>
                    </DropdownMenuRadioGroup>
                  </DropdownMenuGroup>
                  <DropdownMenuSeparator />
                  <DropdownMenuGroup>
                    <DropdownMenuLabel>Order by</DropdownMenuLabel>
                    <DropdownMenuRadioGroup
                      value={orderBy}
                      onValueChange={value => {
                        if (value === 'manual' || value === 'updated') setOrderBy(value);
                      }}
                    >
                      <DropdownMenuRadioItem value="manual">
                        <SortIcon size="sm" aria-hidden="true" />
                        Manual
                      </DropdownMenuRadioItem>
                      <DropdownMenuRadioItem value="updated">
                        <ClockIcon size="sm" aria-hidden="true" />
                        Last updated
                      </DropdownMenuRadioItem>
                    </DropdownMenuRadioGroup>
                  </DropdownMenuGroup>
                  <DropdownMenuSeparator />
                  <DropdownMenuGroup>
                    <DropdownMenuLabel>Filter chats</DropdownMenuLabel>
                    <DropdownMenuRadioGroup
                      value={archiveFilter}
                      onValueChange={value => {
                        if (value === 'hide-archived' || value === 'all' || value === 'archived-only')
                          setArchiveFilter(value);
                      }}
                    >
                      <DropdownMenuRadioItem value="hide-archived">
                        <EyeOffIcon size="sm" aria-hidden="true" />
                        Hide archived
                      </DropdownMenuRadioItem>
                      <DropdownMenuRadioItem value="all">
                        <ChatIcon size="sm" aria-hidden="true" />
                        All chats (show archived)
                      </DropdownMenuRadioItem>
                      <DropdownMenuRadioItem value="archived-only">
                        <ArchiveIcon size="sm" aria-hidden="true" />
                        Archived only
                      </DropdownMenuRadioItem>
                    </DropdownMenuRadioGroup>
                  </DropdownMenuGroup>
                </DropdownMenuContent>
              </DropdownMenu>
              <Button
                variant="ghost"
                size="icon-sm"
                aria-label="New project"
                title="New project"
                onClick={() => setCreateProjectOpen(true)}
              >
                <FolderAddIcon size="md" aria-hidden="true" />
              </Button>
            </div>
          </div>

          {searchOpen && (
            <div className="sidebar-redesign-inline-box">
              <SidebarInput
                autoFocus
                placeholder="Filter chats, projects, agents..."
                aria-label="Filter chats, projects, and agents"
                value={searchQuery}
                onChange={event => setSearchQuery(event.target.value)}
                onKeyDown={event => {
                  if (event.key === 'Escape') {
                    setSearchQuery('');
                    setSearchOpen(false);
                  }
                }}
              />
            </div>
          )}

          <CreateProjectDialog api={projectsApi} open={createProjectOpen} onOpenChange={setCreateProjectOpen} />

          {loading ? (
            <div className="sidebar-redesign-skeletons" role="status" aria-label="Loading chats">
              <SidebarMenuSkeleton />
              <SidebarMenuSkeleton />
              <SidebarMenuSkeleton />
              <SidebarMenuSkeleton />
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
                  <RealCollapsibleGroup
                    key={project.id}
                    id={project.id}
                    label={project.name}
                    icon={<FolderIcon size="lg" aria-hidden="true" />}
                    activeFolder={isActiveFolder}
                    chats={projectChats}
                    workspaceSlug={workspaceSlug}
                    agentNames={agentNames}
                    pathname={pathname}
                    showAgentAvatar={false}
                    onNewChat={() => {
                      setOpenMobile(false);
                      void navigate({
                        to: '/$workspaceSlug/projects/$projectId',
                        params: { workspaceSlug, projectId: project.id },
                      });
                    }}
                    onPin={handlePin}
                    onArchive={handleArchive}
                    onRename={handleRename}
                  />
                );
              })}

              {(defaultChats.length > 0 || projects.length === 0) && (
                <RealCollapsibleGroup
                  id="default-workspace"
                  label="Default workspace"
                  icon={<FolderIcon size="lg" aria-hidden="true" />}
                  activeFolder={defaultChats.some(chat => pathname === chatHref(workspaceSlug, chat))}
                  chats={defaultChats}
                  workspaceSlug={workspaceSlug}
                  agentNames={agentNames}
                  pathname={pathname}
                  showAgentAvatar={false}
                  onNewChat={() => {
                    setOpenMobile(false);
                    void navigate({ to: '/$workspaceSlug/chat', params: { workspaceSlug } });
                  }}
                  onPin={handlePin}
                  onArchive={handleArchive}
                  onRename={handleRename}
                />
              )}

              {groupBy === 'project' && agentChats.length > 0 && (
                <div className="sidebar-redesign-agent-divider">
                  <RealCollapsibleGroup
                    id="agent-chats"
                    label="Agent chats"
                    icon={<AgentIcon size="lg" aria-hidden="true" />}
                    activeFolder={activeAgentId !== null}
                    chats={agentChats}
                    workspaceSlug={workspaceSlug}
                    agentNames={agentNames}
                    pathname={pathname}
                    showAgentAvatar
                    onPin={handlePin}
                    onArchive={handleArchive}
                    onRename={handleRename}
                  />
                </div>
              )}

              {groupBy === 'project-and-agent' && agentChats.length > 0 && (
                <div className="sidebar-redesign-agent-divider">
                  <div className="sidebar-redesign-sub-header">Agent chats</div>
                  {agentList.map(agent => {
                    const directChats = agentChats.filter(chat => chat.agentId === agent.id);
                    if (directChats.length === 0) return null;
                    return (
                      <RealCollapsibleGroup
                        key={agent.id}
                        id={agent.id}
                        label={agent.name}
                        icon={<AgentAvatar agentId={agent.id} name={agent.name} size="sm" />}
                        activeFolder={activeAgentId === agent.id}
                        chats={directChats}
                        workspaceSlug={workspaceSlug}
                        agentNames={agentNames}
                        pathname={pathname}
                        showAgentAvatar={false}
                        onNewChat={() => {
                          setOpenMobile(false);
                          void navigate({
                            to: '/$workspaceSlug/agents/$agentId',
                            params: { workspaceSlug, agentId: agent.id },
                          });
                        }}
                        onPin={handlePin}
                        onArchive={handleArchive}
                        onRename={handleRename}
                      />
                    );
                  })}
                </div>
              )}
            </div>
          )}
        </SidebarGroup>
      )}
    </nav>
  );
}
