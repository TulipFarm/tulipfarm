import type { Judgement } from '@tulipfarm/messages/app';

export type ThreadMessage = {
  id: string;
  labels: string[];
  receivedAt: number;
  headers: Record<string, string>;
};

const addressPattern = /[^\s<>,;:"()[\]\\]+@[^\s<>,;:"()[\]\\]+/g;
const normal = (address: string) => {
  const [local = '', domain = ''] = address.toLowerCase().split('@');
  return `${local.split('+')[0]}@${domain}`;
};
const unquoted = (value: string) => value.replace(/"(?:\\.|[^"\\])*"/g, ' ');

export function mailboxes(value: string | undefined) {
  return unquoted(value ?? '').match(addressPattern) ?? [];
}

export function sender(value: string | undefined) {
  const raw = value ?? '';
  const angled = [...unquoted(raw).matchAll(/<([^<>]*)>/g)].flatMap(match => mailboxes(match[1]));
  const found = angled.length ? angled : mailboxes(raw);
  const address = found.length === 1 ? found[0] : undefined;
  if (!address) return null;
  const at = raw.lastIndexOf(`<${address}>`);
  const name = (at < 0 ? '' : raw.slice(0, at))
    .trim()
    .replace(/^"([\s\S]*)"$/, '$1')
    .replace(/\\(.)/g, '$1')
    .replace(/\s+/g, ' ')
    .slice(0, 200);
  return { name, address };
}

const automated =
  /^(?:no[-_.]?reply|do[-_.]?not[-_.]?reply|mailer-daemon|postmaster|bounces?|notifications?|calendar-notification|auto[-_.]?reply)(?:[-_.+].*)?@/i;
const answersItself = ({ headers }: ThreadMessage) =>
  !/^(?:no)?$/i.test((headers['auto-submitted'] ?? '').split(';')[0]?.trim() ?? '') ||
  /^auto_reply$/i.test((headers.precedence ?? '').trim()) ||
  Boolean(headers['x-autoreply'] || headers['x-autorespond']);
const isMailingList = ({ headers }: ThreadMessage) =>
  Boolean(headers['list-id'] || headers['list-unsubscribe'] || headers['list-post']) ||
  /^(?:bulk|list|junk)$/i.test((headers.precedence ?? '').trim());
const isCalendarNotice = ({ headers }: ThreadMessage) =>
  /text\/calendar/i.test(headers['content-type'] ?? '') ||
  /calendar-notification@google\.com/i.test(`${headers.sender ?? ''} ${headers.from ?? ''}`);

export function judgeThread(messages: ThreadMessage[], ownAddresses: string[]): Judgement {
  const own = new Set(ownAddresses.map(normal));
  const ordered = [...messages].sort((left, right) => left.receivedAt - right.receivedAt);
  const newest = ordered.filter(message => !message.labels.includes('DRAFT')).at(-1);
  if (!newest) return { kind: 'gone' };
  const from = sender(newest.headers.from);
  if (newest.labels.includes('SENT') || (from && own.has(normal(from.address)))) return { kind: 'answered' };
  if (ordered.some(message => message.labels.includes('DRAFT') && message.receivedAt >= newest.receivedAt))
    return { kind: 'answered' };
  if (newest.labels.includes('SPAM') || newest.labels.includes('TRASH') || isCalendarNotice(newest))
    return { kind: 'skip' };
  const address = from?.address ?? '';
  const automatic = automated.test(address) || answersItself(newest);
  const replyTo = mailboxes(newest.headers['reply-to']);
  return {
    kind: 'waiting',
    message: {
      id: newest.id,
      receivedAt: newest.receivedAt,
      from: from ?? {
        name: (newest.headers.from ?? '')
          .replace(/[\p{Cc}\s]+/gu, ' ')
          .trim()
          .slice(0, 200),
        address,
      },
      replyToDiffers: replyTo.some(entry => entry.toLowerCase() !== address.toLowerCase()),
      direct: mailboxes(newest.headers.to).some(entry => own.has(normal(entry))),
      canReply: from !== null && !automatic,
      automatic,
      mailingList: isMailingList(newest),
    },
  };
}

export function withoutQuotedHistory(text: string) {
  const normalized = text.replace(/\r\n?/g, '\n').trim();
  const marker = /^On [^\n]{1,300}(?:\n[^\n]{1,200})?wrote:[ \t]*$/m.exec(normalized);
  if (!marker?.index) return normalized;
  const rest = normalized.slice(marker.index + marker[0].length).split('\n');
  return rest.every(line => !line.trim() || line.startsWith('>'))
    ? normalized.slice(0, marker.index).trim()
    : normalized;
}

export function replySubject(subject: string) {
  const line = subject.replace(/[\p{Cc}\s]+/gu, ' ').trim() || 'Your message';
  return (/^re:/i.test(line) ? line : `Re: ${line}`).slice(0, 500);
}
