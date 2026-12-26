import { useMemo, useRef, useState, type ReactElement, type ReactNode } from 'react';
import { Link } from '@tanstack/react-router';
import { Button } from '@tulipfarm/sprout/button';
import { HoverCard, HoverCardContent, HoverCardTrigger } from '@tulipfarm/sprout/hover-card';
import { MonsterAvatar } from '@tulipfarm/sprout/monster-avatar';
import { agentApi } from '@/features/agents/api';
import { useAgentDetail } from '@/features/agents/queries';
import { liveTriggers, triggerLine } from '@/features/workflows/triggers';

type AgentTrigger = ReturnType<typeof liveTriggers>[number];

function summarizeInstructions(text: string): string {
  return text
    .replace(/^#+\s*/gm, '')
    .replace(/[*_`~]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
}

export function AgentHoverTrigger({ render }: { render: ReactElement }) {
  return <HoverCardTrigger delay={250} closeDelay={150} render={render} />;
}

export function AgentHoverCard({
  workspaceId,
  workspaceSlug,
  agentId,
  agentName,
  chatCount,
  triggers,
  children,
  onNavigate,
}: {
  workspaceId: string;
  workspaceSlug: string;
  agentId: string;
  agentName: string;
  chatCount: number;
  triggers: readonly AgentTrigger[];
  children: ReactNode;
  onNavigate?: () => void;
}) {
  const [open, setOpen] = useState(false);
  const row = useRef<HTMLSpanElement>(null);
  const api = useMemo(() => agentApi(workspaceId), [workspaceId]);
  const detail = useAgentDetail(api, agentId, open);

  const chatLabel = chatCount === 0 ? 'No chats yet' : chatCount === 1 ? '1 recent chat' : `${chatCount} recent chats`;
  const instructions =
    detail.state.kind === 'ready' ? summarizeInstructions(detail.state.data.definition.instructions) : null;
  const toolCount = detail.state.kind === 'ready' ? detail.state.data.definition.tools.length : null;
  const modelFamily = detail.state.kind === 'ready' ? detail.state.data.definition.modelFamilyId : null;

  const avatarSeed = detail.state.kind === 'ready' ? detail.state.data.definition.avatarSeed : undefined;

  return (
    <HoverCard open={open} onOpenChange={setOpen}>
      <span ref={row} className="pointer-events-none absolute inset-0" aria-hidden="true" />
      {children}
      <HoverCardContent anchor={row} side="right" align="start" sideOffset={10}>
        <div className="agent-hover-card">
          <div className="agent-hover-card-head">
            <span className="agent-hover-card-avatar" aria-hidden="true">
              <MonsterAvatar agentId={avatarSeed ?? agentId} size={40} />
            </span>
            <div className="agent-hover-card-identity">
              <div className="agent-hover-card-name">{agentName}</div>
              <div className="agent-hover-card-meta">{chatLabel}</div>
            </div>
          </div>

          {detail.state.kind === 'loading' ? (
            <div className="agent-hover-card-loading">Loading agent details…</div>
          ) : instructions ? (
            <p className="agent-hover-card-instructions">{instructions}</p>
          ) : null}

          <div className="agent-hover-card-section">
            <div className="agent-hover-card-label">Triggers</div>
            {triggers.length === 0 ? (
              <div className="agent-hover-card-muted">Direct chat only</div>
            ) : (
              <ul className="agent-hover-card-triggers">
                {triggers.slice(0, 4).map(item => (
                  <li key={item.id} className="agent-hover-card-trigger-pill">
                    {triggerLine(item)}
                  </li>
                ))}
                {triggers.length > 4 && <li className="agent-hover-card-trigger-pill">+{triggers.length - 4} more</li>}
              </ul>
            )}
          </div>

          {(toolCount !== null && toolCount > 0) || modelFamily ? (
            <div className="agent-hover-card-stats">
              {modelFamily && <span className="agent-hover-card-stat">{modelFamily}</span>}
              {toolCount !== null && toolCount > 0 && (
                <span className="agent-hover-card-stat">{toolCount === 1 ? '1 tool' : `${toolCount} tools`}</span>
              )}
            </div>
          ) : null}

          <div className="agent-hover-card-actions">
            <Button
              variant="secondary"
              size="sm"
              nativeButton={false}
              render={<Link to="/$workspaceSlug/agents/$agentId" params={{ workspaceSlug, agentId }} />}
              onClick={() => {
                setOpen(false);
                onNavigate?.();
              }}
            >
              Open agent
            </Button>
            <Button
              variant="ghost"
              size="sm"
              nativeButton={false}
              render={<Link to="/$workspaceSlug/agents/$agentId/edit" params={{ workspaceSlug, agentId }} />}
              onClick={() => {
                setOpen(false);
                onNavigate?.();
              }}
            >
              Configure
            </Button>
          </div>
        </div>
      </HoverCardContent>
    </HoverCard>
  );
}
