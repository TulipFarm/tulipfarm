import { useState } from 'react';
import { Link, useLocation } from '@tanstack/react-router';
import { Button } from '@tulipfarm/sprout/button';
import { HoverCard, HoverCardContent, HoverCardTrigger } from '@tulipfarm/sprout/hover-card';
import { SidebarMenuButton } from '@tulipfarm/sprout/sidebar';
import { cn } from 'cn';
import { Bud } from '@/features/chat/bud';
import { useAssistantName, useBud } from '@/features/chat/bud-context';

export function BudSidebarItem({
  workspaceSlug,
  working = false,
  onNavigate,
}: {
  workspaceSlug: string;
  working?: boolean;
  onNavigate?: () => void;
}) {
  const assistantName = useAssistantName();
  const bud = useBud();
  const pathname = useLocation({ select: location => location.pathname });
  const [open, setOpen] = useState(false);

  if (!bud) return null;

  const conversationId = bud.state?.conversationId ?? null;
  const active = Boolean(conversationId && pathname === `/${workspaceSlug}/chat/${conversationId}`);
  const nudge = bud.state?.nudge?.presented ? bud.state.nudge : null;
  const unanswered = !active && bud.state?.naming === 'asked';
  const hasError = Boolean(bud.error);

  return (
    <div className="ongoing-bud-pin" data-active={active ? 'true' : 'false'}>
      <HoverCard open={open} onOpenChange={setOpen}>
        <SidebarMenuButton
          isActive={active}
          disabled={bud.busy || bud.loading}
          onClick={() => {
            onNavigate?.();
            void bud.openChat();
          }}
        >
          <span className="ongoing-agent-inner">
            <HoverCardTrigger
              delay={250}
              closeDelay={150}
              render={
                <span className={cn('ongoing-agent-avatar', working && 'agent-working-ring')} aria-hidden="true">
                  <Bud size={32} />
                </span>
              }
            />
            <span className="ongoing-agent-copy">
              <HoverCardTrigger
                delay={250}
                closeDelay={150}
                render={<span className="ongoing-agent-chat-primary">{assistantName}</span>}
              />
              <span className="ongoing-agent-subname">Personal agent</span>
            </span>
            {working && <span className="sr-only">Working</span>}
            {hasError ? (
              <span
                className="ongoing-bud-badge"
                data-tone="error"
                aria-label={`${assistantName} could not load`}
                title={`${assistantName} could not load`}
              />
            ) : unanswered ? (
              <span
                className="ongoing-bud-badge"
                data-tone="nudge"
                aria-label={`${assistantName} has a question`}
                title={`${assistantName} has a question`}
              />
            ) : nudge ? (
              <span
                className="ongoing-bud-badge"
                data-tone="nudge"
                aria-label={`${assistantName} has a suggestion`}
                title={`${assistantName} has a suggestion`}
              />
            ) : null}
          </span>
        </SidebarMenuButton>
        <HoverCardContent side="right" align="start" sideOffset={10}>
          <div className="agent-hover-card">
            <div className="agent-hover-card-head">
              <span className="agent-hover-card-avatar" aria-hidden="true">
                <Bud size={40} />
              </span>
              <div className="agent-hover-card-identity">
                <div className="agent-hover-card-name">{assistantName}</div>
                <div className="agent-hover-card-meta">Built-in personal agent</div>
              </div>
            </div>

            <p className="agent-hover-card-instructions">
              Your private 1:1 agent for ad-hoc work, personal preferences, and spinning up specialist agents when a
              task becomes recurring.
            </p>

            <div className="agent-hover-card-stats">
              <span className="agent-hover-card-stat">Private to you</span>
              <span className="agent-hover-card-stat">Always on</span>
            </div>

            {hasError && (
              <div role="alert" className="ongoing-bud-card-alert">
                <p>{bud.error}</p>
                <Button size="sm" variant="ghost" onClick={bud.refresh}>
                  Reload {assistantName}
                </Button>
              </div>
            )}

            {nudge && (
              <div className="agent-hover-card-section">
                <div className="agent-hover-card-label">Suggestion</div>
                <p className="agent-hover-card-instructions">{nudge.question}</p>
                <div className="agent-hover-card-actions">
                  <Button
                    size="sm"
                    variant="secondary"
                    disabled={bud.busy}
                    onClick={() => {
                      setOpen(false);
                      onNavigate?.();
                      void bud.acceptNudge();
                    }}
                  >
                    Let&apos;s do it
                  </Button>
                  <Button
                    size="sm"
                    variant="ghost"
                    disabled={bud.busy}
                    onClick={() => {
                      void bud.command({ kind: 'dismiss', fingerprint: nudge.fingerprint });
                    }}
                  >
                    Dismiss
                  </Button>
                </div>
              </div>
            )}

            <div className="agent-hover-card-actions">
              <Button
                variant="secondary"
                size="sm"
                disabled={bud.busy || bud.loading}
                onClick={() => {
                  setOpen(false);
                  onNavigate?.();
                  void bud.openChat();
                }}
              >
                Open chat
              </Button>
              <Button
                variant="ghost"
                size="sm"
                nativeButton={false}
                render={<Link to="/$workspaceSlug/settings/assistant" params={{ workspaceSlug }} />}
                onClick={() => {
                  setOpen(false);
                  onNavigate?.();
                }}
              >
                Preferences
              </Button>
            </div>
          </div>
        </HoverCardContent>
      </HoverCard>
    </div>
  );
}
