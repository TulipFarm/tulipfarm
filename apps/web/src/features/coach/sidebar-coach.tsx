import { useEffect, useRef, useState } from 'react';
import { Link, useNavigate } from '@tanstack/react-router';
import {
  CheckCircleIcon,
  ChevronRightIcon,
  ClockIcon,
  CloseIcon,
  EyeOffIcon,
  MoreIcon,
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
import { Popover, PopoverContent, PopoverDescription, PopoverTitle, PopoverTrigger } from '@tulipfarm/sprout/popover';
import { Progress } from '@tulipfarm/sprout/progress';
import { SidebarMenuButton, SidebarMenuItem, useSidebar } from '@tulipfarm/sprout/sidebar';
import { PopoverClose } from '@/components/ui/popover-close';
import { useAssistantName, useBud } from '@/features/chat/bud-context';
import { runCoachAction } from './coach-actions';
import { useCoach } from './coach-api';
import { CoachSlackBindPopoverBody } from './coach-slack-popover';
import { coachBrandNames, CoachBundleStrip, CoachPreviewPanel, CoachStepGlyph, CoachVisualTile } from './coach-visuals';

export function ChoiceCardsPopoverBody({
  card,
  choices,
  busy,
  onSelectChoice,
}: {
  card: CoachCard;
  choices: readonly CoachChoice[];
  busy: boolean;
  onSelectChoice: (choice: CoachChoice) => void;
}) {
  return (
    <div className="flex flex-col gap-3">
      <div className="flex items-start justify-between gap-2">
        <div className="flex min-w-0 flex-col gap-0.5">
          <PopoverTitle>{card.title}</PopoverTitle>
          <PopoverDescription>{card.description}</PopoverDescription>
        </div>
        <PopoverClose aria-label="Close suggestions">
          <CloseIcon size="sm" aria-hidden="true" />
        </PopoverClose>
      </div>
      <div className="grid grid-cols-1 gap-2.5">
        {choices.map(choice => (
          <div key={choice.id} className="flex flex-col gap-2 rounded-xl border border-border bg-card p-2.5">
            <CoachVisualTile visual={choice.visual ?? card.visual} brands={choice.brands ?? card.brands} />
            <div className="flex items-start justify-between gap-2">
              <div className="flex min-w-0 flex-col gap-0.5">
                <span className="text-sm font-medium text-foreground">{choice.label}</span>
                {choice.description && <span className="text-xs text-muted-foreground">{choice.description}</span>}
              </div>
              <Button size="sm" variant="secondary" disabled={busy} onClick={() => onSelectChoice(choice)}>
                Start
              </Button>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}

function StarterStepRow({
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
          <PopoverContent size="app-actions" side="right" align="end" sideOffset={12}>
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
          <PopoverContent size="app-actions" side="right" align="end" sideOffset={12}>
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

function OngoingCoachCard({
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
          <DropdownMenuContent size="menu" side="top" align="end">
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
            <PopoverContent size="app-actions" anchor={cardRef} side="right" align="end" sideOffset={14}>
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
            <PopoverContent size="app-actions" anchor={cardRef} side="right" align="end" sideOffset={14}>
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

function BudSidebarNudge() {
  const assistantName = useAssistantName();
  const bud = useBud();
  const nudge = bud?.state?.nudge?.presented ? bud.state.nudge : null;
  if (!bud || !nudge) return null;
  return (
    <section
      aria-label={`${assistantName} suggestion`}
      className="flex flex-col gap-2 rounded-xl border border-border bg-card p-3 text-xs shadow-xs"
    >
      <p className="leading-relaxed text-foreground">{nudge.question}</p>
      <div className="flex flex-wrap gap-1.5">
        <Button size="sm" disabled={bud.busy} onClick={() => void bud.acceptNudge()}>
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

export function SidebarCoach({ workspaceId, workspaceSlug }: { workspaceId: string; workspaceSlug: string }) {
  const navigate = useNavigate();
  const { state: sidebarState, setOpenMobile } = useSidebar();
  const coach = useCoach(workspaceId);
  const bud = useBud();
  const [running, setRunning] = useState(false);
  const [collapsedOpen, setCollapsedOpen] = useState(false);
  const [rememberedToast, setRememberedToast] = useState<string | null>(null);

  useEffect(() => {
    if (!rememberedToast) return;
    const timer = window.setTimeout(() => setRememberedToast(null), 5000);
    return () => window.clearTimeout(timer);
  }, [rememberedToast]);

  const busy = coach.busy || running;
  const data = coach.state;

  const execute = (card: CoachCard, action: CoachAction, choiceLabel?: string) => {
    setRunning(true);
    void runCoachAction({
      workspaceId,
      workspaceSlug,
      card,
      action,
      navigate,
      onAnswer: async (fingerprint, suggestionId, topic, value) => {
        const next = await coach.answer(fingerprint, suggestionId, topic, value);
        if (next) {
          setRememberedToast(choiceLabel ?? value);
        }
        return next;
      },
      onCloseMobile: () => setOpenMobile(false),
    })
      .then(() => {
        if (action.kind === 'prompt' || action.kind === 'open') {
          void coach.snooze(1);
        }
      })
      .finally(() => setRunning(false));
  };

  const handleChoice = (card: CoachCard, choice: CoachChoice) => {
    execute(card, choice.action, choice.label);
  };

  const handleSlackConnected = () => {
    void coach.snooze(1);
  };

  const hasCoachContent =
    data !== null &&
    ((data.mode === 'starter' && data.starter.length > 0) || (data.mode === 'ongoing' && data.card !== null));

  const hasBudFallback = !hasCoachContent && !!bud?.state?.nudge?.presented;

  if (!hasCoachContent && !hasBudFallback) {
    if (!rememberedToast || sidebarState === 'collapsed') return null;
    return (
      <SidebarMenuItem>
        <div className="px-1 py-1.5">
          <div
            role="status"
            className="flex items-center justify-between gap-2 rounded-xl border border-border bg-card px-3 py-2 text-xs shadow-xs"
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
            >
              View
            </Button>
          </div>
        </div>
      </SidebarMenuItem>
    );
  }

  if (sidebarState === 'collapsed') {
    const tooltipLabel =
      data?.mode === 'starter'
        ? `Getting started (${data.progress.completed}/${data.progress.total})`
        : (data?.card?.title ?? 'Workspace coach');
    return (
      <SidebarMenuItem>
        <Popover open={collapsedOpen} onOpenChange={setCollapsedOpen}>
          <PopoverTrigger
            aria-label={tooltipLabel}
            render={<SidebarMenuButton tooltip={tooltipLabel} icon={<SparklesIcon size="md" aria-hidden="true" />} />}
          >
            Coach
          </PopoverTrigger>
          <PopoverContent size="app-actions" side="right" align="end" sideOffset={12}>
            {data?.mode === 'starter' ? (
              <div className="flex flex-col gap-3">
                <div className="flex items-center justify-between gap-2">
                  <PopoverTitle>Getting started</PopoverTitle>
                  <Badge variant="secondary" size="chip">
                    {data.progress.completed}/{data.progress.total}
                  </Badge>
                </div>
                <ul className="flex flex-col gap-1">
                  {data.starter.map(step => (
                    <StarterStepRow
                      key={step.id}
                      workspaceId={workspaceId}
                      step={step}
                      busy={busy}
                      onDirectAction={(card, action) => {
                        setCollapsedOpen(false);
                        execute(card, action);
                      }}
                      onSelectChoice={(card, choice) => {
                        setCollapsedOpen(false);
                        handleChoice(card, choice);
                      }}
                      onRefresh={coach.refresh}
                    />
                  ))}
                </ul>
              </div>
            ) : data?.card ? (
              <OngoingCoachCard
                workspaceId={workspaceId}
                workspaceSlug={workspaceSlug}
                card={data.card}
                busy={busy}
                onDirectAction={(card, action) => {
                  setCollapsedOpen(false);
                  execute(card, action);
                }}
                onSelectChoice={(card, choice) => {
                  setCollapsedOpen(false);
                  handleChoice(card, choice);
                }}
                onDismiss={() => {
                  setCollapsedOpen(false);
                  void coach.dismiss(data.card!.fingerprint, data.card!.id);
                }}
                onSnooze={hours => {
                  setCollapsedOpen(false);
                  void coach.snooze(hours);
                }}
                onConnected={() => {
                  setCollapsedOpen(false);
                  handleSlackConnected();
                }}
                onOpenHub={() => {
                  setCollapsedOpen(false);
                  setOpenMobile(false);
                }}
              />
            ) : (
              <BudSidebarNudge />
            )}
          </PopoverContent>
        </Popover>
      </SidebarMenuItem>
    );
  }

  return (
    <SidebarMenuItem>
      <div className="px-1 py-1.5">
        {coach.error && (
          <div
            role="alert"
            className="mb-2 flex items-center justify-between gap-2 rounded-lg border border-border bg-card p-2 text-xs"
          >
            <span>{coach.error}</span>
            <Button size="sm" variant="ghost" onClick={coach.refresh}>
              Retry
            </Button>
          </div>
        )}
        {data?.mode === 'starter' && data.starter.length > 0 ? (
          <section
            aria-label="Getting started"
            className="flex flex-col gap-2 rounded-xl border border-border bg-card p-3 shadow-xs"
          >
            <div className="flex items-center justify-between gap-2">
              <div className="flex min-w-0 items-center gap-1.5">
                <span className="flex size-5 shrink-0 items-center justify-center rounded-md bg-primary-subtle text-primary-text">
                  <SparklesIcon size="xs" aria-hidden="true" />
                </span>
                <span className="truncate text-xs font-semibold text-foreground">Getting started</span>
              </div>
              <div className="flex shrink-0 items-center gap-1">
                <Badge variant="secondary" size="chip">
                  {data.progress.completed}/{data.progress.total}
                </Badge>
                <DropdownMenu>
                  <DropdownMenuTrigger
                    render={
                      <Button variant="ghost" size="icon-xs" aria-label="Getting started options" disabled={busy} />
                    }
                  >
                    <MoreIcon size="xs" aria-hidden="true" />
                  </DropdownMenuTrigger>
                  <DropdownMenuContent size="menu" side="top" align="end">
                    <DropdownMenuItem
                      render={<Link to="/$workspaceSlug/hello" params={{ workspaceSlug }} />}
                      onClick={() => setOpenMobile(false)}
                    >
                      <SparklesIcon size="sm" aria-hidden="true" />
                      See all suggestions
                    </DropdownMenuItem>
                    <DropdownMenuSeparator />
                    <DropdownMenuItem onClick={() => void coach.setStarterCollapsed(true)}>
                      <EyeOffIcon size="sm" aria-hidden="true" />
                      Hide checklist
                    </DropdownMenuItem>
                    <DropdownMenuItem onClick={() => void coach.snooze(24)}>
                      <ClockIcon size="sm" aria-hidden="true" />
                      Snooze 24 hours
                    </DropdownMenuItem>
                  </DropdownMenuContent>
                </DropdownMenu>
              </div>
            </div>
            <Progress
              value={data.progress.total > 0 ? Math.round((data.progress.completed / data.progress.total) * 100) : 0}
              aria-label="Setup progress"
            />
            <ul className="flex flex-col gap-0.5">
              {data.starter.map(step => (
                <StarterStepRow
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
        ) : data?.mode === 'ongoing' && data.card ? (
          <OngoingCoachCard
            workspaceId={workspaceId}
            workspaceSlug={workspaceSlug}
            card={data.card}
            busy={busy}
            onDirectAction={execute}
            onSelectChoice={handleChoice}
            onDismiss={() => void coach.dismiss(data.card!.fingerprint, data.card!.id)}
            onSnooze={hours => void coach.snooze(hours)}
            onConnected={handleSlackConnected}
            onOpenHub={() => setOpenMobile(false)}
          />
        ) : (
          <BudSidebarNudge />
        )}
      </div>
    </SidebarMenuItem>
  );
}
