import { useMemo, type ReactNode } from 'react';
import { Link } from '@tanstack/react-router';
import type {
  OperationOverviewItem,
  OperationsAttentionItem,
  OperationsOverview,
} from '@tulipfarm/workflows/contracts';
import { AlertCircleIcon, ChevronRightIcon, ClockIcon, MessageEditIcon, RepeatIcon } from '@tulipfarm/icons';
import { Badge } from '@tulipfarm/sprout/badge';
import { Status, type StatusState } from '@tulipfarm/sprout/status';
import { useAssistantName } from '@/features/chat/bud-context';
import { SuggestionCard, SuggestionGrid, type SuggestionTone } from '@/components/chat-suggestions';
import { pickHomeGreeting } from '@/features/chat/greeting';
import { workspaceRoute } from '@/router';

const MAX_HOME_CARDS = 3;
const MAX_VISIBLE_OPERATIONS = 5;

function operationStatus(item: OperationOverviewItem): {
  state: StatusState;
  text: string;
  textClass: string;
} {
  if (item.blocked24h > 0) return { state: 'error', text: `${item.blocked24h} blocked`, textClass: 'text-destructive' };
  if (item.lastRunStatus === 'failed' || item.lastRunStatus === 'blocked')
    return { state: 'error', text: item.enabled ? 'Within policy' : 'Draft', textClass: 'text-muted-foreground' };
  if (item.waiting24h > 0)
    return { state: 'warning', text: `${item.waiting24h} waiting`, textClass: 'text-foreground' };
  if (item.lastRunStatus === 'waiting')
    return { state: 'warning', text: item.enabled ? 'Within policy' : 'Draft', textClass: 'text-muted-foreground' };
  if (item.runningNow > 0)
    return { state: 'running', text: `${item.runningNow} running`, textClass: 'text-foreground' };
  if (item.lastRunStatus === 'running')
    return { state: 'running', text: item.enabled ? 'Within policy' : 'Draft', textClass: 'text-muted-foreground' };
  if (!item.enabled) return { state: 'paused', text: 'Draft', textClass: 'text-muted-foreground' };
  return {
    state: 'success',
    text: item.runs24h === 0 ? 'Idle' : 'Within policy',
    textClass: 'text-muted-foreground',
  };
}

interface HomeCard {
  id: string;
  kind: string;
  label: string;
  tone: SuggestionTone;
  icon: ReactNode;
  trailing?: ReactNode;
  prompt: string;
}

function summarizeAttention(items: OperationsAttentionItem[]): HomeCard[] {
  const cards: HomeCard[] = [];
  const blocked = items.filter(item => item.kind === 'blocked');
  const decisions = items.filter(item => item.kind === 'waiting');

  if (blocked.length === 1) {
    const first = blocked[0]!;
    cards.push({
      id: first.id,
      kind: first.workflowName,
      label: `Unblock failed ${first.workflowName.toLowerCase()} run`,
      tone: 'warning',
      icon: <AlertCircleIcon size="md" />,
      trailing: <Badge variant="destructive">Blocked</Badge>,
      prompt: `Diagnose why the "${first.workflowName}" run failed (${first.summary}) and help me unblock it.`,
    });
  } else if (blocked.length > 1) {
    cards.push({
      id: 'blocked-group',
      kind: 'Active operations',
      label: `Unblock ${blocked.length} failed operation runs`,
      tone: 'warning',
      icon: <AlertCircleIcon size="md" />,
      trailing: <Badge variant="destructive">{blocked.length} blocked</Badge>,
      prompt: `Diagnose the ${blocked.length} blocked workflow runs from the last 24 hours and tell me how to fix them.`,
    });
  }

  const byWorkflow = new Map<string, OperationsAttentionItem[]>();
  for (const item of decisions) {
    const group = byWorkflow.get(item.workflowId) ?? [];
    group.push(item);
    byWorkflow.set(item.workflowId, group);
  }

  for (const [workflowId, group] of byWorkflow) {
    if (cards.length >= 3) break;
    const first = group[0]!;
    if (group.length === 1) {
      cards.push({
        id: first.id,
        kind: first.workflowName,
        label: first.summary.length > 68 ? `${first.summary.slice(0, 65).trimEnd()}…` : first.summary,
        tone: 'info',
        icon: <ClockIcon size="md" />,
        trailing: <Badge variant="secondary">Needs decision</Badge>,
        prompt: `Review the pending decision for "${first.workflowName}" (${first.summary}) and recommend whether to approve or reject.`,
      });
    } else {
      cards.push({
        id: `decision-${workflowId}`,
        kind: first.workflowName,
        label: `Review ${group.length} ${first.workflowName.toLowerCase()} exceptions`,
        tone: 'primary',
        icon: <RepeatIcon size="md" />,
        trailing: <Badge variant="secondary">{group.length} waiting</Badge>,
        prompt: `Walk me through the ${group.length} pending "${first.workflowName}" exceptions one by one and recommend what to approve.`,
      });
    }
  }

  return cards;
}

function buildHomeCards(overview: OperationsOverview, assistantName: string): HomeCard[] {
  const cards = summarizeAttention(overview.attention);

  if (cards.length < 3 && overview.summary.running > 0) {
    const activeNames = overview.operations
      .filter(op => op.runningNow > 0)
      .slice(0, 2)
      .map(op => op.name)
      .join(' & ');
    cards.push({
      id: 'in-flight',
      kind: activeNames || 'In flight',
      label: `Check ${overview.summary.running} run${overview.summary.running === 1 ? '' : 's'} currently in progress`,
      tone: 'info',
      icon: <ClockIcon size="md" />,
      trailing: <Badge variant="secondary">{overview.summary.running} running</Badge>,
      prompt: 'Check the status of the operations currently running right now and flag anything slow or stuck.',
    });
  }

  if (cards.length < 3 && overview.summary.totalRuns > 0) {
    cards.push({
      id: 'overnight-brief',
      kind: 'Last 24 hours',
      label: `Brief me on ${overview.summary.totalRuns} runs across ${overview.summary.activeOperations} operations`,
      tone: 'success',
      icon: <RepeatIcon size="md" />,
      trailing:
        overview.summary.blocked === 0 && overview.summary.needsDecision === 0 ? (
          <Badge variant="secondary">All healthy</Badge>
        ) : undefined,
      prompt:
        'Give me a concise morning briefing of what ran across our operations in the last 24 hours and anything unusual.',
    });
  }

  const firstDraft = overview.operations.find(op => !op.enabled);
  if (cards.length < 3 && firstDraft) {
    cards.push({
      id: `draft-${firstDraft.id}`,
      kind: 'Draft operation',
      label: `Finish and turn on ${firstDraft.name.replace(/\s*\(draft\)\s*$/i, '')}`,
      tone: 'info',
      icon: <RepeatIcon size="md" />,
      trailing: <Badge variant="outline">Draft</Badge>,
      prompt: `Help me review "${firstDraft.name}", test it on sample data, and activate it.`,
    });
  }

  if (cards.length < 3) {
    cards.push({
      id: 'new-operation',
      kind: `Build with ${assistantName}`,
      label: 'Set up a new recurring operation',
      tone: 'primary',
      icon: <MessageEditIcon size="md" />,
      prompt: 'Help me set up a new recurring business operation with clear policy rules and exception approvals.',
    });
  }

  if (cards.length < 3) {
    cards.push({
      id: 'policy-review',
      kind: 'Optimize',
      label: 'Review policy thresholds and automation rules',
      tone: 'success',
      icon: <RepeatIcon size="md" />,
      prompt:
        'Review our current workflow policies and suggest where we can safely automate more without manual approval.',
    });
  }

  return cards.slice(0, MAX_HOME_CARDS);
}

function pulseText(overview: OperationsOverview): string {
  const { summary } = overview;
  if (summary.totalRuns === 0)
    return `${summary.activeOperations} active operation${summary.activeOperations === 1 ? '' : 's'} · No runs in the last 24h`;
  const parts = [`${summary.totalRuns} request${summary.totalRuns === 1 ? '' : 's'} in the last 24h`];
  if (summary.withinPolicy > 0) parts.push(`${summary.withinPolicy} within policy`);
  if (summary.needsDecision > 0) parts.push(`${summary.needsDecision} need decision`);
  if (summary.blocked > 0) parts.push(`${summary.blocked} blocked`);
  if (summary.running > 0) parts.push(`${summary.running} running now`);
  return parts.join(' · ');
}

export function OperationsHome({
  overview,
  onAskBud,
  chatDisabled,
}: {
  overview: OperationsOverview;
  onAskBud: (prompt: string) => void;
  chatDisabled: boolean;
}) {
  const assistantName = useAssistantName();
  const { user } = workspaceRoute.useRouteContext();
  const { workspaceSlug } = workspaceRoute.useParams();
  const greeting = useMemo(() => pickHomeGreeting(user.name, false, new Date()), [user.name]);
  const cards = buildHomeCards(overview, assistantName);
  const visibleOps = overview.operations.slice(0, MAX_VISIBLE_OPERATIONS);
  const hiddenOpsCount = Math.max(0, overview.operations.length - visibleOps.length);

  return (
    <section aria-label="Operations overview" className="flex w-full flex-col gap-4 py-1 sm:gap-6 sm:py-2">
      <header className="flex flex-col gap-1 sm:gap-1.5">
        <h2 className="text-2xl font-semibold tracking-tight text-foreground sm:text-4xl">
          {greeting.before}
          {greeting.name}
          {greeting.after}
        </h2>
        <div className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-muted-foreground sm:text-sm">
          <span>{pulseText(overview)}</span>
          <span className="text-foreground/80 underline-offset-4 hover:underline">
            <Link to="/$workspaceSlug/workflows" params={{ workspaceSlug }}>
              View workflows
            </Link>
          </span>
        </div>
      </header>

      <SuggestionGrid>
        {cards.map(card => (
          <SuggestionCard
            key={card.id}
            icon={card.icon}
            kind={card.kind}
            label={card.label}
            trailing={card.trailing}
            tone={card.tone}
            disabled={chatDisabled}
            onClick={() => onAskBud(card.prompt)}
          />
        ))}
      </SuggestionGrid>

      {visibleOps.length > 0 && (
        <div className="flex flex-col gap-2">
          <div className="flex items-center justify-between px-0.5 text-xs text-muted-foreground">
            <span className="font-medium">Operations</span>
            {hiddenOpsCount > 0 && (
              <span className="text-foreground/80 underline-offset-4 hover:underline">
                <Link to="/$workspaceSlug/workflows" params={{ workspaceSlug }}>
                  View all {overview.operations.length}
                </Link>
              </span>
            )}
          </div>
          <ul className="divide-y divide-border/60 overflow-hidden rounded-xl border border-border/60 bg-card/40">
            {visibleOps.map(item => {
              const status = operationStatus(item);
              return (
                <li key={item.id}>
                  <Link to="/$workspaceSlug/workflows/$workflowId" params={{ workspaceSlug, workflowId: item.id }}>
                    <div className="flex w-full items-center justify-between gap-2 px-3 py-2.5 text-left transition-colors hover:bg-muted/40 sm:gap-4 sm:px-3.5">
                      <div className="flex min-w-0 items-center gap-2.5">
                        <Status state={status.state} size="sm" aria-label={item.name} />
                        <span className="truncate text-sm font-medium text-foreground">{item.name}</span>
                        <span className="hidden truncate text-xs text-muted-foreground sm:inline">
                          {item.triggerSummary}
                        </span>
                      </div>
                      <div className="flex shrink-0 items-center gap-2 text-xs sm:gap-3">
                        {item.runs24h > 0 && (
                          <span className="hidden tabular-nums text-muted-foreground sm:inline">
                            {item.runs24h} {item.runs24h === 1 ? 'run' : 'runs'}
                          </span>
                        )}
                        <span className={`font-medium tabular-nums ${status.textClass}`}>{status.text}</span>
                        <span className="text-muted-foreground/70">
                          <ChevronRightIcon size="sm" aria-hidden="true" />
                        </span>
                      </div>
                    </div>
                  </Link>
                </li>
              );
            })}
          </ul>
        </div>
      )}
    </section>
  );
}
