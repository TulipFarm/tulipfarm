import helmet from '@fastify/helmet';
import cors from '@fastify/cors';
import rateLimit from '@fastify/rate-limit';
import type { FastifyInstance, FastifyReply, FastifyServerOptions } from 'fastify';
import { z } from 'zod';
import { SourceAuthorizationUnavailable } from '@tulipfarm/access';
import { StorageUnavailableError, transientStorageError } from '@tulipfarm/workspace-storage/runtime';
import { publicGuideOrigins } from './public-guide-config.ts';

declare module 'fastify' {
  interface FastifyContextConfig {
    appServerHeaders?: boolean;
  }
}

const appServerHeaders = ['tulipfarm-app-key', 'tulipfarm-request'];

export function securityServerOptions(): FastifyServerOptions {
  const proxy = z
    .enum(['direct', 'reverse-proxy', 'azure-container-apps'])
    .parse(process.env.API_PROXY_MODE ?? 'direct');
  const proxied = proxy !== 'direct';
  return {
    trustProxy: proxied ? (_address, hop) => hop === 0 : false,
    bodyLimit: 1_048_576,
    requestTimeout: 30_000,
    connectionTimeout: proxied ? 70_000 : 60_000,
    keepAliveTimeout: proxied ? 65_000 : 5_000,
    maxRequestsPerSocket: 1_000,
    onProtoPoisoning: 'error',
    onConstructorPoisoning: 'error',
    requestIdHeader: false,
  };
}

export const workspaceUpdatingRetrySeconds = 5;

export function workspaceUpdatingError(error: unknown, reply: FastifyReply): boolean {
  if (!(error instanceof StorageUnavailableError && error.code === 'updating')) return false;
  reply.code(503).header('Retry-After', workspaceUpdatingRetrySeconds).send({ error: 'workspace-updating' });
  return true;
}

export function sourceCheckUnavailable(error: unknown, reply: FastifyReply, code: string): boolean {
  if (!(error instanceof SourceAuthorizationUnavailable)) return false;
  reply.code(503).header('Retry-After', 5).send({ error: code });
  return true;
}

const refusedCodes = new Set(['40001', '40P01', '55P03', '57014', '57P03', '08001', 'ECONNREFUSED']);

function refusedBeforeChange(error: unknown) {
  if (error instanceof StorageUnavailableError || !transientStorageError(error)) return false;
  const { code, message } = error as { code?: unknown; message?: unknown };
  return (typeof code === 'string' && refusedCodes.has(code)) || message === 'timeout exceeded when trying to connect';
}

export function requestBoundaryError(error: unknown, reply: FastifyReply): boolean {
  if (workspaceUpdatingError(error, reply)) return true;
  if (error instanceof StorageUnavailableError && error.code === 'disabled') {
    reply.code(404).send({ error: 'not-found' });
    return true;
  }
  if (refusedBeforeChange(error)) {
    reply.code(503).header('Retry-After', '1').send({ error: 'temporarily-unavailable' });
    return true;
  }
  if (typeof error !== 'object' || error === null || !('statusCode' in error)) return false;
  const messages = new Map([
    [400, 'invalid-request'],
    [413, 'request-too-large'],
    [415, 'unsupported-media-type'],
    [429, 'rate-limit-exceeded'],
  ]);
  if (typeof error.statusCode !== 'number') return false;
  const message = messages.get(error.statusCode);
  if (!message) return false;
  reply.code(error.statusCode).send({ error: message });
  return true;
}

export function registerSecurity(app: FastifyInstance, webOrigin: string) {
  app.addHook('onRequest', (request, _reply, done) => {
    if (request.routeOptions.config?.appServerHeaders !== true)
      for (const name of appServerHeaders) delete request.raw.headers[name];
    done();
  });
  app.register(helmet, {
    contentSecurityPolicy: {
      useDefaults: false,
      directives: { defaultSrc: ["'none'"], frameAncestors: ["'none'"], baseUri: ["'none'"], formAction: ["'none'"] },
    },
    referrerPolicy: { policy: 'no-referrer' },
    frameguard: { action: 'deny' },
    hsts: false,
  });
  const max = z.coerce
    .number()
    .int()
    .min(1)
    .max(100_000)
    .parse(process.env.API_RATE_LIMIT_PER_MINUTE ?? 300);
  app.register(rateLimit, { global: false, max, timeWindow: 60_000, cache: 10_000 });
  app.register(cors, {
    delegator: (request, callback) => {
      if (request.url?.startsWith('/v1/app-data/')) return callback(null, { origin: false });
      const guide = /^\/v1\/public\/guide\/(?:options|session|messages|onboarding|signup)(?:\?|$)/.test(request.url);
      callback(null, {
        origin: guide ? [...new Set([...publicGuideOrigins(), new URL(webOrigin).origin])] : webOrigin,
        credentials: !guide,
        methods: ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
        allowedHeaders: ['authorization', 'content-type', 'x-captcha-response', 'x-tulipfarm-expected-session'],
        exposedHeaders: ['Retry-After'],
        maxAge: 600,
        preflightContinue: true,
      });
    },
  });
  const unlimited = new Set(['getLivenessV1', 'listAppDataV1', 'readAppDataV1', 'mutateAppDataV1']);
  app.after(() => {
    const general = app.createRateLimit();
    const diagnostics = app.createRateLimit({ max: 6, timeWindow: 60_000 });
    app.addHook('onRequest', async (request, reply) => {
      reply.header('Cache-Control', 'no-store');
      reply.header('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
      const operation = request.routeOptions.schema?.operationId;
      if (operation && unlimited.has(operation)) return;
      for (const limiter of operation === 'getHealthV1' ? [general, diagnostics] : [general]) {
        const result = await limiter(request);
        if (!result.isAllowed && result.isExceeded) {
          return reply.code(429).header('Retry-After', result.ttlInSeconds).send({ error: 'rate-limit-exceeded' });
        }
      }
      if (request.method === 'OPTIONS' && request.headers.origin && request.headers['access-control-request-method'])
        return reply.code(204).send();
    });
  });
  app.addHook('onRoute', route => {
    if (!route.schema || route.schema.hide) return;
    const error = { type: 'object', properties: { error: { type: 'string' } }, required: ['error'] };
    route.schema.response = Object.assign(
      { 400: error, 413: error, 415: error, 429: error, 500: error, 503: error },
      route.schema.response,
    );
  });
  app.setErrorHandler((error, request, reply) => {
    if (requestBoundaryError(error, reply)) return;
    request.log.error({ err: error }, 'Request failed');
    return reply.code(500).send({ error: 'internal-server-error' });
  });
  app.setNotFoundHandler((_request, reply) => reply.code(404).send({ error: 'not-found' }));
}
