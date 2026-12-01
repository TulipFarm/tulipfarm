import type { Clock } from '@tulipfarm/memory-core/ports/runtime';

const day = 86_400_000;
export const rollingWindowDays = 90;
const date = (time: number) => new Date(time).toISOString().slice(0, 10);

export function effectiveSelection<T>(selection: T, now: number): T {
  if (!selection || typeof selection !== 'object' || (selection as { window?: unknown }).window !== 'rolling-90d')
    return selection;
  const value = { ...selection, after: date(now - rollingWindowDays * day) } as T & { before?: string };
  if ('before' in (selection as object)) value.before = date(now + day);
  return value;
}

export type EngineClock = { now?: () => number; clock?: Clock };
