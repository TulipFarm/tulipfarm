import { z } from 'zod';
import { observeFetch } from '@tulipfarm/observability';
import { PreparedReplyError } from './replies-contracts.ts';
import type { ThreadMessage } from './replies-rules.ts';
import type { createGoogleWorkspaceService, GoogleExecutionFence } from './service.ts';

const id = z.string().regex(/^[a-zA-Z0-9_-]{1,256}$/);
const historyId = z.string().regex(/^\d{1,30}$/);
const threadPageSchema = z.object({
  threads: z.array(z.object({ id, historyId })).max(500).default([]),
  nextPageToken: z.string().max(4096).optional(),
});
const headersSchema = z.array(z.object({ name: z.string(), value: z.string() })).default([]);
const messageSchema = z.object({
  id,
  labelIds: z.array(z.string()).default([]),
  internalDate: z.string().regex(/^\d{1,16}$/),
  payload: z.object({ headers: headersSchema }).optional(),
});
const threadSchema = z.object({ id, historyId, messages: z.array(messageSchema).default([]) });
const partSchema = z.object({
  mimeType: z.string().default(''),
  filename: z.string().default(''),
  body: z.object({ data: z.string().optional() }).optional(),
  parts: z.array(z.unknown()).default([]),
});
const sendAsSchema = z.object({ sendAs: z.array(z.object({ sendAsEmail: z.string().max(320) })).default([]) });
const readHeaders = [
  'From',
  'To',
  'Reply-To',
  'Sender',
  'Subject',
  'Message-ID',
  'List-ID',
  'List-Unsubscribe',
  'List-Post',
  'Precedence',
  'Auto-Submitted',
  'X-Autoreply',
  'X-Autorespond',
  'Content-Type',
];
const responseLimit = 4_194_304;
const entities: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

function htmlText(html: string) {
  return html
    .replace(/<(style|script|head)\b[\s\S]*?<\/\1\s*>/gi, ' ')
    .replace(/<(?:br|\/p|\/div|\/li|\/tr|\/h[1-6])\b[^>]*>/gi, '\n')
    .replace(/<[^>]*>/g, '')
    .replace(/&(?:#(\d{1,7})|([a-z]+));/gi, (whole, code: string | undefined, name: string | undefined) =>
      code ? (Number(code) <= 0x10ffff ? String.fromCodePoint(Number(code)) : '') : (entities[name ?? ''] ?? whole),
    )
    .replace(/[ \t]+/g, ' ')
    .replace(/\n\s*\n\s*\n+/g, '\n\n')
    .trim();
}

function readableText(payload: unknown) {
  const pending: unknown[] = [payload];
  const plain: string[] = [];
  const html: string[] = [];
  let calendar = false;
  for (let count = 0; pending.length && count < 200; count++) {
    const parsed = partSchema.safeParse(pending.shift());
    if (!parsed.success) continue;
    const part = parsed.data;
    if (part.mimeType === 'text/calendar') calendar = true;
    if (part.body?.data && !part.filename) {
      const text = Buffer.from(part.body.data, 'base64url').toString('utf8');
      if (part.mimeType === 'text/plain') plain.push(text);
      if (part.mimeType === 'text/html') html.push(htmlText(text));
    }
    pending.push(...part.parts.slice(0, 200));
  }
  const text = plain.join('\n').trim() || html.join('\n').trim();
  return { text: text.replaceAll('\0', '').slice(0, 32_000), calendar };
}

export function createReplyProvider(
  integrations: Pick<ReturnType<typeof createGoogleWorkspaceService>, 'withCredential'>,
  providerFetch: typeof fetch = fetch,
) {
  const send = observeFetch('google', 'request', providerFetch);
  const get = (fence: GoogleExecutionFence, path: string, query: URLSearchParams): Promise<unknown> =>
    integrations.withCredential(fence, async ({ accessToken, signal }) => {
      const response = await send(`https://gmail.googleapis.com/gmail/v1/users/me/${path}?${query}`, {
        headers: { authorization: `Bearer ${accessToken}` },
        signal,
        redirect: 'error',
      });
      if (!response.ok || !response.body) {
        await response.body?.cancel();
        if (response.status === 404) return null;
        throw new PreparedReplyError('gmail-unavailable');
      }
      const chunks: Uint8Array[] = [];
      let size = 0;
      const reader = response.body.getReader();
      try {
        for (;;) {
          const part = await reader.read();
          if (part.done) break;
          size += part.value.byteLength;
          if (size > responseLimit) throw new PreparedReplyError('gmail-unavailable');
          chunks.push(part.value);
        }
      } finally {
        await reader.cancel();
      }
      const text = Buffer.concat(chunks).toString('utf8');
      if (text.includes(accessToken)) throw new PreparedReplyError('gmail-unavailable');
      return JSON.parse(text);
    });
  return {
    async ownAddresses(fence: GoogleExecutionFence) {
      const [profile, aliases] = [
        z.object({ emailAddress: z.email().max(320) }).parse(await get(fence, 'profile', new URLSearchParams())),
        sendAsSchema.parse(await get(fence, 'settings/sendAs', new URLSearchParams())),
      ];
      return [...new Set([profile.emailAddress, ...aliases.sendAs.map(alias => alias.sendAsEmail)])];
    },
    async recentThreads(fence: GoogleExecutionFence) {
      const found: { id: string; historyId: string }[] = [];
      let token: string | undefined;
      for (let page = 0; page < 5; page++) {
        const query = new URLSearchParams({ q: 'in:inbox newer_than:7d', maxResults: '100' });
        if (token) query.set('pageToken', token);
        const result = threadPageSchema.parse(await get(fence, 'threads', query));
        found.push(...result.threads);
        token = result.nextPageToken;
        if (!token) break;
      }
      return found;
    },
    async thread(fence: GoogleExecutionFence, threadId: string) {
      const query = new URLSearchParams({ format: 'metadata' });
      for (const name of readHeaders) query.append('metadataHeaders', name);
      const data = await get(fence, `threads/${id.parse(threadId)}`, query);
      if (data === null) return null;
      const thread = threadSchema.parse(data);
      if (thread.id !== threadId) throw new PreparedReplyError('gmail-unavailable');
      return {
        historyId: thread.historyId,
        messages: thread.messages.map((message): ThreadMessage => ({
          id: message.id,
          labels: message.labelIds,
          receivedAt: Number(message.internalDate),
          headers: Object.fromEntries(
            (message.payload?.headers ?? []).map(header => [header.name.toLowerCase(), header.value.slice(0, 8000)]),
          ),
        })),
      };
    },
    async messageText(fence: GoogleExecutionFence, messageId: string) {
      const data = await get(fence, `messages/${id.parse(messageId)}`, new URLSearchParams({ format: 'full' }));
      if (data === null) return null;
      const message = z.object({ id, payload: z.unknown() }).parse(data);
      if (message.id !== messageId) throw new PreparedReplyError('gmail-unavailable');
      return readableText(message.payload);
    },
  };
}
