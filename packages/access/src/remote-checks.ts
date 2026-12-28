import { AsyncLocalStorage } from 'node:async_hooks';
import { SourceAuthorizationUnavailable } from './index.ts';

type Outcome = { ok: true } | { ok: false; error: unknown };
type Pending = { check: () => Promise<void>; concurrent: boolean };
type Scope = { outcomes: Map<string, Outcome>; pending: Map<string, Pending>; inline: boolean };
type Budget = { deadline: number | null; checks: number; unavailable: boolean; milliseconds: number };
const scopes = new AsyncLocalStorage<Scope>();
const budgets = new AsyncLocalStorage<Budget>();
const memos = new AsyncLocalStorage<Map<string, number>>();
const boundTransactions = new AsyncLocalStorage<true>();
const targetCounts = new AsyncLocalStorage<{ checked: number; reused: number; keys: Set<string> }>();

export function countRemoteTargets<T>(operation: () => Promise<T>) {
  return targetCounts.run({ checked: 0, reused: 0, keys: new Set() }, operation);
}

export function remoteTargetCounts() {
  const counts = targetCounts.getStore();
  if (counts) return { checked: counts.checked, reused: counts.reused, distinct: counts.keys.size };
}

export const remoteSourceCheckLimits = { milliseconds: 10_000, checks: 32, concurrent: 8, reuseMilliseconds: 60_000 };

export function remoteSourceCheckKey(value: unknown): string {
  return JSON.stringify(value, (_key, item: unknown) =>
    item && typeof item === 'object' && !Array.isArray(item)
      ? Object.fromEntries(Object.entries(item).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : item,
  );
}

export function createRemoteSourceCheckMemo() {
  const memo = new Map<string, number>();
  return <T>(operation: () => Promise<T>): Promise<T> => (memos.getStore() ? operation() : memos.run(memo, operation));
}

export function withRemoteSourceCheckMemo<T>(operation: () => Promise<T>): Promise<T> {
  return createRemoteSourceCheckMemo()(operation);
}

export function rememberRemoteSourceCheck(key: string) {
  memos.getStore()?.set(key, Date.now());
}

export function isRemoteSourceCheckRemembered(key: string): boolean {
  const reused = remembered(key);
  const counts = targetCounts.getStore();
  if (counts) {
    counts.checked++;
    counts.keys.add(key);
    if (reused) counts.reused++;
  }
  return reused;
}

function remembered(key: string) {
  const memo = memos.getStore();
  const at = memo?.get(key);
  if (at === undefined) return false;
  if (Date.now() - at < remoteSourceCheckLimits.reuseMilliseconds) return true;
  memo!.delete(key);
  return false;
}

function spent(budget: Budget) {
  return budget.unavailable || budget.checks >= remoteSourceCheckLimits.checks || expired(budget);
}

function expired(budget: Budget) {
  return budget.deadline !== null && Date.now() >= budget.deadline;
}

function start(budget: Budget) {
  return (budget.deadline ??= Date.now() + budget.milliseconds);
}

export function withRemoteSourceCheckBudget<T>(
  operation: () => Promise<T>,
  options?: { milliseconds?: number },
): Promise<T> {
  if (budgets.getStore()) return operation();
  return budgets.run(
    {
      deadline: null,
      checks: 0,
      unavailable: false,
      milliseconds: options?.milliseconds ?? remoteSourceCheckLimits.milliseconds,
    },
    operation,
  );
}

export function withoutRemoteSourceChecks<T>(operation: () => Promise<T>): Promise<T> {
  const outcomes = scopes.getStore()?.outcomes ?? new Map<string, Outcome>();
  return scopes.run({ outcomes, pending: new Map(), inline: true }, () =>
    budgets.run({ deadline: null, checks: 0, unavailable: true, milliseconds: 0 }, operation),
  );
}

export function remoteSourceCheckDeadline(milliseconds?: number) {
  const budget = budgets.getStore();
  if (milliseconds === undefined) return budget ? start(budget) : Date.now() + remoteSourceCheckLimits.milliseconds;
  return Math.min(Date.now() + milliseconds, budget ? start(budget) : Infinity);
}

export class RemoteSourceChecksDeferred extends Error {
  constructor() {
    super('Remote source checks deferred');
  }
}

export function flushDeferredRemoteSourceChecks() {
  if (scopes.getStore()?.pending.size) throw new RemoteSourceChecksDeferred();
}

export function withinSourceTransaction<T>(operation: () => Promise<T>): Promise<T> {
  return boundTransactions.run(true, operation);
}

export async function deferRemoteSourceChecks<T>(
  operation: () => Promise<T>,
  options: number | { rounds?: number; milliseconds?: number } = 3,
): Promise<T> {
  if (scopes.getStore() || boundTransactions.getStore()) return operation();
  const rounds = typeof options === 'number' ? options : (options.rounds ?? 3);
  const milliseconds = typeof options === 'number' ? undefined : options.milliseconds;
  return withRemoteSourceCheckBudget(
    () => deferWithin(budgets.getStore()!, operation, rounds),
    milliseconds === undefined ? undefined : { milliseconds },
  );
}

async function runConcurrent(budget: Budget, scope: Scope, pending: [string, Pending][]) {
  if (!pending.length) return;
  start(budget);
  const queue = pending.values();
  await Promise.all(
    Array.from({ length: Math.min(remoteSourceCheckLimits.concurrent, pending.length) }, async () => {
      for (const [key, { check }] of queue) {
        if (expired(budget)) {
          scope.outcomes.set(key, { ok: false, error: new SourceAuthorizationUnavailable() });
          continue;
        }
        try {
          await scopes.exit(check);
          scope.outcomes.set(key, { ok: true });
          rememberRemoteSourceCheck(key);
        } catch (error) {
          scope.outcomes.set(key, { ok: false, error });
        }
      }
    }),
  );
}

async function deferWithin<T>(budget: Budget, operation: () => Promise<T>, rounds: number): Promise<T> {
  const scope: Scope = { outcomes: new Map(), pending: new Map(), inline: false };
  return scopes.run(scope, async () => {
    for (let round = 0; ; round++) {
      scope.inline = round >= rounds;
      try {
        return await operation();
      } catch (error) {
        if (!(error instanceof RemoteSourceChecksDeferred) || !scope.pending.size) throw error;
      }
      const pending = [...scope.pending];
      scope.pending.clear();
      await runConcurrent(
        budget,
        scope,
        pending.filter(([, { concurrent }]) => concurrent),
      );
      for (const [key, { check, concurrent }] of pending) {
        if (concurrent) continue;
        if (spent(budget)) {
          scope.outcomes.set(key, { ok: false, error: new SourceAuthorizationUnavailable() });
          continue;
        }
        budget.checks++;
        start(budget);
        try {
          await scopes.exit(check);
          scope.outcomes.set(key, { ok: true });
          rememberRemoteSourceCheck(key);
        } catch (error) {
          if (error instanceof SourceAuthorizationUnavailable) budget.unavailable = true;
          scope.outcomes.set(key, { ok: false, error });
        }
      }
    }
  });
}

export function remoteSourceCheck(
  key: string,
  check: () => Promise<void>,
  { concurrent = false }: { concurrent?: boolean } = {},
): 'inline' | 'verified' | 'deferred' {
  const scope = scopes.getStore();
  const outcome = scope?.outcomes.get(key);
  if (outcome) {
    if (!outcome.ok) throw outcome.error;
    return 'verified';
  }
  if (remembered(key)) return 'verified';
  const budget = budgets.getStore();
  if (concurrent && budget?.milliseconds === 0) throw new SourceAuthorizationUnavailable();
  if (concurrent && (!scope || scope.inline)) return 'inline';
  if (budget && (concurrent ? expired(budget) : spent(budget))) throw new SourceAuthorizationUnavailable();
  if (!scope || scope.inline) {
    if (budget) {
      budget.checks++;
      start(budget);
    }
    return 'inline';
  }
  scope.pending.set(key, { check, concurrent });
  return 'deferred';
}
