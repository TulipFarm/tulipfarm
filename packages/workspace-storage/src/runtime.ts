import { AsyncLocalStorage } from 'node:async_hooks';
import { Pool, type QueryResult } from 'pg';
import { z } from 'zod';
import {
  inBackgroundJob,
  log,
  observeChatDetail,
  observeChatTransaction,
  observeWorkspaceAdmission,
  observeStep,
  observeWorkspaceConnection,
  recordWorkspaceAdmissionRejection,
  transientStorageFailure,
} from '@tulipfarm/observability';
import { commonTables, qualified, workspaceIdSchema, workspaceNames } from './names.ts';
import { captureCaller, rememberCaller } from './transaction-reads.ts';
import { inPipelinedTransaction, settledValue, type SqlClient } from './transactions.ts';

export {
  commonTables,
  qualified,
  tableTableName,
  workspaceIdFromSchema,
  workspaceIdSchema,
  workspaceNames,
} from './names.ts';
export { afterCommit, afterCommitMark } from './transactions.ts';
export {
  forgetInTransaction,
  knownInTransaction,
  memoizeInTransaction,
  pipelinedAll,
  relationInstalled,
  rememberInTransaction,
} from './transaction-reads.ts';
export type { WorkspaceId } from './names.ts';
export type { SqlClient } from './transactions.ts';

export const commonCompatibility = Object.freeze({ minimum: 1, maximum: 202 });

export const runtimeCredentialSchema = z.object({
  workspaceId: workspaceIdSchema,
  generation: z.number().int().nonnegative(),
  connectionString: z.url().refine(value => ['postgres:', 'postgresql:'].includes(new URL(value).protocol)),
});
export type RuntimeCredential = z.infer<typeof runtimeCredentialSchema>;
const configSchema = z.object({
  maxPools: z.number().int().min(1).max(100).default(8),
  connectionsPerPool: z.number().int().min(1).max(20).default(2),
  maxConcurrentTransactions: z.number().int().min(1).default(8),
  maxBackgroundTransactions: z.number().int().min(1).optional(),
  reservedBackgroundTransactions: z.number().int().nonnegative().optional(),
  maxQueue: z.number().int().nonnegative().default(1000),
  waitTimeoutMs: z.number().int().min(1).default(5_000),
  connectionTimeoutMs: z.number().int().min(1).default(5_000),
  statementTimeoutMs: z.number().int().min(1).default(30_000),
  idleTimeoutMs: z.number().int().min(1).default(30_000),
  replicaCount: z.number().int().min(1),
  reservedConnections: z.number().int().nonnegative(),
  databaseConnectionBudget: z.number().int().min(1),
});
type Entry = {
  pool: Pool;
  workspaceId: string;
  generation: number;
  claims: number;
  idleSince: number;
  retiring: boolean;
};
type Lane = { connections: number; backgroundConnections: number };
type AdmissionRequest = { workspaceId: string; background: boolean; admission: boolean };
type Waiter = AdmissionRequest & { resolve: () => void; reject: (error: Error) => void };

export class StorageUnavailableError extends Error {
  readonly code:
    | 'closed'
    | 'queue_full'
    | 'wait_timeout'
    | 'caller_left'
    | 'pool_capacity'
    | 'stale_credential'
    | 'incompatible_version'
    | 'updating'
    | 'disabled';
  constructor(code: StorageUnavailableError['code'], options?: ErrorOptions) {
    super(`Workspace storage unavailable (${code})`, options);
    this.code = code;
    this.name = 'StorageUnavailableError';
  }
}

const missingSchemaCodes = new Set(['42P01', '42703', '42704', '42883']);

export function workspaceSchemaPending(
  error: unknown,
): error is StorageUnavailableError & { code: 'incompatible_version' | 'updating' } {
  return (
    error instanceof StorageUnavailableError && (error.code === 'incompatible_version' || error.code === 'updating')
  );
}

export function transientStorageError(error: unknown): boolean {
  return transientStorageFailure(error);
}

type CallerScope = { signal: AbortSignal };
const callerScopes = new AsyncLocalStorage<CallerScope>();
const credentialReuseMs = 1000;

export function withCallerSignal<T>(signal: AbortSignal, call: () => T): T {
  return callerScopes.run({ signal }, call);
}

function unavailable(reason: unknown) {
  return reason instanceof StorageUnavailableError ? reason : new StorageUnavailableError('wait_timeout');
}

class TransactionDeadline {
  readonly controller = new AbortController();
  readonly signal = this.controller.signal;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private readonly deadlineAt: number | undefined;
  private readonly caller = callerScopes.getStore()?.signal;
  private readonly callerLeft = () => this.controller.abort(new StorageUnavailableError('caller_left'));

  constructor(deadlineAt?: number) {
    this.deadlineAt = deadlineAt;
    if (this.caller?.aborted) this.callerLeft();
    else this.caller?.addEventListener('abort', this.callerLeft, { once: true });
    const tick = () => {
      if (deadlineAt === undefined) return;
      const remaining = deadlineAt - Date.now();
      if (remaining <= 0) this.controller.abort(new StorageUnavailableError('wait_timeout'));
      else this.timer = setTimeout(tick, Math.min(remaining, 2_147_483_647));
    };
    tick();
  }

  check() {
    if (this.deadlineAt !== undefined && Date.now() >= this.deadlineAt)
      this.controller.abort(new StorageUnavailableError('wait_timeout'));
    if (this.signal.aborted) throw unavailable(this.signal.reason);
  }

  started() {
    this.caller?.removeEventListener('abort', this.callerLeft);
  }

  async wait<T>(operation: () => Promise<T>, releaseLate?: (value: T) => void): Promise<T> {
    this.check();
    return new Promise<T>((resolve, reject) => {
      const abort = () => reject(unavailable(this.signal.reason));
      this.signal.addEventListener('abort', abort, { once: true });
      void Promise.resolve()
        .then(() => {
          this.check();
          return operation();
        })
        .then(
          value => {
            this.signal.removeEventListener('abort', abort);
            try {
              this.check();
            } catch (error) {
              releaseLate?.(value);
              reject(error);
              return;
            }
            resolve(value);
          },
          (error: unknown) => {
            this.signal.removeEventListener('abort', abort);
            reject(this.signal.aborted ? unavailable(this.signal.reason) : error);
          },
        );
    });
  }

  dispose() {
    this.started();
    clearTimeout(this.timer);
  }
}

const workspaceAccessSchema = z.object({ allowed: z.boolean() });
const compatibilitySchema = z
  .object({
    minimum: z.number().int().nonnegative(),
    maximum: z.number().int().nonnegative(),
    deadlineAt: z.number().int().optional(),
    cancelWithCaller: z.boolean().optional(),
  })
  .refine(({ minimum, maximum }) => maximum >= minimum);
const identitySchema = z.object({ session_user: z.string(), current_user: z.string(), fenced: z.boolean() });
const versionSchema = z.object({ version: z.number().int() });
const missingSchemaObject = (error: unknown): error is Error & { code: string } =>
  error instanceof Error && 'code' in error && typeof error.code === 'string' && missingSchemaCodes.has(error.code);

function missingTableName(error: Error) {
  const name = (/of relation "([^"]+)"/.exec(error.message) ?? /^relation "([^"]+)"/.exec(error.message))?.[1];
  const table = name?.split('.').at(-1) ?? '';
  return /^tf_[a-z0-9_]{1,60}$/.test(table) ? table : /^g_[0-9a-f]{32}$/.test(table) ? 'custom' : 'other';
}

const fenceInstalled =
  "EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'app' AND p.proname = 'workspace_access')";

export async function fenceWorkspaceAccess(
  client: SqlClient,
  workspaceId: string,
  exclusive = false,
  installed?: boolean,
) {
  installed ??= Boolean(
    (
      await client.query(
        "SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'app' AND p.proname = 'workspace_access'",
      )
    ).rowCount,
  );
  if (!installed) return;
  const result = await client.query('SELECT app.workspace_access($1::uuid, $2::boolean) AS allowed', [
    workspaceId,
    exclusive,
  ]);
  if (!workspaceAccessSchema.parse(result.rows[0]).allowed) throw new StorageUnavailableError('disabled');
}

export function createWorkspaceRuntime(
  options: z.input<typeof configSchema> & {
    resolveCredential: (workspaceId: string, signal: AbortSignal) => Promise<RuntimeCredential>;
    background?: () => boolean;
  },
) {
  const config = configSchema.parse(options);
  if (
    config.maxPools * config.connectionsPerPool * config.replicaCount + config.reservedConnections >
    config.databaseConnectionBudget
  )
    throw new Error('Workspace pools exceed the deployment connection budget');
  const isBackground = options.background ?? inBackgroundJob;
  const maxBackground = Math.min(
    config.maxConcurrentTransactions,
    config.maxBackgroundTransactions ?? Math.max(1, config.maxConcurrentTransactions - 1),
  );
  if (config.reservedBackgroundTransactions !== undefined && config.reservedBackgroundTransactions > maxBackground)
    throw new Error('Reserved background transactions exceed the background transaction limit');
  const reserve =
    config.reservedBackgroundTransactions ?? Math.min(maxBackground, config.maxConcurrentTransactions >= 2 ? 1 : 0);
  const connectionReserve = Math.min(reserve, config.connectionsPerPool - 1);
  const entries = new Map<string, Entry>();
  const lanes = new Map<string, Lane>();
  const generations = new Map<string, number>();
  const inFlightMemberChecks = new Map<string, Promise<boolean>>();
  const verifiedClients = new WeakSet<object>();
  let fenceSeen = false;
  const callerCredentials = new WeakMap<
    CallerScope,
    Map<string, { pending: Promise<RuntimeCredential | undefined>; at: number }>
  >();
  const queue: Waiter[] = [];
  const backgroundQueue: Waiter[] = [];
  const closing = new Set<Promise<void>>();
  let active = 0;
  let activeBackground = 0;
  let closed = false;
  let shutdownResolve: (() => void) | undefined;

  function remove(entry: Entry) {
    entries.delete(`${entry.workspaceId}:${entry.generation}`);
    const end = entry.pool.end();
    closing.add(end);
    const settled = () => closing.delete(end);
    void end.then(settled, settled);
    return end;
  }

  const eviction = setInterval(
    () => {
      for (const entry of entries.values()) {
        if (!entry.claims && (entry.retiring || Date.now() - entry.idleSince >= config.idleTimeoutMs))
          void remove(entry);
      }
    },
    Math.min(config.idleTimeoutMs, 1_000),
  );
  eviction.unref();
  const stopAdmissionMetrics = observeWorkspaceAdmission(() => ({
    active,
    activeBackground,
    queued: queuedTransactions(queue),
    queuedBackground: queuedTransactions(backgroundQueue),
    limit: config.maxConcurrentTransactions,
  }));

  function queuedTransactions(waiters: Waiter[]) {
    return waiters.reduce((count, waiter) => count + (waiter.admission ? 1 : 0), 0);
  }

  function laneFor(workspaceId: string) {
    let lane = lanes.get(workspaceId);
    if (!lane) lanes.set(workspaceId, (lane = { connections: 0, backgroundConnections: 0 }));
    return lane;
  }

  function connectionFree(workspaceId: string) {
    return (lanes.get(workspaceId)?.connections ?? 0) < config.connectionsPerPool;
  }

  function slotFree(place: AdmissionRequest) {
    return (
      !place.admission ||
      (active < config.maxConcurrentTransactions && (!place.background || activeBackground < maxBackground))
    );
  }

  function runnable(place: AdmissionRequest) {
    return connectionFree(place.workspaceId) && slotFree(place);
  }

  function lastConnectionFor(workspaceId: string) {
    const lane = laneFor(workspaceId);
    if (lane.connections < config.connectionsPerPool - 1) return undefined;
    return lane.backgroundConnections < connectionReserve ? 'job' : 'request';
  }

  function nextWaiter() {
    const request = queue.find(runnable);
    const job = backgroundQueue.find(
      waiter =>
        runnable(waiter) &&
        !(
          lastConnectionFor(waiter.workspaceId) === 'request' &&
          queue.some(other => other.workspaceId === waiter.workspaceId && runnable(other))
        ),
    );
    if (!request || !job) return request ?? job;
    if (activeBackground < reserve) return job;
    if (active < config.maxConcurrentTransactions - 1 && lastConnectionFor(request.workspaceId) === 'job')
      return backgroundQueue.find(waiter => waiter.workspaceId === request.workspaceId && runnable(waiter)) ?? request;
    return request;
  }

  function dispatch() {
    for (let waiter = nextWaiter(); waiter; waiter = nextWaiter()) {
      const lane = laneFor(waiter.workspaceId);
      lane.connections++;
      if (waiter.background) lane.backgroundConnections++;
      if (waiter.admission) {
        active++;
        if (waiter.background) activeBackground++;
      }
      waiter.resolve();
    }
  }

  function acquire(place: AdmissionRequest, deadline: TransactionDeadline): Promise<void> {
    deadline.check();
    if (closed) return Promise.reject(new StorageUnavailableError('closed'));
    const { workspaceId, background } = place;
    const waiting = background ? backgroundQueue : queue;
    const saturated = !connectionFree(workspaceId) && slotFree(place);
    let granted = false;
    let waiter!: Waiter;
    const wait = new Promise<void>((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        deadline.signal.removeEventListener('abort', abort);
        waiting.splice(waiting.indexOf(waiter), 1);
      };
      const abort = () => {
        const error = unavailable(deadline.signal.reason);
        recordWorkspaceAdmissionRejection(error.code, background);
        waiter.reject(error);
      };
      waiter = {
        ...place,
        resolve: () => {
          granted = true;
          cleanup();
          resolve();
        },
        reject: error => {
          cleanup();
          forgetLane(workspaceId);
          reject(error);
        },
      };
      const timer = setTimeout(
        () => {
          recordWorkspaceAdmissionRejection(saturated ? 'connection_timeout' : 'wait_timeout', background);
          waiter.reject(new StorageUnavailableError('wait_timeout'));
        },
        saturated ? config.connectionTimeoutMs : config.waitTimeoutMs,
      );
      deadline.signal.addEventListener('abort', abort, { once: true });
      waiting.push(waiter);
    });
    dispatch();
    if (
      !granted &&
      place.admission &&
      queuedTransactions(queue) + (background ? queuedTransactions(backgroundQueue) : 0) > config.maxQueue
    ) {
      recordWorkspaceAdmissionRejection('queue_full', background);
      waiter.reject(new StorageUnavailableError('queue_full'));
      return wait;
    }
    return saturated && place.admission ? observeWorkspaceConnection('wait', () => wait) : wait;
  }

  function forgetLane(workspaceId: string) {
    const lane = lanes.get(workspaceId);
    if (lane && !lane.connections) lanes.delete(workspaceId);
  }

  function release({ workspaceId, background, admission }: AdmissionRequest) {
    const lane = laneFor(workspaceId);
    lane.connections--;
    if (background) lane.backgroundConnections--;
    if (admission) {
      active--;
      if (background) activeBackground--;
    }
    dispatch();
    forgetLane(workspaceId);
    if (closed && !active) shutdownResolve?.();
  }

  async function credentialFor(workspaceId: string, deadline: TransactionDeadline) {
    const scope = callerScopes.getStore();
    const shared = scope && callerCredentials.get(scope)?.get(workspaceId);
    if (shared && Date.now() - shared.at < credentialReuseMs) {
      const credential = await deadline.wait(() => shared.pending);
      if (credential && credential.generation === generations.get(workspaceId)) return credential;
    }
    const read = readCredential(workspaceId, deadline);
    if (scope) {
      let credentials = callerCredentials.get(scope);
      if (!credentials) callerCredentials.set(scope, (credentials = new Map()));
      credentials.set(workspaceId, { pending: read.catch(() => undefined), at: Date.now() });
    }
    return read;
  }

  function prefetchCredential(workspaceIdInput: string) {
    const parsed = workspaceIdSchema.safeParse(workspaceIdInput);
    if (!parsed.success || closed) return;
    const deadline = new TransactionDeadline();
    void credentialFor(parsed.data, deadline)
      .catch(() => undefined)
      .finally(() => deadline.dispose());
  }

  async function readCredential(workspaceId: string, deadline: TransactionDeadline) {
    const controller = new AbortController();
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      const value = await deadline.wait(() =>
        Promise.race([
          options.resolveCredential(workspaceId, AbortSignal.any([controller.signal, deadline.signal])),
          new Promise<never>((_, reject) => {
            timeout = setTimeout(() => {
              reject(new StorageUnavailableError('wait_timeout'));
              controller.abort();
            }, config.connectionTimeoutMs);
          }),
        ]),
      );
      const credential = runtimeCredentialSchema.parse(value);
      const names = workspaceNames(workspaceId);
      const url = new URL(credential.connectionString);
      if (credential.workspaceId !== workspaceId || decodeURIComponent(url.username) !== names.runtime)
        throw new Error('Runtime credential does not match the workspace login');
      if (url.searchParams.has('user') || url.searchParams.has('options'))
        throw new Error('Runtime credential contains a role or session override');
      const latest = generations.get(workspaceId);
      if (latest !== undefined && credential.generation < latest) throw new StorageUnavailableError('stale_credential');
      generations.set(workspaceId, credential.generation);
      for (const entry of entries.values()) {
        if (entry.workspaceId === workspaceId && entry.generation !== credential.generation) entry.retiring = true;
      }
      return credential;
    } finally {
      clearTimeout(timeout);
    }
  }

  let claimQueue = Promise.resolve();
  function claim(credential: RuntimeCredential, deadline: TransactionDeadline) {
    const previous = claimQueue;
    const result = deadline.wait(() => previous.then(() => claimPool(credential, deadline)), releaseClaim);
    claimQueue = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }

  async function claimPool(credential: RuntimeCredential, deadline: TransactionDeadline) {
    deadline.check();
    const key = `${credential.workspaceId}:${credential.generation}`;
    const cached = entries.get(key);
    if (cached && !cached.retiring) {
      cached.claims++;
      return cached;
    }
    for (const entry of entries.values()) {
      if (!entry.claims && entry.retiring) await deadline.wait(() => remove(entry));
    }
    if (entries.size >= config.maxPools) {
      const idle = [...entries.values()].filter(entry => !entry.claims).sort((a, b) => a.idleSince - b.idleSince)[0];
      if (!idle) throw new StorageUnavailableError('pool_capacity');
      await deadline.wait(() => remove(idle));
    }
    await deadline.wait(() => Promise.all(closing));
    deadline.check();
    if (credential.generation !== generations.get(credential.workspaceId))
      throw new StorageUnavailableError('stale_credential');
    const pool = new Pool({
      connectionString: credential.connectionString,
      max: config.connectionsPerPool,
      connectionTimeoutMillis: config.connectionTimeoutMs,
      idleTimeoutMillis: config.idleTimeoutMs,
      statement_timeout: config.statementTimeoutMs,
      options: '-c search_path=pg_catalog',
    });
    pool.on('error', () => undefined);
    const entry: Entry = {
      pool,
      workspaceId: credential.workspaceId,
      generation: credential.generation,
      claims: 1,
      idleSince: Date.now(),
      retiring: false,
    };
    entries.set(key, entry);
    return entry;
  }

  function releaseClaim(entry: Entry) {
    entry.claims--;
    entry.idleSince = Date.now();
  }

  function hasCurrentMember(workspaceIdInput: string, userId: string): Promise<boolean> {
    const workspaceId = workspaceIdSchema.parse(workspaceIdInput);
    const background = isBackground();
    if (closed) return Promise.reject(new StorageUnavailableError('closed'));
    const key = `${workspaceId}:${userId}:${background ? 'bg' : 'fg'}`;
    const existing = inFlightMemberChecks.get(key);
    if (existing) return existing;
    const check = (async () => {
      const deadline = new TransactionDeadline();
      const place = { workspaceId, background, admission: false };
      let pooled = false;
      let entry: Entry | undefined;
      try {
        entry = await claim(await credentialFor(workspaceId, deadline), deadline);
        await acquire(place, deadline);
        pooled = true;
        deadline.started();
        return (
          (
            await entry.pool.query(
              `SELECT 1 FROM ${qualified(workspaceNames(workspaceId).schema, 'tf_memberships')} WHERE user_id = $1 AND removed_at IS NULL LIMIT 1`,
              [userId],
            )
          ).rowCount === 1
        );
      } finally {
        try {
          if (entry) {
            releaseClaim(entry);
            if (!entry.claims && entry.retiring) await remove(entry);
          }
        } finally {
          if (pooled) release(place);
          deadline.dispose();
        }
      }
    })().finally(() => {
      if (inFlightMemberChecks.get(key) === check) inFlightMemberChecks.delete(key);
    });
    inFlightMemberChecks.set(key, check);
    return check;
  }

  function transaction<T>(
    workspaceIdInput: string,
    compatibility: {
      minimum: number;
      maximum: number;
      access?: 'exclusive';
      deadlineAt?: number;
      cancelWithCaller?: boolean;
    },
    operation: (transaction: {
      client: SqlClient;
      schema: string;
      workspaceId: string;
      commonVersion: number;
    }) => Promise<T>,
  ): Promise<T> {
    const caller = captureCaller(transaction);
    return observeChatTransaction(() => runTransaction(workspaceIdInput, compatibility, operation, caller));
  }

  async function runTransaction<T>(
    workspaceIdInput: string,
    compatibility: {
      minimum: number;
      maximum: number;
      access?: 'exclusive';
      deadlineAt?: number;
      cancelWithCaller?: boolean;
    },
    operation: (transaction: {
      client: SqlClient;
      schema: string;
      workspaceId: string;
      commonVersion: number;
    }) => Promise<T>,
    caller: Error,
  ) {
    const workspaceId = workspaceIdSchema.parse(workspaceIdInput);
    const versions = compatibilitySchema.parse(compatibility);
    const deadline = new TransactionDeadline(versions.deadlineAt);
    const place = { workspaceId, background: isBackground(), admission: true };
    let admitted = false;
    let entry: Entry | undefined;
    try {
      await observeChatDetail('storage-admission', () =>
        observeStep('workspace.admission.wait', () => acquire(place, deadline)),
      );
      admitted = true;
      const credential = await observeChatDetail('storage-credentials', () =>
        observeStep('workspace.credential.resolve', () => credentialFor(workspaceId, deadline)),
      );
      entry = await observeChatDetail('storage-pool', () =>
        observeStep('workspace.runtime.claim', () => claim(credential, deadline)),
      );
      const pool = entry.pool;
      const client = await observeWorkspaceConnection('wait', () =>
        observeChatDetail('storage-connect', () =>
          deadline.wait(
            () => pool.connect(),
            late => late.release(true),
          ),
        ),
      );
      if (!versions.cancelWithCaller) deadline.started();
      return await observeWorkspaceConnection('hold', async () => {
        let destroy = false;
        const onError = () => undefined;
        client.on('error', onError);
        try {
          const names = workspaceNames(workspaceId);
          const exclusive = compatibility.access === 'exclusive';
          const versionQuery = `SELECT count(*)::integer AS version FROM ${qualified(names.schema, commonTables.migrations)}`;
          const fenceKnown = fenceSeen;
          const needIdentity = !fenceKnown || !verifiedClients.has(client);
          const result = await deadline.wait(() =>
            inPipelinedTransaction(
              client,
              connection => [
                ...(needIdentity
                  ? [connection.query(`SELECT session_user, current_user, ${fenceInstalled} AS fenced`)]
                  : []),
                ...(fenceKnown
                  ? [
                      connection.query('SELECT app.workspace_access($1::uuid, $2::boolean) AS allowed', [
                        workspaceId,
                        exclusive,
                      ]),
                      connection.query(versionQuery),
                    ]
                  : []),
              ],
              async (connection, settled) => {
                let index = 0;
                let fenced = fenceKnown;
                if (needIdentity) {
                  const identity = identitySchema.parse(settledValue<QueryResult>(settled[index++]).rows[0]);
                  if (identity.session_user !== names.runtime || identity.current_user !== names.runtime)
                    throw new Error('Runtime login identity mismatch');
                  fenced = identity.fenced;
                }
                let versionRow: unknown;
                if (fenceKnown) {
                  let access: QueryResult;
                  try {
                    access = settledValue<QueryResult>(settled[index++]);
                  } catch (error) {
                    if (error instanceof Error && 'code' in error && error.code === '42883') {
                      fenceSeen = false;
                      verifiedClients.delete(client);
                    }
                    throw error;
                  }
                  if (!workspaceAccessSchema.parse(access.rows[0]).allowed)
                    throw new StorageUnavailableError('disabled');
                  if (needIdentity) verifiedClients.add(client);
                  versionRow = settledValue<QueryResult>(settled[index++]).rows[0];
                } else {
                  await observeChatDetail('storage-fence', () =>
                    fenceWorkspaceAccess(connection, workspaceId, exclusive, fenced),
                  );
                  if (fenced) {
                    fenceSeen = true;
                    verifiedClients.add(client);
                  }
                  versionRow = (await observeChatDetail('storage-version', () => connection.query(versionQuery)))
                    .rows[0];
                }
                const version = versionSchema.parse(versionRow).version;
                if (version < versions.minimum || version > versions.maximum)
                  throw new StorageUnavailableError('incompatible_version');
                deadline.check();
                rememberCaller(connection, caller);
                try {
                  return await observeChatDetail('storage-operation', () =>
                    operation({ client: connection, schema: names.schema, workspaceId, commonVersion: version }),
                  );
                } catch (error) {
                  if (missingSchemaObject(error)) {
                    if (version < commonCompatibility.maximum)
                      throw new StorageUnavailableError('updating', { cause: error });
                    log('error', 'dependency', 'call_failed', {
                      operation: 'workspace.schema-missing',
                      outcome: 'error',
                      'error.type': error.code,
                      table: missingTableName(error),
                      'workspace.version': version,
                    });
                  }
                  throw error;
                }
              },
              {
                statementTimeoutMs: config.statementTimeoutMs,
                ...(versions.deadlineAt !== undefined && {
                  transactionTimeoutMs: Math.min(2_147_483_647, Math.max(1, versions.deadlineAt - Date.now())),
                }),
              },
            ),
          );
          return result;
        } catch (error) {
          destroy = true;
          if (versions.deadlineAt !== undefined && error instanceof Error && 'code' in error && error.code === '25P04')
            throw new StorageUnavailableError('wait_timeout');
          throw error;
        } finally {
          if (destroy) (client as { pipeline?: boolean }).pipeline = false;
          client.release(destroy);
          client.removeListener('error', onError);
        }
      });
    } finally {
      try {
        if (entry) {
          releaseClaim(entry);
          if (!entry.claims && entry.retiring) {
            const removal = remove(entry);
            await deadline.wait(() => removal);
          }
        }
      } finally {
        if (admitted) release(place);
        deadline.dispose();
      }
    }
  }

  let shutdown: Promise<void> | undefined;
  function close() {
    if (shutdown) return shutdown;
    closed = true;
    clearInterval(eviction);
    stopAdmissionMetrics();
    for (const waiter of [...queue, ...backgroundQueue]) waiter.reject(new StorageUnavailableError('closed'));
    shutdown = (async () => {
      if (active)
        await new Promise<void>(resolve => {
          shutdownResolve = resolve;
        });
      await Promise.all([...entries.values()].map(remove));
      await Promise.all(closing);
    })();
    return shutdown;
  }

  return {
    hasCurrentMember,
    prefetchCredential,
    transaction,
    close,
    stats: () => ({
      pools: entries.size,
      activeTransactions: active,
      activeBackgroundTransactions: activeBackground,
      queuedTransactions: queuedTransactions(queue) + queuedTransactions(backgroundQueue),
      queuedBackgroundTransactions: queuedTransactions(backgroundQueue),
      connections: [...entries.values()].reduce((total, entry) => total + entry.pool.totalCount, 0),
    }),
  };
}
