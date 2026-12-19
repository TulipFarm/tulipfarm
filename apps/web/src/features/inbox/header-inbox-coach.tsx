import { useEffect, useRef, useState } from 'react';
import { Link, useLocation, useNavigate } from '@tanstack/react-router';
import {
  CheckCircleIcon,
  ChevronRightIcon,
  ClockIcon,
  CloseIcon,
  InboxIcon,
  MaximizeIcon,
  MoreIcon,
  RefreshIcon,
  SparklesIcon,
} from '@tulipfarm/icons';
import type { CoachAction, CoachCard, CoachChoice, CoachStep } from '@tulipfarm/recommendations/coach-contracts';
import { Badge } from '@tulipfarm/sprout/badge';
import { BrandStack, type Brand } from '@tulipfarm/sprout/brand-icon';
import { Button } from '@tulipfarm/sprout/button';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@tulipfarm/sprout/dropdown-menu';
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from '@tulipfarm/sprout/popover';
import { Progress } from '@tulipfarm/sprout/progress';
import { Spinner } from '@tulipfarm/sprout/spinner';
import { StatePanel } from '@tulipfarm/sprout/state-panel';
import { PopoverClose } from '@/components/ui/popover-close';
import { useBud } from '@/features/chat/bud-context';
import { runCoachAction } from '@/features/coach/coach-actions';
import { useCoach } from '@/features/coach/coach-api';
import { partitionCoachFeed } from '@/features/coach/coach-feed';
import { CoachSlackBindPopoverBody } from '@/features/coach/coach-slack-popover';
import { coachBrandNames, CoachBundleStrip, CoachPreviewPanel, CoachStepGlyph } from '@/features/coach/coach-visuals';
import { ChoiceCardsPopoverBody } from '@/features/coach/sidebar-coach';
import { useInbox } from './inbox';
import { InboxItemsList, useCodeSessionRequests } from './inbox-list';
import { InboxPushPrompt } from './inbox-push-prompt';

function formatResumeTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return 'soon';
  return new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' }).format(date);
}

function PopoverStarterStepRow({
  workspaceId,
  step,
  busy,
  onDirectAction,
  onSelectChoice,
  onRefresh,
}: {
  workspaceId: string;
  step: CoachStep;
  busy: boolean;
  onDirectAction: (card: CoachCard, action: CoachAction) => void;
  onSelectChoice: (card: CoachCard, choice: CoachChoice) => void;
  onRefresh: () => void;
}) {
  const [open, setOpen] = useState(false);

  if (step.completed) {
    return (
      <li className="flex items-center gap-2 rounded-lg px-2 py-1.5 text-xs text-muted-foreground">
        <span className="flex size-4 shrink-0 items-center justify-center text-success">
          <CheckCircleIcon size="sm" aria-hidden="true" />
        </span>
        <span className="min-w-0 flex-1 truncate line-through">{step.label}</span>
      </li>
    );
  }

  const choices = step.card.choices;
  if (choices && choices.length > 0) {
    return (
      <li>
        <Popover open={open} onOpenChange={setOpen}>
          <div className="flex w-full">
            <PopoverTrigger render={<Button variant="ghost" size="sm" disabled={busy} />}>
              <span className="flex w-full min-w-0 items-center justify-between gap-2">
                <span className="flex min-w-0 items-center gap-2">
                  <span className="flex size-4 shrink-0 items-center justify-center text-muted-foreground">
                    <CoachStepGlyph visual={step.card.visual} brands={step.card.brands} />
                  </span>
                  <span className="truncate text-left text-xs font-medium">{step.label}</span>
                </span>
                <ChevronRightIcon size="xs" aria-hidden="true" />
              </span>
            </PopoverTrigger>
          </div>
          <PopoverContent size="app-actions" side="left" align="start" sideOffset={12}>
            <ChoiceCardsPopoverBody
              card={step.card}
              choices={choices}
              busy={busy}
              onSelectChoice={choice => {
                setOpen(false);
                onSelectChoice(step.card, choice);
              }}
            />
          </PopoverContent>
        </Popover>
      </li>
    );
  }

  const directAction = step.card.action;
  if (!directAction) return null;

  if (directAction.kind === 'bind-slack') {
    return (
      <li>
        <Popover open={open} onOpenChange={setOpen}>
          <div className="flex w-full">
            <PopoverTrigger render={<Button variant="ghost" size="sm" disabled={busy} />}>
              <span className="flex w-full min-w-0 items-center justify-between gap-2">
                <span className="flex min-w-0 items-center gap-2">
                  <span className="flex size-4 shrink-0 items-center justify-center text-muted-foreground">
                    <CoachStepGlyph visual={step.card.visual} brands={step.card.brands} />
                  </span>
                  <span className="truncate text-left text-xs font-medium">{step.label}</span>
                </span>
                <ChevronRightIcon size="xs" aria-hidden="true" />
              </span>
            </PopoverTrigger>
          </div>
          <PopoverContent size="app-actions" side="left" align="start" sideOffset={12}>
            <CoachSlackBindPopoverBody
              workspaceId={workspaceId}
              agentId={directAction.agentId}
              agentName={directAction.agentName}
              onConnected={onRefresh}
              onOpenSettings={() => {
                setOpen(false);
                onDirectAction(step.card, directAction);
              }}
            />
          </PopoverContent>
        </Popover>
      </li>
    );
  }

  return (
    <li>
      <div className="flex w-full">
        <Button variant="ghost" size="sm" disabled={busy} onClick={() => onDirectAction(step.card, directAction)}>
          <span className="flex w-full min-w-0 items-center justify-between gap-2">
            <span className="flex min-w-0 items-center gap-2">
              <span className="flex size-4 shrink-0 items-center justify-center text-muted-foreground">
                <CoachStepGlyph visual={step.card.visual} brands={step.card.brands} />
              </span>
              <span className="truncate text-left text-xs font-medium">{step.label}</span>
            </span>
            <ChevronRightIcon size="xs" aria-hidden="true" />
          </span>
        </Button>
      </div>
    </li>
  );
}

function PopoverCoachCard({
  workspaceId,
  workspaceSlug,
  card,
  busy,
  onDirectAction,
  onSelectChoice,
  onDismiss,
  onSnooze,
  onConnected,
  onOpenHub,
}: {
  workspaceId: string;
  workspaceSlug: string;
  card: CoachCard;
  busy: boolean;
  onDirectAction: (card: CoachCard, action: CoachAction) => void;
  onSelectChoice: (card: CoachCard, choice: CoachChoice) => void;
  onDismiss: () => void;
  onSnooze: (hours: 4 | 24 | 48) => void;
  onConnected: () => void;
  onOpenHub: () => void;
}) {
  const [popoverOpen, setPopoverOpen] = useState(false);
  const connectedRef = useRef(false);
  const cardRef = useRef<HTMLElement>(null);
  const handlePopoverOpenChange = (open: boolean) => {
    setPopoverOpen(open);
    if (!open && connectedRef.current) {
      connectedRef.current = false;
      onConnected();
    }
  };
  const brandItems = card.brands.map(brand => ({
    brand: brand satisfies Brand,
    name: coachBrandNames(brand),
  }));
  const choices = card.choices ?? [];

  return (
    <section
      ref={cardRef}
      aria-label="Workspace coach"
      className="flex flex-col gap-2.5 rounded-xl border border-border bg-card p-3 shadow-xs"
    >
      <div className="flex items-start justify-between gap-2">
        <div className="flex min-w-0 items-start gap-2">
          {brandItems.length > 0 ? (
            <span className="mt-0.5 shrink-0">
              <BrandStack brands={brandItems} />
            </span>
          ) : (
            <span className="mt-0.5 flex size-5 shrink-0 items-center justify-center rounded-md bg-primary-subtle text-primary-text">
              <CoachStepGlyph visual={card.visual} />
            </span>
          )}
          <div className="flex min-w-0 flex-col gap-1">
            {card.category === 'attention' && (
              <div>
                <Badge variant="warning" size="chip">
                  Needs attention
                </Badge>
              </div>
            )}
            {card.category === 'graduation' && (
              <div>
                <Badge variant="info" size="chip">
                  {card.evidence ?? 'Ready to automate'}
                </Badge>
              </div>
            )}
            {card.category === 'system' && (
              <div>
                <Badge variant="secondary" size="chip">
                  Mini-system
                </Badge>
              </div>
            )}
            <span className="line-clamp-2 text-xs leading-snug font-semibold text-foreground">{card.title}</span>
          </div>
        </div>
        <DropdownMenu>
          <DropdownMenuTrigger
            render={<Button variant="ghost" size="icon-xs" aria-label="Coach options" disabled={busy} />}
          >
            <MoreIcon size="xs" aria-hidden="true" />
          </DropdownMenuTrigger>
          <DropdownMenuContent size="menu" side="bottom" align="end">
            <DropdownMenuItem
              render={<Link to="/$workspaceSlug/hello" params={{ workspaceSlug }} />}
              onClick={onOpenHub}
            >
              <SparklesIcon size="sm" aria-hidden="true" />
              See all suggestions
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem onClick={() => onSnooze(4)}>
              <ClockIcon size="sm" aria-hidden="true" />
              Snooze 4 hours
            </DropdownMenuItem>
            <DropdownMenuItem onClick={() => onSnooze(24)}>
              <ClockIcon size="sm" aria-hidden="true" />
              Snooze 24 hours
            </DropdownMenuItem>
            <DropdownMenuSeparator />
            <DropdownMenuItem onClick={onDismiss}>
              <CloseIcon size="sm" aria-hidden="true" />
              Dismiss
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      </div>

      <p className="text-xs leading-relaxed text-muted-foreground">{card.description}</p>

      {card.bundle && <CoachBundleStrip steps={card.bundle.steps} />}
      {card.preview && <CoachPreviewPanel preview={card.preview} defaultOpen={false} />}

      {card.kind === 'question' && choices.length > 0 ? (
        <div className="flex flex-wrap gap-1.5">
          {choices.map(choice => (
            <Button
              key={choice.id}
              variant="outline"
              size="sm"
              disabled={busy}
              onClick={() => onSelectChoice(card, choice)}
            >
              {choice.label}
            </Button>
          ))}
        </div>
      ) : choices.length > 0 ? (
        <div className="flex items-center gap-1.5">
          <Popover open={popoverOpen} onOpenChange={setPopoverOpen}>
            <PopoverTrigger render={<Button variant="default" size="sm" disabled={busy} />}>
              {card.ctaLabel ?? 'Choose action'}
            </PopoverTrigger>
            <PopoverContent size="app-actions" anchor={cardRef} side="left" align="start" sideOffset={14}>
              <ChoiceCardsPopoverBody
                card={card}
                choices={choices}
                busy={busy}
                onSelectChoice={choice => {
                  setPopoverOpen(false);
                  onSelectChoice(card, choice);
                }}
              />
            </PopoverContent>
          </Popover>
          <Button variant="ghost" size="sm" disabled={busy} onClick={onDismiss}>
            Dismiss
          </Button>
        </div>
      ) : card.action?.kind === 'bind-slack' ? (
        <div className="flex items-center gap-1.5">
          <Popover open={popoverOpen} onOpenChange={handlePopoverOpenChange}>
            <PopoverTrigger render={<Button variant="default" size="sm" disabled={busy} />}>
              {card.ctaLabel ?? 'Pick channel'}
            </PopoverTrigger>
            <PopoverContent size="app-actions" anchor={cardRef} side="left" align="start" sideOffset={14}>
              <CoachSlackBindPopoverBody
                workspaceId={workspaceId}
                agentId={card.action.agentId}
                agentName={card.action.agentName}
                onConnected={() => {
                  connectedRef.current = true;
                }}
                onOpenSettings={() => {
                  setPopoverOpen(false);
                  onDirectAction(card, card.action!);
                }}
              />
            </PopoverContent>
          </Popover>
          <Button variant="ghost" size="sm" disabled={busy} onClick={onDismiss}>
            Dismiss
          </Button>
        </div>
      ) : card.action ? (
        <div className="flex items-center gap-1.5">
          <Button variant="default" size="sm" disabled={busy} onClick={() => onDirectAction(card, card.action!)}>
            {card.ctaLabel ?? 'Open'}
          </Button>
          <Button variant="ghost" size="sm" disabled={busy} onClick={onDismiss}>
            Dismiss
          </Button>
        </div>
      ) : null}
    </section>
  );
}

function PopoverBudNudge({ onAccept }: { onAccept: () => void }) {
  const bud = useBud();
  const nudge = bud?.state?.nudge?.presented ? bud.state.nudge : null;
  if (!bud || !nudge) return null;
  return (
    <section
      aria-label="Bud suggestion"
      className="flex flex-col gap-2 rounded-xl border border-border bg-card p-3 text-xs shadow-xs"
    >
      <p className="leading-relaxed text-foreground">{nudge.question}</p>
      <div className="flex flex-wrap gap-1.5">
        <Button
          size="sm"
          disabled={bud.busy}
          onClick={() => {
            void bud.acceptNudge().then(ok => {
              if (ok) onAccept();
            });
          }}
        >
          Let&apos;s do it
        </Button>
        <Button
          size="sm"
          variant="ghost"
          disabled={bud.busy}
          onClick={() => void bud.command({ kind: 'dismiss', fingerprint: nudge.fingerprint })}
        >
          Dismiss
        </Button>
      </div>
    </section>
  );
}

export function HeaderInboxCoach({ workspaceId, workspaceSlug }: { workspaceId: string; workspaceSlug: string }) {
  const navigate = useNavigate();
  const onHello = useLocation({
    select: location => location.pathname.replace(/\/$/, '') === `/${workspaceSlug}/hello`,
  });
  const [open, setOpen] = useState(false);
  const [running, setRunning] = useState(false);
  const [rememberedToast, setRememberedToast] = useState<string | null>(null);
  const inbox = useInbox(workspaceId);
  const { codeRequests } = useCodeSessionRequests(workspaceId, open);
  const coach = useCoach(workspaceId);
  const bud = useBud();

  useEffect(() => {
    if (!rememberedToast) return;
    const timer = window.setTimeout(() => setRememberedToast(null), 5000);
    return () => window.clearTimeout(timer);
  }, [rememberedToast]);

  const busy = coach.busy || running;
  const data = coach.state;
  const inboxOpen = (inbox.state.kind === 'ready' ? inbox.state.data.open : 0) + codeRequests.length;
  const { remainingStarterSteps, attentionCards, suggestionCards } = partitionCoachFeed(data);
  const remainingStarter = remainingStarterSteps.length;
  const hasStarter = data !== null && data.starter.length > 0 && remainingStarter > 0;
  const visibleSuggestions = suggestionCards.slice(0, 2);
  const hiddenSuggestionsCount = Math.max(0, suggestionCards.length - visibleSuggestions.length);
  const hasAttention = attentionCards.length > 0;
  const needsActionCount = inboxOpen + attentionCards.length;
  const hasNeedsAction = needsActionCount > 0 || inbox.state.kind === 'error';
  const hasBudFallback = !hasStarter && suggestionCards.length === 0 && !!bud?.state?.nudge?.presented;
  const hasSuggestions = hasStarter || visibleSuggestions.length > 0 || hasBudFallback;
  const suggestionsCount = suggestionCards.length + remainingStarter;
  const isGenerating =
    data?.context?.recommendationsStatus === 'pending' || data?.context?.recommendationsStatus === 'running';

  const execute = (card: CoachCard, action: CoachAction, choiceLabel?: string) => {
    setRunning(true);
    void runCoachAction({
      workspaceId,
      workspaceSlug,
      card,
      action,
      navigate,
      onAnswer: async (fingerprint, suggestionId, topic, value) => {
        const next = await coach.answer(fingerprint, suggestionId, topic, value, { pauseSidebar: false });
        if (next) setRememberedToast(choiceLabel ?? value);
        return next;
      },
      onCloseMobile: () => setOpen(false),
    })
      .then(() => {
        if (action.kind === 'prompt' || action.kind === 'open') setOpen(false);
      })
      .finally(() => setRunning(false));
  };

  const handleChoice = (card: CoachCard, choice: CoachChoice) => {
    execute(card, choice.action, choice.label);
  };

  const triggerLabel =
    needsActionCount > 0
      ? `Inbox, ${needsActionCount} needing action`
      : hasSuggestions
        ? 'Inbox, suggestions available'
        : 'Inbox';

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger
        aria-label={triggerLabel}
        title={triggerLabel}
        render={<Button variant={onHello ? 'secondary' : 'ghost'} size="md" />}
      >
        <span className="relative flex items-center">
          <InboxIcon size="md" aria-hidden="true" />
          {needsActionCount === 0 && hasSuggestions && (
            <span aria-hidden="true" className="absolute -top-0.5 -right-0.5 size-2 rounded-full bg-warning" />
          )}
        </span>
        <span className="hidden md:inline">Inbox</span>
        {needsActionCount > 0 && (
          <Badge variant={hasAttention ? 'warning' : 'secondary'} size="chip">
            {needsActionCount > 99 ? '99+' : needsActionCount}
          </Badge>
        )}
      </PopoverTrigger>
      <PopoverContent size="work-list" side="bottom" align="end" sideOffset={8}>
        <div className="flex min-h-0 flex-1 flex-col">
          <div className="flex items-center justify-between gap-2 border-b border-border px-3.5 py-2.5">
            <PopoverTitle>Inbox</PopoverTitle>
            <div className="flex shrink-0 items-center gap-1">
              <Button
                variant="ghost"
                size="sm"
                nativeButton={false}
                render={<Link to="/$workspaceSlug/hello" params={{ workspaceSlug }} />}
                onClick={() => setOpen(false)}
              >
                <MaximizeIcon size="xs" aria-hidden="true" />
                Full page
              </Button>
              <PopoverClose aria-label="Close inbox">
                <CloseIcon size="sm" aria-hidden="true" />
              </PopoverClose>
            </div>
          </div>

          <div className="min-h-0 flex-1 overflow-y-auto p-3">
            <div className="flex flex-col gap-3.5">
              {coach.error && (
                <div
                  role="alert"
                  className="flex items-center justify-between gap-2 rounded-xl border border-border bg-card px-3 py-2 text-xs"
                >
                  <span>{coach.error}</span>
                  <Button size="sm" variant="ghost" onClick={coach.refresh}>
                    Retry
                  </Button>
                </div>
              )}

              {rememberedToast && (
                <div
                  role="status"
                  className="flex items-center justify-between gap-2 rounded-xl border border-border bg-card px-3 py-2 text-xs"
                >
                  <div className="flex min-w-0 items-center gap-1.5">
                    <span className="shrink-0 text-success">
                      <CheckCircleIcon size="sm" aria-hidden="true" />
                    </span>
                    <span className="truncate font-medium text-foreground">Remembered in Keep</span>
                  </div>
                  <Button
                    variant="ghost"
                    size="sm"
                    nativeButton={false}
                    render={<Link to="/$workspaceSlug/settings/assistant" params={{ workspaceSlug }} />}
                    onClick={() => setOpen(false)}
                  >
                    View
                  </Button>
                </div>
              )}

              <InboxPushPrompt workspaceId={workspaceId} />
              {hasNeedsAction && (
                <section aria-label="Needs action" className="flex flex-col gap-2">
                  <div className="flex items-center justify-between px-0.5">
                    <span className="text-xs font-medium text-muted-foreground">Needs action</span>
                    {needsActionCount > 0 && (
                      <Badge variant={hasAttention ? 'warning' : 'secondary'} size="chip">
                        {needsActionCount}
                      </Badge>
                    )}
                  </div>

                  {(inboxOpen > 0 || inbox.state.kind === 'error') && (
                    <InboxItemsList
                      workspaceId={workspaceId}
                      workspaceSlug={workspaceSlug}
                      compact
                      maxItems={5}
                      showEmpty={false}
                      onNavigate={() => setOpen(false)}
                    />
                  )}

                  {attentionCards.map(card => (
                    <PopoverCoachCard
                      key={card.fingerprint}
                      workspaceId={workspaceId}
                      workspaceSlug={workspaceSlug}
                      card={card}
                      busy={busy}
                      onDirectAction={execute}
                      onSelectChoice={handleChoice}
                      onDismiss={() => void coach.dismiss(card.fingerprint, card.id, { pauseSidebar: false })}
                      onSnooze={hours => void coach.snooze(hours)}
                      onConnected={coach.refresh}
                      onOpenHub={() => setOpen(false)}
                    />
                  ))}
                </section>
              )}

              {hasSuggestions && (
                <section aria-label="Suggestions" className="flex flex-col gap-2">
                  <div className="flex items-center justify-between px-0.5">
                    <span className="text-xs font-medium text-muted-foreground">Suggestions</span>
                    {suggestionsCount > 0 && (
                      <Badge variant="secondary" size="chip">
                        {suggestionsCount}
                      </Badge>
                    )}
                  </div>

                  {hasStarter && data && (
                    <section
                      aria-label="Getting started"
                      className="flex flex-col gap-2.5 rounded-xl border border-border bg-card p-3 shadow-xs"
                    >
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex items-center gap-1.5">
                          <span className="flex size-5 items-center justify-center rounded-md bg-primary-subtle text-primary-text">
                            <SparklesIcon size="xs" aria-hidden="true" />
                          </span>
                          <span className="text-xs font-semibold text-foreground">Getting started</span>
                        </div>
                        <Badge variant="secondary" size="chip">
                          {data.progress.completed}/{data.progress.total}
                        </Badge>
                      </div>
                      <Progress
                        value={
                          data.progress.total > 0
                            ? Math.round((data.progress.completed / data.progress.total) * 100)
                            : 0
                        }
                        aria-label="Setup progress"
                      />
                      <ul className="flex flex-col gap-0.5">
                        {data.starter.map(step => (
                          <PopoverStarterStepRow
                            key={step.id}
                            workspaceId={workspaceId}
                            step={step}
                            busy={busy}
                            onDirectAction={execute}
                            onSelectChoice={handleChoice}
                            onRefresh={coach.refresh}
                          />
                        ))}
                      </ul>
                    </section>
                  )}

                  {visibleSuggestions.map(card => (
                    <PopoverCoachCard
                      key={card.fingerprint}
                      workspaceId={workspaceId}
                      workspaceSlug={workspaceSlug}
                      card={card}
                      busy={busy}
                      onDirectAction={execute}
                      onSelectChoice={handleChoice}
                      onDismiss={() => void coach.dismiss(card.fingerprint, card.id, { pauseSidebar: false })}
                      onSnooze={hours => void coach.snooze(hours)}
                      onConnected={coach.refresh}
                      onOpenHub={() => setOpen(false)}
                    />
                  ))}

                  {hasBudFallback && <PopoverBudNudge onAccept={() => setOpen(false)} />}
                </section>
              )}

              {!hasNeedsAction && !hasSuggestions && inbox.state.kind === 'ready' && !coach.loading && (
                <StatePanel
                  kind="empty"
                  title="You’re all caught up"
                  description="Approvals, alerts, and workspace suggestions appear here."
                >
                  <Button
                    size="sm"
                    variant="outline"
                    disabled={busy || isGenerating}
                    onClick={() => void coach.triggerRefresh()}
                  >
                    {busy || isGenerating ? (
                      <Spinner size="sm" aria-hidden="true" />
                    ) : (
                      <RefreshIcon size="sm" aria-hidden="true" />
                    )}
                    {isGenerating ? 'Checking…' : 'Check for suggestions'}
                  </Button>
                </StatePanel>
              )}
            </div>
          </div>

          <div className="flex items-center justify-between gap-2 border-t border-border px-3.5 py-2 text-xs text-muted-foreground">
            <div className="flex min-w-0 items-center gap-1.5">
              {isGenerating ? (
                <>
                  <Spinner size="sm" aria-hidden="true" />
                  <span className="truncate">Checking for suggestions…</span>
                </>
              ) : data?.cooldownUntil ? (
                <>
                  <ClockIcon size="xs" aria-hidden="true" />
                  <span className="truncate">Snoozed until {formatResumeTime(data.cooldownUntil)}</span>
                  <Button variant="ghost" size="sm" disabled={busy} onClick={() => void coach.snooze(0)}>
                    Resume
                  </Button>
                </>
              ) : hiddenSuggestionsCount > 0 ? (
                <span className="truncate">
                  +{hiddenSuggestionsCount} more {hiddenSuggestionsCount === 1 ? 'suggestion' : 'suggestions'}
                </span>
              ) : (
                <span className="truncate">All items up to date</span>
              )}
            </div>
            <Button
              variant="ghost"
              size="sm"
              nativeButton={false}
              render={<Link to="/$workspaceSlug/hello" params={{ workspaceSlug }} />}
              onClick={() => setOpen(false)}
            >
              Open full page
            </Button>
          </div>
        </div>
      </PopoverContent>
    </Popover>
  );
}
