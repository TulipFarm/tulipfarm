import { AccessDenied, SourceAuthorizationUnavailable, type AuthorizationTransaction } from '@tulipfarm/access';
import { pipelined } from '@tulipfarm/workspace-storage/transaction-reads';

const authorizationBatch = 25;
const abortedTransaction = '25P02';
const errorCode = (error: unknown) => (error as { code?: unknown } | null)?.code;

export async function visiblePage<T extends { id: string }>(
  query: { after?: string | undefined; limit: number },
  load: (after: string | undefined, limit: number) => Promise<T[]>,
  authorize: (item: T) => Promise<void>,
  client?: AuthorizationTransaction['client'],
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
      const checks = () => batch.map(row => authorize(row));
      const results = client && batch.length > 1 ? await pipelined(client, checks) : await Promise.allSettled(checks());
      const failures = results.flatMap(result =>
        result.status === 'rejected' &&
        (!(result.reason instanceof AccessDenied) || result.reason instanceof SourceAuthorizationUnavailable)
          ? [result.reason as unknown]
          : [],
      );
      if (failures.length) throw failures.find(error => errorCode(error) !== abortedTransaction) ?? failures[0];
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
