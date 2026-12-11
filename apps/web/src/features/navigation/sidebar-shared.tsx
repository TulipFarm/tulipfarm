import { useState, type ReactElement, type ReactNode } from 'react';
import {
  AgentIcon,
  ArchiveIcon,
  ArchiveUpIcon,
  ChatIcon,
  ClockIcon,
  ComposeIcon,
  CopyIcon,
  EditIcon,
  ExternalLinkIcon,
  EyeOffIcon,
  FolderAddIcon,
  FolderIcon,
  ListIcon,
  MoreIcon,
  PinIcon,
  PinOffIcon,
  PlayIcon,
  SearchIcon,
  SlidersIcon,
  SortIcon,
  WorkflowIcon,
} from '@tulipfarm/icons';
import { AgentAvatar } from '@tulipfarm/sprout/agent-avatar';
import { Button } from '@tulipfarm/sprout/button';
import {
  DropdownMenu,
  DropdownMenuCheckboxItem,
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
import { HoverCard, HoverCardContent, HoverCardTrigger } from '@tulipfarm/sprout/hover-card';
import { SidebarInput, SidebarMenuButton, useSidebar } from '@tulipfarm/sprout/sidebar';
import { toast } from '@tulipfarm/sprout/toast';

export type SidebarGroupBy = 'project' | 'flat';
export type SidebarOrderBy = 'manual' | 'updated';
export type SidebarArchiveFilter = 'hide-archived' | 'all' | 'archived-only';

export interface SidebarItemFilters {
  chats: boolean;
  agentChats: boolean;
  agentRuns: boolean;
  workflowRuns: boolean;
}

export const DEFAULT_VISIBLE_PER_GROUP = 5;

export function SidebarAgentAvatarHoverCard({
  agentId,
  name,
  role,
  description,
  isRun = false,
  open,
  onOpenChange,
}: {
  agentId: string;
  name: string;
  role?: string | undefined;
  description: string;
  isRun?: boolean | undefined;
  open?: boolean | undefined;
  onOpenChange?: ((open: boolean) => void) | undefined;
}) {
  const body = (
    <>
      <HoverCardTrigger
        delay={180}
        closeDelay={120}
        render={<span className="sidebar-redesign-agent-trigger" />}
        onClick={event => event.stopPropagation()}
      >
        <AgentAvatar agentId={agentId} name={name} size="sm" />
        {isRun && (
          <span className="sidebar-redesign-run-pip" aria-hidden="true">
            <PlayIcon size="sm" />
          </span>
        )}
      </HoverCardTrigger>
      <HoverCardContent side="right" align="start" sideOffset={10}>
        <div className="sidebar-redesign-agent-card">
          <div className="sidebar-redesign-agent-card-header">
            <AgentAvatar agentId={agentId} name={name} size="md" />
            <div className="sidebar-redesign-agent-card-identity">
              <span className="sidebar-redesign-agent-card-name">{name}</span>
              {role && <span className="sidebar-redesign-agent-card-role">{role}</span>}
            </div>
          </div>
          <p className="sidebar-redesign-agent-card-description">{description}</p>
        </div>
      </HoverCardContent>
    </>
  );

  if (onOpenChange) {
    return (
      <HoverCard open={Boolean(open)} onOpenChange={onOpenChange}>
        {body}
      </HoverCard>
    );
  }
  return <HoverCard>{body}</HoverCard>;
}

export function SidebarChatRow({
  chatId,
  chatTitle,
  displayTitle,
  href,
  pinned,
  archived,
  active,
  indented,
  running = false,
  buttonTitle,
  lead,
  leadAriaHidden,
  meta,
  renderLink,
  onSelect,
  onPin,
  onArchive,
  onRename,
  copyToastTitle = 'Copied chat ID',
}: {
  chatId: string;
  chatTitle: string;
  displayTitle?: string | undefined;
  href: string;
  pinned: boolean;
  archived: boolean;
  active: boolean;
  indented: boolean;
  running?: boolean | undefined;
  buttonTitle: string;
  lead: ReactNode;
  leadAriaHidden: boolean | undefined;
  meta: ReactNode;
  renderLink?: ReactElement | undefined;
  onSelect?: (() => void) | undefined;
  onPin: () => void;
  onArchive: () => void;
  onRename: (nextTitle: string) => void;
  copyToastTitle?: string | undefined;
}) {
  const { setOpenMobile } = useSidebar();
  const [menuOpen, setMenuOpen] = useState(false);
  const [renaming, setRenaming] = useState(false);
  const [draftTitle, setDraftTitle] = useState(chatTitle);

  const commitRename = () => {
    setRenaming(false);
    const trimmed = draftTitle.trim();
    if (trimmed && trimmed !== chatTitle) onRename(trimmed);
    else setDraftTitle(chatTitle);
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
                setDraftTitle(chatTitle);
                setRenaming(false);
              }
            }}
          />
        </form>
      </li>
    );
  }

  const handleSelect = () => {
    onSelect?.();
    setOpenMobile(false);
  };

  const inner = (
    <span className="sidebar-redesign-chat-inner">
      <span
        className="sidebar-redesign-chat-lead"
        data-running={running ? 'true' : 'false'}
        aria-hidden={leadAriaHidden}
      >
        {lead}
      </span>
      <span className="sidebar-redesign-chat-title">{displayTitle ?? chatTitle}</span>
      {meta && (
        <span className="sidebar-redesign-chat-meta" aria-hidden="true">
          {meta}
        </span>
      )}
    </span>
  );

  return (
    <li
      className="sidebar-redesign-chat-item"
      data-active={active ? 'true' : 'false'}
      data-menu-open={menuOpen ? 'true' : 'false'}
      data-indented={indented ? 'true' : 'false'}
      data-running={running ? 'true' : 'false'}
    >
      <div className="sidebar-redesign-chat-main">
        {renderLink ? (
          <SidebarMenuButton
            nativeButton={false}
            render={renderLink}
            isActive={active}
            aria-current={active ? 'page' : undefined}
            title={buttonTitle}
            onClick={handleSelect}
          >
            {inner}
          </SidebarMenuButton>
        ) : (
          <SidebarMenuButton
            isActive={active}
            aria-current={active ? 'page' : undefined}
            title={buttonTitle}
            onClick={handleSelect}
          >
            {inner}
          </SidebarMenuButton>
        )}
      </div>
      <div className="sidebar-redesign-chat-actions">
        <span className="sidebar-redesign-chat-more">
          <DropdownMenu open={menuOpen} onOpenChange={setMenuOpen}>
            <DropdownMenuTrigger
              render={<Button variant="ghost" size="icon-sm" aria-label={`More actions for ${chatTitle}`} />}
            >
              <MoreIcon size="md" aria-hidden="true" />
            </DropdownMenuTrigger>
            <DropdownMenuContent size="menu" side="bottom" align="start">
              <DropdownMenuGroup>
                <DropdownMenuItem onClick={onPin}>
                  {pinned ? <PinOffIcon size="sm" aria-hidden="true" /> : <PinIcon size="sm" aria-hidden="true" />}
                  {pinned ? 'Unpin chat' : 'Pin chat'}
                </DropdownMenuItem>
                <DropdownMenuItem
                  onClick={() => {
                    setDraftTitle(chatTitle);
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
                    void navigator.clipboard?.writeText(chatId).catch(() => {});
                    toast.add({ title: copyToastTitle, type: 'success' });
                  }}
                >
                  <CopyIcon size="sm" aria-hidden="true" />
                  Copy chat ID
                </DropdownMenuItem>
                <DropdownMenuItem render={<a href={href} target="_blank" rel="noopener noreferrer" />}>
                  <ExternalLinkIcon size="sm" aria-hidden="true" />
                  Open in new tab
                </DropdownMenuItem>
              </DropdownMenuGroup>
              <DropdownMenuSeparator />
              <DropdownMenuGroup>
                <DropdownMenuItem onClick={onArchive}>
                  {archived ? (
                    <ArchiveUpIcon size="sm" aria-hidden="true" />
                  ) : (
                    <ArchiveIcon size="sm" aria-hidden="true" />
                  )}
                  {archived ? 'Unarchive chat' : 'Archive chat'}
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
            aria-label={pinned ? `Unpin ${chatTitle}` : `Pin ${chatTitle}`}
            title={pinned ? 'Unpin chat' : 'Pin chat'}
            onClick={onPin}
          >
            {pinned ? <PinOffIcon size="md" aria-hidden="true" /> : <PinIcon size="md" aria-hidden="true" />}
          </Button>
        </span>
      </div>
    </li>
  );
}

export function SidebarCollapsibleGroup<T>({
  id,
  label,
  icon,
  activeFolder,
  items,
  isItemActive,
  renderItem,
  onNewChat,
}: {
  id: string;
  label: string;
  icon: ReactNode;
  activeFolder: boolean;
  items: T[];
  isItemActive: (item: T) => boolean;
  renderItem: (item: T) => ReactNode;
  onNewChat?: (() => void) | undefined;
}) {
  const [open, setOpen] = useState(true);
  const [expanded, setExpanded] = useState(false);
  const activeInHidden = items.slice(DEFAULT_VISIBLE_PER_GROUP).some(isItemActive);
  const showAll = expanded || activeInHidden;
  const visibleItems = showAll ? items : items.slice(0, DEFAULT_VISIBLE_PER_GROUP);
  const hiddenCount = items.length - visibleItems.length;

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
          {visibleItems.map(renderItem)}
          {items.length > DEFAULT_VISIBLE_PER_GROUP && (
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

export function SidebarSectionHeader({
  groupBy,
  orderBy,
  archiveFilter,
  itemFilters,
  searchOpen,
  searchAriaLabel,
  searchTitle,
  manualOrderLabel,
  onToggleSearch,
  onGroupByChange,
  onOrderByChange,
  onItemFilterChange,
  onArchiveFilterChange,
  onCreateProject,
}: {
  groupBy: SidebarGroupBy;
  orderBy: SidebarOrderBy;
  archiveFilter: SidebarArchiveFilter;
  itemFilters: SidebarItemFilters;
  searchOpen: boolean;
  searchAriaLabel: string;
  searchTitle: string;
  manualOrderLabel: string;
  onToggleSearch: () => void;
  onGroupByChange: (value: SidebarGroupBy) => void;
  onOrderByChange: (value: SidebarOrderBy) => void;
  onItemFilterChange: (key: keyof SidebarItemFilters, checked: boolean) => void;
  onArchiveFilterChange: (value: SidebarArchiveFilter) => void;
  onCreateProject: () => void;
}) {
  return (
    <div className="sidebar-redesign-section-header">
      <span className="sidebar-redesign-section-title">{groupBy === 'flat' ? 'Chats' : 'Projects'}</span>
      <div className="sidebar-redesign-header-actions">
        <Button
          variant="ghost"
          size="icon-sm"
          aria-label={searchAriaLabel}
          aria-pressed={searchOpen}
          title={searchTitle}
          onClick={onToggleSearch}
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
                  if (value === 'project' || value === 'flat') onGroupByChange(value);
                }}
              >
                <DropdownMenuRadioItem value="project">
                  <FolderIcon size="sm" aria-hidden="true" />
                  By project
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
                  if (value === 'manual' || value === 'updated') onOrderByChange(value);
                }}
              >
                <DropdownMenuRadioItem value="manual">
                  <SortIcon size="sm" aria-hidden="true" />
                  {manualOrderLabel}
                </DropdownMenuRadioItem>
                <DropdownMenuRadioItem value="updated">
                  <ClockIcon size="sm" aria-hidden="true" />
                  Last updated
                </DropdownMenuRadioItem>
              </DropdownMenuRadioGroup>
            </DropdownMenuGroup>
            <DropdownMenuSeparator />
            <DropdownMenuGroup>
              <DropdownMenuLabel>Show</DropdownMenuLabel>
              <DropdownMenuCheckboxItem
                checked={itemFilters.chats}
                onCheckedChange={checked => onItemFilterChange('chats', Boolean(checked))}
              >
                <ChatIcon size="sm" />
                Chats
              </DropdownMenuCheckboxItem>
              <DropdownMenuCheckboxItem
                checked={itemFilters.agentChats}
                onCheckedChange={checked => onItemFilterChange('agentChats', Boolean(checked))}
              >
                <AgentIcon size="sm" />
                Agent chats
              </DropdownMenuCheckboxItem>
              <DropdownMenuCheckboxItem
                checked={itemFilters.agentRuns}
                onCheckedChange={checked => onItemFilterChange('agentRuns', Boolean(checked))}
              >
                <PlayIcon size="sm" />
                Agent runs
              </DropdownMenuCheckboxItem>
              <DropdownMenuCheckboxItem
                checked={itemFilters.workflowRuns}
                onCheckedChange={checked => onItemFilterChange('workflowRuns', Boolean(checked))}
              >
                <WorkflowIcon size="sm" />
                Workflow runs
              </DropdownMenuCheckboxItem>
            </DropdownMenuGroup>
            <DropdownMenuSeparator />
            <DropdownMenuGroup>
              <DropdownMenuLabel>Filter chats</DropdownMenuLabel>
              <DropdownMenuRadioGroup
                value={archiveFilter}
                onValueChange={value => {
                  if (value === 'hide-archived' || value === 'all' || value === 'archived-only')
                    onArchiveFilterChange(value);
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
        <Button variant="ghost" size="icon-sm" aria-label="New project" title="New project" onClick={onCreateProject}>
          <FolderAddIcon size="md" aria-hidden="true" />
        </Button>
      </div>
    </div>
  );
}

export function SidebarSearchBox({
  value,
  onChange,
  onEscape,
}: {
  value: string;
  onChange: (value: string) => void;
  onEscape: () => void;
}) {
  return (
    <div className="sidebar-redesign-inline-box">
      <SidebarInput
        autoFocus
        placeholder="Filter chats, projects, agents..."
        aria-label="Filter chats, projects, and agents"
        value={value}
        onChange={event => onChange(event.target.value)}
        onKeyDown={event => {
          if (event.key === 'Escape') onEscape();
        }}
      />
    </div>
  );
}
