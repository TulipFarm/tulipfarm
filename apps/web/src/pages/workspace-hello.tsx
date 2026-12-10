import { useState } from 'react';
import { Link, useNavigate } from '@tanstack/react-router';
import { CheckCircleIcon, ChevronRightIcon, ClockIcon, SparklesIcon } from '@tulipfarm/icons';
import type { CoachAction, CoachCard, CoachChoice, CoachStep } from '@tulipfarm/recommendations/coach-contracts';
import { Badge } from '@tulipfarm/sprout/badge';
import { BrandStack, type Brand } from '@tulipfarm/sprout/brand-icon';
import { Button } from '@tulipfarm/sprout/button';
import { PageContent } from '@tulipfarm/sprout/page-content';
import { PageHeader } from '@tulipfarm/sprout/page-header';
import { Popover, PopoverContent, PopoverTrigger } from '@tulipfarm/sprout/popover';
import { Progress } from '@tulipfarm/sprout/progress';
import { Skeleton } from '@tulipfarm/sprout/skeleton';
import { StatePanel } from '@tulipfarm/sprout/state-panel';
import { runCoachAction } from '@/features/coach/coach-actions';
import { useCoach } from '@/features/coach/coach-api';
import { CoachSlackBindPopoverBody } from '@/features/coach/coach-slack-popover';
import { coachBrandNames, CoachStepGlyph } from '@/features/coach/coach-visuals';
import { ChoiceCardsPopoverBody } from '@/features/coach/sidebar-coach';
import { workspaceRoute } from '@/router';

function formatResumeTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return 'soon';
  return new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' }).format(date);
}

function HubStarterRow({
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
      <li className="flex items-center justify-between gap-3 rounded-lg border border-border/60 bg-background/50 px-3.5 py-2.5 text-sm text-muted-foreground">
        <div className="flex min-w-0 items-center gap-2.5">
          <span className="flex size-5 shrink-0 items-center justify-center text-success">
            <CheckCircleIcon size="md" aria-hidden="true" />
          </span>
          <span className="truncate line-through">{step.label}</span>
        </div>
        <Badge variant="secondary" size="chip">
          Done
        </Badge>
      </li>
    );
  }

  const choices = step.card.choices;
  const action = step.card.action;

  return (
    <li className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border bg-card px-3.5 py-2.5">
      <div className="flex min-w-0 items-center gap-2.5">
        <span className="flex size-6 shrink-0 items-center justify-center rounded-md bg-primary-subtle text-primary-text">
          <CoachStepGlyph visual={step.card.visual} brands={step.card.brands} />
        </span>
        <div className="min-w-0">
          <p className="truncate text-sm font-medium text-foreground">{step.label}</p>
          <p className="truncate text-xs text-muted-foreground">{step.card.description}</p>
        </div>
      </div>

      {choices && choices.length > 0 ? (
        <Popover open={open} onOpenChange={setOpen}>
          <PopoverTrigger render={<Button variant="outline" size="sm" disabled={busy} />}>
            {step.card.ctaLabel ?? 'Choose'}
            <ChevronRightIcon size="xs" aria-hidden="true" />
          </PopoverTrigger>
          <PopoverContent size="app-actions" side="bottom" align="end" sideOffset={8}>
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
      ) : action?.kind === 'bind-slack' ? (
        <Popover open={open} onOpenChange={setOpen}>
          <PopoverTrigger render={<Button variant="outline" size="sm" disabled={busy} />}>
            {step.card.ctaLabel ?? 'Pick channel'}
          </PopoverTrigger>
          <PopoverContent size="app-actions" side="bottom" align="end" sideOffset={8}>
            <CoachSlackBindPopoverBody
              workspaceId={workspaceId}
              agentId={action.agentId}
              agentName={action.agentName}
              onConnected={onRefresh}
              onOpenSettings={() => {
                setOpen(false);
                onDirectAction(step.card, action);
              }}
            />
          </PopoverContent>
        </Popover>
      ) : action ? (
        <Button variant="outline" size="sm" disabled={busy} onClick={() => onDirectAction(step.card, action)}>
          {step.card.ctaLabel ?? 'Open'}
        </Button>
      ) : null}
    </li>
  );
}

function HubCoachCard({
  workspaceId,
  card,
  busy,
  onDirectAction,
  onSelectChoice,
  onDismiss,
  onRefresh,
}: {
  workspaceId: string;
  card: CoachCard;
  busy: boolean;
  onDirectAction: (card: CoachCard, action: CoachAction) => void;
  onSelectChoice: (card: CoachCard, choice: CoachChoice) => void;
  onDismiss: () => void;
  onRefresh: () => void;
}) {
  const [popoverOpen, setPopoverOpen] = useState(false);
  const brandItems = card.brands.map(brand => ({
    brand: brand satisfies Brand,
    name: coachBrandNames(brand),
  }));
  const choices = card.choices ?? [];

  return (
    <article className="flex flex-col justify-between gap-4 rounded-xl border border-border bg-card p-4 shadow-xs">
      <div className="flex flex-col gap-2">
        <div className="flex items-start gap-2.5">
          {brandItems.length > 0 ? (
            <span className="mt-0.5 shrink-0">
              <BrandStack brands={brandItems} />
            </span>
          ) : (
            <span className="mt-0.5 flex size-6 shrink-0 items-center justify-center rounded-md bg-primary-subtle text-primary-text">
              <CoachStepGlyph visual={card.visual} />
            </span>
          )}
          <div className="min-w-0 flex-1">
            <h3 className="text-sm leading-snug font-semibold text-foreground">{card.title}</h3>
            <p className="mt-1 text-xs leading-relaxed text-muted-foreground">{card.description}</p>
          </div>
        </div>
      </div>

      {card.kind === 'question' && choices.length > 0 ? (
        <div className="flex flex-wrap items-center gap-2">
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
          <Button variant="ghost" size="sm" disabled={busy} onClick={onDismiss}>
            Skip
          </Button>
        </div>
      ) : choices.length > 0 ? (
        <div className="flex flex-wrap items-center gap-2">
          <Popover open={popoverOpen} onOpenChange={setPopoverOpen}>
            <PopoverTrigger render={<Button variant="default" size="sm" disabled={busy} />}>
              {card.ctaLabel ?? 'Choose action'}
            </PopoverTrigger>
            <PopoverContent size="app-actions" side="bottom" align="start" sideOffset={8}>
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
        <div className="flex flex-wrap items-center gap-2">
          <Popover open={popoverOpen} onOpenChange={setPopoverOpen}>
            <PopoverTrigger render={<Button variant="default" size="sm" disabled={busy} />}>
              {card.ctaLabel ?? 'Pick channel'}
            </PopoverTrigger>
            <PopoverContent size="app-actions" side="bottom" align="start" sideOffset={8}>
              <CoachSlackBindPopoverBody
                workspaceId={workspaceId}
                agentId={card.action.agentId}
                agentName={card.action.agentName}
                onConnected={onRefresh}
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
        <div className="flex flex-wrap items-center gap-2">
          <Button variant="default" size="sm" disabled={busy} onClick={() => onDirectAction(card, card.action!)}>
            {card.ctaLabel ?? 'Open'}
          </Button>
          <Button variant="ghost" size="sm" disabled={busy} onClick={onDismiss}>
            Dismiss
          </Button>
        </div>
      ) : null}
    </article>
  );
}

export function WorkspaceHelloPage() {
  const { workspace } = workspaceRoute.useRouteContext();
  const navigate = useNavigate();
  const coach = useCoach(workspace.id);
  const [running, setRunning] = useState(false);

  const busy = coach.busy || running;
  const data = coach.state;

  const execute = (card: CoachCard, action: CoachAction) => {
    setRunning(true);
    void runCoachAction({
      workspaceId: workspace.id,
      workspaceSlug: workspace.slug,
      card,
      action,
      navigate,
      onAnswer: (fingerprint, suggestionId, topic, value) =>
        coach.answer(fingerprint, suggestionId, topic, value, { pauseSidebar: false }),
      onCloseMobile: () => {},
    }).finally(() => setRunning(false));
  };

  const handleChoice = (card: CoachCard, choice: CoachChoice) => {
    execute(card, choice.action);
  };

  const questions = data ? data.cards.filter(card => card.kind === 'question') : [];
  const actions = data ? data.cards.filter(card => card.kind === 'action') : [];
  const showStarter = data !== null && data.starter.length > 0 && data.progress.completed < data.progress.total;
  const hasAnyContent = showStarter || questions.length > 0 || actions.length > 0;

  return (
    <PageContent>
      <PageHeader
        title="For you"
        description="Questions, setup steps, and recommended actions tailored to your workspace."
      />

      {coach.loading ? (
        <div className="grid max-w-4xl gap-4 md:grid-cols-2">
          <Skeleton shape="panel" />
          <Skeleton shape="panel" />
        </div>
      ) : coach.readError || !data ? (
        <StatePanel
          kind="unavailable"
          title="Could not load suggestions"
          description="We ran into a problem reading your workspace suggestions. Try again in a moment."
        >
          <Button variant="outline" onClick={coach.refresh}>
            Try again
          </Button>
        </StatePanel>
      ) : (
        <div className="flex max-w-4xl flex-col gap-6">
          {coach.error && (
            <div
              role="alert"
              className="flex items-center justify-between gap-3 rounded-xl border border-border bg-card px-4 py-3 text-sm"
            >
              <span>{coach.error}</span>
              <Button size="sm" variant="ghost" onClick={coach.refresh}>
                Retry
              </Button>
            </div>
          )}

          {data.cooldownUntil && (
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border bg-card px-4 py-3 text-sm">
              <div className="flex items-center gap-2 text-muted-foreground">
                <ClockIcon size="sm" aria-hidden="true" />
                <span>
                  Sidebar suggestions are paused until{' '}
                  <strong className="font-medium text-foreground">{formatResumeTime(data.cooldownUntil)}</strong>. You
                  can still act on everything here anytime.
                </span>
              </div>
              <Button variant="outline" size="sm" disabled={busy} onClick={() => void coach.snooze(0)}>
                Resume in sidebar
              </Button>
            </div>
          )}

          {showStarter && (
            <section
              aria-label="Getting started"
              className="flex flex-col gap-3 rounded-xl border border-border bg-card p-5 shadow-xs"
            >
              <div className="flex items-center justify-between gap-3">
                <div className="flex items-center gap-2">
                  <span className="flex size-6 items-center justify-center rounded-md bg-primary-subtle text-primary-text">
                    <SparklesIcon size="sm" aria-hidden="true" />
                  </span>
                  <h2 className="text-base font-semibold text-foreground">Getting started</h2>
                </div>
                <Badge variant="secondary" size="chip">
                  {data.progress.completed}/{data.progress.total}
                </Badge>
              </div>
              <Progress
                value={data.progress.total > 0 ? Math.round((data.progress.completed / data.progress.total) * 100) : 0}
                aria-label="Setup progress"
              />
              <ul className="mt-1 flex flex-col gap-2">
                {data.starter.map(step => (
                  <HubStarterRow
                    key={step.id}
                    workspaceId={workspace.id}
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

          {questions.length > 0 && (
            <section aria-label="Quick questions" className="flex flex-col gap-3">
              <div className="flex items-center gap-2">
                <h2 className="text-base font-semibold text-foreground">Quick questions</h2>
                <Badge variant="secondary" size="chip">
                  {questions.length}
                </Badge>
              </div>
              <div className="grid gap-4 md:grid-cols-2">
                {questions.map(card => (
                  <HubCoachCard
                    key={card.fingerprint}
                    workspaceId={workspace.id}
                    card={card}
                    busy={busy}
                    onDirectAction={execute}
                    onSelectChoice={handleChoice}
                    onDismiss={() => void coach.dismiss(card.fingerprint, card.id, { pauseSidebar: false })}
                    onRefresh={coach.refresh}
                  />
                ))}
              </div>
            </section>
          )}

          {actions.length > 0 && (
            <section aria-label="Recommended next steps" className="flex flex-col gap-3">
              <div className="flex items-center gap-2">
                <h2 className="text-base font-semibold text-foreground">Recommended next steps</h2>
                <Badge variant="secondary" size="chip">
                  {actions.length}
                </Badge>
              </div>
              <div className="grid gap-4 md:grid-cols-2">
                {actions.map(card => (
                  <HubCoachCard
                    key={card.fingerprint}
                    workspaceId={workspace.id}
                    card={card}
                    busy={busy}
                    onDirectAction={execute}
                    onSelectChoice={handleChoice}
                    onDismiss={() => void coach.dismiss(card.fingerprint, card.id, { pauseSidebar: false })}
                    onRefresh={coach.refresh}
                  />
                ))}
              </div>
            </section>
          )}

          {!hasAnyContent && (
            <StatePanel
              kind="empty"
              title="You’re all caught up"
              description="No pending questions or recommendations right now. New next steps appear as you add agents, tables, workflows, or integrations."
            >
              <div className="flex flex-wrap justify-center gap-2">
                <Button
                  nativeButton={false}
                  render={<Link to="/$workspaceSlug" params={{ workspaceSlug: workspace.slug }} />}
                >
                  Open chat
                </Button>
                <Button
                  variant="outline"
                  nativeButton={false}
                  render={<Link to="/$workspaceSlug/integrations" params={{ workspaceSlug: workspace.slug }} />}
                >
                  Browse integrations
                </Button>
              </div>
            </StatePanel>
          )}
        </div>
      )}
    </PageContent>
  );
}
