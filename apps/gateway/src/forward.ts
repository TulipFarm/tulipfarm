import {
  request as httpRequest,
  type IncomingHttpHeaders,
  type IncomingMessage,
  type OutgoingHttpHeaders,
} from 'node:http';
import { request as httpsRequest } from 'node:https';
import type { Duplex, Readable } from 'node:stream';
import type { RequestHandle } from '@tulipfarm/apps/store';

export type Endpoint = { readonly url: string; readonly headers: Readonly<Record<string, string>> };

export type Client = { readonly address: string; readonly protocol: string; readonly host: string };

export type Upstream =
  | { readonly kind: 'response'; readonly response: IncomingMessage }
  | { readonly kind: 'upgraded'; readonly response: IncomingMessage; readonly socket: Duplex; readonly head: Buffer };

export type Refusal = { readonly code: string; readonly retryAfterSeconds: number | null };

export const wakingCodes: ReadonlySet<string> = new Set([
  'wake_busy',
  'not_ready',
  'sandbox_cold',
  'sandbox_paused',
  'too_many_requests',
  'draining',
  'stale_route',
  'rebuilding',
  'no_capacity',
]);

export const staleEndpointCodes: ReadonlySet<string> = new Set(['unauthorized', 'forbidden']);

const hopByHop = new Set([
  'connection',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'proxy-connection',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);
const tulipfarmHeader = (name: string) => name.startsWith('tulipfarm-');
const clientForged = (name: string) =>
  name === 'host' ||
  name === 'forwarded' ||
  name === 'x-real-ip' ||
  name.startsWith('x-forwarded-') ||
  name.startsWith('x-spawnbox-') ||
  tulipfarmHeader(name);
const tulipfarmCookie = /^__Host-tf_/;

function connectionTokens(headers: IncomingHttpHeaders) {
  return new Set(
    String(headers.connection ?? '')
      .split(',')
      .map(token => token.trim().toLowerCase())
      .filter(Boolean),
  );
}

export function appCookies(cookie: string | undefined): string | undefined {
  const kept = (cookie ?? '')
    .split(';')
    .map(pair => pair.trim())
    .filter(pair => pair && !tulipfarmCookie.test(pair.split('=', 1)[0]!.trim()));
  return kept.length ? kept.join('; ') : undefined;
}

export function upstreamHeaders(
  headers: IncomingHttpHeaders,
  options: {
    readonly client: Client;
    readonly endpoint: Endpoint;
    readonly wake: boolean;
    readonly upgrade: boolean;
    readonly requestHandle: RequestHandle | null;
  },
): OutgoingHttpHeaders {
  const named = connectionTokens(headers);
  const forwarded: OutgoingHttpHeaders = {};
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined || hopByHop.has(name) || named.has(name) || clientForged(name) || name === 'cookie')
      continue;
    forwarded[name] = value;
  }
  const cookie = appCookies(headers.cookie);
  if (cookie) forwarded.cookie = cookie;
  if (options.upgrade) {
    forwarded.connection = 'Upgrade';
    if (headers.upgrade) forwarded.upgrade = headers.upgrade;
  }
  forwarded['x-forwarded-for'] = options.client.address;
  forwarded['x-forwarded-proto'] = options.client.protocol;
  forwarded['x-forwarded-host'] = options.client.host;
  if (!options.wake) forwarded['x-spawnbox-wake'] = 'never';
  for (const [name, value] of Object.entries(options.endpoint.headers))
    if (!tulipfarmHeader(name.toLowerCase())) forwarded[name] = value;
  if (options.requestHandle) forwarded['tulipfarm-request'] = options.requestHandle;
  return forwarded;
}

export function clientHeaders(
  headers: IncomingHttpHeaders,
  options: { readonly upgrade: boolean },
): OutgoingHttpHeaders {
  const named = connectionTokens(headers);
  const kept: OutgoingHttpHeaders = {};
  for (const [name, value] of Object.entries(headers)) {
    if (value === undefined || name.startsWith('x-spawnbox-') || tulipfarmHeader(name)) continue;
    const switching = options.upgrade && (name === 'upgrade' || name === 'connection');
    if (!switching && (hopByHop.has(name) || named.has(name))) continue;
    kept[name] = value;
  }
  return kept;
}

export function refusalOf(response: IncomingMessage): Refusal | null {
  const code = response.headers['x-spawnbox-error'];
  if (typeof code !== 'string') return null;
  const seconds = Number(response.headers['retry-after']);
  return { code, retryAfterSeconds: Number.isInteger(seconds) && seconds >= 0 ? seconds : null };
}

export function openUpstream(
  endpoint: Endpoint,
  request: { readonly method: string; readonly path: string; readonly headers: OutgoingHttpHeaders },
  body: Readable | undefined,
  signal: AbortSignal,
): Promise<Upstream> {
  const target = new URL(endpoint.url);
  const send = target.protocol === 'https:' ? httpsRequest : httpRequest;
  return new Promise((resolve, reject) => {
    const outgoing = send(target, {
      method: request.method,
      path: `${target.pathname.replace(/\/$/, '')}${request.path}`,
      headers: { ...request.headers, host: target.host },
      signal,
    });
    outgoing.once('response', response => resolve({ kind: 'response', response }));
    outgoing.once('upgrade', (response, socket, head) => resolve({ kind: 'upgraded', response, socket, head }));
    outgoing.once('error', reject);
    if (body) body.pipe(outgoing);
    else outgoing.end();
  });
}
