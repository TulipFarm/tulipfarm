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

const endHooks = new WeakMap<object, (() => void)[]>();

export function openTransactionEnd(client: object) {
  const hooks: (() => void)[] = [];
  endHooks.set(client, hooks);
  return () => {
    if (endHooks.get(client) === hooks) endHooks.delete(client);
    for (const hook of hooks)
      try {
        hook();
      } catch {}
  };
}

export function onTransactionEnd(client: object, hook: () => void) {
  const hooks = endHooks.get(client);
  hooks?.push(hook);
  return hooks !== undefined;
}

const callers = new WeakMap<object, Error>();

export function captureCaller(below: (...args: never[]) => unknown) {
  const limit = Error.stackTraceLimit;
  Error.stackTraceLimit = 32;
  const caller = new Error('transaction caller');
  Error.captureStackTrace(caller, below);
  Error.stackTraceLimit = limit;
  return caller;
}

export function rememberCaller(client: object, caller: Error) {
  callers.set(client, caller);
}

export function transactionCaller(client: object) {
  return callers.get(client);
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

const workspaceRelation = /^"?ws_[0-9a-f]{32}"?\./;
const knownRelations = new Set<string>();

async function rememberedRelation(client: QueryClient, check: 'installed' | 'readable', relation: string, sql: string) {
  const { host, port, database } = client as { host?: string; port?: number; database?: string };
  const key =
    host && workspaceRelation.test(relation) ? JSON.stringify([check, host, port, database, relation]) : undefined;
  if (key && knownRelations.has(key)) return true;
  return memoizeInTransaction(client, `${check}:${relation}`, async () => {
    const present = Boolean((await client.query(sql, [relation])).rows[0]?.[check]);
    if (present && key) knownRelations.add(key);
    return present;
  });
}

export async function relationInstalled(client: QueryClient, relation: string) {
  return rememberedRelation(client, 'installed', relation, 'SELECT to_regclass($1) IS NOT NULL AS installed');
}

export async function relationReadable(client: QueryClient, relation: string) {
  return rememberedRelation(
    client,
    'readable',
    relation,
    `SELECT CASE WHEN to_regclass($1) IS NULL THEN false ELSE has_table_privilege($1, 'SELECT') END AS readable`,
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

type LookupType = 'uuid' | 'text';
type LookupRow = Record<string, any>;
type LookupResult = { rows: LookupRow[]; rowCount: number };
type Lookup = { values: readonly string[]; resolve: (result: LookupResult) => void; reject: (error: unknown) => void };

const waitingLookups = new WeakMap<object, Map<string, Lookup[]>>();

export async function sharedLookup(
  client: QueryClient,
  sql: string,
  types: readonly LookupType[],
  values: readonly string[],
): Promise<LookupResult> {
  if (!(client as { pipeline?: boolean | undefined }).pipeline) return single(client, sql, values);
  const waiting = waitingLookups.get(client) ?? new Map<string, Lookup[]>();
  waitingLookups.set(client, waiting);
  const key = `${types.join()}:${sql}`;
  return new Promise<LookupResult>((resolve, reject) => {
    const lookup = { values, resolve, reject };
    const batch = waiting.get(key);
    if (batch) {
      batch.push(lookup);
      return;
    }
    const opened = [lookup];
    waiting.set(key, opened);
    setImmediate(() => {
      waiting.delete(key);
      void runLookups(client, sql, types, opened);
    });
  });
}

async function single(client: QueryClient, sql: string, values: readonly string[]): Promise<LookupResult> {
  const { rows } = await client.query<LookupRow>(sql, [...values]);
  return { rows, rowCount: rows.length };
}

async function runLookups(client: QueryClient, sql: string, types: readonly LookupType[], batch: readonly Lookup[]) {
  const keys = batch.map(lookup => JSON.stringify(lookup.values));
  const distinct = [...new Map(batch.map((lookup, index) => [keys[index]!, lookup.values] as const))].sort(
    ([left], [right]) => (left < right ? -1 : 1),
  );
  try {
    if (distinct.length === 1) {
      const result = await single(client, sql, distinct[0]![1]);
      for (const lookup of batch) lookup.resolve(result);
      return;
    }
    const columns = types.map((_, index) => `v${index + 1}`);
    const arrays = types.map((type, index) => `$${index + 1}::${type}[]`);
    const { rows } = await client.query<LookupRow>(
      `SELECT lookup.position AS lookup_position, found.* FROM unnest(${arrays.join()}) WITH ORDINALITY AS lookup(${columns.join()},position) CROSS JOIN LATERAL (${sql.replace(/\$(\d+)/g, 'lookup.v$1')} OFFSET 0) found`,
      types.map((_, index) => distinct.map(([, values]) => values[index])),
    );
    const found = new Map(distinct.map(([key]) => [key, [] as LookupRow[]]));
    for (const { lookup_position: position, ...row } of rows) found.get(distinct[Number(position) - 1]![0])!.push(row);
    for (const [index, lookup] of batch.entries()) {
      const own = found.get(keys[index]!)!;
      lookup.resolve({ rows: own, rowCount: own.length });
    }
  } catch (error) {
    for (const lookup of batch) lookup.reject(error);
  }
}
