import { useEffect, useState, type FormEvent } from 'react';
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
  DatabaseIcon,
  EditIcon,
  ExternalLinkIcon,
  EyeOffIcon,
  FolderAddIcon,
  FolderIcon,
  InboxIcon,
  LayersIcon,
  ListIcon,
  MoonIcon,
  MoreIcon,
  PinIcon,
  PinOffIcon,
  PlugIcon,
  RefreshIcon,
  SearchIcon,
  SlidersIcon,
  SortIcon,
  SparklesIcon,
  SunIcon,
  TasksIcon,
  WorkflowIcon,
} from '@tulipfarm/icons';
import { AgentAvatar } from '@tulipfarm/sprout/agent-avatar';
import { Badge } from '@tulipfarm/sprout/badge';
import { Button } from '@tulipfarm/sprout/button';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '@tulipfarm/sprout/dialog';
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
import { Input } from '@tulipfarm/sprout/input';
import { Label } from '@tulipfarm/sprout/label';
import { PageContent } from '@tulipfarm/sprout/page-content';
import { PageHeader } from '@tulipfarm/sprout/page-header';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@tulipfarm/sprout/select';
import {
  SidebarGroup,
  SidebarInput,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarMenuSkeleton,
  useSidebar,
} from '@tulipfarm/sprout/sidebar';
import { Spinner } from '@tulipfarm/sprout/spinner';
import { Textarea } from '@tulipfarm/sprout/textarea';
import { toast } from '@tulipfarm/sprout/toast';
import { takeEarlyComposer } from '@/lib/early-composer';
import { readTheme, saveTheme, type Theme } from '@/lib/theme';
import type { Page } from '@/pages/workspace';
import {
  type MockAgent,
  type MockChat,
  type MockProject,
  type MockScenario,
  type SidebarArchiveFilter,
  type SidebarGroupBy,
  type SidebarOrderBy,
} from './sidebar-mock-data';
import { sidebarMockActions, useSidebarMockState } from './sidebar-mock-store';

const defaultVisiblePerGroup = 5;

const moreNavItems = [
  { id: 'for-you', label: 'For you', icon: SparklesIcon },
  { id: 'inbox', label: 'Inbox', icon: InboxIcon },
  { id: 'tasks', label: 'Tasks', icon: TasksIcon },
  { id: 'agents', label: 'Agents', icon: AgentIcon },
  { id: 'workflows', label: 'Workflows', icon: WorkflowIcon },
  { id: 'apps', label: 'Apps', icon: AppsIcon },
  { id: 'tables', label: 'Tables', icon: DatabaseIcon },
  { id: 'files', label: 'Files', icon: FolderIcon },
  { id: 'integrations', label: 'Integrations', icon: PlugIcon },
] as const;

const scenarioLabels: Record<MockScenario, string> = {
  ready: 'Populated workspace',
  loading: 'Loading',
  empty: 'Empty',
  long: 'Long titles',
};

function matchesArchiveFilter(chat: MockChat, filter: SidebarArchiveFilter) {
  if (filter === 'hide-archived') return !chat.archived;
  if (filter === 'archived-only') return chat.archived;
  return true;
}

function sortChats(chats: MockChat[], orderBy: SidebarOrderBy) {
  return [...chats].sort((a, b) => {
    if (a.isNewDraft !== b.isNewDraft) return a.isNewDraft ? -1 : 1;
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
    if (orderBy === 'manual') return a.manualOrder - b.manualOrder;
    return a.updatedMinutesAgo - b.updatedMinutesAgo;
  });
}

function displayTitle(chat: MockChat, scenario: MockScenario) {
  if (scenario !== 'long' || chat.isNewDraft) return chat.title;
  return `${chat.title} — extended specification notes and cross-team review thread`;
}

function ChatRow({
  chat,
  agent,
  active,
  showAgentAvatar,
  indented,
  scenario,
}: {
  chat: MockChat;
  agent?: MockAgent | undefined;
  active: boolean;
  showAgentAvatar: boolean;
  indented: boolean;
  scenario: MockScenario;
}) {
  const { setOpenMobile } = useSidebar();
  const [menuOpen, setMenuOpen] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [draftTitle, setDraftTitle] = useState(chat.title);
  const title = displayTitle(chat, scenario);

  const commitRename = (event?: FormEvent) => {
    event?.preventDefault();
    sidebarMockActions.renameChat(chat.id, draftTitle);
    setRenaming(false);
  };

  if (renaming) {
    return (
      <li className="sidebar-redesign-rename-row" data-indented={indented ? 'true' : 'false'}>
        <form onSubmit={commitRename}>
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

  const isRunning = chat.status === 'running';

  return (
    <li
      className="sidebar-redesign-chat-item"
      data-active={active ? 'true' : 'false'}
      data-menu-open={menuOpen ? 'true' : 'false'}
      data-indented={indented ? 'true' : 'false'}
      data-running={isRunning ? 'true' : 'false'}
    >
      <div className="sidebar-redesign-chat-main">
        <SidebarMenuButton
          isActive={active}
          aria-current={active ? 'page' : undefined}
          title={agent ? `${title} · ${agent.name}` : title}
          onClick={() => {
            sidebarMockActions.selectChat(chat.id);
            setOpenMobile(false);
          }}
        >
          <span className="sidebar-redesign-chat-inner">
            <span className="sidebar-redesign-chat-lead" data-running={isRunning ? 'true' : 'false'} aria-hidden="true">
              {showAgentAvatar && agent ? (
                <AgentAvatar agentId={agent.id} name={agent.name} size="sm" />
              ) : isRunning ? (
                <span className="sidebar-redesign-running-spinner">
                  <Spinner size="sm" aria-hidden="true" />
                </span>
              ) : chat.status === 'answer' ? (
                <span className="sidebar-redesign-status-dot" />
              ) : null}
            </span>
            <span className="sidebar-redesign-chat-title">{title}</span>
            {(chat.pinned || isRunning || chat.status === 'answer' || !chat.isNewDraft) && (
              <span className="sidebar-redesign-chat-meta" aria-hidden="true">
                {chat.pinned && (
                  <span className="sidebar-redesign-pin-indicator">
                    <PinIcon size="sm" />
                  </span>
                )}
                {isRunning ? (
                  <span className="sidebar-redesign-running-label">
                    {showAgentAvatar && agent && <Spinner size="sm" aria-hidden="true" />}
                    <span>Running</span>
                  </span>
                ) : chat.status === 'answer' ? (
                  <span className="sidebar-redesign-status-label">Answer</span>
                ) : !chat.isNewDraft ? (
                  <span className="sidebar-redesign-time-label">{chat.updatedLabel}</span>
                ) : null}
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
                <DropdownMenuItem
                  onClick={() => {
                    sidebarMockActions.togglePin(chat.id);
                    toast.add({ title: chat.pinned ? 'Unpinned chat' : 'Pinned chat', type: 'success' });
                  }}
                >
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
                    toast.add({ title: `Copied ${chat.id}`, type: 'success' });
                  }}
                >
                  <CopyIcon size="sm" aria-hidden="true" />
                  Copy chat ID
                </DropdownMenuItem>
                <DropdownMenuItem
                  onClick={() => {
                    toast.add({ title: `Opened "${chat.title}" in a new tab`, type: 'info' });
                  }}
                >
                  <ExternalLinkIcon size="sm" aria-hidden="true" />
                  Open in new tab
                </DropdownMenuItem>
              </DropdownMenuGroup>
              <DropdownMenuSeparator />
              <DropdownMenuGroup>
                <DropdownMenuItem
                  onClick={() => {
                    sidebarMockActions.toggleArchive(chat.id);
                    toast.add({ title: chat.archived ? 'Restored chat' : 'Archived chat', type: 'success' });
                  }}
                >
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
            onClick={() => {
              sidebarMockActions.toggleArchive(chat.id);
              toast.add({ title: chat.archived ? 'Restored chat' : 'Archived chat', type: 'success' });
            }}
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
            onClick={() => {
              sidebarMockActions.togglePin(chat.id);
              toast.add({ title: chat.pinned ? 'Unpinned chat' : 'Pinned chat', type: 'success' });
            }}
          >
            {chat.pinned ? <PinOffIcon size="md" aria-hidden="true" /> : <PinIcon size="md" aria-hidden="true" />}
          </Button>
        </span>
      </div>
    </li>
  );
}

function CollapsibleChatGroup({
  id,
  label,
  icon,
  activeFolder,
  chats,
  agentsById,
  activeChatId,
  showAgentAvatar,
  scenario,
  onNewChat,
}: {
  id: string;
  label: string;
  icon: React.ReactNode;
  activeFolder: boolean;
  chats: MockChat[];
  agentsById: Map<string, MockAgent>;
  activeChatId: string;
  showAgentAvatar: boolean;
  scenario: MockScenario;
  onNewChat?: () => void;
}) {
  const [open, setOpen] = useState(true);
  const [expanded, setExpanded] = useState(false);
  const activeInHidden = chats.slice(defaultVisiblePerGroup).some(chat => chat.id === activeChatId);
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
            <ChatRow
              key={chat.id}
              chat={chat}
              agent={chat.agentId ? agentsById.get(chat.agentId) : undefined}
              active={chat.id === activeChatId}
              showAgentAvatar={showAgentAvatar}
              indented
              scenario={scenario}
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

function SectionHeaderToolbar({
  groupBy,
  orderBy,
  archiveFilter,
  searchOpen,
}: {
  groupBy: SidebarGroupBy;
  orderBy: SidebarOrderBy;
  archiveFilter: SidebarArchiveFilter;
  searchOpen: boolean;
}) {
  const title = groupBy === 'flat' ? 'Chats' : 'Projects';
  return (
    <div className="sidebar-redesign-section-header">
      <span className="sidebar-redesign-section-title">{title}</span>
      <div className="sidebar-redesign-header-actions">
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label="Search chats and projects"
          aria-pressed={searchOpen}
          title="Search chats"
          onClick={() => sidebarMockActions.setSearchOpen(!searchOpen)}
        >
          <SearchIcon size="md" aria-hidden="true" />
        </Button>
        <DropdownMenu>
          <DropdownMenuTrigger
            render={
              <Button variant="ghost" size="icon-sm" aria-label="View and filter options" title="View and filter" />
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
                  if (value === 'project' || value === 'project-and-agent' || value === 'flat')
                    sidebarMockActions.setGroupBy(value);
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
                  if (value === 'manual' || value === 'updated') sidebarMockActions.setOrderBy(value);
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
                    sidebarMockActions.setArchiveFilter(value);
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
          onClick={() => sidebarMockActions.setCreatingProject(true)}
        >
          <FolderAddIcon size="md" aria-hidden="true" />
        </Button>
      </div>
    </div>
  );
}

export function SidebarMockContent() {
  const mock = useSidebarMockState();
  const { isMobile, state: sidebarState } = useSidebar();
  const [moreOpen, setMoreOpen] = useState(false);
  const [newProjectName, setNewProjectName] = useState('');
  const [newProjectInstructions, setNewProjectInstructions] = useState('');
  const [flatExpanded, setFlatExpanded] = useState(false);
  const expandedSidebar = isMobile || sidebarState === 'expanded';

  const agentsById = new Map(mock.agents.map(agent => [agent.id, agent]));
  const query = mock.searchQuery.trim().toLowerCase();

  const filteredChats = sortChats(
    mock.chats.filter(chat => {
      if (!matchesArchiveFilter(chat, mock.archiveFilter)) return false;
      if (!query) return true;
      const agent = chat.agentId ? agentsById.get(chat.agentId) : undefined;
      const project = chat.projectId ? mock.projects.find(item => item.id === chat.projectId) : undefined;
      return (
        chat.title.toLowerCase().includes(query) ||
        (agent?.name.toLowerCase().includes(query) ?? false) ||
        (project?.name.toLowerCase().includes(query) ?? false)
      );
    }),
    mock.orderBy,
  );

  const handleCreateProject = (event: FormEvent) => {
    event.preventDefault();
    if (!newProjectName.trim()) {
      sidebarMockActions.setCreatingProject(false);
      return;
    }
    const created = newProjectName.trim();
    sidebarMockActions.createProject(created);
    setNewProjectName('');
    setNewProjectInstructions('');
    toast.add({ title: `Created project "${created}"`, type: 'success' });
  };

  const agentChats = filteredChats.filter(chat => chat.agentId !== null);
  const activeAgentId = mock.chats.find(chat => chat.id === mock.activeChatId)?.agentId ?? null;

  return (
    <nav aria-label="Workspace navigation" data-sidebar-redesign="true">
      <SidebarGroup>
        <SidebarMenu>
          <SidebarMenuItem>
            <SidebarMenuButton
              icon={<AppsIcon size="md" aria-hidden="true" />}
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
          {moreOpen &&
            expandedSidebar &&
            moreNavItems.map(item => {
              const Icon = item.icon;
              return (
                <SidebarMenuItem key={item.id}>
                  <SidebarMenuButton
                    icon={<Icon size="md" aria-hidden="true" />}
                    onClick={() => toast.add({ title: `Opened ${item.label}`, type: 'info' })}
                  >
                    {item.label}
                  </SidebarMenuButton>
                </SidebarMenuItem>
              );
            })}
        </SidebarMenu>
      </SidebarGroup>

      {expandedSidebar && (
        <SidebarGroup>
          <SectionHeaderToolbar
            groupBy={mock.groupBy}
            orderBy={mock.orderBy}
            archiveFilter={mock.archiveFilter}
            searchOpen={mock.searchOpen}
          />

          {mock.searchOpen && (
            <div className="sidebar-redesign-inline-box">
              <SidebarInput
                autoFocus
                placeholder="Filter chats, projects, agents..."
                aria-label="Filter chats, projects, and agents"
                value={mock.searchQuery}
                onChange={event => sidebarMockActions.setSearchQuery(event.target.value)}
                onKeyDown={event => {
                  if (event.key === 'Escape') sidebarMockActions.setSearchOpen(false);
                }}
              />
            </div>
          )}

          <Dialog
            open={mock.creatingProject}
            onOpenChange={open => {
              sidebarMockActions.setCreatingProject(open);
              if (!open) {
                setNewProjectName('');
                setNewProjectInstructions('');
              }
            }}
          >
            <DialogContent size="form">
              <DialogHeader>
                <DialogTitle>New project</DialogTitle>
                <DialogDescription>
                  You become its manager. You can add members and files after creating the project.
                </DialogDescription>
              </DialogHeader>
              <form className="space-y-4" onSubmit={handleCreateProject}>
                <div className="space-y-2">
                  <Label htmlFor="mock-project-name">Project name</Label>
                  <Input
                    id="mock-project-name"
                    autoFocus
                    value={newProjectName}
                    maxLength={160}
                    required
                    placeholder="For example, Spring launch"
                    onChange={event => setNewProjectName(event.target.value)}
                  />
                </div>
                <div className="space-y-2">
                  <Label htmlFor="mock-project-instructions">Instructions (optional)</Label>
                  <Textarea
                    id="mock-project-instructions"
                    value={newProjectInstructions}
                    rows={3}
                    placeholder="Shared guidance, goals, or tone every chat in this project should follow…"
                    onChange={event => setNewProjectInstructions(event.target.value)}
                  />
                </div>
                <div className="flex flex-wrap justify-end gap-2">
                  <Button type="button" variant="ghost" onClick={() => sidebarMockActions.setCreatingProject(false)}>
                    Cancel
                  </Button>
                  <Button type="submit" disabled={!newProjectName.trim()}>
                    Create project
                  </Button>
                </div>
              </form>
            </DialogContent>
          </Dialog>

          {mock.scenario === 'loading' ? (
            <div className="sidebar-redesign-skeletons" role="status" aria-label="Loading chats">
              <SidebarMenuSkeleton />
              <SidebarMenuSkeleton />
              <SidebarMenuSkeleton />
              <SidebarMenuSkeleton />
              <SidebarMenuSkeleton />
            </div>
          ) : mock.scenario === 'empty' || filteredChats.length === 0 ? (
            <p className="sidebar-redesign-empty">
              {query ? 'No chats match your filter.' : 'No conversations here yet.'}
            </p>
          ) : mock.groupBy === 'flat' ? (
            <ul className="sidebar-redesign-chat-list">
              {(flatExpanded ? filteredChats : filteredChats.slice(0, 10)).map(chat => (
                <ChatRow
                  key={chat.id}
                  chat={chat}
                  agent={chat.agentId ? agentsById.get(chat.agentId) : undefined}
                  active={chat.id === mock.activeChatId}
                  showAgentAvatar={chat.agentId !== null}
                  indented={false}
                  scenario={mock.scenario}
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
              {mock.projects.map((project: MockProject) => {
                const projectChats = filteredChats.filter(chat => chat.projectId === project.id);
                if (query && projectChats.length === 0 && !project.name.toLowerCase().includes(query)) return null;
                const isActiveFolder =
                  mock.activeProjectId === project.id || projectChats.some(chat => chat.id === mock.activeChatId);
                return (
                  <CollapsibleChatGroup
                    key={project.id}
                    id={project.id}
                    label={project.name}
                    icon={<FolderIcon size="lg" aria-hidden="true" />}
                    activeFolder={isActiveFolder}
                    chats={projectChats}
                    agentsById={agentsById}
                    activeChatId={mock.activeChatId}
                    showAgentAvatar={false}
                    scenario={mock.scenario}
                    onNewChat={() => sidebarMockActions.createChatInProject(project.id)}
                  />
                );
              })}

              {mock.groupBy === 'project' && agentChats.length > 0 && (
                <div className="sidebar-redesign-agent-divider">
                  <CollapsibleChatGroup
                    id="agent-chats"
                    label="Agent chats"
                    icon={<AgentIcon size="lg" aria-hidden="true" />}
                    activeFolder={activeAgentId !== null}
                    chats={agentChats}
                    agentsById={agentsById}
                    activeChatId={mock.activeChatId}
                    showAgentAvatar
                    scenario={mock.scenario}
                  />
                </div>
              )}

              {mock.groupBy === 'project-and-agent' && (
                <div className="sidebar-redesign-agent-divider">
                  <div className="sidebar-redesign-sub-header">Agent chats</div>
                  {mock.agents.map(agent => {
                    const directChats = filteredChats.filter(chat => chat.agentId === agent.id);
                    if (directChats.length === 0) return null;
                    const isActiveAgent = activeAgentId === agent.id;
                    return (
                      <CollapsibleChatGroup
                        key={agent.id}
                        id={agent.id}
                        label={agent.name}
                        icon={<AgentAvatar agentId={agent.id} name={agent.name} size="sm" />}
                        activeFolder={isActiveAgent}
                        chats={directChats}
                        agentsById={agentsById}
                        activeChatId={mock.activeChatId}
                        showAgentAvatar={false}
                        scenario={mock.scenario}
                        onNewChat={() => sidebarMockActions.createAgentChat(agent.id)}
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

export function SidebarMockNavItem({ page: _page }: { page: Page }) {
  return null;
}

export function SidebarMockPage() {
  const mock = useSidebarMockState();
  const [theme, setTheme] = useState<Theme>(readTheme);
  useEffect(() => {
    takeEarlyComposer();
  }, []);
  const activeChat = mock.chats.find(chat => chat.id === mock.activeChatId) ?? mock.chats[0];
  const activeProject = activeChat?.projectId
    ? mock.projects.find(project => project.id === activeChat.projectId)
    : undefined;
  const activeAgent = activeChat?.agentId ? mock.agents.find(agent => agent.id === activeChat.agentId) : undefined;

  const selectTheme = (next: Theme) => {
    saveTheme(next);
    setTheme(next);
  };

  return (
    <div className="min-h-0 flex-1 overflow-auto">
      <PageContent>
        <PageHeader
          title={activeChat ? activeChat.title : 'Sidebar redesign mock'}
          description="Interactive local sidebar mock. Nothing is persisted to a backend."
        />
        <section className="max-w-2xl space-y-6 py-6" aria-label="Sidebar redesign mock">
          <div className="flex flex-wrap items-center gap-2">
            {activeProject && <Badge variant="secondary">Project: {activeProject.name}</Badge>}
            {activeAgent && <Badge variant="secondary">Direct agent chat: {activeAgent.name}</Badge>}
            {activeChat?.pinned && <Badge variant="outline">Pinned</Badge>}
            {activeChat?.status === 'running' && (
              <Badge variant="outline">
                <Spinner size="sm" aria-hidden="true" />
                In progress
              </Badge>
            )}
            {activeChat?.status === 'answer' && <Badge variant="outline">Waiting for answer</Badge>}
            {activeChat?.archived && <Badge variant="outline">Archived</Badge>}
          </div>

          <div className="flex flex-wrap items-center gap-4">
            <div className="flex items-center gap-2">
              <Label htmlFor="sidebar-theme-light">Theme</Label>
              <Button
                id="sidebar-theme-light"
                variant={theme === 'light' ? 'default' : 'outline'}
                size="sm"
                onClick={() => selectTheme('light')}
              >
                <SunIcon size="sm" aria-hidden="true" />
                Light
              </Button>
              <Button variant={theme === 'dark' ? 'default' : 'outline'} size="sm" onClick={() => selectTheme('dark')}>
                <MoonIcon size="sm" aria-hidden="true" />
                Dark
              </Button>
            </div>

            <div className="flex items-center gap-2">
              <Label htmlFor="sidebar-scenario">State</Label>
              <Select
                value={mock.scenario}
                onValueChange={value => {
                  if (value === 'ready' || value === 'loading' || value === 'empty' || value === 'long')
                    sidebarMockActions.setScenario(value);
                }}
              >
                <SelectTrigger id="sidebar-scenario">
                  <SelectValue>{scenarioLabels[mock.scenario]}</SelectValue>
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="ready">Populated workspace</SelectItem>
                  <SelectItem value="loading">Loading</SelectItem>
                  <SelectItem value="empty">Empty</SelectItem>
                  <SelectItem value="long">Long titles</SelectItem>
                </SelectContent>
              </Select>
            </div>

            <Button variant="ghost" size="sm" onClick={() => sidebarMockActions.reset()}>
              <RefreshIcon size="sm" aria-hidden="true" />
              Reset mock
            </Button>
          </div>

          <div className="space-y-2 rounded-lg border p-4 text-sm text-muted-foreground">
            <p className="font-medium text-foreground">Try in the sidebar on the left:</p>
            <ul className="list-disc space-y-1 pl-5">
              <li>
                Click the <strong>New project</strong> icon (folder+) in the Projects header to open the New project
                modal.
              </li>
              <li>
                Click the <strong>Sliders</strong> icon to switch between <em>Project</em>, <em>Project &amp; Agent</em>
                , and <em>In one list</em>, change sort order, or toggle archived chats.
              </li>
              <li>
                Hover any chat row to reveal <strong>More (…)</strong>, <strong>Archive</strong>, and{' '}
                <strong>Pin</strong> — no Fork action, full Pin &amp; Rename support.
              </li>
              <li>
                Check <strong>Agent chats</strong> for direct 1-on-1 conversations with Research assistant, PR reviewer,
                and Customer success.
              </li>
            </ul>
          </div>
        </section>
      </PageContent>
    </div>
  );
}
