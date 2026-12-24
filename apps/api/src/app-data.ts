import { createHash } from 'node:crypto';
import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { Pool } from 'pg';
import { databasePools } from '@tulipfarm/config/database-connections';
import { z } from 'zod';
import { AccessDenied, type AppActor } from '@tulipfarm/access';
import {
  liveRequestSeconds,
  resolveRequestHandle,
  verifyAppKey,
  verifyRequestHandle,
  type AppKeyRoot,
  type LiveAppRequest,
  type RequestHandleKey,
  type SignedRequestHandle,
} from '@tulipfarm/apps/store';
import { TableValidationError } from '@tulipfarm/tables/definition';
import { taskNotSharedMessage, TaskTableError } from '@tulipfarm/tables/tasks-table';
import type { createTableService } from '@tulipfarm/tables/service';
import { log, recordAppKeyCheck } from '@tulipfarm/observability';
import { busy, createFairSlots } from './app-data-slots.ts';
import { createExpiringMap, createWindows } from './app-data-windows.ts';
import { routeValidation } from './route-validation.ts';
import { requestBoundaryError } from './security.ts';

type ViewTables = Pick<
  ReturnType<typeof createTableService>,
  'listThroughView' | 'readThroughView' | 'mutateThroughView'
>;

const field = z.unknown().optional();

const operations = {
  list: {
    operationId: 'listAppDataV1',
    body: z.strictObject({ parameters: field, query: field }),
    run: (tables: ViewTables, workspaceId: string, actor: AppActor, input: unknown) =>
      tables.listThroughView(workspaceId, actor, input),
  },
  read: {
    operationId: 'readAppDataV1',
    body: z.strictObject({ parameters: field, recordId: field }),
    run: async (tables: ViewTables, workspaceId: string, actor: AppActor, input: unknown) => ({
      record: await tables.readThroughView(workspaceId, actor, input),
    }),
  },
  mutate: {
    operationId: 'mutateAppDataV1',
    body: z.strictObject({
      parameters: field,
      kind: field,
      recordId: field,
      expectedToken: field,
      values: field,
    }),
    run: async (tables: ViewTables, workspaceId: string, actor: AppActor, input: unknown) => ({
      record: await tables.mutateThroughView(workspaceId, actor, input),
    }),
  },
};

export const appDataLookupPool = {
  max: databasePools.appDataLookups,
  query_timeout: 2_000,
  statement_timeout: 2_000,
  keepAlive: true,
  keepAliveInitialDelayMillis: 10_000,
};

type Verdict = { readonly live: LiveAppRequest; readonly checkedAt: number } | { readonly live: null };
type Verdicts = ReturnType<typeof createExpiringMap<Verdict>>;

export function registerAppData(
  app: FastifyInstance,
  dependencies: {
    lookups: Pick<Pool, 'query'>;
    handles: RequestHandleKey;
    appKeys?: AppKeyRoot | null;
    tables: ViewTables;
    limits?: { request?: number; app?: number; refusals?: number; oldLookups?: number };
  },
) {
  const {
    request: perRequest = 200,
    app: perApp = 6_000,
    refusals = 600,
    oldLookups = 120,
  } = dependencies.limits ?? {};
  const windowMs = 60_000;
  const freshSeconds = liveRequestSeconds + 10;
  const liveMs = 5_000;
  const verdictMs = 120_000;
  const verdicts = createExpiringMap<Verdicts>({ ttlMs: verdictMs, entries: 1_000 });
  const keepVerdicts = (appId: string) => {
    const held = verdicts.get(appId) ?? createExpiringMap<Verdict>({ ttlMs: verdictMs, entries: 500 });
    verdicts.set(appId, held);
    return held;
  };
  const oldClosed = createWindows({ max: oldLookups, windowMs });
  const handleCalls = createWindows({ max: perRequest, windowMs });
  const appCalls = createWindows({ max: perApp, windowMs });
  const appRefusals = createWindows({ max: refusals, windowMs });
  const slots = createFairSlots({ slots: appDataLookupPool.max, perKey: 2, waitMs: 100, queue: 1_000 });
  const inFlight = new Map<string, Promise<LiveAppRequest | null | typeof busy>>();
  const lookUp = (signed: SignedRequestHandle, digest: string, unseenOld: boolean) => {
    let lookup = inFlight.get(digest);
    if (lookup) return lookup;
    lookup = slots
      .run(signed.appId, async () => {
        if (unseenOld && oldClosed.wait(signed.appId) > 0) return busy;
        const found = await resolveRequestHandle(dependencies.lookups, signed);
        keepVerdicts(signed.appId).set(digest, found ? { live: found, checkedAt: Date.now() } : { live: null });
        if (!found && unseenOld) oldClosed.spend(signed.appId);
        return found;
      })
      .finally(() => inFlight.delete(digest));
    inFlight.set(digest, lookup);
    return lookup;
  };
  const appKeys = dependencies.appKeys ?? null;
  if (!appKeys) log('warn', 'lifecycle', 'integration_unconfigured', { provider: 'app-key-root', status: 'missing' });

  const checkAppKey = (live: LiveAppRequest, presented: unknown) => {
    if (!appKeys) {
      recordAppKeyCheck('unconfigured');
      return null;
    }
    if (presented !== undefined) {
      const valid = verifyAppKey(appKeys, live.releaseId, presented);
      recordAppKeyCheck(valid ? 'valid' : 'invalid');
      return valid ? null : 'app-key-invalid';
    }
    recordAppKeyCheck('missing-refused');
    return 'app-key-required';
  };

  app.register(async routes => {
    const validation = routeValidation({
      target: 'openapi-3.0',
      missing: 'Missing app data validator',
      invalid: e => e,
    });
    validation.install(routes);
    const serving = new WeakMap<FastifyRequest, LiveAppRequest>();
    const closed = (reply: FastifyReply) => reply.code(401).send({ error: 'request-closed' });
    const tooMany = (reply: FastifyReply, ms: number) =>
      reply
        .code(429)
        .header('Retry-After', Math.ceil(ms / 1000))
        .send({ error: 'rate-limit-exceeded' });

    routes.addHook('onRequest', async (request, reply) => {
      reply.header('Cache-Control', 'no-store');
      const signed = verifyRequestHandle(dependencies.handles, request.headers['tulipfarm-request']);
      if (!signed) return closed(reply);
      const digest = createHash('sha256').update(signed.handle).digest('base64url');
      const { appId } = signed;
      const verdict = verdicts.get(appId)?.get(digest);
      if (verdict && !verdict.live) return closed(reply);
      const unseenOld = !verdict && Date.now() / 1000 - signed.mintedAt > freshSeconds;
      const wait = Math.max(
        handleCalls.wait(digest),
        appCalls.wait(appId),
        appRefusals.wait(appId),
        unseenOld ? oldClosed.wait(appId) : 0,
      );
      if (wait > 0) return tooMany(reply, wait);
      const cached = verdict?.live && Date.now() - verdict.checkedAt < liveMs ? verdict.live : null;
      if (cached) keepVerdicts(appId);
      const live = cached ?? (await lookUp(signed, digest, unseenOld));
      if (live === busy) {
        const spent = unseenOld ? oldClosed.wait(appId) : 0;
        if (spent > 0) return tooMany(reply, spent);
        return reply.code(503).header('Retry-After', 1).send({ error: 'temporarily-unavailable' });
      }
      if (!live) return closed(reply);
      const retry = handleCalls.spend(digest) || appCalls.spend(live.appId);
      if (retry > 0) {
        appRefusals.spend(live.appId);
        return tooMany(reply, retry);
      }
      const keyed = checkAppKey(live, request.headers['tulipfarm-app-key']);
      if (keyed) {
        appRefusals.spend(live.appId);
        return reply.code(401).send({ error: keyed });
      }
      serving.set(request, live);
    });

    routes.setErrorHandler((error, request, reply) => {
      if (error instanceof AccessDenied) {
        const live = serving.get(request);
        if (live) appRefusals.spend(live.appId);
        return reply.code(403).send({ error: 'denied' });
      }
      if (error instanceof TaskTableError)
        return reply.code(error.status).send({
          error: error.code,
          ...(error.code === 'task-not-shared' && { message: taskNotSharedMessage }),
        });
      if (error instanceof TableValidationError)
        return reply.code(422).send({ error: 'invalid-value', fieldId: error.fieldId ?? null, message: error.message });
      if (error instanceof z.ZodError || (typeof error === 'object' && error !== null && 'validation' in error))
        return reply.code(400).send({ error: 'invalid-request' });
      if (requestBoundaryError(error, reply)) return;
      request.log.error({ err: error }, 'app_data_failed');
      return reply.code(503).send({ error: 'temporarily-unavailable' });
    });

    for (const [name, operation] of Object.entries(operations))
      routes.post(
        `/app-data/views/:viewId/${name}`,
        {
          config: { appServerHeaders: true },
          schema: {
            operationId: operation.operationId,
            hide: true,
            params: validation.json(z.strictObject({ viewId: z.string() })),
            body: validation.json(operation.body),
          },
        },
        async request => {
          const live = serving.get(request)!;
          const actor: AppActor = { kind: 'app', appId: live.appId, releaseId: live.releaseId };
          const { viewId } = request.params as { viewId: string };
          return operation.run(dependencies.tables, live.workspaceId, actor, { ...(request.body as object), viewId });
        },
      );
  });
}
