export function createExpiringMap<Value>({
  ttlMs,
  entries,
  now = () => Date.now(),
}: {
  ttlMs: number;
  entries: number;
  now?: () => number;
}) {
  const held = new Map<string, { value: Value; endsAt: number }>();
  return {
    get(key: string) {
      const entry = held.get(key);
      return entry && entry.endsAt > now() ? entry.value : undefined;
    },
    set(key: string, value: Value) {
      held.delete(key);
      for (const [front, entry] of held) {
        if (held.size < entries && entry.endsAt > now()) break;
        held.delete(front);
      }
      held.set(key, { value, endsAt: now() + ttlMs });
    },
    delete(key: string) {
      held.delete(key);
    },
  };
}

export function createWindows({
  max,
  windowMs,
  entries = 10_000,
  now = () => Date.now(),
}: {
  max: number;
  windowMs: number;
  entries?: number;
  now?: () => number;
}) {
  const windows = createExpiringMap<{ count: number; endsAt: number }>({ ttlMs: windowMs, entries, now });
  return {
    wait(key: string) {
      const window = windows.get(key);
      return window && window.count >= max ? window.endsAt - now() : 0;
    },
    spend(key: string) {
      let window = windows.get(key);
      if (!window) windows.set(key, (window = { count: 0, endsAt: now() + windowMs }));
      window.count++;
      return window.count > max ? window.endsAt - now() : 0;
    },
  };
}
