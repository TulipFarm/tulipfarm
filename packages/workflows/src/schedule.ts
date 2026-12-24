import { CronExpressionParser } from 'cron-parser';
import type { Trigger } from './contracts.ts';

export function nextOccurrence(trigger: Trigger, now: Date): string | null {
  switch (trigger.kind) {
    case 'once':
      if (trigger.timezone) new Intl.DateTimeFormat('en', { timeZone: trigger.timezone }).format(now);
      return new Date(trigger.at).toISOString();
    case 'interval':
      return new Date(now.getTime() + trigger.minutes * 60000).toISOString();
    case 'cron': {
      new Intl.DateTimeFormat('en', { timeZone: trigger.timezone }).format(now);
      return CronExpressionParser.parse(trigger.expression, { currentDate: now, tz: trigger.timezone })
        .next()
        .toDate()
        .toISOString();
    }
    case 'record':
      if (trigger.field.kind === 'date')
        new Intl.DateTimeFormat('en', { timeZone: trigger.field.timezone }).format(now);
      return now.toISOString();
    case 'row':
      return now.toISOString();
    case 'webhook':
    case 'event':
    case 'provider':
    case 'github':
    case 'gmail':
      return null;
    default: {
      const exhaustive: never = trigger;
      return exhaustive;
    }
  }
}

export function nextCronOccurrences(trigger: Extract<Trigger, { kind: 'cron' }>, now: Date): string[] {
  new Intl.DateTimeFormat('en', { timeZone: trigger.timezone }).format(now);
  const expression = CronExpressionParser.parse(trigger.expression, { currentDate: now, tz: trigger.timezone });
  return [expression.next().toDate(), expression.next().toDate(), expression.next().toDate()].map(date =>
    date.toISOString(),
  );
}

const hour = 60 * 60000;
const weekdayCycleYears = 12;

function cronRunsOnConsecutiveDays(expression: string) {
  const days = CronExpressionParser.parse(`0 0 ${expression.trim().split(/\s+/).slice(-3).join(' ')}`, {
    currentDate: new Date('2023-12-31T00:00:00.000Z'),
    tz: 'UTC',
  });
  let previous = days.next().getTime();
  for (let run = 0; run < 60 && previous < Date.UTC(2024 + weekdayCycleYears, 0); run++) {
    const next = days.next().getTime();
    if (next - previous === 24 * hour) return true;
    previous = next;
  }
  return false;
}

function forwardClockChanges(timezone: string, from: Date) {
  const format = new Intl.DateTimeFormat('en', { timeZone: timezone, timeZoneName: 'longOffset' });
  const offset = (time: number) => {
    const [, sign, hours, minutes] = /([+-])(\d+):(\d+)/.exec(format.format(time)) ?? [];
    return hours ? (Number(hours) * 60 + Number(minutes)) * (sign === '-' ? -1 : 1) : 0;
  };
  const week = 7 * 24 * hour;
  const changes: number[] = [];
  for (let start = from.getTime(), index = 0; index < weekdayCycleYears * 53; index++, start += week) {
    const before = offset(start);
    if (offset(start + week) <= before) continue;
    let low = start,
      high = start + week;
    while (high - low > 60000) {
      const middle = (low + high) / 2;
      if (offset(middle) === before) low = middle;
      else high = middle;
    }
    changes.push(high);
  }
  return changes;
}

export function cronRunsCloserThan(
  { expression, timezone }: Pick<Extract<Trigger, { kind: 'cron' }>, 'expression' | 'timezone'>,
  minimumMinutes: number,
  from = new Date(),
) {
  const { fields } = CronExpressionParser.parse(expression);
  const minutes = fields.minute.values.map(Number);
  const hours = fields.hour.values.map(Number);
  if (minutes.some((minute, index) => index > 0 && minute - minutes[index - 1]! < minimumMinutes)) return true;
  if (60 - minutes.at(-1)! + minutes[0]! >= minimumMinutes) return false;
  if (hours.some((value, index) => index > 0 && value - hours[index - 1]! === 1)) return true;
  if (hours[0] === 0 && hours.at(-1) === 23 && cronRunsOnConsecutiveDays(expression)) return true;
  return forwardClockChanges(timezone, from).some(change => {
    const runs = CronExpressionParser.parse(expression, { currentDate: new Date(change - 3 * hour), tz: timezone });
    let previous = runs.next().getTime();
    while (previous < change + 3 * hour) {
      const next = runs.next().getTime();
      if (next - previous < minimumMinutes * 60000) return true;
      previous = next;
    }
    return false;
  });
}

export function calendarOccurrences(trigger: Trigger, nextRunAt: string, from: string, to: string, limit = 250) {
  const start = Math.max(Date.parse(from), Date.parse(nextRunAt)),
    end = Date.parse(to);
  if (!Number.isFinite(start) || !Number.isFinite(end) || end <= Date.parse(from) || limit < 1)
    throw new Error('Invalid calendar range');
  const times: string[] = [];
  if (!['once', 'interval', 'cron'].includes(trigger.kind) || start >= end) return { times, more: false };
  if (trigger.kind === 'once') {
    const at = Date.parse(trigger.at);
    if (at >= start && at < end) times.push(new Date(at).toISOString());
    return { times, more: false };
  }
  const iterator =
    trigger.kind === 'cron'
      ? CronExpressionParser.parse(trigger.expression, { currentDate: new Date(start - 1), tz: trigger.timezone })
      : null;
  let at =
    trigger.kind === 'interval'
      ? Date.parse(nextRunAt) +
        Math.max(0, Math.ceil((start - Date.parse(nextRunAt)) / (trigger.minutes * 60000))) * trigger.minutes * 60000
      : iterator!.next().toDate().getTime();
  while (at < end && times.length < limit) {
    times.push(new Date(at).toISOString());
    at = trigger.kind === 'interval' ? at + trigger.minutes * 60000 : iterator!.next().toDate().getTime();
  }
  return { times, more: at < end };
}

export type MissedOccurrences = {
  scheduledFor: string;
  missedThrough: string;
  missedCount: number;
  missedCountCapped?: true;
};
export const missedCountLimit = 1000;

export function missedOccurrences(trigger: Trigger, due: Date, now: Date): MissedOccurrences | null {
  if (trigger.kind === 'interval') {
    const step = trigger.minutes * 60000,
      count = Math.floor((now.getTime() - due.getTime()) / step);
    return count < 1
      ? null
      : {
          scheduledFor: new Date(due.getTime() + step).toISOString(),
          missedThrough: new Date(due.getTime() + count * step).toISOString(),
          missedCount: count,
        };
  }
  if (trigger.kind !== 'cron') return null;
  const expression = CronExpressionParser.parse(trigger.expression, { currentDate: due, tz: trigger.timezone });
  const first = expression.next().toDate();
  if (first > now) return null;
  let count = 1;
  while (count <= missedCountLimit && expression.next().toDate() <= now) count++;
  const last = CronExpressionParser.parse(trigger.expression, {
    currentDate: new Date(now.getTime() + 1),
    tz: trigger.timezone,
  })
    .prev()
    .toDate();
  return {
    scheduledFor: first.toISOString(),
    missedThrough: last.toISOString(),
    ...(count > missedCountLimit ? { missedCount: missedCountLimit, missedCountCapped: true } : { missedCount: count }),
  };
}
