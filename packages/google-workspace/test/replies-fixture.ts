import assert from 'node:assert/strict';
import { lockAndResolveHuman } from '@tulipfarm/access';
import { commonCompatibility } from '@tulipfarm/workspace-storage/runtime';
import { createGoogleApproval } from '../src/operation-approval.ts';
import { createGoogleOperations } from '../src/operations.ts';
import { preparedReplyInbox } from '../src/replies-store.ts';
import { createPreparedReplies } from '../src/replies.ts';
import { googleFixture } from './fixture.ts';

const encode = text => Buffer.from(text).toString('base64url');
const hour = 3_600_000;

export async function repliesFixture() {
  const f = await googleFixture();
  await f.connect();
  const threads = new Map();
  const sent = [];
  const reads = [];
  let history = 1000;
  let sender = async () => Response.json({ id: 'sent-1', threadId: 'thread-1' });
  let beforeRead = async () => undefined;
  const mail = (threadId, input = {}) => {
    const thread = threads.get(threadId) ?? { id: threadId, messages: [] };
    const id = input.id ?? `${threadId}-m${thread.messages.length + 1}`;
    thread.historyId = String(++history);
    thread.messages.push({
      id,
      labelIds: input.labels ?? ['INBOX'],
      internalDate: String(Date.now() - (input.hoursAgo ?? 20) * hour),
      payload: {
        mimeType: 'text/plain',
        headers: Object.entries({
          From: 'Rosa Lind <rosa@customer.test>',
          To: 'member@example.com',
          Subject: 'Export limit',
          'Message-ID': `<${id}@customer.test>`,
          ...input.headers,
        }).map(([name, value]) => ({ name, value })),
        body: { data: encode(input.text ?? 'How many rows can I export?') },
      },
    });
    threads.set(threadId, thread);
    return id;
  };
  const fetcher = async (raw, init = {}) => {
    const url = new URL(raw);
    assert.equal(url.hostname, 'gmail.googleapis.com');
    const path = url.pathname.replace('/gmail/v1/users/me/', '');
    if ((init.method ?? 'GET') !== 'GET') {
      const raw = JSON.parse(String(init.body));
      sent.push({ path, threadId: raw.threadId, mime: Buffer.from(raw.raw, 'base64url').toString('utf8') });
      return sender();
    }
    reads.push(path);
    await beforeRead(path);
    if (path === 'profile') return Response.json({ emailAddress: 'member@example.com', historyId: String(history) });
    if (path === 'settings/sendAs') return Response.json({ sendAs: [{ sendAsEmail: 'help@example.com' }] });
    if (path === 'threads')
      return Response.json({ threads: [...threads.values()].map(({ id, historyId }) => ({ id, historyId })) });
    const [kind, id] = path.split('/');
    if (kind === 'threads') {
      const thread = threads.get(id);
      return thread ? Response.json(thread) : new Response(null, { status: 404 });
    }
    const message = [...threads.values()].flatMap(thread => thread.messages).find(entry => entry.id === id);
    return message ? Response.json(message) : new Response(null, { status: 404 });
  };
  const make = () => createPreparedReplies({ runtime: f.runtime, integrations: f.service, providerFetch: fetcher });
  const service = make();
  const operations = createGoogleOperations({ runtime: f.runtime, integrations: f.service, fetcher });
  const record = createGoogleApproval({
    runtime: f.runtime,
    resolveConfirmationCredential: async () => f.db.login(f.workspace, 'confirmation'),
  });
  const prepared = [];
  const processor = async input => {
    await input.authorize();
    return input.dispatch(async () => {
      prepared.push(input);
      return { kind: 'reply', reply: 'You can export 50,000 rows.', check: null, blocked: false };
    });
  };
  const work = async () => ({
    workspaceId: f.workspace.id,
    settingsId: (await f.db.platform.query(`SELECT id FROM ${f.table('tf_google_reply_settings')}`)).rows[0].id,
  });
  const inbox = (userId = f.member.userId, now) =>
    f.runtime.transaction(f.workspace.id, commonCompatibility, async tx =>
      preparedReplyInbox(tx, await lockAndResolveHuman(tx, userId), now),
    );
  return {
    ...f,
    integrations: f.service,
    service,
    make,
    threads,
    mail,
    sent,
    reads,
    prepared,
    processor,
    work,
    inbox,
    enable: (revision = 0) => service.configure(f.workspace.id, f.member.userId, { enabled: true, revision }),
    disable: revision => service.configure(f.workspace.id, f.member.userId, { enabled: false, revision }),
    async cycle(run = processor) {
      const current = await work();
      await service.find(current);
      await service.prepare(current, run);
    },
    approve: (item, reply = item.reply, userId = f.member.userId) =>
      service.approve(f.workspace.id, userId, item.id, { revision: item.revision, reply }, { operations, record }),
    dismiss: (item, userId = f.member.userId) =>
      service.dismiss(f.workspace.id, userId, item.id, { revision: item.revision }),
    items: async () =>
      (
        await f.db.platform.query(
          `SELECT * FROM ${f.table('tf_google_prepared_replies')} ORDER BY received_at DESC,created_at`,
        )
      ).rows,
    sender(value) {
      sender = value;
    },
    beforeRead(value) {
      beforeRead = value;
    },
  };
}
export const bodyOf = mime => Buffer.from(mime.split('\r\n\r\n')[1], 'base64').toString('utf8');
