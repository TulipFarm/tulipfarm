import { randomBytes } from 'node:crypto';
import type { IncomingHttpHeaders, IncomingMessage, OutgoingHttpHeader, OutgoingHttpHeaders } from 'node:http';
import type { Duplex, Readable } from 'node:stream';
import Fastify, {
  LogController,
  type FastifyInstance,
  type FastifyReply,
  type FastifyRequest,
  type FastifyServerOptions,
} from 'fastify';
import rateLimit from '@fastify/rate-limit';
import { z } from 'zod';
import {
  isAllowedPrivateAppApiPath,
  normalizePrivateAppApiSubpath,
  previewKeyOf as previewKeyOfHost,
  privateAppApiPrefix,
} from '@tulipfarm/apps';
import {
  previewSessionSeconds,
  type AppResult,
  type DraftServer,
  type PreviewBuild,
  type PreviewMode,
  type PreviewSession,
  type PreviewTarget,
} from '@tulipfarm/apps/store';
import { AppHostUnavailableError, type AppHost } from '@tulipfarm/extensions';
import { clientHeaders, type Client } from './forward.ts';
import { registerObservability, requestBoundaryError } from './http.ts';
import { answer, clientOf, createRelay, rawAnswer, rawStatus, type Destination } from './relay.ts';

/* oxlint-disable tulipfarm/product-copy -- The paths and message types are a protocol shared with the web shell. */
export const previewCookie = '__Host-tf_preview';
export const previewEnterPath = '/__tulipfarm/preview/enter';
const previewCheckPath = '/__tulipfarm/preview/check';
const blockedMessage = 'preview-blocked';
const expiredMessage = 'preview-expired';
/* oxlint-enable tulipfarm/product-copy */

export type PrivateAppProxyRequest = {
  readonly session: PreviewSession;
  readonly mode: PreviewMode;
  readonly method: string;
  readonly subpath: string;
  readonly query: string;
  readonly contentType: string | undefined;
  readonly idempotencyKey: string | undefined;
  readonly body: Buffer | undefined;
};

export type PrivateAppProxyResponse = {
  readonly status: number;
  readonly headers?: Readonly<Record<string, string>>;
  readonly body: Buffer | string;
};

export type PreviewGatewayDependencies = {
  readonly domain: string;
  readonly prefix?: string;
  readonly shellOrigin: string;
  readonly redeem: (previewKey: string, ticket: string) => Promise<{ readonly token: string } | null>;
  readonly session: (previewKey: string, token: string) => Promise<PreviewSession | null>;
  readonly target: (
    session: PreviewSession,
  ) => Promise<AppResult<{ readonly target: PreviewTarget; readonly mode: PreviewMode }>>;
  readonly object: (key: string) => Promise<Readable | null>;
  readonly connectHost: NonNullable<AppHost['connectHost']>;
  readonly privateApi?: (input: PrivateAppProxyRequest) => Promise<PrivateAppProxyResponse>;
  readonly wakeBudgetMs?: number;
  readonly recheckMs?: number;
};

export function previewKeyOf(host: string | undefined, domain: string, prefix = ''): string | null | undefined {
  return previewKeyOfHost(host, { domain, prefix });
}

const manifestSchema = z.array(
  z.object({
    path: z.string(),
    sha256: z.string().regex(/^[0-9a-f]{64}$/),
    bytes: z.number().int().nonnegative(),
    contentType: z.string().min(1),
  }),
);
type PreviewFile = z.infer<typeof manifestSchema>[number];

export function previewFilePath(pathname: string): string | null {
  let path: string;
  try {
    path = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  if (!path.startsWith('/') || path.includes('\0')) return null;
  if (path.endsWith('/')) path += 'index.html';
  const segments = path.slice(1).split('/');
  if (segments.some(segment => segment === '' || segment === '.' || segment === '..')) return null;
  return segments.join('/');
}

function cookieValue(header: string | undefined, name: string) {
  for (const part of header?.split(';') ?? []) {
    const [key, ...value] = part.trim().split('=');
    if (key === name) return value.join('=');
  }
  return undefined;
}

const escapeHtml = (text: string) => text.replace(/[&<>"']/g, char => `&#${char.charCodeAt(0)};`);

const pageStyle =
  'body{margin:0;padding:16px;font:14px/1.5 ui-sans-serif,system-ui,-apple-system,"Segoe UI",Roboto,"Helvetica Neue",Arial,sans-serif;color:#737373}p{margin:0}';

function page(
  reply: FastifyReply,
  shellOrigin: string,
  status: number,
  title: string,
  options: { readonly script?: string; readonly refreshS?: number } = {},
) {
  const { script, refreshS } = options;
  const nonce = randomBytes(16).toString('base64');
  reply
    .code(status)
    .type('text/html; charset=utf-8')
    .header(
      'Content-Security-Policy',
      `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors ${shellOrigin}`,
    );
  return reply.send(
    `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">` +
      `<style nonce="${nonce}">${pageStyle}</style>` +
      (refreshS === undefined ? '' : `<meta http-equiv="refresh" content="${refreshS}">`) +
      `<title>${escapeHtml(title)}</title><p>${escapeHtml(title)}</p>` +
      (script ? `<script nonce="${nonce}">${script}</script>` : ''),
  );
}

const notify = (shellOrigin: string, type: string) =>
  `if (window.parent !== window) window.parent.postMessage({ type: ${JSON.stringify(type)} }, ${JSON.stringify(shellOrigin)});`;

type Viewer = { readonly session: PreviewSession; readonly mode: PreviewMode };

type Access =
  | { readonly kind: 'denied'; readonly status: number; readonly title: string; readonly expired?: boolean }
  | (Viewer & { readonly kind: 'files'; readonly build: PreviewBuild | null })
  | (Viewer & { readonly kind: 'server'; readonly appId: string; readonly host: DraftServer });

const ended: Access = {
  kind: 'denied',
  status: 404,
  title: 'There is no app at this address',
  expired: true,
};
const noAccess: Access = { kind: 'denied', status: 403, title: 'You can no longer open this app' };
const nothing: Access = { kind: 'denied', status: 404, title: 'There is no app at this address' };
const startingRefreshS = 5;

function notReady(host: Exclude<DraftServer, { state: 'ready' }>) {
  switch (host.state) {
    case 'starting':
      return "This app's server is starting. This page will refresh in a few seconds.";
    case 'failed':
      return `This app's server could not start. ${host.failure.message}`;
    case 'stopped':
      return "This app's server is stopped. Reload the app in TulipFarm to start it.";
  }
}
const policyClose = Buffer.from([0x88, 0x02, 0x03, 0xf0]);
const safeMethods = new Set(['GET', 'HEAD', 'OPTIONS']);
const reservedCookie = /^__Host-tf_/i;

function draftCookie(cookie: string) {
  const [pair = '', ...attributes] = cookie.split(';');
  return !reservedCookie.test(pair.split('=', 1)[0]!.trim()) && !attributes.some(item => /^\s*domain\s*=/i.test(item));
}

function draftCookies(headers: OutgoingHttpHeaders): OutgoingHttpHeaders {
  const { 'set-cookie': setCookie, ...kept } = headers;
  const cookies = [setCookie ?? []].flat().map(String).filter(draftCookie);
  return cookies.length ? { ...kept, 'set-cookie': cookies } : kept;
}

function timeout<T>(work: Promise<T>, ms: number): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    work,
    new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error('Access check timed out')), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

export function buildPreviewGateway(dependencies: PreviewGatewayDependencies, serverOptions: FastifyServerOptions) {
  const { domain, shellOrigin } = dependencies;
  const prefix = dependencies.prefix ?? '';
  const recheckMs = dependencies.recheckMs ?? 15_000;
  const checkTimeoutMs = Math.min(recheckMs, 5_000);
  const gateway = Fastify({
    ...serverOptions,
    logger: { serializers: { err: () => ({ type: 'Error', message: 'request_failed', stack: '' }), req: () => ({}) } },
    logController: new LogController({ disableRequestLogging: true }),
  });
  registerObservability(gateway);
  gateway.register(rateLimit, { global: true, max: 1_200, timeWindow: 60_000, cache: 10_000 });

  const manifests = new Map<string, Map<string, PreviewFile>>();
  async function manifest(build: PreviewBuild) {
    const cached = manifests.get(build.buildId);
    if (cached) return cached;
    const body = await dependencies.object(build.manifestKey);
    if (!body) return null;
    const chunks: Buffer[] = [];
    for await (const chunk of body) chunks.push(Buffer.from(chunk));
    const files = new Map(
      manifestSchema.parse(JSON.parse(Buffer.concat(chunks).toString('utf8'))).map(file => [file.path, file]),
    );
    if (manifests.size >= 64) manifests.delete(manifests.keys().next().value!);
    manifests.set(build.buildId, files);
    return files;
  }

  const keyOf = (request: FastifyRequest) => previewKeyOf(request.headers.host, domain, prefix)!;
  async function sessionOf(headers: IncomingHttpHeaders) {
    const key = previewKeyOf(headers.host, domain, prefix);
    const token = cookieValue(headers.cookie, previewCookie);
    return key && token ? dependencies.session(key, token) : null;
  }

  async function access(headers: IncomingHttpHeaders): Promise<Access> {
    const session = await sessionOf(headers);
    if (!session) return ended;
    const found = await dependencies.target(session);
    if (!found.ok) return found.failure.code === 'forbidden' ? noAccess : nothing;
    return found.target.kind === 'server'
      ? { ...found.target, session, mode: found.mode, appId: session.appId }
      : { ...found.target, session, mode: found.mode };
  }

  function watch(headers: IncomingHttpHeaders, hostRef: string, end: () => void) {
    let stopped = false;
    let timer: NodeJS.Timeout;
    const check = async () => {
      let still = false;
      try {
        const now = await timeout(access(headers), checkTimeoutMs);
        still = now.kind === 'server' && now.host.state === 'ready' && now.host.hostRef === hostRef;
      } catch {}
      if (stopped) return;
      if (!still) {
        stopped = true;
        end();
        return;
      }
      timer = setTimeout(check, recheckMs);
    };
    timer = setTimeout(check, recheckMs);
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }

  const relay = createRelay({
    wakeBudgetMs: dependencies.wakeBudgetMs ?? 30_000,
    log: error => gateway.log.error({ err: error }, 'Draft upgrade failed'),
  });
  const destination = (appId: string, hostRef: string): Destination => ({
    key: `${appId}/${hostRef}`,
    connect: signal => dependencies.connectHost({ appId, hostRef }, signal),
  });

  function draftHeaders(headers: IncomingHttpHeaders): Record<string, OutgoingHttpHeader | undefined> {
    const kept = draftCookies(clientHeaders(headers, { upgrade: false }));
    const policies = [kept['content-security-policy'] ?? []].flat().map(String);
    return {
      ...kept,
      'content-security-policy': [...policies, `frame-ancestors ${shellOrigin}`],
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      'referrer-policy': 'no-referrer',
    };
  }

  gateway.addHook('onRequest', async (request, reply) => {
    reply
      .header('Cache-Control', 'no-store')
      .header('Content-Security-Policy', `frame-ancestors ${shellOrigin}`)
      .header('X-Content-Type-Options', 'nosniff')
      .header('Referrer-Policy', 'no-referrer');
    if (!previewKeyOf(request.headers.host, domain, prefix))
      return page(reply, shellOrigin, 404, 'There is no app at this address');
    if (request.headers['sec-fetch-dest'] === 'document')
      return page(reply, shellOrigin, 404, 'There is no app at this address');
    if (request.headers['service-worker'] === 'script')
      return page(reply, shellOrigin, 403, 'Apps cannot install service workers');
  });

  gateway.register(async routes => {
    routes.addContentTypeParser(
      'application/x-www-form-urlencoded',
      { parseAs: 'string', bodyLimit: 4_096 },
      (_request, body, done) => done(null, new URLSearchParams(body as string)),
    );

    routes.post(previewEnterPath, async (request, reply) => {
      const ticket = request.body instanceof URLSearchParams ? request.body.get('ticket') : null;
      const redeemed = ticket ? await dependencies.redeem(keyOf(request), ticket) : null;
      if (!redeemed)
        return page(reply, shellOrigin, 404, 'There is no app at this address', {
          script: notify(shellOrigin, expiredMessage),
        });
      reply.header(
        'Set-Cookie',
        `${previewCookie}=${redeemed.token}; Path=/; Max-Age=${previewSessionSeconds}; Secure; HttpOnly; SameSite=None; Partitioned`,
      );
      return page(reply, shellOrigin, 200, 'Opening app…', {
        script: `fetch(${JSON.stringify(previewCheckPath)}, { credentials: 'same-origin' })
    .then(response => { if (!response.ok) throw new Error('blocked'); window.location.replace('/'); })
    .catch(() => { ${notify(shellOrigin, blockedMessage)} });`,
      });
    });

    routes.get(previewCheckPath, async (request, reply) => {
      const session = await sessionOf(request.headers);
      return reply.code(session ? 204 : 401).send();
    });
  });

  gateway.register(async routes => {
    routes.removeAllContentTypeParsers();
    routes.addContentTypeParser('*', (_request, _payload, done) => done(null));

    routes.route({
      method: ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
      url: '/*',
      exposeHeadRoute: false,
      async handler(request, reply) {
        const client = clientOf(request.raw, serverOptions.trustProxy);
        if (!safeMethods.has(request.method) && request.headers.origin !== `${client.protocol}://${client.host}`)
          return page(reply, shellOrigin, 403, 'This app cannot accept requests from other sites');
        const found = await access(request.headers);
        if (found.kind === 'denied')
          return page(
            reply,
            shellOrigin,
            found.status,
            found.title,
            found.expired ? { script: notify(shellOrigin, expiredMessage) } : {},
          );
        const parsedUrl = new URL(request.url, 'http://draft');
        if (parsedUrl.pathname === privateAppApiPrefix || parsedUrl.pathname.startsWith(`${privateAppApiPrefix}/`)) {
          const subpath = normalizePrivateAppApiSubpath(parsedUrl.pathname);
          if (!subpath || !isAllowedPrivateAppApiPath(request.method, subpath))
            return reply
              .code(403)
              .type('application/json')
              .send(JSON.stringify({ error: 'private-app-capability-denied' }));
          if (!dependencies.privateApi)
            return reply
              .code(503)
              .type('application/json')
              .send(JSON.stringify({ error: 'private-app-api-unavailable' }));
          let body: Buffer | undefined;
          if (request.method !== 'GET' && request.method !== 'HEAD') {
            const chunks: Buffer[] = [];
            for await (const chunk of request.raw) chunks.push(Buffer.from(chunk));
            body = chunks.length ? Buffer.concat(chunks) : undefined;
          }
          const proxied = await dependencies.privateApi({
            session: found.session,
            mode: found.mode,
            method: request.method,
            subpath,
            query: parsedUrl.search,
            contentType: request.headers['content-type'],
            idempotencyKey: request.headers['idempotency-key']?.toString(),
            body,
          });
          reply.code(proxied.status);
          for (const [headerName, headerValue] of Object.entries(proxied.headers ?? {})) {
            const lower = headerName.toLowerCase();
            if (lower === 'set-cookie') continue;
            reply.header(
              headerName,
              lower === 'content-security-policy' ? [headerValue, `frame-ancestors ${shellOrigin}`] : headerValue,
            );
          }
          return reply.send(proxied.body);
        }
        if (found.kind === 'server') {
          const { appId, host } = found;
          if (host.state !== 'ready') {
            if (host.state === 'starting') reply.header('Retry-After', String(startingRefreshS));
            return page(
              reply,
              shellOrigin,
              503,
              notReady(host),
              host.state === 'starting' ? { refreshS: startingRefreshS } : {},
            );
          }
          const { hostRef } = host;
          const forwarded = await relay.request(request, reply, client, destination(appId, hostRef), null);
          if (forwarded.kind === 'answer')
            return answer(request, reply, forwarded.answer, {
              retryAfterSeconds: forwarded.retryAfterSeconds,
              frameAncestors: shellOrigin,
            });
          const { response } = forwarded;
          const stop = watch(request.headers, hostRef, () => {
            response.destroy();
            reply.raw.destroy();
          });
          reply.raw.once('close', stop);
          reply.code(response.statusCode ?? 502).headers(draftHeaders(response.headers));
          return reply.send(response);
        }
        if (request.method !== 'GET' && request.method !== 'HEAD')
          return page(reply, shellOrigin, 404, 'There is no app at this address');
        if (!found.build) return page(reply, shellOrigin, 404, 'This app has not been built yet');
        const files = await manifest(found.build);
        const path = previewFilePath(new URL(request.url, 'http://draft').pathname);
        const file = path === null ? undefined : files?.get(path);
        if (!file) return page(reply, shellOrigin, 404, 'This file is not in the app');
        const body = await dependencies.object(`blobs/${file.sha256}`);
        if (!body) return page(reply, shellOrigin, 404, 'This file is not in the app');
        reply.type(file.contentType).header('Content-Length', file.bytes);
        if (request.method === 'HEAD') {
          body.destroy();
          return reply.send();
        }
        return reply.send(body);
      },
    });
  });

  gateway.setNotFoundHandler((_request, reply) => page(reply, shellOrigin, 404, 'There is no app at this address'));
  gateway.setErrorHandler((error, request, reply) => {
    if (requestBoundaryError(error, reply)) return;
    if (!(error instanceof AppHostUnavailableError)) request.log.error({ err: error }, 'Draft request failed');
    return page(reply, shellOrigin, 503, 'The app could not be loaded. Reload it to try again.');
  });

  async function upgrade(request: IncomingMessage, socket: Duplex, head: Buffer, client: Client) {
    socket.on('error', () => socket.destroy());
    if (!relay.allowUpgrade(client.address)) return rawAnswer(socket, 'rate-limited');
    if (request.headers.origin !== `${client.protocol}://${client.host}`) return rawStatus(socket, 403);
    let found: Access;
    try {
      found = await access(request.headers);
    } catch (error) {
      gateway.log.error({ err: error }, 'Draft upgrade failed');
      return rawStatus(socket, 503);
    }
    if (found.kind === 'denied') return rawStatus(socket, found.status);
    if (found.kind !== 'server') return rawStatus(socket, 404);
    const { appId, host } = found;
    if (host.state !== 'ready') return rawStatus(socket, 503);
    const { hostRef } = host;
    const relayed = await relay.upgrade(request, socket, head, client, destination(appId, hostRef), null, draftCookies);
    if (!relayed) return;
    const { app, frames } = relayed;
    const stop = watch(request.headers, hostRef, () => {
      app.unpipe(socket);
      socket.unpipe(app);
      if (!frames?.between || frames.closed) return void socket.destroy();
      socket.end(policyClose);
      setTimeout(() => socket.destroy(), 1_000).unref();
    });
    socket.once('close', stop);
  }

  return { http: gateway, upgrade };
}

export type PreviewGateway = ReturnType<typeof buildPreviewGateway>;

export function routePreviewHosts(app: FastifyInstance, gateway: FastifyInstance, domain: string, prefix = '') {
  app.addHook('onRequest', async (request, reply) => {
    if (previewKeyOf(request.headers.host, domain, prefix) === undefined) return;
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
