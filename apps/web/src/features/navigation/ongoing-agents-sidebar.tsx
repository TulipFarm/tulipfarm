import { useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import { Link, useLocation } from '@tanstack/react-router';
import { AddIcon, ChevronDownIcon, ChevronRightIcon, PinIcon, SearchIcon } from '@tulipfarm/icons';
import { Button } from '@tulipfarm/sprout/button';
import { MonsterAvatar } from '@tulipfarm/sprout/monster-avatar';
import { SidebarGroup, SidebarInput, SidebarMenuButton, useSidebar } from '@tulipfarm/sprout/sidebar';
import { cn } from 'cn';
import { Bud } from '@/features/chat/bud';
import { useAssistantName } from '@/features/chat/bud-context';
import { agentReads, useAgentApi } from '@/features/agents/queries';
import type { Chat, ConversationApi } from '@/features/chat/conversation-api';
import { useConversationList } from '@/features/chat/queries';
import { AgentHoverCard, AgentHoverTrigger } from '@/features/navigation/agent-hover-card';
import { BudSidebarItem } from '@/features/navigation/bud-sidebar-item';
import { ChatStatusHoverCard, deriveChatStatus } from '@/features/navigation/chat-status-hover-card';
import { SidebarAgentDelete, SidebarAgentMenu, type SidebarAgent } from '@/features/navigation/sidebar-agent-menu';
import { workflowQueries } from '@/features/workflows/queries';
import { liveTriggers } from '@/features/workflows/triggers';
import { useFeatureRead } from '@/lib/query';
import { workspaceUpdating } from '@/lib/query/policy';

const readStoragePrefix = 'tf:ongoing-chat-read:';

function readTimestamps(workspaceId: string): Record<string, number> {
  try {
    const raw = window.localStorage.getItem(`${readStoragePrefix}${workspaceId}`);
    if (!raw) return {};
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object') return {};
    const result: Record<string, number> = {};
    for (const [key, value] of Object.entries(parsed)) {
      if (typeof value === 'number' && Number.isFinite(value)) result[key] = value;
    }
    return result;
  } catch {
    return {};
  }
}

function writeTimestamp(workspaceId: string, key: string, at: number) {
  try {
    const current = readTimestamps(workspaceId);
    current[key] = at;
    window.localStorage.setItem(`${readStoragePrefix}${workspaceId}`, JSON.stringify(current));
  } catch {
    return;
  }
}

type AgentSidebarTab = 'all' | 'recent';

type RecentChatOwner = { kind: 'bud'; name: string } | { kind: 'agent'; agentId: string; name: string };

function segmentsAfter(pathname: string, prefix: string): string[] | null {
  return pathname.startsWith(prefix) ? pathname.slice(prefix.length).split('/') : null;
}

function AgentRow({
  agentId,
  active,
  conversations,
  listedChat,
  searchOlder,
  children,
}: {
  agentId: string;
  active: boolean;
  conversations: ConversationApi;
  listedChat: Chat | undefined;
  searchOlder: boolean;
  children: (lastChat: Chat | undefined, state: 'loading' | 'ready' | 'error') => ReactNode;
}) {
  const ref = useRef<HTMLLIElement>(null);
  const [seen, setSeen] = useState(false);
  const lookup = !listedChat && searchOlder;

  useEffect(() => {
    if (!lookup || seen || !ref.current) return;
    const observer = new IntersectionObserver(entries => {
      if (entries.some(entry => entry.isIntersecting)) setSeen(true);
    });
    observer.observe(ref.current);
    return () => observer.disconnect();
  }, [lookup, seen]);

  const older = useConversationList(conversations, false, '', 1, null, agentId, 'scoped', lookup && seen);
  const state =
    !lookup || older.state.kind === 'ready' ? 'ready' : older.state.kind === 'loading' ? 'loading' : 'error';
  const lastChat = listedChat ?? (lookup && older.state.kind === 'ready' ? older.state.data.chats[0] : undefined);

  return (
    <li ref={ref} className="ongoing-agent-row" data-active={active ? 'true' : 'false'}>
      {children(lastChat, state)}
    </li>
  );
}

function ChatsLoadError({ onRetry }: { onRetry: (() => void) | undefined }) {
  return (
    <div className="ongoing-agents-empty" role="alert">
      <p>Could not load recent chats.</p>
      {onRetry && (
        <Button variant="ghost" size="sm" aria-label="Retry loading recent chats" onClick={onRetry}>
          Retry
        </Button>
      )}
    </div>
  );
}

export function OngoingAgentsSidebar({
  workspaceId,
  workspaceSlug,
  enabled,
  conversations,
  chats,
  hasOlderChats = false,
  chatsLoading = false,
  chatsError = false,
  onRetryChats,
}: {
  workspaceId: string;
  workspaceSlug: string;
  enabled: boolean;
  conversations: ConversationApi;
  chats: readonly Chat[];
  hasOlderChats?: boolean;
  chatsLoading?: boolean;
  chatsError?: boolean;
  onRetryChats?: () => void;
}) {
  const assistantName = useAssistantName();
  const { setOpenMobile } = useSidebar();
  const pathname = useLocation({ select: location => location.pathname });
  const [tab, setTab] = useState<AgentSidebarTab>('all');
  const [searchOpen, setSearchOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [preferenceError, setPreferenceError] = useState<string | null>(null);
  const [hiddenOpen, setHiddenOpen] = useState(false);
  const [deleting, setDeleting] = useState<SidebarAgent | null>(null);
  const [readAt, setReadAt] = useState<Record<string, number>>(() => readTimestamps(workspaceId));

  const agents = useAgentApi(workspaceId);
  const agentsRead = useFeatureRead({
    ...agentReads.sidebar(agents),
    enabled,
  });
  const listedAgents = agentsRead.state.kind === 'ready' ? agentsRead.state.data.agents : null;
  const pinned = useMemo(
    () => listedAgents?.filter(agent => agent.pinned).map(agent => agent.id) ?? [],
    [listedAgents],
  );
  const hidden = useMemo(
    () => listedAgents?.filter(agent => agent.hidden).map(agent => agent.id) ?? [],
    [listedAgents],
  );
  const setPreference = (agent: SidebarAgent, input: { pinned?: boolean; hidden?: boolean }) => {
    setPreferenceError(null);
    agents
      .setSidebarPreference(agent.id, input)
      .catch(error =>
        setPreferenceError(
          workspaceUpdating(error)
            ? 'Your workspace is being updated. Try again in a few minutes.'
            : `Could not update ${agent.name}. Try again.`,
        ),
      );
  };
  const workflowsRead = useFeatureRead({
    ...workflowQueries.list(workspaceId),
    enabled,
  });

  useEffect(() => {
    setReadAt(readTimestamps(workspaceId));
  }, [workspaceId]);

  const activeRoute = useMemo(() => {
    const agentSegments = segmentsAfter(pathname, `/${workspaceSlug}/agents/`);
    if (agentSegments) {
      const agentId = agentSegments[0] && agentSegments[0] !== 'new' ? agentSegments[0] : null;
      const chatId = agentSegments[1] === 'chats' && agentSegments[2] ? agentSegments[2] : null;
      return { agentId, chatId };
    }
    const chatSegments = segmentsAfter(pathname, `/${workspaceSlug}/chat/`);
    if (chatSegments) {
      return { agentId: null, chatId: chatSegments[0] || null };
    }
    return { agentId: null, chatId: null };
  }, [pathname, workspaceSlug]);

  useEffect(() => {
    if (!activeRoute.chatId) return;
    const now = Date.now();
    writeTimestamp(workspaceId, activeRoute.chatId, now);
    setReadAt(current => ({ ...current, [activeRoute.chatId!]: now }));
  }, [activeRoute.chatId, workspaceId]);

  const agentsById = useMemo(() => {
    const map = new Map<string, string>();
    if (agentsRead.state.kind !== 'ready') return map;
    for (const agent of agentsRead.state.data.agents) map.set(agent.id, agent.name);
    return map;
  }, [agentsRead.state]);

  const triggersByAgent = useMemo(() => {
    const map = new Map<string, ReturnType<typeof liveTriggers>>();
    if (workflowsRead.state.kind !== 'ready') return map;
    for (const workflow of workflowsRead.state.data) {
      if (!workflow.agentId || workflow.archivedAt) continue;
      const list = map.get(workflow.agentId) ?? [];
      list.push(...liveTriggers(workflow));
      map.set(workflow.agentId, list);
    }
    return map;
  }, [workflowsRead.state]);

  const chatCountByAgent = useMemo(() => {
    const map = new Map<string, number>();
    for (const chat of chats) {
      if (!chat.agentId || chat.archived) continue;
      map.set(chat.agentId, (map.get(chat.agentId) ?? 0) + 1);
    }
    return map;
  }, [chats]);

  const lastChatByAgent = useMemo(() => {
    const map = new Map<string, Chat>();
    for (const chat of chats) {
      if (!chat.agentId || chat.archived) continue;
      const current = map.get(chat.agentId);
      if (!current || Date.parse(chat.activityAt) > Date.parse(current.activityAt)) map.set(chat.agentId, chat);
    }
    return map;
  }, [chats]);

  const workingOwners = useMemo(
    () => new Set(chats.filter(chat => chat.working && !chat.archived).map(chat => chat.agentId ?? null)),
    [chats],
  );

  const isUnread = (chat: Chat) =>
    Date.parse(chat.activityAt) > (readAt[chat.id] ?? 0) && activeRoute.chatId !== chat.id;

  const openChat = (chatId: string) => {
    const now = Date.now();
    writeTimestamp(workspaceId, chatId, now);
    setReadAt(current => ({ ...current, [chatId]: now }));
    setOpenMobile(false);
  };

  const recentChats = useMemo(() => {
    const normalized = query.trim().toLowerCase();
    const rows = chats
      .filter(chat => !chat.archived && !(chat.agentId && hidden.includes(chat.agentId)))
      .map(chat => {
        const owner: RecentChatOwner = chat.agentId
          ? { kind: 'agent', agentId: chat.agentId, name: agentsById.get(chat.agentId) ?? 'Agent' }
          : { kind: 'bud', name: assistantName };
        const activityMs = Date.parse(chat.activityAt);
        return {
          chat,
          owner,
          activityMs: Number.isFinite(activityMs) ? activityMs : 0,
        };
      });
    const filtered = normalized
      ? rows.filter(
          item =>
            item.chat.title.toLowerCase().includes(normalized) || item.owner.name.toLowerCase().includes(normalized),
        )
      : rows;
    return filtered.sort((a, b) => b.activityMs - a.activityMs);
  }, [chats, agentsById, assistantName, query, hidden]);

  const matchingAgents = useMemo(() => {
    if (agentsRead.state.kind !== 'ready') return [];
    const normalized = query.trim().toLowerCase();
    const list = normalized
      ? agentsRead.state.data.agents.filter(agent => agent.name.toLowerCase().includes(normalized))
      : [...agentsRead.state.data.agents];
    const lastActivity = (id: string) => Date.parse(lastChatByAgent.get(id)?.activityAt ?? '') || 0;
    const pinRank = (id: string) => (pinned.includes(id) ? 1 : 0);
    return list.sort(
      (a, b) =>
        pinRank(b.id) - pinRank(a.id) || lastActivity(b.id) - lastActivity(a.id) || a.name.localeCompare(b.name),
    );
  }, [agentsRead.state, query, lastChatByAgent, pinned]);
  const allAgents = matchingAgents.filter(agent => !hidden.includes(agent.id));
  const hiddenAgents = matchingAgents.filter(agent => hidden.includes(agent.id));

  if (!enabled) return null;

  const showHidden = hiddenOpen || query.trim() !== '';
  const agentRow = (agent: SidebarAgent) => {
    const isPinned = pinned.includes(agent.id);
    const isHidden = hidden.includes(agent.id);
    const active = activeRoute.agentId === agent.id;
    const triggers = triggersByAgent.get(agent.id) ?? [];
    return (
      <AgentRow
        key={agent.id}
        agentId={agent.id}
        active={active}
        conversations={conversations}
        listedChat={lastChatByAgent.get(agent.id)}
        searchOlder={hasOlderChats}
      >
        {(lastChat, state) => {
          const status = lastChat && deriveChatStatus(lastChat, isUnread(lastChat), triggers);
          const working = workingOwners.has(agent.id) || !!lastChat?.working;
          const subtitle =
            lastChat?.title ??
            (state === 'loading'
              ? 'Loading last chat…'
              : chatsError || state === 'error'
                ? 'Could not load last chat'
                : 'No chats yet');
          return (
            <>
              <AgentHoverCard
                workspaceId={workspaceId}
                workspaceSlug={workspaceSlug}
                agentId={agent.id}
                agentName={agent.name}
                chatCount={chatCountByAgent.get(agent.id) ?? (lastChat ? 1 : 0)}
                triggers={triggers}
                onNavigate={() => setOpenMobile(false)}
              >
                <SidebarMenuButton
                  nativeButton={false}
                  isActive={active}
                  render={
                    lastChat ? (
                      <Link
                        to="/$workspaceSlug/agents/$agentId/chats/$chatId"
                        params={{ workspaceSlug, agentId: agent.id, chatId: lastChat.id }}
                      />
                    ) : (
                      <Link to="/$workspaceSlug/agents/$agentId" params={{ workspaceSlug, agentId: agent.id }} />
                    )
                  }
                  onClick={() => (lastChat ? openChat(lastChat.id) : setOpenMobile(false))}
                >
                  <span className="ongoing-agent-inner">
                    <AgentHoverTrigger
                      render={
                        <span
                          className={cn('ongoing-agent-avatar', working && 'agent-working-ring')}
                          aria-hidden="true"
                        >
                          <MonsterAvatar agentId={agent.id} size={32} />
                        </span>
                      }
                    />
                    <span className="ongoing-agent-copy">
                      <AgentHoverTrigger
                        render={
                          <span className="ongoing-agent-chat-primary">
                            {agent.name}
                            {isPinned && !isHidden && (
                              <span className="ongoing-agent-pin">
                                <PinIcon size="xs" role="img" aria-label="Pinned" />
                              </span>
                            )}
                          </span>
                        }
                      />
                      <span className="ongoing-agent-subname">{subtitle}</span>
                    </span>
                    {working && status?.kind !== 'working' && <span className="sr-only">Working</span>}
                    {lastChat && status && status.kind !== 'done' && (
                      <ChatStatusHoverCard status={status} chatTitle={lastChat.title} agentName={agent.name} />
                    )}
                  </span>
                </SidebarMenuButton>
              </AgentHoverCard>
              <SidebarAgentMenu
                workspaceId={workspaceId}
                workspaceSlug={workspaceSlug}
                agent={agent}
                pinned={isPinned}
                hidden={isHidden}
                onPin={on => setPreference(agent, { pinned: on })}
                onHide={on => setPreference(agent, { hidden: on })}
                onDelete={() => setDeleting({ id: agent.id, name: agent.name })}
                onNavigate={() => setOpenMobile(false)}
              />
            </>
          );
        }}
      </AgentRow>
    );
  };

  return (
    <SidebarGroup>
      <div className="ongoing-agents-header">
        <span className="ongoing-agents-title">Agents</span>
        <div className="ongoing-agents-actions">
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label="Filter agents and chats"
            title="Filter agents and chats"
            onClick={() => {
              setSearchOpen(current => {
                if (current) setQuery('');
                return !current;
              });
            }}
          >
            <SearchIcon size="sm" aria-hidden="true" />
          </Button>
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label="New agent"
            title="New agent"
            nativeButton={false}
            render={<Link to="/$workspaceSlug/agents/new" params={{ workspaceSlug }} />}
            onClick={() => setOpenMobile(false)}
          >
            <AddIcon size="sm" aria-hidden="true" />
          </Button>
        </div>
      </div>

      <BudSidebarItem
        workspaceSlug={workspaceSlug}
        working={workingOwners.has(null)}
        onNavigate={() => setOpenMobile(false)}
      />

      {agentsRead.state.kind === 'ready' && (
        <div className="ongoing-agents-tabs" role="tablist" aria-label="Agent list view">
          <div className="ongoing-agents-tab-slot" data-active={tab === 'all' ? 'true' : 'false'}>
            <Button
              variant={tab === 'all' ? 'secondary' : 'ghost'}
              size="sm"
              role="tab"
              aria-selected={tab === 'all'}
              onClick={() => setTab('all')}
            >
              <span>All agents</span>
              <span className="ongoing-agents-tab-count">{allAgents.length}</span>
            </Button>
          </div>
          <div className="ongoing-agents-tab-slot" data-active={tab === 'recent' ? 'true' : 'false'}>
            <Button
              variant={tab === 'recent' ? 'secondary' : 'ghost'}
              size="sm"
              role="tab"
              aria-selected={tab === 'recent'}
              onClick={() => setTab('recent')}
            >
              <span>Recent chats</span>
              {!chatsLoading && <span className="ongoing-agents-tab-count">{recentChats.length}</span>}
            </Button>
          </div>
        </div>
      )}

      {searchOpen && (
        <div className="ongoing-agents-search">
          <SidebarInput
            autoFocus
            value={query}
            placeholder={tab === 'recent' ? 'Search recent chats' : 'Search agents'}
            aria-label={tab === 'recent' ? 'Search recent chats' : 'Search agents'}
            onChange={event => setQuery(event.target.value)}
            onKeyDown={event => {
              if (event.key === 'Escape') {
                setQuery('');
                setSearchOpen(false);
              }
            }}
          />
        </div>
      )}

      {preferenceError && (
        <div className="ongoing-agents-empty" role="alert">
          <p>{preferenceError}</p>
        </div>
      )}

      {tab === 'all' && chatsError && agentsRead.state.kind === 'ready' && <ChatsLoadError onRetry={onRetryChats} />}

      <div className="min-h-0 flex-1 overflow-y-auto">
        {agentsRead.state.kind === 'loading' || chatsLoading ? (
          <div className="ongoing-agents-skeletons" role="status" aria-label="Loading agents and chats">
            {[0, 1, 2, 3, 4].map(index => (
              <div key={index} className="ongoing-agent-skeleton-row" aria-hidden="true">
                <span className="ongoing-agent-skeleton-avatar" />
                <span className="ongoing-agent-skeleton-lines">
                  <span className="ongoing-agent-skeleton-title" />
                  <span className="ongoing-agent-skeleton-sub" />
                </span>
                <span className="ongoing-agent-skeleton-dot" />
              </div>
            ))}
          </div>
        ) : agentsRead.state.kind === 'error' || agentsRead.state.kind === 'unavailable' ? (
          <div className="ongoing-agents-empty" role="alert">
            <p>Could not load agents.</p>
            <Button
              variant="ghost"
              size="sm"
              aria-label="Retry loading agents"
              onClick={() => void agentsRead.refresh()}
            >
              Retry
            </Button>
          </div>
        ) : tab === 'recent' ? (
          chatsError ? (
            <ChatsLoadError onRetry={onRetryChats} />
          ) : recentChats.length === 0 ? (
            <div className="ongoing-agents-empty">
              {query ? (
                'No matching chats.'
              ) : (
                <>
                  <p>No recent agent chats yet.</p>
                  {allAgents.length > 0 && (
                    <Button variant="ghost" size="sm" onClick={() => setTab('all')}>
                      Browse {allAgents.length} agents
                    </Button>
                  )}
                </>
              )}
            </div>
          ) : (
            <ul className="ongoing-agents-list" aria-label="Recent agent chats">
              {recentChats.map(({ chat, owner }) => {
                const active = activeRoute.chatId === chat.id;
                const agentTriggers = owner.kind === 'agent' ? (triggersByAgent.get(owner.agentId) ?? []) : [];
                const status = deriveChatStatus(chat, isUnread(chat), agentTriggers);
                const avatar = (
                  <span className={cn('ongoing-agent-avatar', chat.working && 'agent-working-ring')} aria-hidden="true">
                    {owner.kind === 'agent' ? <MonsterAvatar agentId={owner.agentId} size={32} /> : <Bud size={32} />}
                  </span>
                );
                const subname = <span className="ongoing-agent-subname">with {owner.name}</span>;
                const link =
                  owner.kind === 'agent' ? (
                    <Link
                      to="/$workspaceSlug/agents/$agentId/chats/$chatId"
                      params={{ workspaceSlug, agentId: owner.agentId, chatId: chat.id }}
                    />
                  ) : (
                    <Link to="/$workspaceSlug/chat/$chatId" params={{ workspaceSlug, chatId: chat.id }} />
                  );
                const button = (
                  <SidebarMenuButton
                    nativeButton={false}
                    isActive={active}
                    render={link}
                    onClick={() => openChat(chat.id)}
                  >
                    <span className="ongoing-agent-inner">
                      {owner.kind === 'agent' ? <AgentHoverTrigger render={avatar} /> : avatar}
                      <span className="ongoing-agent-copy">
                        <span className="ongoing-agent-chat-primary">{chat.title}</span>
                        {owner.kind === 'agent' ? <AgentHoverTrigger render={subname} /> : subname}
                      </span>
                      {status.kind !== 'done' && (
                        <ChatStatusHoverCard status={status} chatTitle={chat.title} agentName={owner.name} />
                      )}
                    </span>
                  </SidebarMenuButton>
                );
                return (
                  <li key={chat.id} className="ongoing-agent-row" data-active={active ? 'true' : 'false'}>
                    {owner.kind === 'agent' ? (
                      <AgentHoverCard
                        workspaceId={workspaceId}
                        workspaceSlug={workspaceSlug}
                        agentId={owner.agentId}
                        agentName={owner.name}
                        chatCount={chatCountByAgent.get(owner.agentId) ?? 0}
                        triggers={agentTriggers}
                        onNavigate={() => setOpenMobile(false)}
                      >
                        {button}
                      </AgentHoverCard>
                    ) : (
                      button
                    )}
                  </li>
                );
              })}
            </ul>
          )
        ) : matchingAgents.length === 0 ? (
          <div className="ongoing-agents-empty">
            {query ? 'No matching agents.' : 'No agents yet. Create one with + above.'}
          </div>
        ) : (
          <>
            <ul className="ongoing-agents-list" aria-label="All workspace agents">
              {allAgents.map(agentRow)}
            </ul>
            {hiddenAgents.length > 0 && (
              <div className="ongoing-agents-hidden">
                <Button
                  variant="ghost"
                  size="sm"
                  aria-expanded={showHidden}
                  onClick={() => setHiddenOpen(current => !current)}
                >
                  {showHidden ? (
                    <ChevronDownIcon size="sm" aria-hidden="true" />
                  ) : (
                    <ChevronRightIcon size="sm" aria-hidden="true" />
                  )}
                  Hidden {hiddenAgents.length}
                </Button>
                {showHidden && (
                  <ul className="ongoing-agents-list" aria-label="Hidden agents">
                    {hiddenAgents.map(agentRow)}
                  </ul>
                )}
              </div>
            )}
          </>
        )}
      </div>
      {deleting && (
        <SidebarAgentDelete
          key={deleting.id}
          workspaceId={workspaceId}
          workspaceSlug={workspaceSlug}
          agent={deleting}
          viewing={activeRoute.agentId === deleting.id}
          onClose={() => setDeleting(null)}
        />
      )}
    </SidebarGroup>
  );
}
