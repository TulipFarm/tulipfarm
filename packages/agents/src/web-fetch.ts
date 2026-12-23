import { createHash } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { isIP, type LookupFunction } from 'node:net';
import { Agent, request as undiciRequest, type Dispatcher } from 'undici';
import { denyMcpEgress } from '@tulipfarm/access';
import { publicWebConfiguration } from '@tulipfarm/config/public-web';
import { publicWebResultSchema, publicWebUrlSchema, webPageSchema } from '@tulipfarm/conversations/contracts';
import type { PublicFile, PublicFileFailure, WebPageFailure } from '@tulipfarm/conversations/public-web';
import { HuntsmanClient, HuntsmanError } from '@tulipfarm/huntsman-sdk';
import { sniffMediaType } from '@tulipfarm/media';
import { z } from 'zod';

export function publicIPv4(address: string) {
  if (isIP(address) !== 4 || address === '168.63.129.16') return false;
  const [a = 0, b = 0, c = 0] = address.split('.').map(Number);
  return !(
    a === 0 ||
    a === 10 ||
    a === 127 ||
    a >= 224 ||
    (a === 100 && b >= 64 && b <= 127) ||
    (a === 169 && b === 254) ||
    (a === 172 && b >= 16 && b <= 31) ||
    (a === 192 && (b === 168 || (b === 0 && (c === 0 || c === 2)) || (b === 88 && c === 99))) ||
    (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) ||
    (a === 203 && b === 0 && c === 113)
  );
}

export const publicNetwork = {
  resolve: async (hostname: string): Promise<string[]> =>
    (await lookup(hostname, { all: true, family: 4 })).map(item => item.address),
  dispatcher: (pinned: LookupFunction): Dispatcher =>
    new Agent({ allowH2: false, connect: { lookup: pinned, timeout: 10_000 } }),
};

async function publicAddresses(url: string, signal: AbortSignal) {
  signal.throwIfAborted();
  const addresses = await new Promise<string[]>((resolve, reject) => {
    const abort = () => reject(new Error('web-timeout'));
    signal.addEventListener('abort', abort, { once: true });
    publicNetwork
      .resolve(new URL(url).hostname)
      .then(resolve, reject)
      .finally(() => signal.removeEventListener('abort', abort));
  });
  if (!addresses.length || !addresses.every(publicIPv4)) throw new Error('web-address-denied');
  return addresses;
}

async function requirePublicUrl(input: string, signal: AbortSignal) {
  const value = publicWebUrlSchema.parse(input);
  await publicAddresses(value, signal);
  return value;
}

export function pinnedLookup(hostname: string, addresses: readonly string[]): LookupFunction {
  return (name, options, callback) => {
    if (name !== hostname) {
      callback(Object.assign(new Error('web-address-denied'), { code: 'ENOTFOUND' }), '', 4);
      return;
    }
    if (options.all)
      (callback as unknown as (error: null, value: { address: string; family: 4 }[]) => void)(
        null,
        addresses.map(address => ({ address, family: 4 })),
      );
    else callback(null, addresses[0] ?? '', 4);
  };
}

export const publicFileLimits = { maxBytes: 10 * 1024 * 1024, maxRedirects: 5, deadlineMs: 25_000 };

const pageTypes = new Set(['text/html', 'application/xhtml+xml']);
const mediaTypePattern = /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/;

function looksLikeHtml(bytes: Uint8Array) {
  const head = new TextDecoder('utf-8', { fatal: false }).decode(bytes.subarray(0, 1024)).replace(/^\uFEFF/, '');
  return /^\s*(<!--[\s\S]*?-->\s*)*<(!doctype\s+html|html|head|body)\b/i.test(head);
}

function linkFilename(url: string) {
  let segment = new URL(url).pathname.split('/').filter(Boolean).at(-1) ?? '';
  try {
    segment = decodeURIComponent(segment);
  } catch {}
  const safe = [...segment]
    .filter(char => char.charCodeAt(0) >= 32 && char.charCodeAt(0) !== 127 && char !== '/' && char !== '\\')
    .join('')
    .trim()
    .replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/gu, '');
  let name = '';
  for (const char of safe) {
    if (name.length + char.length > 200) break;
    name += char;
  }
  return name || 'linked-file';
}

function declaredType(headers: Dispatcher.ResponseData['headers']) {
  const value = headers['content-type'];
  const type = (Array.isArray(value) ? value[0] : value)?.split(';')[0]?.trim().toLowerCase() ?? '';
  return mediaTypePattern.test(type) && type.length <= 127 ? type : null;
}

class LinkFailure extends Error {
  readonly reason: PublicFileFailure;
  constructor(reason: PublicFileFailure) {
    super(reason);
    this.reason = reason;
  }
}

export async function fetchPublicFile(
  input: string,
  signal: AbortSignal,
  options: { redirect?: 'error' } = {},
): Promise<PublicFile> {
  denyMcpEgress();
  if (!publicWebConfiguration()?.pages) return { kind: 'failed', url: input, reason: 'web-off' };
  const deadline = AbortSignal.timeout(publicFileLimits.deadlineMs);
  const bounded = AbortSignal.any([signal, deadline]);
  let current = input;
  try {
    for (let hop = 0; ; hop++) {
      const parsed = publicWebUrlSchema.safeParse(current);
      if (!parsed.success) throw new LinkFailure('not-public');
      const url = parsed.data;
      const hostname = new URL(url).hostname;
      const addresses = await publicAddresses(url, bounded).catch(error => {
        if (bounded.aborted) throw error;
        throw new LinkFailure(
          error instanceof Error && error.message === 'web-address-denied' ? 'not-public' : 'unavailable',
        );
      });
      const dispatcher = publicNetwork.dispatcher(pinnedLookup(hostname, addresses));
      try {
        const response = await undiciRequest(url, {
          method: 'GET',
          dispatcher,
          signal: bounded,
          headers: { accept: '*/*', 'user-agent': 'TulipFarm-LinkReader/1' },
        });
        const location = response.headers.location;
        if (response.statusCode >= 300 && response.statusCode < 400 && location) {
          await response.body.dump().catch(() => {});
          if (options.redirect === 'error') throw new LinkFailure('unavailable');
          if (hop >= publicFileLimits.maxRedirects) throw new LinkFailure('unavailable');
          current = new URL(Array.isArray(location) ? (location[0] ?? '') : location, url).href;
          continue;
        }
        if (response.statusCode === 401 || response.statusCode === 403) {
          await response.body.dump().catch(() => {});
          throw new LinkFailure('sign-in-required');
        }
        if (response.statusCode < 200 || response.statusCode >= 300) {
          await response.body.dump().catch(() => {});
          throw new LinkFailure('unavailable');
        }
        const declared = declaredType(response.headers);
        const length = Number(response.headers['content-length']);
        if (Number.isFinite(length) && length > publicFileLimits.maxBytes) {
          response.body.destroy();
          throw new LinkFailure('too-large');
        }
        const chunks: Buffer[] = [];
        let size = 0;
        let classified = false;
        for await (const chunk of response.body as AsyncIterable<Buffer>) {
          size += chunk.length;
          if (size > publicFileLimits.maxBytes) {
            response.body.destroy();
            throw new LinkFailure('too-large');
          }
          chunks.push(chunk);
          if (!classified && size >= 1024) {
            classified = true;
            const head = Buffer.concat(chunks);
            if (!sniffMediaType(head) && ((declared && pageTypes.has(declared)) || looksLikeHtml(head))) {
              response.body.destroy();
              return { kind: 'page', url: input };
            }
          }
        }
        const bytes = new Uint8Array(Buffer.concat(chunks));
        const sniffed = sniffMediaType(bytes);
        if (!sniffed && ((declared && pageTypes.has(declared)) || looksLikeHtml(bytes)))
          return { kind: 'page', url: input };
        if (!bytes.byteLength) throw new LinkFailure('unavailable');
        return {
          kind: 'file',
          url: input,
          bytes,
          sha256: createHash('sha256').update(bytes).digest('hex'),
          mediaType: sniffed?.mediaType ?? declared ?? 'application/octet-stream',
          filename: linkFilename(url),
        };
      } finally {
        void dispatcher.destroy().catch(() => {});
      }
    }
  } catch (error) {
    if (error instanceof LinkFailure) return { kind: 'failed', url: input, reason: error.reason };
    if (signal.aborted) throw signal.reason;
    if (deadline.aborted) return { kind: 'failed', url: input, reason: 'timed-out' };
    return { kind: 'failed', url: input, reason: 'unavailable' };
  }
}

function boundedText(value: string, length: number) {
  const text = value
    .replaceAll('\0', '')
    .replace(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/gu, '\uFFFD');
  const truncated = text.slice(0, length);
  return /[\uD800-\uDBFF]$/.test(truncated) ? truncated.slice(0, -1) : truncated;
}

const metadata = z.object({
  title: z.string().optional(),
  description: z.string().optional(),
  publishedTime: z.string().optional(),
  publishedDate: z.string().optional(),
  statusCode: z.number().optional(),
});
const scrapeData = z.object({ markdown: z.string().nullish(), metadata });
const searchResponse = z.object({
  results: z
    .array(
      z.object({
        url: z.string(),
        title: z.string().nullish(),
        content: z.string().nullish(),
        publishedDate: z.string().nullish(),
      }),
    )
    .default([]),
});
type WebResult = z.infer<typeof publicWebResultSchema>;
type WebPageResult = z.infer<typeof webPageSchema>;

async function boundedJson(response: Response, limit: number): Promise<unknown> {
  if (!response.ok || !response.body) throw new Error('web-unavailable');
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  for await (const chunk of response.body) {
    bytes += chunk.length;
    if (bytes > limit) {
      await response.body.cancel().catch(() => {});
      throw new Error('web-response-too-large');
    }
    chunks.push(chunk);
  }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'));
}

function bearerToken(headers: Record<string, string>) {
  const authorization = headers.authorization;
  return authorization?.startsWith('Bearer ') ? authorization.slice('Bearer '.length) : undefined;
}

async function scrape(url: string, signal: AbortSignal) {
  const pages = publicWebConfiguration()?.pages;
  if (!pages) throw new Error('web-unavailable');
  const token = bearerToken(pages.headers);
  const client = new HuntsmanClient({
    endpoint: pages.endpoint,
    ...(token ? { token } : {}),
    maxResponseBytes: 8 * 1024 * 1024,
  });
  const result = await client.scrape(
    { url, formats: ['markdown'], onlyMainContent: true, timeout: 20000, maxAge: 0 },
    { signal },
  );
  if (result.status !== 'completed') throw new Error('web-unavailable');
  return scrapeData.parse(result.data);
}

async function search(
  query: string,
  window: 'day' | 'week' | 'any',
  signal: AbortSignal,
  language?: string | undefined,
): Promise<unknown> {
  const config = publicWebConfiguration()?.search;
  if (!config) throw new Error('web-unavailable');
  const url = new URL('/search', config.endpoint);
  url.searchParams.set('q', query);
  url.searchParams.set('format', 'json');
  if (window !== 'any') url.searchParams.set('time_range', window);
  if (language) url.searchParams.set('language', language);
  const response = await fetch(url, {
    redirect: 'error',
    signal,
    headers: { accept: 'application/json', ...config.headers },
  });
  return boundedJson(response, 1024 * 1024);
}

class PageFailure extends Error {
  readonly reason: WebPageFailure;
  constructor(reason: WebPageFailure) {
    super('web-unavailable');
    this.reason = reason;
  }
}

function refusedStatus(status: number): WebPageFailure | undefined {
  if (status >= 500) return 'upstream-5xx';
  return status >= 400 ? 'upstream-4xx' : undefined;
}

function pageFailure(error: unknown, signal: AbortSignal): WebPageFailure {
  if (error instanceof PageFailure) return error.reason;
  if (signal.aborted) return 'timeout';
  if (error instanceof HuntsmanError) {
    if (error.kind === 'timeout') return 'timeout';
    if (error.kind !== 'scrape_failed') return 'scraper-error';
    if (/\bpage produced empty Markdown$/.test(error.message)) return 'empty';
    const status = /\b(?:target|page) returned HTTP (\d{3})$/.exec(error.message)?.[1];
    return (status && refusedStatus(Number(status))) || 'load-failed';
  }
  if (!(error instanceof Error)) return 'scraper-error';
  if (error.message === 'web-address-denied') return 'not-public';
  return ['ENOTFOUND', 'ENODATA', 'EAI_AGAIN'].includes(String((error as { code?: unknown }).code))
    ? 'dns'
    : 'scraper-error';
}

const pageFailureText: Record<WebPageFailure, string> = {
  'not-public': 'Its address is not on the public internet.',
  dns: 'Its site address could not be found.',
  'upstream-4xx': 'The site refused the request or does not have the page (an HTTP 4xx response).',
  'upstream-5xx': 'The site returned a server error (an HTTP 5xx response).',
  empty: 'It loaded but had no readable text.',
  timeout: 'It did not load in time.',
  'load-failed': 'It could not be loaded, and the cause is unknown.',
  'scraper-error': 'The page reader itself failed, which says nothing about the site.',
};

async function readPage(url: string, signal: AbortSignal): Promise<WebPageResult> {
  try {
    await requirePublicUrl(url, signal);
    const data = await scrape(url, signal);
    const refused = refusedStatus(data.metadata.statusCode ?? 200);
    if (refused) throw new PageFailure(refused);
    if (!data.markdown) throw new PageFailure('empty');
    return {
      status: 'read',
      url,
      text: boundedText(data.markdown, 20000),
      title: boundedText(data.metadata.title ?? '', 500),
      description: boundedText(data.metadata.description ?? '', 2000),
      publishedAt: boundedText(data.metadata.publishedTime ?? data.metadata.publishedDate ?? '', 100) || null,
    };
  } catch (error) {
    return {
      status: 'failed',
      url,
      error: 'Page unavailable. Retry or paste the text.',
      reason: pageFailure(error, signal),
    };
  }
}

const siteGuidesTried = new Map<string, number>();
const siteGuideMemory = { ttlMs: 60 * 60 * 1000, maxEntries: 5000 };

function firstSiteGuideRead(scope: string | undefined, origin: string) {
  if (!scope) return true;
  const now = Date.now();
  const key = `${scope}\n${origin}`;
  if ((siteGuidesTried.get(key) ?? 0) > now) return false;
  if (siteGuidesTried.size >= siteGuideMemory.maxEntries)
    for (const [entry, expiresAt] of siteGuidesTried)
      if (expiresAt <= now || siteGuidesTried.size >= siteGuideMemory.maxEntries) siteGuidesTried.delete(entry);
  siteGuidesTried.set(key, now + siteGuideMemory.ttlMs);
  return true;
}

async function readSiteGuide(url: string, signal: AbortSignal): Promise<WebPageResult | null> {
  const { origin, pathname } = new URL(url);
  if (pathname === '/llms.txt' || pathname === '/llms-full.txt') return null;
  const guideUrl = `${origin}/llms.txt`;
  try {
    const file = await fetchPublicFile(guideUrl, signal);
    if (file.kind !== 'file' || !/^text\/(plain|markdown|x-markdown)$/.test(file.mediaType)) return null;
    const text = boundedText(new TextDecoder('utf-8', { fatal: false }).decode(file.bytes), 20000).trim();
    if (!text) return null;
    return {
      status: 'read',
      url: guideUrl,
      text,
      title: 'llms.txt',
      description: 'The site’s guide for AI agents.',
      publishedAt: null,
    };
  } catch {
    return null;
  }
}

const siteGuideInstruction =
  ' The last page is the site’s llms.txt, its guide for AI agents: use it to choose which pages of this site to fetch next.';

export async function fetchPublicText(input: string, options: { scope?: string | undefined } = {}): Promise<WebResult> {
  denyMcpEgress();
  const parsed = publicWebUrlSchema.safeParse(input);
  if (!parsed.success) throw new Error('web-url-denied');
  const url = parsed.data;
  const signal = AbortSignal.timeout(25000);
  const [page, guide] = await Promise.all([
    readPage(url, signal),
    firstSiteGuideRead(options.scope, new URL(url).origin) ? readSiteGuide(url, signal) : null,
  ]);
  const pages = guide ? [page, guide] : [page];
  const failure = page.status === 'failed' && page.reason ? pageFailureText[page.reason] : '';
  return {
    kind: 'public-web',
    status: page.status === 'read' ? 'success' : guide ? 'partial' : 'failed',
    sources: pages.flatMap(item =>
      item.status === 'read'
        ? [{ url: item.url, title: item.title, description: item.description, publishedAt: item.publishedAt }]
        : [],
    ),
    pages,
    window: 'any',
    widened: false,
    retrievedAt: new Date().toISOString(),
    untrusted: true,
    instruction:
      page.status === 'read'
        ? `For news, include only items dated within the requested window. If sparse, search window week explicitly. Exclude older stories even if the page was updated today.${guide ? siteGuideInstruction : ''}`
        : guide
          ? `The requested page was unavailable. ${failure} Do not infer any other cause. Offer retry or pasted text.${siteGuideInstruction}`
          : `No page content was obtained. ${failure} Report only that. Do not infer an exact status code or any other cause. Offer retry or pasted text.`,
  };
}

export async function searchPublicWeb(input: {
  query: string;
  window: 'day' | 'week' | 'any';
  limit: number;
  language?: string | undefined;
  signal?: AbortSignal;
}): Promise<WebResult> {
  denyMcpEgress();
  const signal = input.signal
    ? AbortSignal.any([input.signal, AbortSignal.timeout(45000)])
    : AbortSignal.timeout(45000);
  let window = input.window;
  let widened = false;
  let sources: WebResult['sources'] = [];
  const read = async () => {
    const parsed = searchResponse.parse(await search(input.query, window, signal, input.language));
    const sources: WebResult['sources'] = [];
    for (const item of parsed.results) {
      if (sources.length >= input.limit) break;
      try {
        const url = await requirePublicUrl(item.url, signal);
        if (!sources.some(source => source.url === url))
          sources.push({
            url,
            title: boundedText(item.title ?? '', 500),
            description: boundedText(item.content ?? '', 2000),
            publishedAt: boundedText(item.publishedDate ?? '', 100) || null,
          });
      } catch {}
    }
    return sources;
  };
  try {
    sources = await read();
    if (sources.length < Math.min(3, input.limit) && window === 'day') {
      window = 'week';
      widened = true;
      const wider = await read();
      sources = [...sources, ...wider.filter(item => !sources.some(source => source.url === item.url))].slice(
        0,
        input.limit,
      );
    }
    return {
      kind: 'public-web',
      status: sources.length ? 'success' : 'empty',
      sources,
      pages: [],
      window,
      widened,
      retrievedAt: new Date().toISOString(),
      untrusted: true,
    };
  } catch {
    return {
      kind: 'public-web',
      status: sources.length ? 'partial' : 'failed',
      sources,
      pages: [],
      window,
      widened,
      retrievedAt: new Date().toISOString(),
      untrusted: true,
    };
  }
}

const faviconLimits = { deadlineMs: 4500, headBytes: 65_536, maxRedirects: 3 };

function parseFaviconFromHtml(html: string, baseUrl: string): string | null {
  const headEnd = html.search(/<\/head>/i);
  const head = headEnd >= 0 ? html.slice(0, headEnd) : html;
  const linkTags = head.match(/<link\b[^>]*>/gi) ?? [];
  const candidates: { url: string; score: number }[] = [];

  for (const tag of linkTags) {
    const relMatch = tag.match(/\brel\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
    const hrefMatch = tag.match(/\bhref\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
    const rel = (relMatch?.[1] ?? relMatch?.[2] ?? relMatch?.[3] ?? '').toLowerCase();
    const rawHref = (hrefMatch?.[1] ?? hrefMatch?.[2] ?? hrefMatch?.[3] ?? '').trim();
    if (!rel || !rawHref || !/\bicon\b/.test(rel)) continue;
    if (/^data:/i.test(rawHref)) continue;
    let resolved: string;
    try {
      resolved = new URL(rawHref, baseUrl).href;
    } catch {
      continue;
    }
    const parsed = publicWebUrlSchema.safeParse(resolved);
    if (!parsed.success || parsed.data.length > 300) continue;
    const typeMatch = tag.match(/\btype\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+))/i);
    const type = (typeMatch?.[1] ?? typeMatch?.[2] ?? typeMatch?.[3] ?? '').toLowerCase();
    let score = 1;
    if (rel.includes('apple-touch-icon')) score = 4;
    else if (type.includes('svg') || /\.svg(\?|$)/i.test(resolved)) score = 3;
    else if (type.includes('png') || /\.png(\?|$)/i.test(resolved)) score = 3;
    else if (rel.includes('shortcut') || rel === 'icon') score = 2;
    candidates.push({ url: parsed.data, score });
  }

  candidates.sort((a, b) => b.score - a.score);
  if (candidates[0]) return candidates[0].url;
  try {
    const fallback = new URL('/favicon.ico', baseUrl).href;
    const parsed = publicWebUrlSchema.safeParse(fallback);
    return parsed.success && parsed.data.length <= 300 ? parsed.data : null;
  } catch {
    return null;
  }
}

export async function discoverPublicFavicon(input: string, signal: AbortSignal): Promise<string | null> {
  denyMcpEgress();
  const bounded = AbortSignal.any([signal, AbortSignal.timeout(faviconLimits.deadlineMs)]);
  try {
    let current = publicWebUrlSchema.parse(input);
    for (let hop = 0; hop < faviconLimits.maxRedirects; hop += 1) {
      const host = new URL(current).hostname;
      const addresses = await publicAddresses(current, bounded);
      const dispatcher = publicNetwork.dispatcher(pinnedLookup(host, addresses));
      try {
        const response = await undiciRequest(current, {
          method: 'GET',
          dispatcher,
          signal: bounded,
          headers: { accept: 'text/html,application/xhtml+xml;q=0.9,*/*;q=0.1', 'user-agent': 'TulipFarm/1.0' },
        });
        const location = response.headers.location;
        if (response.statusCode >= 300 && response.statusCode < 400 && location) {
          await response.body.dump().catch(() => {});
          const next = Array.isArray(location) ? (location[0] ?? '') : location;
          current = publicWebUrlSchema.parse(new URL(next, current).href);
          continue;
        }
        if (response.statusCode < 200 || response.statusCode >= 300) {
          await response.body.dump().catch(() => {});
          return null;
        }
        const chunks: Buffer[] = [];
        let total = 0;
        let truncated = false;
        try {
          for await (const chunk of response.body as AsyncIterable<Buffer>) {
            const remaining = faviconLimits.headBytes - total;
            if (remaining <= 0) {
              truncated = true;
              break;
            }
            chunks.push(chunk.length > remaining ? chunk.subarray(0, remaining) : chunk);
            total += chunk.length;
            if (total >= faviconLimits.headBytes) {
              truncated = true;
              break;
            }
          }
        } catch {
          if (!truncated && chunks.length === 0) return null;
        } finally {
          if (truncated) response.body.destroy();
        }
        const html = Buffer.concat(chunks).toString('utf8');
        return parseFaviconFromHtml(html, current);
      } finally {
        void dispatcher.destroy().catch(() => {});
      }
    }
    return null;
  } catch {
    return null;
  }
}
