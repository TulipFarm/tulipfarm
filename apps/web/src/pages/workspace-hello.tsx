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
  WarningIcon,
  WorkflowIcon,
} from '@tulipfarm/icons';
import type {
  CoachAction,
  CoachBriefingAsset,
  CoachCard,
  CoachChoice,
  CoachContext,
  CoachDirection,
  CoachLearnedPreference,
  CoachStep,
  CoachTeammateBriefing,
} from '@tulipfarm/recommendations/coach-contracts';
import { Badge } from '@tulipfarm/sprout/badge';
import { BrandStack, type Brand } from '@tulipfarm/sprout/brand-icon';
import { Button } from '@tulipfarm/sprout/button';
import { Card, CardContent, CardHeader } from '@tulipfarm/sprout/card';
import { PageContent } from '@tulipfarm/sprout/page-content';
import { PageHeader } from '@tulipfarm/sprout/page-header';
import { Popover, PopoverContent, PopoverTrigger } from '@tulipfarm/sprout/popover';
import { Progress } from '@tulipfarm/sprout/progress';
import { Skeleton, SkeletonGroup } from '@tulipfarm/sprout/skeleton';
import { Spinner } from '@tulipfarm/sprout/spinner';
import { StatePanel } from '@tulipfarm/sprout/state-panel';
import { runCoachAction } from '@/features/coach/coach-actions';
import { useCoach } from '@/features/coach/coach-api';
import { CoachSlackBindPopoverBody } from '@/features/coach/coach-slack-popover';
import { coachBrandNames, CoachBundleStrip, CoachPreviewPanel, CoachStepGlyph } from '@/features/coach/coach-visuals';
import { ChoiceCardsPopoverBody } from '@/features/coach/sidebar-coach';
import { workspaceRoute } from '@/router';

function formatResumeTime(iso: string): string {
  const date = new Date(iso);
  if (Number.isNaN(date.getTime())) return 'soon';
  return new Intl.DateTimeFormat(undefined, { hour: 'numeric', minute: '2-digit' }).format(date);
}

function formatRelativeTime(iso: string): string {
  const timestamp = new Date(iso).getTime();
  if (Number.isNaN(timestamp)) return 'recently';
  const diffSeconds = Math.max(0, Math.round((Date.now() - timestamp) / 1000));
  if (diffSeconds < 60) return 'just now';
  const diffMinutes = Math.round(diffSeconds / 60);
  if (diffMinutes < 60) return `${diffMinutes}m ago`;
  const diffHours = Math.round(diffMinutes / 60);
  if (diffHours < 24) return `${diffHours}h ago`;
  const diffDays = Math.round(diffHours / 24);
  return `${diffDays}d ago`;
}

const directionLabels: Record<CoachDirection, string> = {
  engineering: 'Engineering',
  marketing: 'Marketing',
  support: 'Support',
  operations: 'Operations',
};

function pluralize(count: number, singular: string, plural: string): string {
  return `${count} ${count === 1 ? singular : plural}`;
}

function connectedToolsList(connected: CoachContext['connected']): string[] {
  const names: string[] = [];
  if (connected.gmail) names.push('Gmail');
  if (connected.calendar) names.push('Calendar');
  if (connected.drive) names.push('Drive');
  if (connected.slack) names.push('Slack');
  if (connected.github) names.push('GitHub');
  return names;
}

function HelloPageSkeleton() {
  return (
    <SkeletonGroup label="Loading suggestions">
      <div className="flex flex-col gap-6" aria-hidden="true">
        <Card>
          <CardContent>
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="w-56">
                <Skeleton />
              </div>
              <div className="flex items-center gap-2">
                <div className="w-24">
                  <Skeleton />
                </div>
                <div className="w-32">
                  <Skeleton />
                </div>
              </div>
            </div>
          </CardContent>
        </Card>
        <div className="flex flex-col gap-3">
          <div className="w-44">
            <Skeleton />
          </div>
          <div className="grid auto-rows-fr gap-4 md:grid-cols-2 xl:grid-cols-3">
            {Array.from({ length: 6 }, (_, index) => (
              <Card key={index}>
                <CardHeader>
                  <div className="flex items-center gap-3">
                    <Skeleton shape="checkbox" />
                    <Skeleton shape="title" />
                  </div>
                </CardHeader>
                <CardContent>
                  <div className="flex flex-col gap-2">
                    <Skeleton />
                    <div className="w-3/4">
                      <Skeleton />
                    </div>
                  </div>
                </CardContent>
              </Card>
            ))}
          </div>
        </div>
      </div>
    </SkeletonGroup>
  );
}

function CoachStatusBar({
  context,
  cooldownUntil,
  busy,
  onResumeSidebar,
}: {
  context: CoachContext | undefined;
  cooldownUntil: string | null;
  busy: boolean;
  onResumeSidebar: () => void;
}) {
  const status = context?.recommendationsStatus ?? 'ready';
  const generating = status === 'pending' || status === 'running';
  const tools = context ? connectedToolsList(context.connected) : [];
  const countsSummary = context
    ? [
        pluralize(context.counts.agents, 'agent', 'agents'),
        pluralize(context.counts.tables, 'table', 'tables'),
        pluralize(context.counts.workflows, 'workflow', 'workflows'),
      ].join(' · ')
    : null;

  return (
    <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-border bg-card px-4 py-3 text-xs">
      <div className="flex flex-wrap items-center gap-2.5 text-muted-foreground">
        {generating ? (
          <>
            <Spinner size="sm" aria-hidden="true" />
            <span className="font-medium text-foreground">Generating fresh suggestions…</span>
          </>
        ) : cooldownUntil ? (
          <>
            <ClockIcon size="sm" aria-hidden="true" />
            <span>
              Sidebar paused until{' '}
              <strong className="font-medium text-foreground">{formatResumeTime(cooldownUntil)}</strong>
            </span>
            <Button variant="outline" size="sm" disabled={busy} onClick={onResumeSidebar}>
              Resume in sidebar
            </Button>
          </>
        ) : status === 'budget-paused' ? (
          <>
            <ClockIcon size="sm" aria-hidden="true" />
            <span className="font-medium text-foreground">Daily AI refresh limit reached</span>
            <span>Workspace checks stay active</span>
          </>
        ) : status === 'failed' ? (
          <>
            <span className="size-2 shrink-0 rounded-full bg-warning" aria-hidden="true" />
            <span className="font-medium text-foreground">Last AI check failed</span>
            <span>Try checking again</span>
          </>
        ) : (
          <>
            <span className="size-2 shrink-0 rounded-full bg-success" aria-hidden="true" />
            <span className="font-medium text-foreground">Coach active</span>
            {context?.lastUpdatedAt && <span>Updated {formatRelativeTime(context.lastUpdatedAt)}</span>}
          </>
        )}
      </div>

      {context && (
        <div className="flex flex-wrap items-center gap-1.5">
          {context.direction && (
            <Badge variant="secondary" size="chip">
              Focus: {directionLabels[context.direction]}
            </Badge>
          )}
          <Badge variant="secondary" size="chip">
            {tools.length > 0 ? tools.join(' · ') : 'No tools connected'}
          </Badge>
          {countsSummary && (
            <Badge variant="secondary" size="chip">
              {countsSummary}
            </Badge>
          )}
        </div>
      )}
    </div>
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
            {card.evidence && (
              <div className="mb-1.5">
                <Badge variant={card.category === 'graduation' ? 'info' : 'secondary'} size="chip">
                  {card.evidence}
                </Badge>
              </div>
            )}
            <h3 className="text-sm leading-snug font-semibold text-foreground">{card.title}</h3>
            <p className="mt-1 text-xs leading-relaxed text-muted-foreground">{card.description}</p>
          </div>
        </div>
        {card.bundle && <CoachBundleStrip steps={card.bundle.steps} />}
        {card.preview && <CoachPreviewPanel preview={card.preview} defaultOpen={card.preview.kind === 'live'} />}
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

function RememberedMemoryStrip({
  workspaceSlug,
  remembered,
}: {
  workspaceSlug: string;
  remembered: readonly CoachLearnedPreference[];
}) {
  if (remembered.length === 0) return null;
  return (
    <section
      aria-label="What Bud remembers"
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
  const { workspace } = workspaceRoute.useRouteContext();
  const navigate = useNavigate();
  const search = useLocation({ select: location => location.searchStr });
  const forcedState = import.meta.env.DEV ? new URLSearchParams(search).get('state') : null;
  const coach = useCoach(workspace.id);
  const [running, setRunning] = useState(false);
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
  const questions = data ? data.cards.filter(card => card.kind === 'question') : [];
  const actions = data ? data.cards.filter(card => card.kind === 'action') : [];
  const attentionCards = actions.filter(card => card.category === 'attention');
  const graduationCards = actions.filter(card => card.category === 'graduation');
  const systemCards = actions.filter(card => card.category === 'system');
  const recommendedCards = actions.filter(
    card => card.category !== 'attention' && card.category !== 'graduation' && card.category !== 'system',
  );
  const dismissed = data ? data.dismissed : [];
  const remembered = data ? data.remembered : [];
  const briefing = data ? data.briefing : null;
  const showStarter = data !== null && data.starter.length > 0 && data.progress.completed < data.progress.total;
  const hasCompletedStarter =
    data !== null && data.starter.length > 0 && data.progress.completed >= data.progress.total;
  const hasAnyActiveContent = briefing !== null || showStarter || questions.length > 0 || actions.length > 0;

  return (
    <div className="min-h-0 flex-1 overflow-auto">
      <PageContent>
        <PageHeader
          title="For you"
          description="Questions, setup steps, and recommended actions tailored to your workspace."
          actions={
            data ? (
              <Button
                variant="outline"
                size="sm"
                disabled={busy || isGenerating}
                onClick={() => void coach.triggerRefresh()}
              >
                {busy || isGenerating ? <Spinner aria-hidden="true" /> : <RefreshIcon size="sm" aria-hidden="true" />}
                {isGenerating ? 'Checking…' : 'Check for suggestions'}
              </Button>
            ) : undefined
          }
        />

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
          <div className="flex flex-col gap-6">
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

            <CoachStatusBar
              context={data.context}
              cooldownUntil={data.cooldownUntil}
              busy={busy}
              onResumeSidebar={() => void coach.snooze(0)}
            />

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

            <RememberedMemoryStrip workspaceSlug={workspace.slug} remembered={remembered} />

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
                onDismiss={() => void coach.dismiss(briefing.fingerprint, 'teammate-briefing', { pauseSidebar: false })}
              />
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
                  value={
                    data.progress.total > 0 ? Math.round((data.progress.completed / data.progress.total) * 100) : 0
                  }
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

            {attentionCards.length > 0 && (
              <section aria-label="Needs attention" className="flex flex-col gap-3">
                <div className="flex items-center gap-2">
                  <span className="flex size-5 items-center justify-center text-warning">
                    <WarningIcon size="sm" aria-hidden="true" />
                  </span>
                  <h2 className="text-base font-semibold text-foreground">Needs attention</h2>
                  <Badge variant="warning" size="chip">
                    {attentionCards.length}
                  </Badge>
                </div>
                <div className="grid auto-rows-fr gap-4 md:grid-cols-2 xl:grid-cols-3">
                  {attentionCards.map(card => (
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

            {graduationCards.length > 0 && (
              <section aria-label="Ready to automate" className="flex flex-col gap-3">
                <div className="flex items-center gap-2">
                  <span className="flex size-5 items-center justify-center text-primary-text">
                    <SparklesIcon size="sm" aria-hidden="true" />
                  </span>
                  <h2 className="text-base font-semibold text-foreground">Ready to automate</h2>
                  <Badge variant="info" size="chip">
                    {graduationCards.length}
                  </Badge>
                </div>
                <div className="grid auto-rows-fr gap-4 md:grid-cols-2 xl:grid-cols-3">
                  {graduationCards.map(card => (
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

            {questions.length > 0 && (
              <section aria-label="Quick questions" className="flex flex-col gap-3">
                <div className="flex items-center gap-2">
                  <h2 className="text-base font-semibold text-foreground">Quick questions</h2>
                  <Badge variant="secondary" size="chip">
                    {questions.length}
                  </Badge>
                </div>
                <div className="grid auto-rows-fr gap-4 md:grid-cols-2 xl:grid-cols-3">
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

            {systemCards.length > 0 && (
              <section aria-label="Ready-made systems" className="flex flex-col gap-3">
                <div className="flex items-center gap-2">
                  <span className="flex size-5 items-center justify-center text-primary-text">
                    <WorkflowIcon size="sm" aria-hidden="true" />
                  </span>
                  <h2 className="text-base font-semibold text-foreground">Ready-made systems</h2>
                  <Badge variant="secondary" size="chip">
                    {systemCards.length}
                  </Badge>
                </div>
                <div className="grid auto-rows-fr gap-4 md:grid-cols-2 xl:grid-cols-3">
                  {systemCards.map(card => (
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

            {recommendedCards.length > 0 && (
              <section aria-label="Recommended next steps" className="flex flex-col gap-3">
                <div className="flex items-center gap-2">
                  <h2 className="text-base font-semibold text-foreground">Recommended next steps</h2>
                  <Badge variant="secondary" size="chip">
                    {recommendedCards.length}
                  </Badge>
                </div>
                <div className="grid auto-rows-fr gap-4 md:grid-cols-2 xl:grid-cols-3">
                  {recommendedCards.map(card => (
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

            {!hasAnyActiveContent && (
              <StatePanel
                kind="empty"
                title={isGenerating ? 'Checking your workspace…' : 'You’re all caught up'}
                description={
                  isGenerating
                    ? 'Bud is reviewing your connected tools, agents, and tables for fresh recommendations.'
                    : 'No pending questions or recommendations right now. Check for fresh suggestions or start a chat with Bud.'
                }
              >
                <div className="flex flex-wrap justify-center gap-2">
                  <Button disabled={busy || isGenerating} onClick={() => void coach.triggerRefresh()}>
                    {busy || isGenerating ? (
                      <Spinner aria-hidden="true" />
                    ) : (
                      <RefreshIcon size="sm" aria-hidden="true" />
                    )}
                    {isGenerating ? 'Checking…' : 'Check for new suggestions'}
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

            {(hasCompletedStarter || dismissed.length > 0) && (
              <div className="flex flex-col gap-3 border-t border-border pt-4">
                {hasCompletedStarter && (
                  <section aria-label="Completed setup" className="flex flex-col gap-3">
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
                      <ul className="flex flex-col gap-2">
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
                  <section aria-label="Dismissed suggestions" className="flex flex-col gap-3">
                    <div className="flex items-center justify-between gap-2">
                      <Button variant="ghost" size="sm" onClick={() => setShowDismissed(current => !current)}>
                        {showDismissed ? (
                          <ChevronDownIcon size="sm" aria-hidden="true" />
                        ) : (
                          <ChevronRightIcon size="sm" aria-hidden="true" />
                        )}
                        Dismissed suggestions ({dismissed.length})
                      </Button>
                    </div>
                    {showDismissed && (
                      <ul className="flex flex-col gap-2">
                        {dismissed.map(card => (
                          <li
                            key={card.fingerprint}
                            className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-border/70 bg-card/60 px-3.5 py-2.5"
                          >
                            <div className="min-w-0 flex-1">
                              <p className="truncate text-sm font-medium text-foreground">{card.title}</p>
                              <p className="truncate text-xs text-muted-foreground">{card.description}</p>
                            </div>
                            <Button
                              variant="outline"
                              size="sm"
                              disabled={busy}
                              onClick={() => void coach.restore(card.fingerprint)}
                            >
                              Restore
                            </Button>
                          </li>
                        ))}
                      </ul>
                    )}
                  </section>
                )}
              </div>
            )}
          </div>
        )}
      </PageContent>
    </div>
  );
}
