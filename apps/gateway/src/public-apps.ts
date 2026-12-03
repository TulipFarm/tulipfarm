import type { EventEmitter } from 'node:events';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import rateLimit from '@fastify/rate-limit';
import Fastify, {
  LogController,
  type FastifyInstance,
  type FastifyReply,
  type FastifyRequest,
  type FastifyServerOptions,
} from 'fastify';
import { Readable } from 'node:stream';
import { appNameSchema } from '@tulipfarm/apps';
import type { AppSiteObject } from '@tulipfarm/apps/host-header-publisher';
import type { CurrentAppRoute } from '@tulipfarm/apps/store';
import { AppHostUnavailableError, type AppHost } from '@tulipfarm/extensions';
import { clientHeaders, type Client } from './forward.ts';
import { registerObservability, requestBoundaryError } from './http.ts';
import { openLiveRequest, type LiveRequestStore, type ServedApp } from './live-requests.ts';
import { answer, cached, clientOf, createRelay, rawAnswer, type Destination } from './relay.ts';

export type PublicAppsDependencies = {
  readonly domain: string;
  readonly route: (name: string) => Promise<CurrentAppRoute | null>;
  readonly host: Pick<AppHost, 'connect'>;
  readonly files?:
    | ((releaseId: string, path: string, signal: AbortSignal) => Promise<AppSiteObject | null>)
    | undefined;
  readonly wakeBudgetMs?: number;
  readonly keepaliveMs?: number | undefined;
  readonly liveRequests?:
    | {
        readonly store: LiveRequestStore;
        readonly renewMs?: number;
        readonly sweepMs?: number;
      }
    | undefined;
};

type PublicApp =
  | { readonly kind: 'static'; readonly releaseId: string }
  | { readonly kind: 'missing' }
  | { readonly kind: 'unavailable' }
  | { readonly kind: 'server'; readonly app: ServedApp; readonly dataViews: boolean };

const lookupMs = 15_000;
const renewMs = 20_000;
const sweepMs = 60_000;
const unframed = "'none'";

export function appNameOf(host: string | undefined, domain: string): string | null | undefined {
  const name = host?.toLowerCase().replace(/:\d+$/, '').replace(/\.$/, '');
  if (!name?.endsWith(`.${domain}`)) return undefined;
  const parsed = appNameSchema.safeParse(name.slice(0, -domain.length - 1));
  return parsed.success ? parsed.data : null;
}

export function buildPublicAppsGateway(dependencies: PublicAppsDependencies, serverOptions: FastifyServerOptions) {
  const { domain } = dependencies;
  const gateway = Fastify({
    ...serverOptions,
    logger: { serializers: { err: () => ({ type: 'Error', message: 'request_failed', stack: '' }), req: () => ({}) } },
    logController: new LogController({ disableRequestLogging: true }),
  });
  registerObservability(gateway);
  gateway.register(rateLimit, { global: true, max: 1_200, timeWindow: 60_000, cache: 10_000 });
  gateway.removeAllContentTypeParsers();
  gateway.addContentTypeParser('*', (_request, _payload, done) => done(null));

  const live = dependencies.liveRequests;
  const logLiveRequest = (error: unknown) => gateway.log.error({ err: error }, 'App request handle failed');
  const hasDataViews = async (app: ServedApp) => {
    if (!live) return false;
    try {
      return (await live.store.dataRelease(app)) !== null;
    } catch (error) {
      logLiveRequest(error);
      return false;
    }
  };
  const lookups = cached<PublicApp>(lookupMs);
  const findApp = async (name: string): Promise<PublicApp> => {
    const found = await dependencies.route(name);
    const served = found?.route?.kind === 'server' || (found?.route?.kind === 'static' && dependencies.files);
    if (!found?.route || !served) return { kind: 'missing' };
    if (found.route.status !== 'active') return { kind: 'unavailable' };
    if (found.route.kind === 'static')
      return found.route.releaseId ? { kind: 'static', releaseId: found.route.releaseId } : { kind: 'unavailable' };
    const app = { workspaceId: found.workspaceId, appId: found.appId };
    return { kind: 'server', app, dataViews: await hasDataViews(app) };
  };
  const resolve = (host: string | undefined): Promise<PublicApp> => {
    const name = appNameOf(host, domain);
    return name ? lookups.get(name, () => findApp(name)) : Promise.resolve({ kind: 'missing' });
  };
  const destination = (appId: string): Destination => ({
    key: appId,
    connect: signal => dependencies.host.connect({ appId }, signal),
  });
  const liveRequest = (
    app: Extract<PublicApp, { kind: 'server' }>,
    connection: Pick<EventEmitter, 'once'>,
    gone: () => boolean,
  ) => {
    if (!live || !app.dataViews) return null;
    const opened = openLiveRequest(live.store, app.app, {
      renewMs: live.renewMs ?? renewMs,
      gone,
      log: logLiveRequest,
    });
    connection.once('close', opened.close);
    if (gone()) opened.close();
    return opened;
  };
  if (live) {
    const sweeping = setInterval(() => {
      live.store.sweep().catch(logLiveRequest);
    }, live.sweepMs ?? sweepMs).unref();
    gateway.addHook('onClose', async () => clearInterval(sweeping));
  }
  const relay = createRelay({
    wakeBudgetMs: dependencies.wakeBudgetMs ?? 30_000,
    keepaliveMs: dependencies.keepaliveMs,
    log: error => gateway.log.error({ err: error }, 'App upgrade failed'),
  });

  async function staticFile(request: FastifyRequest, reply: FastifyReply, releaseId: string) {
    if (request.method !== 'GET' && request.method !== 'HEAD')
      return reply.code(405).header('Allow', 'GET, HEAD').header('Cache-Control', 'no-store').send();
    const controller = new AbortController();
    request.raw.once('close', () => controller.abort());
    const file = await dependencies.files!(releaseId, request.url.split('?')[0]!, controller.signal);
    if (!file) return answer(request, reply, 'not-found', { frameAncestors: unframed });
    reply
      .code(200)
      .header('Content-Type', file.contentType)
      .header('Content-Length', String(file.bytes))
      .header('Cache-Control', 'public, max-age=60')
      .header('X-Content-Type-Options', 'nosniff');
    if (request.method !== 'HEAD') return reply.send(Readable.from(file.body));
    if (file.body instanceof Readable) file.body.destroy();
    return reply.send();
  }

  gateway.register(async routes => {
    routes.route({
      method: ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
      url: '/*',
      exposeHeadRoute: false,
      async handler(request, reply) {
        const app = await resolve(request.headers.host);
        if (app.kind === 'static') return staticFile(request, reply, app.releaseId);
        if (app.kind !== 'server')
          return answer(request, reply, app.kind === 'missing' ? 'not-found' : 'unavailable', {
            frameAncestors: unframed,
          });
        const gone = () => reply.raw.destroyed || reply.raw.writableEnded;
        const opened = liveRequest(app, reply.raw, gone);
        const handle = (await opened?.handle) ?? null;
        if (opened && gone()) return reply.hijack();
        const forwarded = await relay.request(
          request,
          reply,
          clientOf(request.raw, serverOptions.trustProxy),
          destination(app.app.appId),
          handle,
        );
        if (forwarded.kind === 'answer')
          return answer(request, reply, forwarded.answer, {
            retryAfterSeconds: forwarded.retryAfterSeconds,
            frameAncestors: unframed,
          });
        const { response } = forwarded;
        reply.code(response.statusCode ?? 502).headers(clientHeaders(response.headers, { upgrade: false }));
        return reply.send(response);
      },
    });
  });

  gateway.setNotFoundHandler((request, reply) => answer(request, reply, 'not-found', { frameAncestors: unframed }));
  gateway.setErrorHandler((error, request, reply) => {
    if (requestBoundaryError(error, reply)) return;
    if (!(error instanceof AppHostUnavailableError)) request.log.error({ err: error }, 'App request failed');
    return answer(request, reply, 'unavailable', { frameAncestors: unframed });
  });

  async function upgrade(request: IncomingMessage, socket: Duplex, head: Buffer, client: Client) {
    socket.on('error', () => socket.destroy());
    if (!relay.allowUpgrade(client.address)) return rawAnswer(socket, 'rate-limited');
    let app: PublicApp;
    try {
      app = await resolve(request.headers.host);
    } catch (error) {
      gateway.log.error({ err: error }, 'App upgrade failed');
      return rawAnswer(socket, 'unavailable');
    }
    if (app.kind !== 'server') return rawAnswer(socket, app.kind === 'unavailable' ? 'unavailable' : 'not-found');
    const gone = () => socket.destroyed || !socket.readable;
    const opened = liveRequest(app, socket, gone);
    const handle = (await opened?.handle) ?? null;
    if (opened && gone()) return socket.destroy();
    await relay.upgrade(request, socket, head, client, destination(app.app.appId), handle);
  }

  return { http: gateway, upgrade };
}

export type PublicAppsGateway = ReturnType<typeof buildPublicAppsGateway>;

export function routePublicAppHosts(app: FastifyInstance, gateway: FastifyInstance, domain: string) {
  app.addHook('onRequest', async (request, reply) => {
    if (appNameOf(request.headers.host, domain) === undefined) return;
    reply.hijack();
    gateway.routing(request.raw, reply.raw);
    return reply;
  });
  app.addHook('onReady', async () => {
    await gateway.ready();
  });
  app.addHook('onClose', async () => {
    await gateway.close();
  });
}
