import { z } from 'zod';

export const proactivityModeSchema = z.enum(['draft', 'daily', 'blockers']);
export type ProactivityMode = z.infer<typeof proactivityModeSchema>;
export const timeZoneSchema = z
  .string()
  .min(1)
  .max(64)
  .refine(value => {
    try {
      new Intl.DateTimeFormat('en-US', { timeZone: value });
      return true;
    } catch {
      return false;
    }
  });
export const proactivitySchema = z.strictObject({
  mode: proactivityModeSchema,
  timeZone: timeZoneSchema,
});
export type Proactivity = z.infer<typeof proactivitySchema>;
export const defaultProactivity: Proactivity = { mode: 'draft', timeZone: 'UTC' };

const dayMinute = z.number().int().min(0).max(1440).multipleOf(30);
export const meetingHoursShape = {
  days: z
    .array(z.number().int().min(1).max(7))
    .min(1)
    .max(7)
    .refine(days => new Set(days).size === days.length),
  start: dayMinute,
  end: dayMinute,
};
export const meetingHoursSchema = z.strictObject(meetingHoursShape).refine(({ start, end }) => start < end);
export type MeetingHours = z.infer<typeof meetingHoursSchema>;
export const defaultMeetingHours: MeetingHours = { days: [1, 2, 3, 4, 5], start: 540, end: 1080 };

const dailyHour = 9;
const blockedAfterMs = 2 * 86_400_000;

export function zonedParts(at: Date, timeZone: string) {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-US', {
      timeZone,
      hourCycle: 'h23',
      year: 'numeric',
      month: 'numeric',
      day: 'numeric',
      hour: 'numeric',
      minute: 'numeric',
      second: 'numeric',
    })
      .formatToParts(at)
      .map(part => [part.type, Number(part.value)]),
  );
  return {
    year: parts.year ?? 0,
    month: parts.month ?? 1,
    day: parts.day ?? 1,
    hour: parts.hour ?? 0,
    minute: parts.minute ?? 0,
    second: parts.second ?? 0,
  };
}

export function instantAt(year: number, month: number, day: number, hour: number, timeZone: string, minute = 0) {
  const wanted = Date.UTC(year, month - 1, day, hour, minute);
  let guess = wanted;
  for (let count = 0; count < 3; count++) {
    const seen = zonedParts(new Date(guess), timeZone);
    guess += wanted - Date.UTC(seen.year, seen.month - 1, seen.day, seen.hour, seen.minute, seen.second);
  }
  return guess;
}

export function lastDailyReview(now: Date, timeZone: string) {
  const today = zonedParts(now, timeZone);
  const current = instantAt(today.year, today.month, today.day, dailyHour, timeZone);
  return new Date(
    current <= now.getTime() ? current : instantAt(today.year, today.month, today.day - 1, dailyHour, timeZone),
  );
}

export function interruptsNow(
  setting: Proactivity,
  item: { preparedAt: Date; receivedAt: Date; blocked: boolean },
  now: Date,
) {
  if (setting.mode === 'draft') return true;
  if (setting.mode === 'daily') return item.preparedAt <= lastDailyReview(now, setting.timeZone);
  return item.blocked || now.getTime() - item.receivedAt.getTime() > blockedAfterMs;
}

export const proactivityAnswers: Record<ProactivityMode, string> = {
  draft: 'Prepare ready-to-approve drafts and always confirm before creating or sending',
  daily: 'Batch non-urgent suggestions into a single daily review instead of interrupting',
  blockers: 'Stay quiet unless something is blocked, failing, or overdue',
};
export const proactivityFromAnswer = (answer: string): ProactivityMode | null =>
  proactivityModeSchema.options.find(mode => proactivityAnswers[mode] === answer.trim()) ?? null;
