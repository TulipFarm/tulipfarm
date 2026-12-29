import {
  AccessDenied,
  SourceAuthorizationUnavailable,
  withCheckedSources,
  type AuthorizationTransaction,
} from '@tulipfarm/access';
import { pipelined } from '@tulipfarm/workspace-storage/transaction-reads';

const authorizationBatch = 25;
const abortedTransaction = '25P02';
const errorCode = (error: unknown) => (error as { code?: unknown } | null)?.code;

type Client = AuthorizationTransaction['client'];
export type OnUnchecked = () => void;

async function readable<R>(client: Client | undefined, checks: () => Promise<R>[], size: number) {
  const results = client && size > 1 ? await pipelined(client, checks) : await Promise.allSettled(checks());
  return results as PromiseSettledResult<R>[];
}

function failure(failures: unknown[]) {
  return failures.find(error => errorCode(error) !== abortedTransaction) ?? failures[0];
}

export async function readableItems<T, R>(
  client: Client,
  items: readonly T[],
  check: (item: T) => Promise<R>,
  onUnchecked: OnUnchecked,
) {
  const kept: { item: T; result: R }[] = [];
  for (let start = 0; start < items.length; start += authorizationBatch) {
    const batch = items.slice(start, start + authorizationBatch);
    const results = await readable(client, () => batch.map(item => check(item)), batch.length);
    const failures = results.flatMap(result =>
      result.status === 'rejected' && !(result.reason instanceof AccessDenied) ? [result.reason as unknown] : [],
    );
    if (failures.length) throw failure(failures);
    for (const [index, result] of results.entries())
      if (result.status === 'fulfilled') kept.push({ item: batch[index]!, result: result.value });
      else if (result.reason instanceof SourceAuthorizationUnavailable) onUnchecked();
  }
  return kept;
}

export function visiblePage<T extends { id: string }>(
  query: { after?: string | undefined; limit: number },
  load: (after: string | undefined, limit: number) => Promise<T[]>,
  authorize: (item: T) => Promise<void>,
  client?: Client,
  onUnchecked?: OnUnchecked,
) {
  const read = () => loadVisiblePage(query, load, authorize, client, onUnchecked);
  return client ? withCheckedSources({ client }, read) : read();
}

async function loadVisiblePage<T extends { id: string }>(
  query: { after?: string | undefined; limit: number },
  load: (after: string | undefined, limit: number) => Promise<T[]>,
  authorize: (item: T) => Promise<void>,
  client?: Client,
  onUnchecked?: OnUnchecked,
) {
  const visible: T[] = [];
  let after = query.after;
  const deadline = Date.now() + 10000;
  for (let scanned = 0; scanned < 10000;) {
    const rows = await load(after, 100);
    for (let start = 0; start < rows.length;) {
      if (Date.now() >= deadline) throw new SourceAuthorizationUnavailable();
      const size = client ? Math.min(authorizationBatch, query.limit + 1 - visible.length) : 1;
      const batch = rows.slice(start, start + size);
      start += batch.length;
      scanned += batch.length;
      const results = await readable(client, () => batch.map(row => authorize(row)), batch.length);
      const failures = results.flatMap(result =>
        result.status === 'rejected' &&
        (!(result.reason instanceof AccessDenied) ||
          (!onUnchecked && result.reason instanceof SourceAuthorizationUnavailable))
          ? [result.reason as unknown]
          : [],
      );
      if (failures.length) throw failure(failures);
      if (
        results.some(result => result.status === 'rejected' && result.reason instanceof SourceAuthorizationUnavailable)
      )
        onUnchecked?.();
      visible.push(...batch.filter((_, index) => results[index]?.status === 'fulfilled'));
      if (visible.length > query.limit) {
        const items = visible.slice(0, query.limit);
        return { items, nextCursor: items.at(-1)?.id ?? null };
      }
    }
    if (rows.length < 100) return { items: visible, nextCursor: null };
    after = rows.at(-1)?.id;
  }
  throw new SourceAuthorizationUnavailable();
}
