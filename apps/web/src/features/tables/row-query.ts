import { useEffect, useEffectEvent, useRef, useState } from 'react';

export const rowFilterOps = ['eq', 'ne', 'lt', 'lte', 'gt', 'gte', 'is-null', 'not-null'] as const;

const pad = (value: number) => String(value).padStart(2, '0');
export function localDateTime(iso: string) {
  const date = new Date(iso);
  return Number.isNaN(date.getTime())
    ? ''
    : `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(date.getHours())}:${pad(date.getMinutes())}`;
}
export function utcTimestamp(local: string) {
  const date = new Date(local);
  return Number.isNaN(date.getTime()) ? '' : date.toISOString().replace('.000Z', 'Z');
}

export function rowTotal(total: string, filtered: boolean, noun: readonly [string, string] = ['row', 'rows']) {
  const count = Number.parseInt(total, 10);
  const number = `${Number.isNaN(count) ? total : count.toLocaleString('en-US')}${total.endsWith('+') ? '+' : ''}`;
  return `${number} ${filtered ? 'matching ' : ''}${total === '1' ? noun[0] : noun[1]}`;
}

export const addTotals = (a: string, b: string) =>
  `${Number.parseInt(a, 10) + Number.parseInt(b, 10)}${a.endsWith('+') || b.endsWith('+') ? '+' : ''}`;

export function useUrlDraft(current: string, commit: (draft: string) => void) {
  const [draft, setDraft] = useState(current);
  const inFlight = useRef<string[]>([]);
  useEffect(() => {
    const landed = inFlight.current.lastIndexOf(current);
    inFlight.current = landed < 0 ? [] : inFlight.current.slice(landed + 1);
    if (landed < 0) setDraft(current);
  }, [current]);
  const send = useEffectEvent(() => {
    const next = draft.trim();
    if (next === (inFlight.current.at(-1) ?? current).trim()) return;
    inFlight.current = next === current ? [] : [...inFlight.current, next];
    commit(next);
  });
  useEffect(() => {
    const pathname = window.location.pathname;
    const timer = setTimeout(() => {
      if (window.location.pathname === pathname) send();
    }, 250);
    return () => clearTimeout(timer);
  }, [draft]);
  return [draft, setDraft] as const;
}
