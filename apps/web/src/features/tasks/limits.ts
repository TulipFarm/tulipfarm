import { defaultTaskLimits, maximumTaskLimits } from '@tulipfarm/agents/contracts';

type TaskLimits = { toolCalls: number; activeMilliseconds: number };
type LimitKey = keyof TaskLimits;
export type LimitDraft = Record<LimitKey, string>;

export { defaultTaskLimits };
type LimitErrors = Partial<Record<LimitKey, string>>;

export const taskLimitFields = [
  {
    key: 'toolCalls',
    label: 'Tool call limit',
    unit: 'tool calls',
    min: 1,
    max: maximumTaskLimits.toolCalls,
    storedPerShown: 1,
  },
  {
    key: 'activeMilliseconds',
    label: 'Active seconds limit',
    unit: 'seconds',
    min: 1,
    max: maximumTaskLimits.activeMilliseconds / 1000,
    storedPerShown: 1000,
  },
] as const;
type LimitField = (typeof taskLimitFields)[number];

type LimitMode = { kind: 'start' } | { kind: 'reply'; task: { limits: TaskLimits } };
export function limitRange(field: LimitField, mode: LimitMode) {
  return {
    min: mode.kind === 'reply' ? Math.ceil(mode.task.limits[field.key] / field.storedPerShown) : field.min,
    max: field.max,
  };
}

export function parseLimits(
  draft: LimitDraft,
  mode: LimitMode,
): { ok: true; limits: TaskLimits } | { ok: false; errors: LimitErrors } {
  const errors: LimitErrors = {};
  const limits = { toolCalls: 0, activeMilliseconds: 0 };
  for (const field of taskLimitFields) {
    const { min, max } = limitRange(field, mode);
    const value = Number(draft[field.key]);
    if (!Number.isInteger(value) || value < min || value > max)
      errors[field.key] = `Use ${count(min)} to ${count(max)} ${field.unit}.`;
    else limits[field.key] = value * field.storedPerShown;
  }
  return Object.keys(errors).length ? { ok: false, errors } : { ok: true, limits };
}

export function limitDraft(limits: TaskLimits): LimitDraft {
  const draft = { toolCalls: '', activeMilliseconds: '' };
  for (const field of taskLimitFields) draft[field.key] = String(limits[field.key] / field.storedPerShown);
  return draft;
}

function count(value: number) {
  return value.toLocaleString('en-US');
}
