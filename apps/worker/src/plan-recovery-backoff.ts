type DuePlan = { id: string; version: number; quiet: boolean; liveOwners?: number };
type Entry = { state: string; wokeAt: number; delay: number };

export function createPlanRecoveryBackoff(options: { initial?: number; maximum?: number; now?: () => number } = {}) {
  const initial = options.initial ?? 60_000;
  const maximum = options.maximum ?? 60 * 60_000;
  const now = options.now ?? Date.now;
  const entries = new Map<string, Entry>();
  let pruned = 0;
  return {
    due(plan: DuePlan) {
      const at = now();
      if (at - pruned >= maximum) {
        for (const [id, entry] of entries) if (at - entry.wokeAt > 2 * maximum) entries.delete(id);
        pruned = at;
      }
      if (!plan.quiet) {
        entries.delete(plan.id);
        return true;
      }
      const state = `${plan.version}:${plan.liveOwners ?? 0}`;
      const entry = entries.get(plan.id);
      if (!entry || entry.state !== state) {
        entries.set(plan.id, { state, wokeAt: at, delay: initial });
        return true;
      }
      if (at < entry.wokeAt + entry.delay) return false;
      entries.set(plan.id, { state, wokeAt: at, delay: Math.min(entry.delay * 2, maximum) });
      return true;
    },
  };
}
