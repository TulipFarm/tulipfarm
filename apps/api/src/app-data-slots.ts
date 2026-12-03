export const busy = Symbol('busy');

export function createFairSlots({
  slots,
  perKey,
  waitMs,
  queue: most,
}: {
  slots: number;
  perKey: number;
  waitMs: number;
  queue: number;
}) {
  type Waiter = { grant: () => void; refuse: () => void };
  let free = slots;
  let queued = 0;
  const held = new Map<string, number>();
  const turns = new Map<string, Waiter[]>();
  const take = (key: string) => {
    free--;
    held.set(key, (held.get(key) ?? 0) + 1);
  };
  const leave = (key: string, waiter: Waiter) => {
    const waiting = turns.get(key)!;
    waiting.splice(waiting.indexOf(waiter), 1);
    if (!waiting.length) turns.delete(key);
    queued--;
  };
  const release = (key: string) => {
    free++;
    const left = held.get(key)! - 1;
    if (left) held.set(key, left);
    else held.delete(key);
    for (const [next, waiting] of turns) {
      if ((held.get(next) ?? 0) >= perKey) continue;
      const waiter = waiting[0]!;
      leave(next, waiter);
      if (turns.delete(next)) turns.set(next, waiting);
      take(next);
      waiter.grant();
      return;
    }
  };
  const longest = () => {
    let found: Waiter[] = [];
    for (const waiting of turns.values()) if (waiting.length > found.length) found = waiting;
    return found;
  };
  const queue = (key: string) =>
    new Promise<boolean>(resolve => {
      if (queued >= most) {
        const crowded = longest();
        if ((turns.get(key)?.length ?? 0) >= crowded.length) return resolve(false);
        crowded.at(-1)!.refuse();
      }
      const timer = setTimeout(() => waiter.refuse(), waitMs);
      const waiter: Waiter = {
        grant: () => {
          clearTimeout(timer);
          resolve(true);
        },
        refuse: () => {
          clearTimeout(timer);
          leave(key, waiter);
          resolve(false);
        },
      };
      const waiting = turns.get(key);
      if (waiting) waiting.push(waiter);
      else turns.set(key, [waiter]);
      queued++;
    });
  return {
    async run<T>(key: string, work: () => Promise<T>): Promise<T | typeof busy> {
      if (free > 0 && (held.get(key) ?? 0) < perKey) take(key);
      else if (!(await queue(key))) return busy;
      try {
        return await work();
      } finally {
        release(key);
      }
    },
  };
}
