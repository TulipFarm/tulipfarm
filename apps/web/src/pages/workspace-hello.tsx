import { useEffect, useState } from 'react';
import { Link, useLocation, useNavigate } from '@tanstack/react-router';
import {
  CheckCircleIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  ClockIcon,
  CloseIcon,
  RefreshIcon,
  SparklesIcon,
} from '@tulipfarm/icons';
import type {
  CoachAction,
  CoachBriefingAsset,
  CoachCard,
  CoachChoice,
  CoachLearnedPreference,
  CoachStep,
  CoachTeammateBriefing,
} from '@tulipfarm/recommendations/coach-contracts';
import { Badge } from '@tulipfarm/sprout/badge';
import { BrandStack, type Brand } from '@tulipfarm/sprout/brand-icon';
import { Button } from '@tulipfarm/sprout/button';
import { PageContent } from '@tulipfarm/sprout/page-content';
import { PageHeader } from '@tulipfarm/sprout/page-header';
import { Popover, PopoverContent, PopoverTrigger } from '@tulipfarm/sprout/popover';
import { Progress } from '@tulipfarm/sprout/progress';
import { Skeleton, SkeletonGroup } from '@tulipfarm/sprout/skeleton';
import { Spinner } from '@tulipfarm/sprout/spinner';
import { StatePanel } from '@tulipfarm/sprout/state-panel';
import { useAssistantName } from '@/features/chat/bud-context';
import { runCoachAction } from '@/features/coach/coach-actions';
import { useCoach } from '@/features/coach/coach-api';
import { partitionCoachFeed } from '@/features/coach/coach-feed';
import { CoachSlackBindPopoverBody } from '@/features/coach/coach-slack-popover';
import { coachBrandNames, CoachBundleStrip, CoachStepGlyph } from '@/features/coach/coach-visuals';
import { ChoiceCardsPopoverBody } from '@/features/coach/sidebar-coach';
import { AttentionList, useAttention } from '@/features/inbox/inbox-list';
import { InboxPushPrompt } from '@/features/inbox/inbox-push-prompt';
import { workspaceRoute } from '@/router';

function formatResumeTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return 'soon';
  return new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' }).format(date);
}

function pluralize(count: number, singular: string, plural: string): string {
  return `${count} ${count === 1 ? singular : plural}`;
}

function HelloPageSkeleton() {
  return (
    <SkeletonGroup label="Loading inbox">
      <div className="flex flex-col gap-6" aria-hidden="true">
        <div className="w-32">
          <Skeleton />
        </div>
        <div className="divide-y divide-border rounded-xl border border-border bg-card">
          {Array.from({ length: 4 }, (_, index) => (
            <div key={index} className="flex items-center justify-between gap-4 px-4 py-3.5">
              <div className="flex min-w-0 flex-1 items-center gap-3">
                <Skeleton shape="checkbox" />
                <div className="flex flex-1 flex-col gap-1.5">
                  <Skeleton shape="title" />
                  <div className="w-2/3">
                    <Skeleton />
                  </div>
                </div>
              </div>
              <div className="w-24">
                <Skeleton />
              </div>
            </div>
          ))}
        </div>
      </div>
    </SkeletonGroup>
  );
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
      <li className="flex items-center justify-between gap-3 px-4 py-2.5 text-sm text-muted-foreground">
        <div className="flex min-w-0 items-center gap-3">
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
    <li className="flex flex-col gap-2.5 px-4 py-3 sm:flex-row sm:items-center sm:justify-between sm:gap-3">
      <div className="flex min-w-0 flex-1 items-start gap-3 sm:items-center">
        <span className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-md bg-muted text-muted-foreground sm:mt-0">
          <CoachStepGlyph visual={step.card.visual} brands={step.card.brands} />
        </span>
        <div className="min-w-0">
          <p className="text-sm font-medium text-foreground sm:truncate">{step.label}</p>
          <p className="text-xs leading-relaxed text-muted-foreground sm:truncate">{step.card.description}</p>
        </div>
      </div>

      <div className="flex shrink-0 items-center pl-10 sm:pl-0">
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
      </div>
    </li>
  );
}

function HubCoachRow({
  workspaceId,
  card,
  busy,
  emphasis = 'suggestion',
  onDirectAction,
  onSelectChoice,
  onDismiss,
  onRefresh,
}: {
  workspaceId: string;
  card: CoachCard;
  busy: boolean;
  emphasis?: 'action' | 'suggestion';
  onDirectAction: (card: CoachCard, action: CoachAction) => void;
  onSelectChoice: (card: CoachCard, choice: CoachChoice) => void;
  onDismiss: () => void;
  onRefresh: () => void;
}) {
  const [popoverOpen, setPopoverOpen] = useState(false);
  const [previewOpen, setPreviewOpen] = useState(card.preview?.kind === 'live');
  const brandItems = card.brands.map(brand => ({
    brand: brand satisfies Brand,
    name: coachBrandNames(brand),
  }));
  const choices = card.choices ?? [];
  const actionVariant = emphasis === 'action' || card.category === 'graduation' ? 'default' : 'outline';

  return (
    <li className="flex flex-col gap-2.5 px-4 py-3.5">
      <div className="flex flex-col gap-2.5 sm:flex-row sm:items-start sm:justify-between sm:gap-3">
        <div className="flex min-w-0 flex-1 items-start gap-3">
          {brandItems.length > 0 ? (
            <span className="mt-0.5 shrink-0">
              <BrandStack brands={brandItems} />
            </span>
          ) : (
            <span
              className={
                emphasis === 'action'
                  ? 'mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-md bg-warning/15 text-warning'
                  : 'mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-md bg-muted text-muted-foreground'
              }
            >
              <CoachStepGlyph visual={card.visual} />
            </span>
          )}
          <div className="min-w-0 flex-1">
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
              <h3 className="text-sm font-medium text-foreground">{card.title}</h3>
              {card.evidence && card.category !== 'graduation' && (
                <Badge variant="secondary" size="chip">
                  {card.evidence}
                </Badge>
              )}
            </div>
            <p className="mt-0.5 text-xs leading-relaxed text-muted-foreground">
              {card.category === 'graduation' && card.evidence ? card.evidence : card.description}
            </p>
          </div>
        </div>

        {card.kind !== 'question' && (
          <div className="flex shrink-0 flex-wrap items-center gap-1.5 pl-10 sm:pl-0">
            {choices.length > 0 ? (
              <Popover open={popoverOpen} onOpenChange={setPopoverOpen}>
                <PopoverTrigger render={<Button variant={actionVariant} size="sm" disabled={busy} />}>
                  {card.ctaLabel ?? 'Choose'}
                </PopoverTrigger>
                <PopoverContent size="app-actions" side="bottom" align="end" sideOffset={8}>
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
            ) : card.action?.kind === 'bind-slack' ? (
              <Popover open={popoverOpen} onOpenChange={setPopoverOpen}>
                <PopoverTrigger render={<Button variant={actionVariant} size="sm" disabled={busy} />}>
                  {card.ctaLabel ?? 'Pick channel'}
                </PopoverTrigger>
                <PopoverContent size="app-actions" side="bottom" align="end" sideOffset={8}>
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
            ) : card.action ? (
              <Button
                variant={actionVariant}
                size="sm"
                disabled={busy}
                onClick={() => onDirectAction(card, card.action!)}
              >
                {card.ctaLabel ?? 'Open'}
              </Button>
            ) : null}
            {card.preview && (
              <Button
                variant="ghost"
                size="sm"
                aria-expanded={previewOpen}
                onClick={() => setPreviewOpen(current => !current)}
              >
                {previewOpen ? 'Hide sample' : 'Sample'}
                {previewOpen ? (
                  <ChevronDownIcon size="xs" aria-hidden="true" />
                ) : (
                  <ChevronRightIcon size="xs" aria-hidden="true" />
                )}
              </Button>
            )}
            <Button
              variant="ghost"
              size="icon-sm"
              aria-label={`Dismiss ${card.title}`}
              title="Dismiss"
              disabled={busy}
              onClick={onDismiss}
            >
              <CloseIcon size="xs" aria-hidden="true" />
            </Button>
          </div>
        )}
      </div>

      {card.bundle && (
        <div className="pl-10">
          <CoachBundleStrip steps={card.bundle.steps} />
        </div>
      )}
      {card.preview && previewOpen && (
        <div className="flex flex-col gap-1.5 rounded-lg border border-border/70 bg-muted/30 p-2.5 text-xs sm:ml-10">
          <div className="flex flex-wrap items-center gap-1.5">
            <Badge variant={card.preview.kind === 'live' ? 'success' : 'secondary'} size="chip">
              {card.preview.kind === 'live' ? 'Live 7-day sample' : 'Dry-run sample'}
            </Badge>
            <span className="text-muted-foreground">{card.preview.sourceLabel}</span>
          </div>
          <p className="text-muted-foreground">{card.preview.summary}</p>
          {card.preview.items.length > 0 && (
            <ul className="flex flex-col gap-1">
              {card.preview.items.map(item => (
                <li
                  key={`${item.title}-${item.meta ?? ''}`}
                  className="flex items-start justify-between gap-2 rounded-md border border-border/60 bg-card px-2 py-1"
                >
                  <div className="min-w-0 flex-1">
                    <p className="truncate font-medium text-foreground">{item.title}</p>
                    {item.subtitle && <p className="truncate text-muted-foreground">{item.subtitle}</p>}
                  </div>
                  {item.meta && <span className="shrink-0 text-muted-foreground">{item.meta}</span>}
                </li>
              ))}
            </ul>
          )}
        </div>
      )}

      {card.kind === 'question' && choices.length > 0 && (
        <div className="flex flex-wrap items-center gap-1.5 pl-10">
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
      )}
    </li>
  );
}

function RememberedMemoryStrip({
  workspaceSlug,
  remembered,
}: {
  workspaceSlug: string;
  remembered: readonly CoachLearnedPreference[];
}) {
  const assistantName = useAssistantName();
  if (remembered.length === 0) return null;
  return (
    <section
      aria-label={`What ${assistantName} remembers`}
      className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border bg-card px-4 py-3 text-xs"
    >
      <div className="flex min-w-0 flex-wrap items-center gap-2">
        <span className="flex items-center gap-1.5 font-medium text-foreground">
          <span className="text-success">
            <CheckCircleIcon size="sm" aria-hidden="true" />
          </span>
          Remembered in Keep
        </span>
        {remembered.map(item => (
          <Badge key={item.topic} variant="secondary" size="chip">
            {item.label}: {item.value.length > 48 ? `${item.value.slice(0, 47)}…` : item.value}
          </Badge>
        ))}
      </div>
      <Button
        variant="ghost"
        size="sm"
        nativeButton={false}
        render={<Link to="/$workspaceSlug/settings/assistant" params={{ workspaceSlug }} />}
      >
        Edit memory
      </Button>
    </section>
  );
}

function briefingAssetAction(asset: CoachBriefingAsset): CoachAction {
  return {
    kind: 'open',
    destination: asset.kind === 'agent' ? 'agents' : asset.kind === 'table' ? 'tables' : 'workflows',
    entityId: asset.id,
  };
}

function TeammateBriefingCard({
  workspaceName,
  briefing,
  busy,
  onRunPrompt,
  onOpenAsset,
  onDismiss,
}: {
  workspaceName: string;
  briefing: CoachTeammateBriefing;
  busy: boolean;
  onRunPrompt: (prompt: string) => void;
  onOpenAsset: (asset: CoachBriefingAsset) => void;
  onDismiss: () => void;
}) {
  return (
    <section
      aria-label="Team workspace briefing"
      className="flex flex-col gap-3 rounded-xl border border-border bg-card p-5 shadow-xs"
    >
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="flex min-w-0 items-start gap-2.5">
          <span className="mt-0.5 flex size-7 shrink-0 items-center justify-center rounded-md bg-primary-subtle text-primary-text">
            <CoachStepGlyph visual="team" />
          </span>
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <h2 className="text-base font-semibold text-foreground">Welcome to {workspaceName}</h2>
              <Badge variant="secondary" size="chip">
                {pluralize(briefing.activeMemberCount, 'teammate', 'teammates')}
              </Badge>
            </div>
            <p className="mt-1 text-sm leading-relaxed text-muted-foreground">{briefing.summary}</p>
          </div>
        </div>
        <Button variant="ghost" size="sm" disabled={busy} onClick={onDismiss}>
          Dismiss
        </Button>
      </div>

      {briefing.highlights.length > 0 && (
        <div className="flex flex-wrap items-center gap-2">
          {briefing.highlights.map(asset => (
            <Button
              key={`${asset.kind}:${asset.id}`}
              variant="outline"
              size="sm"
              disabled={busy}
              onClick={() => onOpenAsset(asset)}
            >
              <CoachStepGlyph visual={asset.kind} />
              {asset.name}
            </Button>
          ))}
        </div>
      )}

      <div className="flex flex-wrap items-center gap-2">
        <Button variant="default" size="sm" disabled={busy} onClick={() => onRunPrompt(briefing.topPrompt)}>
          <SparklesIcon size="sm" aria-hidden="true" />
          Get 60-second briefing
        </Button>
      </div>
    </section>
  );
}

export function WorkspaceHelloPage() {
  const assistantName = useAssistantName();
  const { workspace } = workspaceRoute.useRouteContext();
  const navigate = useNavigate();
  const search = useLocation({ select: location => location.searchStr });
  const forcedState = import.meta.env.DEV ? new URLSearchParams(search).get('state') : null;
  const coach = useCoach(workspace.id);
  const [running, setRunning] = useState(false);
  const [starterExpanded, setStarterExpanded] = useState(false);
  const [showAllSuggestions, setShowAllSuggestions] = useState(false);
  const [showQuestions, setShowQuestions] = useState(false);
  const [showCompletedSetup, setShowCompletedSetup] = useState(false);
  const [showDismissed, setShowDismissed] = useState(false);
  const [rememberedNotice, setRememberedNotice] = useState<{ label: string; value: string } | null>(null);

  useEffect(() => {
    if (!rememberedNotice) return;
    const timer = window.setTimeout(() => setRememberedNotice(null), 6000);
    return () => window.clearTimeout(timer);
  }, [rememberedNotice]);

  const busy = coach.busy || running;
  const isLoading = forcedState === 'loading' || coach.loading;
  const isError = forcedState === 'error' || (!isLoading && (coach.readError || !coach.state));
  const data = isLoading || isError ? null : coach.state;

  const execute = (card: CoachCard, action: CoachAction, choiceLabel?: string) => {
    setRunning(true);
    void runCoachAction({
      workspaceId: workspace.id,
      workspaceSlug: workspace.slug,
      card,
      action,
      navigate,
      onAnswer: async (fingerprint, suggestionId, topic, value) => {
        const next = await coach.answer(fingerprint, suggestionId, topic, value, { pauseSidebar: false });
        if (next) {
          const saved = next.remembered.find(item => item.topic === topic);
          setRememberedNotice({
            label: saved?.label ?? card.title,
            value: choiceLabel ?? saved?.value ?? value,
          });
        }
        return next;
      },
      onCloseMobile: () => {},
    }).finally(() => setRunning(false));
  };

  const handleChoice = (card: CoachCard, choice: CoachChoice) => {
    execute(card, choice.action, choice.label);
  };

  const isGenerating =
    data?.context?.recommendationsStatus === 'pending' || data?.context?.recommendationsStatus === 'running';
  const { remainingStarterSteps, attentionCards: cards, suggestionCards, questionCards } = partitionCoachFeed(data);
  const queue = useAttention(workspace.id, cards);
  const { read: inbox, attentionCards, visible: hasNeedsAction } = queue;
  const visibleSuggestions = showAllSuggestions ? suggestionCards : suggestionCards.slice(0, 1);
  const hiddenSuggestionsCount = Math.max(0, suggestionCards.length - visibleSuggestions.length);
  const dismissed = data ? data.dismissed : [];
  const remembered = data ? data.remembered : [];
  const briefing = data ? data.briefing : null;
  const remainingStarter = remainingStarterSteps.length;
  const showStarter = data !== null && data.starter.length > 0 && remainingStarter > 0;
  const hasCompletedStarter =
    data !== null && data.starter.length > 0 && data.progress.completed >= data.progress.total;
  const suggestionsCount = suggestionCards.length;
  const hasSuggestions = briefing !== null || showStarter || suggestionCards.length > 0;
  const hasAnyActiveContent = hasNeedsAction || hasSuggestions || questionCards.length > 0;

  const refreshAll = () => {
    void inbox.refresh();
    void queue.code.refresh();
    void coach.triggerRefresh();
  };

  return (
    <div className="min-h-0 flex-1 overflow-auto">
      <PageContent>
        <div className="mx-auto flex w-full max-w-3xl flex-col gap-7 pb-20">
          <PageHeader
            title="Inbox"
            actions={
              <Button variant="ghost" size="sm" disabled={busy || isGenerating} onClick={refreshAll}>
                {busy || isGenerating ? <Spinner aria-hidden="true" /> : <RefreshIcon size="sm" aria-hidden="true" />}
                {isGenerating ? 'Checking…' : 'Refresh'}
              </Button>
            }
          />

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

          {data?.cooldownUntil && (
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border bg-card px-4 py-2.5 text-xs text-muted-foreground">
              <div className="flex items-center gap-2">
                <ClockIcon size="sm" aria-hidden="true" />
                <span>
                  Suggestions snoozed until{' '}
                  <strong className="font-medium text-foreground">{formatResumeTime(data.cooldownUntil)}</strong>
                </span>
              </div>
              <Button variant="outline" size="sm" disabled={busy} onClick={() => void coach.snooze(0)}>
                Resume
              </Button>
            </div>
          )}

          {rememberedNotice && (
            <div
              role="status"
              className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border bg-card px-4 py-3 text-sm"
            >
              <div className="flex min-w-0 items-center gap-2">
                <span className="shrink-0 text-success">
                  <CheckCircleIcon size="md" aria-hidden="true" />
                </span>
                <span className="font-medium text-foreground">Remembered in Keep</span>
                <span className="truncate text-muted-foreground">
                  {rememberedNotice.label}: {rememberedNotice.value}
                </span>
              </div>
              <div className="flex items-center gap-1.5">
                <Button
                  variant="outline"
                  size="sm"
                  nativeButton={false}
                  render={<Link to="/$workspaceSlug/settings/assistant" params={{ workspaceSlug: workspace.slug }} />}
                >
                  Edit memory
                </Button>
                <Button
                  variant="ghost"
                  size="icon-xs"
                  aria-label="Dismiss memory notice"
                  onClick={() => setRememberedNotice(null)}
                >
                  <CloseIcon size="xs" aria-hidden="true" />
                </Button>
              </div>
            </div>
          )}

          <InboxPushPrompt workspaceId={workspace.id} />
          {hasNeedsAction && (
            <AttentionList queue={queue} workspaceId={workspace.id} workspaceSlug={workspace.slug}>
              {attentionCards.length > 0 && (
                <ul className="divide-y divide-border rounded-xl border border-border bg-card">
                  {attentionCards.map(card => (
                    <HubCoachRow
                      key={card.fingerprint}
                      workspaceId={workspace.id}
                      card={card}
                      busy={busy}
                      emphasis="action"
                      onDirectAction={execute}
                      onSelectChoice={handleChoice}
                      onDismiss={() => void coach.dismiss(card.fingerprint, card.id, { pauseSidebar: false })}
                      onRefresh={coach.refresh}
                    />
                  ))}
                </ul>
              )}
            </AttentionList>
          )}

          {isLoading ? (
            <HelloPageSkeleton />
          ) : isError || !data ? (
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
            <>
              <RememberedMemoryStrip workspaceSlug={workspace.slug} remembered={remembered} />

              {hasSuggestions && (
                <section aria-label="Suggestions" className="flex flex-col gap-3">
                  <div className="flex items-center gap-2 px-0.5">
                    <span className="flex size-4 items-center justify-center text-muted-foreground">
                      <SparklesIcon size="sm" aria-hidden="true" />
                    </span>
                    <h2 className="text-sm font-semibold text-foreground">Suggestions</h2>
                    {suggestionsCount > 0 && (
                      <Badge variant="secondary" size="chip">
                        {suggestionsCount}
                      </Badge>
                    )}
                  </div>

                  {visibleSuggestions.length > 0 && (
                    <div className="flex flex-col gap-2">
                      <ul className="divide-y divide-border rounded-xl border border-border bg-card">
                        {visibleSuggestions.map(card => (
                          <HubCoachRow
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
                      </ul>
                      {suggestionCards.length > 1 && (
                        <div className="flex justify-start">
                          <Button
                            variant="ghost"
                            size="sm"
                            aria-expanded={showAllSuggestions}
                            onClick={() => setShowAllSuggestions(current => !current)}
                          >
                            {showAllSuggestions ? 'Show less' : `Show ${hiddenSuggestionsCount} more`}
                          </Button>
                        </div>
                      )}
                    </div>
                  )}
                  {briefing && (
                    <TeammateBriefingCard
                      workspaceName={workspace.name}
                      briefing={briefing}
                      busy={busy}
                      onRunPrompt={prompt => {
                        void navigate({
                          to: '/$workspaceSlug',
                          params: { workspaceSlug: workspace.slug },
                          search: { prompt },
                        });
                      }}
                      onOpenAsset={asset => {
                        const action = briefingAssetAction(asset);
                        void runCoachAction({
                          workspaceId: workspace.id,
                          workspaceSlug: workspace.slug,
                          card: {
                            id: `briefing-${asset.id}`,
                            fingerprint: briefing.fingerprint,
                            kind: 'action',
                            title: asset.name,
                            description: briefing.summary,
                            visual: asset.kind,
                            brands: [],
                            action,
                          },
                          action,
                          navigate,
                          onAnswer: (fingerprint, suggestionId, topic, value) =>
                            coach.answer(fingerprint, suggestionId, topic, value, { pauseSidebar: false }),
                          onCloseMobile: () => {},
                        });
                      }}
                      onDismiss={() =>
                        void coach.dismiss(briefing.fingerprint, 'teammate-briefing', { pauseSidebar: false })
                      }
                    />
                  )}

                  {showStarter && (
                    <section aria-label="Getting started" className="flex flex-col gap-2">
                      <div className="flex items-center justify-between gap-3 py-2">
                        <h2 className="flex flex-wrap items-center gap-2 text-sm font-semibold">
                          Getting started
                          <span className="text-xs font-normal text-muted-foreground">
                            {data.progress.completed}/{data.progress.total} done
                          </span>
                        </h2>
                        <div className="mr-1.5 w-16 shrink-0 sm:w-24">
                          <Progress
                            value={
                              data.progress.total > 0
                                ? Math.round((data.progress.completed / data.progress.total) * 100)
                                : 0
                            }
                            aria-label="Setup progress"
                          />
                        </div>
                      </div>
                      <ul className="divide-y divide-border rounded-xl border border-border bg-card">
                        {(starterExpanded ? remainingStarterSteps : remainingStarterSteps.slice(0, 1)).map(step => (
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
                      {remainingStarter > 1 && (
                        <div>
                          <Button
                            variant="ghost"
                            size="sm"
                            aria-expanded={starterExpanded}
                            onClick={() => setStarterExpanded(current => !current)}
                          >
                            {starterExpanded ? 'Show less' : `Show ${remainingStarter - 1} more`}
                          </Button>
                        </div>
                      )}
                    </section>
                  )}
                </section>
              )}

              {!hasAnyActiveContent && inbox.state.kind === 'ready' && (
                <StatePanel
                  kind="empty"
                  title={isGenerating ? 'Checking your workspace…' : 'You’re all caught up'}
                  description={
                    isGenerating
                      ? `${assistantName} is reviewing your connected tools, agents, and tables for fresh suggestions.`
                      : 'No approvals, alerts, or suggestions waiting right now.'
                  }
                >
                  <div className="flex flex-wrap justify-center gap-2">
                    <Button disabled={busy || isGenerating} onClick={refreshAll}>
                      {busy || isGenerating ? (
                        <Spinner aria-hidden="true" />
                      ) : (
                        <RefreshIcon size="sm" aria-hidden="true" />
                      )}
                      {isGenerating ? 'Checking…' : 'Check for suggestions'}
                    </Button>
                    <Button
                      variant="outline"
                      nativeButton={false}
                      render={<Link to="/$workspaceSlug" params={{ workspaceSlug: workspace.slug }} />}
                    >
                      Open chat
                    </Button>
                  </div>
                </StatePanel>
              )}

              {(questionCards.length > 0 || hasCompletedStarter || dismissed.length > 0) && (
                <div className="flex flex-col gap-3 border-t border-border pt-4">
                  {questionCards.length > 0 && (
                    <section aria-label={`Personalize ${assistantName}`} className="flex flex-col gap-2.5">
                      <h2 className="flex items-center gap-2 text-sm font-semibold">
                        Personalize {assistantName}
                        <Badge variant="secondary" size="chip">
                          {questionCards.length}
                        </Badge>
                      </h2>
                      <ul className="divide-y divide-border rounded-xl border border-border bg-card">
                        {(showQuestions ? questionCards : questionCards.slice(0, 1)).map(card => (
                          <HubCoachRow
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
                      </ul>
                      {questionCards.length > 1 && (
                        <div>
                          <Button
                            variant="ghost"
                            size="sm"
                            aria-expanded={showQuestions}
                            onClick={() => setShowQuestions(current => !current)}
                          >
                            {showQuestions ? 'Show less' : `Show ${questionCards.length - 1} more`}
                          </Button>
                        </div>
                      )}
                    </section>
                  )}

                  {hasCompletedStarter && (
                    <section aria-label="Completed setup" className="flex flex-col gap-2.5">
                      <div className="flex items-center justify-between gap-2">
                        <Button variant="ghost" size="sm" onClick={() => setShowCompletedSetup(current => !current)}>
                          {showCompletedSetup ? (
                            <ChevronDownIcon size="sm" aria-hidden="true" />
                          ) : (
                            <ChevronRightIcon size="sm" aria-hidden="true" />
                          )}
                          Setup checklist ({data.progress.completed}/{data.progress.total} complete)
                        </Button>
                      </div>
                      {showCompletedSetup && (
                        <ul className="divide-y divide-border rounded-xl border border-border bg-card">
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
                      )}
                    </section>
                  )}

                  {dismissed.length > 0 && (
                    <section aria-label="Dismissed suggestions" className="flex flex-col gap-2.5">
                      <div className="flex items-center justify-between gap-2">
                        <Button variant="ghost" size="sm" onClick={() => setShowDismissed(current => !current)}>
                          {showDismissed ? (
                            <ChevronDownIcon size="sm" aria-hidden="true" />
                          ) : (
                            <ChevronRightIcon size="sm" aria-hidden="true" />
                          )}
                          Dismissed ({dismissed.length})
                        </Button>
                      </div>
                      {showDismissed && (
                        <ul className="divide-y divide-border rounded-xl border border-border bg-card">
                          {dismissed.map(card => (
                            <li
                              key={card.fingerprint}
                              className="flex flex-col gap-2.5 px-4 py-3 sm:flex-row sm:items-center sm:justify-between sm:gap-3"
                            >
                              <div className="min-w-0 flex-1">
                                <p className="text-sm font-medium text-foreground sm:truncate">{card.title}</p>
                                <p className="text-xs text-muted-foreground sm:truncate">{card.description}</p>
                              </div>
                              <div className="shrink-0">
                                <Button
                                  variant="outline"
                                  size="sm"
                                  disabled={busy}
                                  onClick={() => void coach.restore(card.fingerprint)}
                                >
                                  Restore
                                </Button>
                              </div>
                            </li>
                          ))}
                        </ul>
                      )}
                    </section>
                  )}
                </div>
              )}
            </>
          )}
          <AttentionList activityOnly queue={queue} workspaceId={workspace.id} workspaceSlug={workspace.slug} />
        </div>
      </PageContent>
    </div>
  );
}
