import {
  isScheduleTrigger,
  onceTriggerName,
  type Trigger,
  type TriggerKind,
  type WorkflowTrigger,
  type workflowSchema,
} from '@tulipfarm/workflows/contracts';
import type { z } from 'zod';
import { cronSummary, ordinaryCron } from './calendar-schedule.ts';
import { githubShortSummary } from './definition-description.ts';
import { rowTriggerLine, workflowDuration } from './diagram-model.ts';

type Workflow = z.infer<typeof workflowSchema>;
export type TriggerBody<T extends Trigger = Trigger> = T extends Trigger ? Omit<T, 'id' | 'label'> : never;

export const triggerKindNames: Record<TriggerKind, string> = {
  cron: 'Schedule',
  interval: 'Repeat',
  once: 'One time',
  webhook: 'Webhook',
  github: 'GitHub',
  gmail: 'Gmail',
  record: 'Record date',
  row: 'Row change',
  provider: 'Connected app',
  event: 'App event',
};

export function triggerLine(trigger: TriggerBody | Trigger, tableNames?: ReadonlyMap<string, string>): string {
  switch (trigger.kind) {
    case 'interval':
      return `Every ${workflowDuration(trigger.minutes * 60)}`;
    case 'cron':
      return ordinaryCron(trigger.expression)
        ? cronSummary(trigger).replace(/\.$/, '')
        : `Schedule ${trigger.expression} in ${trigger.timezone.replaceAll('_', ' ')}`;
    case 'once':
      return Number.isFinite(Date.parse(trigger.at)) ? onceTriggerName(trigger.at, trigger.timezone) : 'One time';
    case 'github':
      return githubShortSummary(trigger);
    case 'event':
      return trigger.name === 'manual' ? 'Started by hand' : `App event ${trigger.name}`;
    case 'row':
      return rowTriggerLine(trigger, tableNames?.get(trigger.tableId));
    case 'provider':
      return trigger.event === 'updated' ? 'Connected app updates' : 'Connected app items';
    case 'gmail': {
      const base = trigger.repliesOnly ? 'Gmail replies' : 'Gmail messages';
      const detail = trigger.from ? `from ${trigger.from}` : trigger.subject ? `matching "${trigger.subject}"` : null;
      return detail
        ? `${base} ${detail}, every ${workflowDuration(trigger.minutes * 60)}`
        : `${base}, every ${workflowDuration(trigger.minutes * 60)}`;
    }
    default:
      return triggerKindNames[trigger.kind];
  }
}

export const triggerName = (trigger: Trigger, tableNames?: ReadonlyMap<string, string>) =>
  trigger.label ?? triggerLine(trigger, tableNames);

export function triggersLine(triggers: readonly Trigger[], tableNames?: ReadonlyMap<string, string>) {
  if (!triggers.length) return 'Started by hand';
  if (triggers.length === 1) return triggerName(triggers[0]!, tableNames);
  return `${triggers.length} triggers: ${triggers.map(trigger => triggerName(trigger, tableNames)).join(', ')}`;
}

export const liveTriggers = (workflow: Workflow): Trigger[] =>
  workflow.enabled ? (workflow.activeTriggers ?? workflow.definition.triggers) : workflow.definition.triggers;

export const triggerState = (workflow: Workflow, id: string): WorkflowTrigger | undefined =>
  workflow.triggers.find(item => item.id === id);

export function newTriggerId(kind: TriggerKind, taken: Iterable<string>) {
  const used = new Set(taken);
  for (;;) {
    const bytes = crypto.getRandomValues(new Uint8Array(3));
    const id = `${kind}_${[...bytes].map(byte => byte.toString(16).padStart(2, '0')).join('')}`;
    if (!used.has(id)) return id;
  }
}

export function runTriggerName(
  id: string | null,
  triggers: readonly Trigger[],
  tableNames?: ReadonlyMap<string, string>,
) {
  if (id === null) return 'Started by hand';
  const trigger = triggers.find(item => item.id === id);
  return trigger ? triggerName(trigger, tableNames) : `Removed trigger ${id}`;
}

export const scheduleTriggers = (triggers: readonly Trigger[]) => triggers.filter(isScheduleTrigger);

export const startedByPerson = (triggers: readonly Trigger[]) => triggers.every(trigger => trigger.kind === 'event');

export function knownTriggers(workflow: Workflow): Trigger[] {
  const saved = workflow.definition.triggers;
  return [...saved, ...(workflow.activeTriggers ?? []).filter(item => !saved.some(other => other.id === item.id))];
}
