import { z } from 'zod';
import type { AuthorizationTransaction } from '@tulipfarm/access';
import { qualified } from '@tulipfarm/workspace-storage/runtime';
import { attribute } from './file-references.ts';
import type { FetchPublicFile, PublicFile, PublicFileFailure } from './public-web.ts';
import { relationInstalled } from '@tulipfarm/workspace-storage/transaction-reads';

export const linksPerMessage = 5;
export const linkFetchConcurrency = 3;
const linksMigration = 14;

export function messageLinks(text: string): { read: string[]; extra: string[] } {
  const links: string[] = [];
  for (const match of text.matchAll(/https:\/\/[^\s<>"'`|\\^{}[\]]+/gi)) {
    let link = match[0];
    for (;;) {
      const last = link.at(-1);
      const unbalanced = last === ')' && (link.match(/\(/g) ?? []).length < (link.match(/\)/g) ?? []).length;
      if (!unbalanced && !(last && '.,;:!?'.includes(last))) break;
      link = link.slice(0, -1);
    }
    let url;
    try {
      url = new URL(link);
    } catch {
      continue;
    }
    url.hash = '';
    const value = url.href;
    if (value.length <= 2048 && !links.includes(value)) links.push(value);
  }
  return { read: links.slice(0, linksPerMessage), extra: links.slice(linksPerMessage) };
}

export type LinkRead =
  | { url: string; outcome: 'file'; attachmentId: string; filename: string; mediaType: string; size: number }
  | { url: string; outcome: 'page' }
  | { url: string; outcome: 'failed'; reason: PublicFileFailure };

export type NoticedLink =
  | { url: string; outcome: 'file'; filename: string }
  | { url: string; outcome: 'page' }
  | { url: string; outcome: 'failed'; reason: PublicFileFailure };

export type KeepLink = (
  workspaceId: string,
  input: { conversationId: string; messageId: string; ordinal: number; result: PublicFile },
) => Promise<LinkRead>;

export type LinkReader = { fetch: FetchPublicFile; keep: KeepLink };

export async function linkReadsInstalled(tx: AuthorizationTransaction & { commonVersion?: number }) {
  if (typeof tx.commonVersion === 'number') return tx.commonVersion >= linksMigration;
  return Boolean(await relationInstalled(tx.client, qualified(tx.schema, 'tf_conversation_link_reads')));
}

const linkReadRow = z.object({
  url: z.string(),
  outcome: z.enum(['file', 'page', 'failed']),
  reason: z.string().nullable(),
  attachmentId: z.uuid().nullable(),
  filename: z.string().nullable(),
  mediaType: z.string().nullable(),
  size: z.number().int().nullable(),
});

export function linkReadFromRow(value: unknown): LinkRead {
  const row = linkReadRow.parse(value);
  if (row.outcome === 'file')
    return {
      url: row.url,
      outcome: 'file',
      attachmentId: z.uuid().parse(row.attachmentId),
      filename: z.string().parse(row.filename),
      mediaType: z.string().parse(row.mediaType),
      size: z.number().int().parse(row.size),
    };
  if (row.outcome === 'page') return { url: row.url, outcome: 'page' };
  return { url: row.url, outcome: 'failed', reason: z.string().parse(row.reason) as PublicFileFailure };
}

export async function messageLinkReads(
  tx: AuthorizationTransaction,
  conversationId: string,
  messageId: string,
): Promise<LinkRead[]> {
  return (
    await tx.client.query(
      `SELECT l.url,l.outcome,l.reason,l.attachment_id AS "attachmentId",a.filename,a.media_type AS "mediaType",a.size
      FROM ${qualified(tx.schema, 'tf_conversation_link_reads')} l
      LEFT JOIN ${qualified(tx.schema, 'tf_conversation_attachments')} a ON a.id=l.attachment_id AND a.conversation_id=l.conversation_id
      WHERE l.conversation_id=$1 AND l.message_id=$2 ORDER BY l.ordinal`,
      [conversationId, messageId],
    )
  ).rows.map(linkReadFromRow);
}

export async function readMessageLinks(input: {
  workspaceId: string;
  conversationId: string;
  messageId: string;
  links: readonly string[];
  kept: readonly LinkRead[];
  reader: LinkReader;
  signal: AbortSignal;
}): Promise<{ reads: LinkRead[]; webOff: boolean }> {
  const reads: (LinkRead | undefined)[] = input.links.map(url => input.kept.find(read => read.url === url));
  let webOff = false;
  let next = 0;
  const worker = async () => {
    while (next < input.links.length) {
      const ordinal = next++;
      const url = input.links[ordinal];
      if (url === undefined || reads[ordinal]) continue;
      input.signal.throwIfAborted();
      let result: PublicFile;
      try {
        result = await input.reader.fetch(url, input.signal);
      } catch {
        input.signal.throwIfAborted();
        result = { kind: 'failed', url, reason: 'unavailable' };
      }
      if (result.kind === 'failed' && result.reason === 'web-off') {
        webOff = true;
        reads[ordinal] = { url, outcome: 'failed', reason: 'web-off' };
        continue;
      }
      try {
        reads[ordinal] = await input.reader.keep(input.workspaceId, {
          conversationId: input.conversationId,
          messageId: input.messageId,
          ordinal,
          result,
        });
      } catch {
        input.signal.throwIfAborted();
        reads[ordinal] = { url, outcome: 'failed', reason: 'unavailable' };
      }
    }
  };
  await Promise.all(Array.from({ length: Math.min(linkFetchConcurrency, input.links.length) }, worker));
  return { reads: reads.filter(read => read !== undefined), webOff };
}

const failureWording = {
  'sign-in-required': 'it needs a sign-in, so it was not read',
  'too-large': 'it is larger than 10 MB, so it was not read',
  unavailable: 'it could not be fetched, so it was not read',
  'timed-out': 'fetching it took too long, so it was not read',
  'not-public': 'it is not a public web address, so it was not read',
  'storage-full': "the workspace's file storage is full, so it was not kept or read",
  'web-off': 'web access is off for this workspace, so it was not read',
} as const satisfies Record<PublicFileFailure, string>;

const escapeLinks = (text: string) => text.replace(/<\/chat-links/gi, '<\\/chat-links');

export function linkNotice(
  reads: readonly NoticedLink[],
  extra: readonly string[],
  webOff: boolean,
  fileBlock = 'the attachment block with this source-url',
): string {
  if (!reads.length && !extra.length) return '';
  const line = (url: string, text: string) => `- ${escapeLinks(attribute(url))}: ${text}`;
  const lines = webOff
    ? [
        'Links in this message were not read because web access is off for this workspace. Say so if they matter, and do not describe or guess their contents.',
        ...[...reads.map(read => read.url), ...extra].map(url => line(url, 'not read; web access is off')),
      ]
    : [
        'Links in this message, read before this reply:',
        ...reads.map(read =>
          line(
            read.url,
            read.outcome === 'file'
              ? `read as the file ${escapeLinks(attribute(read.filename))}; its content is in ${fileBlock}`
              : read.outcome === 'page'
                ? 'a web page, not read; call web.fetch with it if its text is needed'
                : `${failureWording[read.reason]}. Say so plainly and do not describe or guess its contents`,
          ),
        ),
        ...extra.map(url =>
          line(
            url,
            `not read, because only the first ${linksPerMessage} links of a message are read; call web.fetch with it if needed`,
          ),
        ),
      ];
  return `<chat-links>\n${lines.join('\n')}\n</chat-links>`;
}
