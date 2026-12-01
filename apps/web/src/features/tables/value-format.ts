const calendarDate = /^(\d{4})-(\d{2})-(\d{2})$/;

export function formatTimestamp(value: string, locale?: string, timeZone?: string): string {
  const time = Date.parse(value);
  if (!Number.isFinite(time)) return value;
  return new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeStyle: 'short', timeZone }).format(time);
}

export function formatCalendarDate(value: string, locale?: string): string {
  const match = calendarDate.exec(value);
  if (!match) return value;
  const day = new Date(0);
  day.setUTCFullYear(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  const time = day.getTime();
  if (!Number.isFinite(time)) return value;
  return new Intl.DateTimeFormat(locale, { dateStyle: 'medium', timeZone: 'UTC' }).format(time);
}
