import { useEffect, useMemo, useState } from 'react';
import { Link, useLocation } from '@tanstack/react-router';
import { AddIcon, SearchIcon } from '@tulipfarm/icons';
import { Button } from '@tulipfarm/sprout/button';
import { MonsterAvatar } from '@tulipfarm/sprout/monster-avatar';
import { SidebarGroup, SidebarInput, SidebarMenuButton, useSidebar } from '@tulipfarm/sprout/sidebar';
import { useAssistantName } from '@/features/chat/bud-context';
import { agentApi } from '@/features/agents/api';
import { agentReads } from '@/features/agents/queries';
import type { Chat } from '@/features/chat/conversation-api';
import { AgentHoverCard, AgentHoverTrigger } from '@/features/navigation/agent-hover-card';
import { BudSidebarItem } from '@/features/navigation/bud-sidebar-item';
import { ChatStatusHoverCard, deriveChatStatus } from '@/features/navigation/chat-status-hover-card';
import { workflowQueries } from '@/features/workflows/queries';
import { liveTriggers } from '@/features/workflows/triggers';
import { useFeatureRead } from '@/lib/query';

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

type AgentSidebarTab = 'recent' | 'all';

type RecentChatOwner = { kind: 'bud'; name: string } | { kind: 'agent'; agentId: string; name: string };

function segmentsAfter(pathname: string, prefix: string): string[] | null {
  return pathname.startsWith(prefix) ? pathname.slice(prefix.length).split('/') : null;
}

export function OngoingAgentsSidebar({
  workspaceId,
  workspaceSlug,
  enabled,
  chats,
  chatsLoading = false,
  chatsError = false,
  onRetryChats,
}: {
  workspaceId: string;
  workspaceSlug: string;
  enabled: boolean;
  chats: readonly Chat[];
  chatsLoading?: boolean;
  chatsError?: boolean;
  onRetryChats?: () => void;
}) {
  const assistantName = useAssistantName();
  const { setOpenMobile } = useSidebar();
  const pathname = useLocation({ select: location => location.pathname });
  const [tab, setTab] = useState<AgentSidebarTab>('recent');
  const [searchOpen, setSearchOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [readAt, setReadAt] = useState<Record<string, number>>(() => readTimestamps(workspaceId));

  const agents = useMemo(() => agentApi(workspaceId), [workspaceId]);
  const agentsRead = useFeatureRead({
    ...agentReads.sidebar(agents),
    enabled,
  });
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

  const recentChats = useMemo(() => {
    const normalized = query.trim().toLowerCase();
    const rows = chats
      .filter(chat => !chat.archived)
      .map(chat => {
        const owner: RecentChatOwner = chat.agentId
          ? { kind: 'agent', agentId: chat.agentId, name: agentsById.get(chat.agentId) ?? 'Agent' }
          : { kind: 'bud', name: assistantName };
        const activityMs = Date.parse(chat.activityAt);
        const seenMs = readAt[chat.id] ?? 0;
        const unread = Number.isFinite(activityMs) && activityMs > seenMs && activeRoute.chatId !== chat.id;
        return {
          chat,
          owner,
          activityMs: Number.isFinite(activityMs) ? activityMs : 0,
          unread,
        };
      });
    const filtered = normalized
      ? rows.filter(
          item =>
            item.chat.title.toLowerCase().includes(normalized) || item.owner.name.toLowerCase().includes(normalized),
        )
      : rows;
    return filtered.sort((a, b) => b.activityMs - a.activityMs);
  }, [chats, agentsById, query, readAt, activeRoute.chatId]);

  const allAgents = useMemo(() => {
    if (agentsRead.state.kind !== 'ready') return [];
    const normalized = query.trim().toLowerCase();
    const list = normalized
      ? agentsRead.state.data.agents.filter(agent => agent.name.toLowerCase().includes(normalized))
      : [...agentsRead.state.data.agents];
    return list.sort((a, b) => a.name.localeCompare(b.name));
  }, [agentsRead.state, query]);

  if (!enabled) return null;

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

      <BudSidebarItem workspaceSlug={workspaceSlug} onNavigate={() => setOpenMobile(false)} />

      {agentsRead.state.kind === 'ready' && (
        <div className="ongoing-agents-tabs" role="tablist" aria-label="Agent list view">
          <div className="ongoing-agents-tab-slot" data-active={tab === 'recent' ? 'true' : 'false'}>
            <Button
              variant={tab === 'recent' ? 'secondary' : 'ghost'}
              size="sm"
              role="tab"
              aria-selected={tab === 'recent'}
              onClick={() => setTab('recent')}
            >
              <span>Recent</span>
              {!chatsLoading && <span className="ongoing-agents-tab-count">{recentChats.length}</span>}
            </Button>
          </div>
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

      <div className="min-h-0 flex-1 overflow-y-auto">
        {agentsRead.state.kind === 'loading' || (tab === 'recent' && chatsLoading) ? (
          <div className="ongoing-agents-skeletons" role="status" aria-label="Loading recent agent chats">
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
            <div className="ongoing-agents-empty" role="alert">
              <p>Could not load recent chats.</p>
              {onRetryChats && (
                <Button variant="ghost" size="sm" aria-label="Retry loading recent chats" onClick={onRetryChats}>
                  Retry
                </Button>
              )}
            </div>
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
              {recentChats.map(({ chat, owner, unread }) => {
                const active = activeRoute.chatId === chat.id;
                const agentTriggers = owner.kind === 'agent' ? (triggersByAgent.get(owner.agentId) ?? []) : [];
                const status = deriveChatStatus(chat, unread, agentTriggers);
                const markReadAndClose = () => {
                  const now = Date.now();
                  writeTimestamp(workspaceId, chat.id, now);
                  setReadAt(current => ({ ...current, [chat.id]: now }));
                  setOpenMobile(false);
                };
                const avatar = owner.kind === 'agent' && (
                  <span className="ongoing-agent-avatar" aria-hidden="true">
                    <MonsterAvatar agentId={owner.agentId} size={32} />
                  </span>
                );
                const subname = <span className="ongoing-agent-subname">{owner.name}</span>;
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
                  <SidebarMenuButton nativeButton={false} isActive={active} render={link} onClick={markReadAndClose}>
                    <span className="ongoing-agent-inner">
                      {avatar && <AgentHoverTrigger render={avatar} />}
                      <span className="ongoing-agent-copy">
                        <span className="ongoing-agent-chat-primary">{chat.title}</span>
                        {owner.kind === 'agent' && <AgentHoverTrigger render={subname} />}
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
        ) : allAgents.length === 0 ? (
          <div className="ongoing-agents-empty">
            {query ? 'No matching agents.' : 'No agents yet. Create one with + above.'}
          </div>
        ) : (
          <ul className="ongoing-agents-list" aria-label="All workspace agents">
            {allAgents.map(agent => {
              const active = activeRoute.agentId === agent.id;
              return (
                <li key={agent.id} className="ongoing-agent-row" data-active={active ? 'true' : 'false'}>
                  <AgentHoverCard
                    workspaceId={workspaceId}
                    workspaceSlug={workspaceSlug}
                    agentId={agent.id}
                    agentName={agent.name}
                    chatCount={chatCountByAgent.get(agent.id) ?? 0}
                    triggers={triggersByAgent.get(agent.id) ?? []}
                    onNavigate={() => setOpenMobile(false)}
                  >
                    <SidebarMenuButton
                      nativeButton={false}
                      isActive={active}
                      render={
                        <Link to="/$workspaceSlug/agents/$agentId" params={{ workspaceSlug, agentId: agent.id }} />
                      }
                      onClick={() => setOpenMobile(false)}
                    >
                      <span className="ongoing-agent-inner">
                        <AgentHoverTrigger
                          render={
                            <span className="ongoing-agent-hover-target">
                              <span className="ongoing-agent-avatar" aria-hidden="true">
                                <MonsterAvatar agentId={agent.id} size={24} />
                              </span>
                              <span className="ongoing-agent-name">{agent.name}</span>
                            </span>
                          }
                        />
                      </span>
                    </SidebarMenuButton>
                  </AgentHoverCard>
                </li>
              );
            })}
          </ul>
        )}
      </div>
    </SidebarGroup>
  );
}
