import { useId } from 'react';
import { formatWorkflowTime } from './format-time';
import {
  CalendarClockIcon,
  ClockIcon,
  GitPullRequestIcon,
  type IconComponent,
  LayersIcon,
  PlayIcon,
  PlugIcon,
  RepeatIcon,
  RowsIcon,
  TableIcon,
  WebhookIcon,
  ZapIcon,
} from '@tulipfarm/icons';
import { BrandIcon, type Brand } from '@tulipfarm/sprout/brand-icon';
import { Status, type StatusState } from '@tulipfarm/sprout/status';
import type { DisabledReason, TriggerKind, workflowSchema } from '@tulipfarm/workflows/contracts';
import type { z } from 'zod';
import { liveTriggers, triggersLine } from './triggers';

export { triggerLine } from './triggers';

type Workflow = z.infer<typeof workflowSchema>;
export const runStatusLabel = {
  queued: 'Queued',
  running: 'Running',
  waiting: 'Waiting to continue',
  completed: 'Completed',
  declined: 'Declined',
  failed: 'Failed',
  cancelled: 'Cancelled',
  blocked: 'Access denied',
  skipped: 'Skipped',
} as const;
export const runMark = {
  queued: 'pending',
  running: 'running',
  waiting: 'paused',
  completed: 'success',
  declined: 'stopped',
  failed: 'error',
  cancelled: 'stopped',
  blocked: 'error',
  skipped: 'skipped',
} as const;

export type WorkflowState = { mark: StatusState; label: string; detail?: string | undefined };

const triggerBrands: Partial<Record<TriggerKind, Brand>> = {
  github: 'github',
  gmail: 'gmail',
};

export const triggerIcons: Record<TriggerKind, IconComponent> = {
  webhook: WebhookIcon,
  event: ZapIcon,
  provider: PlugIcon,
  github: GitPullRequestIcon,
  gmail: PlugIcon,
  once: ClockIcon,
  interval: RepeatIcon,
  cron: CalendarClockIcon,
  record: TableIcon,
  row: RowsIcon,
};

export function TriggerIcon({
  trigger,
  triggers = trigger ? [trigger] : [],
  size = 'md',
}: {
  trigger?: { kind: string };
  triggers?: readonly { kind: string }[];
  size?: 'md' | 'lg';
}) {
  const brand = triggers.length === 1 ? triggerBrands[triggers[0]!.kind as TriggerKind] : undefined;
  const Icon =
    triggers.length > 1 ? LayersIcon : ((triggers[0] && triggerIcons[triggers[0].kind as TriggerKind]) ?? PlayIcon);
  return (
    <span
      aria-hidden="true"
      className={`grid shrink-0 place-items-center rounded-lg border border-border bg-card text-foreground ${size === 'lg' ? 'size-12' : 'size-8'}`}
    >
      {brand ? (
        <BrandIcon brand={brand} size={size === 'lg' ? 'glyph' : 'inline'} />
      ) : (
        <Icon size={size === 'lg' ? 20 : 16} />
      )}
    </span>
  );
}

export function WorkflowRow({
  workflow,
  state,
  href,
  disabled,
  tableNames,
  onOpen,
}: {
  workflow: Workflow;
  state: WorkflowState;
  href: string;
  disabled: boolean;
  tableNames?: ReadonlyMap<string, string>;
  onOpen: () => void;
}) {
  const id = useId();
  const triggers = liveTriggers(workflow);
  const brand = triggers.length === 1 ? triggerBrands[triggers[0]!.kind as TriggerKind] : undefined;
  return (
    <a
      href={href}
      aria-label={workflow.definition.name}
      aria-describedby={`${id}-trigger ${id}-status`}
      aria-disabled={disabled || undefined}
      onClick={event => {
        if (event.metaKey || event.ctrlKey || event.shiftKey || event.altKey || event.button !== 0) return;
        event.preventDefault();
        if (!disabled) onOpen();
      }}
      className="flex min-h-16 items-center gap-3 px-4 py-3 outline-none transition-colors hover:bg-muted/60 focus-visible:bg-muted/60 focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-inset aria-disabled:cursor-not-allowed aria-disabled:opacity-60"
    >
      <span className="min-w-0 flex-1">
        <span className="block font-medium text-foreground wrap-anywhere">{workflow.definition.name}</span>
        <span id={`${id}-trigger`} className="flex items-center gap-1.5 text-sm text-muted-foreground">
          {brand && (
            <span aria-hidden="true">
              <BrandIcon brand={brand} size="inline" />
            </span>
          )}
          <span className="min-w-0 wrap-anywhere">{triggersLine(triggers, tableNames)}</span>
        </span>
      </span>
      <span id={`${id}-status`} className="max-w-2/5 text-right text-sm wrap-anywhere">
        {state.label}
        {state.detail && <span className="block text-xs text-muted-foreground">{state.detail}</span>}
      </span>
    </a>
  );
}

export function StatusLine({ state }: { state: WorkflowState }) {
  return (
    <span className="flex min-w-0 flex-col">
      <span className="flex items-center gap-1.5 text-sm font-medium text-foreground">
        <Status state={state.mark} size="sm" aria-hidden="true" tooltip={false} />
        {state.label}
      </span>
      {state.detail && <span className="truncate ps-4.5 text-xs text-muted-foreground">{state.detail}</span>}
    </span>
  );
}

const nextRun = (workflow: Workflow) =>
  workflow.nextRunAt ? `Next run ${formatWorkflowTime(workflow.nextRunAt)}` : undefined;
const sponsorSource: Partial<Record<TriggerKind, string>> = {
  record: 'to read the table a record trigger watches',
  row: 'to read the table a row trigger watches',
  provider: 'to use the connected app a trigger polls',
};
const sponsorNeeds = (workflow: Workflow) => {
  const needs = [...new Set(liveTriggers(workflow).flatMap(trigger => sponsorSource[trigger.kind] ?? []))];
  return needs.length ? ` or ${needs.join(' or ')}` : '';
};
export const disabledReasons: Record<
  DisabledReason,
  { status: string; explanation: (workflow: Workflow) => string; recovery: string }
> = {
  'sponsor-access-lost': {
    status: 'access lost',
    explanation: workflow => `the person who turned it on lost access needed to run it${sponsorNeeds(workflow)}`,
    recovery: 'Restore that access, or have someone with it activate the saved revision.',
  },
  'record-field-unavailable': {
    status: 'record field unavailable',
    explanation: () => 'the table, watched fields, or filter its trigger uses is no longer available',
    recovery: 'Edit the trigger in chat, then activate the new revision.',
  },
  'provider-backlog': {
    status: 'connected app backlog',
    explanation: () => 'too many connected-app events waited to start runs',
    recovery: 'Activate the saved revision to discard the waiting events and collect only new ones.',
  },
  'consecutive-failures': {
    status: 'paused after failures',
    explanation: () => '3 consecutive runs failed, so it was paused automatically to stop burning credits',
    recovery: 'Fix the failing step, then activate the workflow again.',
  },
};
export function workflowState(workflow: Workflow): WorkflowState {
  if (workflow.archivedAt)
    return { mark: 'stopped', label: 'Archived', detail: formatWorkflowTime(workflow.archivedAt) };
  if (workflow.enabled && workflow.activeRevision !== workflow.revision)
    return { mark: 'warning', label: 'Saved changes not active', detail: nextRun(workflow) };
  if (workflow.recovery?.status === 'recovering')
    return {
      mark: 'pending',
      label: 'Recovering',
      detail: workflow.recovery.nextAttemptAt
        ? `Next try ${formatWorkflowTime(workflow.recovery.nextAttemptAt)}`
        : undefined,
    };
  if (workflow.recovery?.status === 'catching-up') return { mark: 'pending', label: 'Catching up' };
  if (workflow.enabled) return { mark: 'success', label: 'Active', detail: nextRun(workflow) };
  if (workflow.disabledReason)
    return { mark: 'error', label: `Disabled: ${disabledReasons[workflow.disabledReason].status}` };
  if (!workflow.activeRevision) return { mark: 'pending', label: 'Draft' };
  return { mark: 'stopped', label: 'Disabled' };
}
