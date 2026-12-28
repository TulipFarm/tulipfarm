import { z } from 'zod';
import {
  instantAt,
  timeZoneSchema,
  zonedParts,
  type MeetingHours,
} from '@tulipfarm/workspace-storage/proactivity-contracts';

const minuteMs = 60_000;
const dayMs = 1440 * minuteMs;
const defaultMinutes = 30;
const noticeMs = 60 * minuteMs;
const daysAhead = 60;
const searchDays = 7;
const offered = 3;

const clock = z.string().regex(/^(?:[01]\d|2[0-3]):[0-5]\d$/);
const windowSchema = z
  .object({ date: z.iso.date(), from: clock.nullable(), to: clock.nullable() })
  .refine(({ from, to }) => !from || !to || from < to);
export type MeetingWindow = z.infer<typeof windowSchema>;
const windowsSchema = z
  .array(z.unknown())
  .catch([])
  .transform(windows =>
    windows
      .flatMap(value => {
        const parsed = windowSchema.safeParse(value);
        return parsed.success ? [parsed.data] : [];
      })
      .slice(0, 5),
  );
export const meetingRequestSchema = z.object({
  windows: windowsSchema,
  otherWindows: windowsSchema,
  minutes: z.number().int().min(5).max(240).catch(defaultMinutes),
  timeZone: timeZoneSchema.nullable().catch(null),
});
export type MeetingRequest = z.output<typeof meetingRequestSchema>;

export const meetingStateSchema = z.enum(['free', 'full', 'not-connected', 'unavailable']);
export const meetingTimeSchema = z.strictObject({
  start: z.iso.datetime(),
  end: z.iso.datetime(),
  taken: z.boolean(),
});
export type MeetingTime = z.infer<typeof meetingTimeSchema>;
export const storedMeetingSchema = z.object({
  request: meetingRequestSchema,
  state: meetingStateSchema.nullable().default(null),
  checkedAt: z.iso.datetime().nullable().default(null),
  timeZone: timeZoneSchema.nullable().default(null),
  times: z.array(meetingTimeSchema).max(offered).default([]),
  unconfirmed: z.boolean().default(false),
});
export type StoredMeeting = z.output<typeof storedMeetingSchema>;

export type Period = { start: number; end: number };
export type CalendarBusy = { kind: 'busy'; periods: Period[] } | { kind: 'not-connected' };

const minuteOf = (time: string) => Number(time.slice(0, 2)) * 60 + Number(time.slice(3));
const dateOf = (at: number, timeZone: string) => new Date(at).toLocaleDateString('en-CA', { timeZone });
const dayAfter = (date: string, days: number) =>
  new Date(Date.parse(`${date}T00:00:00Z`) + days * dayMs).toISOString().slice(0, 10);
function instant(date: string, minute: number, timeZone: string) {
  const [year = 0, month = 1, day = 1] = date.split('-').map(Number);
  return instantAt(year, month, day, 0, timeZone, minute);
}
export const overlaps = (time: Period, periods: Period[]) =>
  periods.some(period => period.start < time.end && time.start < period.end);

function usableWindows(request: MeetingRequest, timeZone: string, now: Date) {
  const today = dateOf(now.getTime(), request.timeZone ?? timeZone);
  const last = dayAfter(today, daysAhead);
  const named = [...request.windows, ...request.otherWindows];
  if (named.length && named.every(({ date }) => date > last)) return null;
  const usable = (windows: MeetingWindow[]) =>
    windows
      .filter(({ date }) => date >= today && date <= last)
      .sort((left, right) => left.date.localeCompare(right.date));
  return { first: usable(request.windows), other: usable(request.otherWindows) };
}

function searchDates(windows: MeetingWindow[], timeZone: string, now: Date) {
  const today = dateOf(now.getTime(), timeZone);
  const first = windows[0] && windows[0].date > today ? windows[0].date : today;
  return Array.from({ length: searchDays }, (_, index) => dayAfter(first, index));
}

export function searchRange(request: MeetingRequest, timeZone: string, now: Date) {
  const windows = usableWindows(request, timeZone, now);
  if (!windows) return null;
  const named = [...windows.first, ...windows.other];
  const last = searchDates(named, timeZone, now).at(-1) ?? dateOf(now.getTime(), timeZone);
  const end = Math.max(
    instant(dayAfter(last, 1), 0, timeZone),
    ...named.map(({ date }) => instant(dayAfter(date, 1), 0, request.timeZone ?? timeZone)),
  );
  return { from: now, to: new Date(end) };
}

function pick(days: Period[][]) {
  const picked: Period[] = [];
  const queues = days.map(day => [...day]);
  while (picked.length < offered && queues.some(queue => queue.length))
    for (const queue of queues) {
      const next = queue.findIndex(time => !overlaps(time, picked));
      const [time] = next < 0 ? [] : queue.splice(next, 1);
      if (next < 0) queue.length = 0;
      if (time) picked.push(time);
      if (picked.length === offered) break;
    }
  return picked.sort((left, right) => left.start - right.start);
}

export function freeTimes(input: {
  request: MeetingRequest;
  busy: Period[];
  hours: MeetingHours;
  timeZone: string;
  now: Date;
}): Period[] {
  const { request, busy, hours, timeZone, now } = input;
  const windows = usableWindows(request, timeZone, now);
  if (!windows) return [];
  const length = request.minutes * minuteMs;
  const askedIn = request.timeZone ?? timeZone;
  const free = (start: number) => {
    const date = dateOf(start, timeZone);
    const time = { start, end: start + length };
    return (
      start >= now.getTime() + noticeMs &&
      hours.days.includes(new Date(`${date}T00:00:00Z`).getUTCDay() || 7) &&
      start >= instant(date, hours.start, timeZone) &&
      time.end <= instant(date, hours.end, timeZone) &&
      !overlaps(time, busy)
    );
  };
  const slotsOn = (date: string) => {
    const slots: number[] = [];
    for (let minute = hours.start; minute + request.minutes <= hours.end; minute += 30) {
      const start = instant(date, minute, timeZone);
      const local = zonedParts(new Date(start), timeZone);
      if (local.hour * 60 + local.minute === minute && free(start)) slots.push(start);
    }
    return slots;
  };
  const timesOf = (starts: number[]) => starts.map(start => ({ start, end: start + length }));

  for (const choice of [windows.first, windows.other]) {
    const asked = new Set<number>();
    for (const { date, from, to } of choice) {
      const start = instant(date, from ? minuteOf(from) : 0, askedIn);
      if (from && free(start)) asked.add(start);
      if (from && !to) continue;
      const end = to ? instant(date, minuteOf(to), askedIn) : instant(dayAfter(date, 1), 0, askedIn);
      for (const day of new Set([dateOf(start, timeZone), dateOf(end, timeZone)]))
        for (const slot of slotsOn(day)) if (slot >= start && slot + length <= end) asked.add(slot);
    }
    if (asked.size) {
      const byDay = new Map<string, number[]>();
      for (const start of [...asked].sort((left, right) => left - right)) {
        const date = dateOf(start, timeZone);
        byDay.set(date, [...(byDay.get(date) ?? []), start]);
      }
      return pick(
        [...byDay.values()].map(starts => {
          const spread = [starts[0], starts[Math.floor((starts.length - 1) / 2)], starts.at(-1)];
          return timesOf([...new Set(spread.filter(start => start !== undefined))]);
        }),
      );
    }
  }
  const named = [...windows.first, ...windows.other];
  const wanted = named[0]?.from;
  return pick(
    searchDates(named, timeZone, now).map(date => {
      const near = instant(date, wanted ? minuteOf(wanted) : 0, wanted ? askedIn : timeZone);
      return timesOf(slotsOn(date).sort((left, right) => Math.abs(left - near) - Math.abs(right - near)));
    }),
  );
}

export type OfferedTimes = {
  timeZone: string;
  minutes: number;
  freeTimes: { time: string; senderTime?: string }[];
  senderTimeZone?: string;
};
const labelIn = (start: number, timeZone: string) =>
  new Date(start)
    .toLocaleString('en-US', {
      timeZone,
      weekday: 'long',
      month: 'long',
      day: 'numeric',
      hour: 'numeric',
      minute: '2-digit',
    })
    .replace(' at ', ', ')
    .replaceAll('\u202f', ' ');
const zoneName = (start: number, timeZone: string) =>
  new Intl.DateTimeFormat('en-US', { timeZone, timeZoneName: 'long' })
    .formatToParts(start)
    .find(part => part.type === 'timeZoneName')?.value ?? timeZone;

export function offeredTimes(times: Period[], request: MeetingRequest, timeZone: string): OfferedTimes | null {
  const [first] = times;
  if (!first) return null;
  const name = zoneName(first.start, timeZone);
  const theirs = request.timeZone && zoneName(first.start, request.timeZone) !== name ? request.timeZone : null;
  return {
    timeZone: name,
    minutes: request.minutes,
    freeTimes: times.map(({ start }) => ({
      time: labelIn(start, timeZone),
      ...(theirs ? { senderTime: labelIn(start, theirs) } : {}),
    })),
    ...(theirs ? { senderTimeZone: zoneName(first.start, theirs) } : {}),
  };
}

const clockTimes = /\b(\d{1,2})(?:[:.](\d{2}))?\s?([ap])\.?m\b|\b(\d{1,2}):(\d{2})\b/gi;
export function timesNotOffered(reply: string, times: Period[], timeZones: string[]) {
  const allowed = new Set(
    times.flatMap(({ start, end }) =>
      [start, end].flatMap(at =>
        timeZones.map(timeZone => {
          const { hour, minute } = zonedParts(new Date(at), timeZone);
          return hour * 60 + minute;
        }),
      ),
    ),
  );
  return [...reply.matchAll(clockTimes)].flatMap(([text, hour, minute, half, plainHour, plainMinute]) => {
    const base = Number(plainHour ?? hour) * 60 + Number(plainMinute ?? minute ?? 0);
    const morning = base % 720;
    const possible = half ? [morning + (half.toLowerCase() === 'p' ? 720 : 0)] : [base, morning + 720];
    return possible.some(value => allowed.has(value)) ? [] : [text];
  });
}
