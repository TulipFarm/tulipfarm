import type { Client } from 'pg';

type QueryClient = Pick<Client, 'query'>;
type Memos = Map<string, Promise<unknown>>;

const transactionMemos = new WeakMap<object, Memos>();

export function openTransactionMemos(client: object): Memos {
  const memos: Memos = new Map();
  transactionMemos.set(client, memos);
  return memos;
}

export function closeTransactionMemos(client: object, memos: Memos) {
  if (transactionMemos.get(client) === memos) transactionMemos.delete(client);
}

export function memoizeInTransaction<T>(client: object, key: string, read: () => Promise<T>): Promise<T> {
  const memos = transactionMemos.get(client);
  if (!memos) return read();
  const known = memos.get(key);
  if (known) return known as Promise<T>;
  const pending = read();
  memos.set(key, pending);
  pending.catch(() => {
    if (memos.get(key) === pending) memos.delete(key);
  });
  return pending;
}

export async function relationInstalled(client: QueryClient, relation: string) {
  return memoizeInTransaction(client, `relation:${relation}`, async () =>
    Boolean((await client.query('SELECT to_regclass($1) IS NOT NULL AS installed', [relation])).rows[0]?.installed),
  );
}

export function rememberInTransaction<T>(client: object, key: string, value: T) {
  transactionMemos.get(client)?.set(key, Promise.resolve(value));
}

export function knownInTransaction(client: object, key: string) {
  return transactionMemos.get(client)?.has(key) ?? false;
}

export function forgetInTransaction(client: object, prefix: string) {
  const memos = transactionMemos.get(client);
  if (memos) for (const key of memos.keys()) if (key.startsWith(prefix)) memos.delete(key);
}

export async function pipelined(client: QueryClient, issue: () => Promise<unknown>[]) {
  const connection = client as { pipeline?: boolean | undefined };
  const previous = connection.pipeline;
  connection.pipeline = true;
  let pending: Promise<unknown>[];
  try {
    pending = issue();
  } catch (error) {
    connection.pipeline = previous;
    throw error;
  }
  const settled = await Promise.allSettled(pending);
  await restorePipeline(client, previous);
  return settled;
}

type PipelineState = {
  pipeline?: boolean | undefined;
  _sentQueryQueue?: unknown[];
  _activeQuery?: unknown;
  once?: (event: 'drain' | 'end', listener: () => void) => unknown;
  off?: (event: 'drain' | 'end', listener: () => void) => unknown;
};

async function restorePipeline(client: QueryClient, previous: boolean | undefined) {
  const connection = client as unknown as PipelineState;
  const busy = () => (connection._sentQueryQueue?.length ?? 0) > 0 || Boolean(connection._activeQuery);
  if (!previous && connection.once && connection.off)
    while (busy() && connection.pipeline === true)
      await new Promise<void>(resolve => {
        const done = () => {
          connection.off!('drain', done);
          connection.off!('end', done);
          resolve();
        };
        connection.once!('drain', done);
        connection.once!('end', done);
      });
  connection.pipeline = previous;
}

export async function pipelinedAll<const T extends readonly (() => Promise<unknown>)[]>(
  client: QueryClient,
  tasks: T,
): Promise<{ -readonly [K in keyof T]: Awaited<ReturnType<T[K]>> }> {
  type Results = { -readonly [K in keyof T]: Awaited<ReturnType<T[K]>> };
  if (tasks.length < 2) return (await Promise.all(tasks.map(task => task()))) as Results;
  const settled = await pipelined(client, () => tasks.map(task => task()));
  const failed = settled.filter(result => result.status === 'rejected');
  if (failed.length)
    throw (failed.find(result => (result.reason as { code?: unknown } | null)?.code !== '25P02') ?? failed[0])!.reason;
  return settled.map(result => (result as PromiseFulfilledResult<unknown>).value) as Results;
}
