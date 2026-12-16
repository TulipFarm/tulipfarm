import { useEffect, useMemo, useState } from 'react';
import { Link, useLocation } from '@tanstack/react-router';
import { AddIcon, SearchIcon } from '@tulipfarm/icons';
import { Button } from '@tulipfarm/sprout/button';
import { MonsterAvatar } from '@tulipfarm/sprout/monster-avatar';
import {
  SidebarGroup,
  SidebarInput,
  SidebarMenuButton,
  SidebarMenuSkeleton,
  useSidebar,
} from '@tulipfarm/sprout/sidebar';
import { agentApi } from '@/features/agents/api';
import { agentReads } from '@/features/agents/queries';
import type { Chat } from '@/features/chat/conversation-api';
import { workflowQueries } from '@/features/workflows/queries';
import { liveTriggers, triggerKindNames, triggersLine } from '@/features/workflows/triggers';
import { useFeatureRead } from '@/lib/query';

const readStoragePrefix = 'tf:ongoing-agent-read:';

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

function writeTimestamp(workspaceId: string, agentId: string, at: number) {
  try {
    const current = readTimestamps(workspaceId);
    current[agentId] = at;
    window.localStorage.setItem(`${readStoragePrefix}${workspaceId}`, JSON.stringify(current));
  } catch {
    return;
  }
}

function cleanPreview(text: string): string {
  return text
    .replace(/^#+\s*/gm, '')
    .replace(/[*_`~]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

function summarizeTriggersBadge(triggers: ReturnType<typeof liveTriggers>): string | null {
  if (!triggers.length) return null;
  if (triggers.length === 1) return triggerKindNames[triggers[0]!.kind];
  return `${triggers.length} triggers`;
}

export function OngoingAgentsSidebar({
  workspaceId,
  workspaceSlug,
  enabled,
  chats,
}: {
  workspaceId: string;
  workspaceSlug: string;
  enabled: boolean;
  chats: readonly Chat[];
}) {
  const { setOpenMobile } = useSidebar();
  const pathname = useLocation({ select: location => location.pathname });
  const [searchOpen, setSearchOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [readAt, setReadAt] = useState<Record<string, number>>(() => readTimestamps(workspaceId));

  const agents = useMemo(() => agentApi(workspaceId), [workspaceId]);
  const agentsRead = useFeatureRead({
    ...agentReads.list(agents),
    enabled,
  });
  const workflowsRead = useFeatureRead({
    ...workflowQueries.list(workspaceId),
    enabled,
  });

  useEffect(() => {
    setReadAt(readTimestamps(workspaceId));
  }, [workspaceId]);

  const activeAgentId = useMemo(() => {
    const prefix = `/${workspaceSlug}/agents/`;
    if (!pathname.startsWith(prefix)) return null;
    const rest = pathname.slice(prefix.length);
    const segment = rest.split('/')[0] ?? '';
    if (!segment || segment === 'new') return null;
    return segment;
  }, [pathname, workspaceSlug]);

  useEffect(() => {
    if (!activeAgentId) return;
    const now = Date.now();
    writeTimestamp(workspaceId, activeAgentId, now);
    setReadAt(current => ({ ...current, [activeAgentId]: now }));
  }, [activeAgentId, workspaceId]);

  const latestChatByAgent = useMemo(() => {
    const map = new Map<string, Chat>();
    for (const chat of chats) {
      if (!chat.agentId || chat.archived) continue;
      const existing = map.get(chat.agentId);
      if (!existing || Date.parse(chat.activityAt) > Date.parse(existing.activityAt)) {
        map.set(chat.agentId, chat);
      }
    }
    return map;
  }, [chats]);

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

  const items = useMemo(() => {
    if (agentsRead.state.kind !== 'ready') return [];
    const normalized = query.trim().toLowerCase();
    const rows = agentsRead.state.data.agents.map(agent => {
      const chat = latestChatByAgent.get(agent.id) ?? null;
      const triggers = triggersByAgent.get(agent.id) ?? [];
      const badge = summarizeTriggersBadge(triggers);
      const rawPreview =
        chat?.lastMessagePreview?.trim() || chat?.title || (triggers.length ? triggersLine(triggers) : '');
      const preview = rawPreview ? cleanPreview(rawPreview) : 'Start an ongoing conversation';
      const activityMs = chat ? Date.parse(chat.activityAt) : 0;
      const seenMs = readAt[agent.id] ?? 0;
      const unread = Boolean(chat && Number.isFinite(activityMs) && activityMs > seenMs && activeAgentId !== agent.id);
      return {
        agent,
        chat,
        triggers,
        badge,
        preview,
        activityMs: Number.isFinite(activityMs) ? activityMs : 0,
        unread,
      };
    });
    const filtered = normalized
      ? rows.filter(
          item =>
            item.agent.name.toLowerCase().includes(normalized) ||
            item.preview.toLowerCase().includes(normalized) ||
            (item.badge?.toLowerCase().includes(normalized) ?? false),
        )
      : rows;
    return filtered.sort((a, b) => {
      if (a.activityMs !== b.activityMs) return b.activityMs - a.activityMs;
      if (a.triggers.length !== b.triggers.length) return b.triggers.length - a.triggers.length;
      return a.agent.name.localeCompare(b.agent.name);
    });
  }, [agentsRead.state, latestChatByAgent, triggersByAgent, query, readAt, activeAgentId]);

  if (!enabled) return null;

  return (
    <SidebarGroup>
      <div className="ongoing-agents-header">
        <span className="ongoing-agents-title">Agents</span>
        <div className="ongoing-agents-actions">
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label="Search agents"
            title="Search agents"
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

      {searchOpen && (
        <div className="ongoing-agents-search">
          <SidebarInput
            autoFocus
            value={query}
            placeholder="Search agents"
            aria-label="Search agents"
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

      {agentsRead.state.kind === 'loading' ? (
        <div className="ongoing-agents-skeletons" role="status" aria-label="Loading agents">
          <SidebarMenuSkeleton />
          <SidebarMenuSkeleton />
          <SidebarMenuSkeleton />
        </div>
      ) : agentsRead.state.kind === 'error' || agentsRead.state.kind === 'unavailable' ? (
        <div className="ongoing-agents-empty" role="alert">
          <p>Could not load agents.</p>
          <Button variant="ghost" size="sm" onClick={() => void agentsRead.refresh()}>
            Retry
          </Button>
        </div>
      ) : items.length === 0 ? (
        <div className="ongoing-agents-empty">
          {query ? 'No matching agents.' : 'No agents yet. Create one with + above.'}
        </div>
      ) : (
        <ul className="ongoing-agents-list" aria-label="Ongoing agent conversations">
          {items.map(({ agent, badge, preview, unread }) => {
            const active = activeAgentId === agent.id;
            return (
              <li key={agent.id} className="ongoing-agent-row" data-active={active ? 'true' : 'false'}>
                <SidebarMenuButton
                  nativeButton={false}
                  isActive={active}
                  render={<Link to="/$workspaceSlug/agents/$agentId" params={{ workspaceSlug, agentId: agent.id }} />}
                  onClick={() => {
                    const now = Date.now();
                    writeTimestamp(workspaceId, agent.id, now);
                    setReadAt(current => ({ ...current, [agent.id]: now }));
                    setOpenMobile(false);
                  }}
                >
                  <span className="ongoing-agent-inner">
                    <span className="ongoing-agent-avatar" aria-hidden="true">
                      <MonsterAvatar agentId={agent.id} size={32} />
                    </span>
                    <span className="ongoing-agent-copy">
                      <span className="ongoing-agent-top">
                        <span className="ongoing-agent-name">{agent.name}</span>
                        {badge && <span className="ongoing-agent-badge">{badge}</span>}
                      </span>
                      <span className="ongoing-agent-excerpt">{preview}</span>
                    </span>
                    {unread && <span className="ongoing-agent-unread" aria-label="Unread update" />}
                  </span>
                </SidebarMenuButton>
              </li>
            );
          })}
        </ul>
      )}
    </SidebarGroup>
  );
}
