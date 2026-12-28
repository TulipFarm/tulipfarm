import assert from 'node:assert/strict';
import { lockAndResolveHuman } from '@tulipfarm/access';
import { commonCompatibility } from '@tulipfarm/workspace-storage/runtime';
import { createMessages } from '@tulipfarm/messages';
import { parseDecision } from '@tulipfarm/messages/decisions';
import { gmailMessages, gmailSender } from '../src/messages.ts';
import { createGoogleApproval } from '../src/operation-approval.ts';
import { createGoogleOperations } from '../src/operations.ts';
import { googleFixture } from './fixture.ts';

const encode = text => Buffer.from(text).toString('base64url');
const hour = 3_600_000;

export const nameOf = item => item.url.split('/').at(-1);
export async function messagesFixture(extend) {
  const f = await googleFixture(extend);
  await f.connect();
  const threads = new Map();
  const sent = [];
  const reads = [];
  let history = 1000;
  let sender = async () => Response.json({ id: 'sent-1', threadId: 'thread-1' });
  let beforeRead = async () => undefined;
  const busyReads = [];
  let calendar = async () => Response.json({ calendars: { primary: { busy: [] } } });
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
    if (url.hostname === 'www.googleapis.com') {
      assert.equal(url.pathname, '/calendar/v3/freeBusy');
      busyReads.push({ ...JSON.parse(String(init.body)), authorization: init.headers.authorization });
      return calendar();
    }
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
  const make = () =>
    createMessages({
      runtime: f.runtime,
      apps: [gmailMessages({ integrations: f.service, providerFetch: fetcher })],
    });
  const service = make();
  const operations = createGoogleOperations({ runtime: f.runtime, integrations: f.service, fetcher });
  const record = createGoogleApproval({
    runtime: f.runtime,
    resolveConfirmationCredential: async () => f.db.login(f.workspace, 'confirmation'),
  });
  const send = gmailSender({ operations, record });
  const decided = [];
  const drafted = [];
  const decisions = new Map();
  const drafts = new Map();
  const conversationOf = async itemId =>
    (await f.db.platform.query(`SELECT conversation_id FROM ${f.table('tf_message_items')} WHERE id=$1`, [itemId]))
      .rows[0].conversation_id;
  const decision = {
    outcome: 'reply',
    category: 'question',
    confidence: 0.95,
    urgent: false,
    due: null,
    summary: 'Rosa asks how many rows she can export.',
    action: 'Answer the question.',
    meeting: null,
  };
  const model = {
    async decide(call, input) {
      await call.authorize();
      const name = await conversationOf(call.itemId);
      const answer = decisions.get(name);
      return call.dispatch(async () => {
        decided.push({ call, input, name });
        if (typeof answer === 'string') return { kind: 'decided', decision: parseDecision(answer) };
        return { kind: 'decided', decision: parseDecision(JSON.stringify({ ...decision, ...answer })) };
      });
    },
    async draft(call, input) {
      await call.authorize();
      const name = await conversationOf(call.itemId);
      return call.dispatch(async () => {
        drafted.push({ call, input, name });
        return { kind: 'drafted', reply: drafts.get(name) ?? 'You can export 50,000 rows.', check: null };
      });
    },
  };
  const work = async () => ({
    workspaceId: f.workspace.id,
    sourceId: (await f.db.platform.query(`SELECT id FROM ${f.table('tf_message_sources')}`)).rows[0].id,
  });
  const inbox = (userId = f.member.userId, now) =>
    f.runtime.transaction(f.workspace.id, commonCompatibility, async tx =>
      service.inbox(tx, await lockAndResolveHuman(tx, userId), now),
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
    decided,
    drafted,
    decide: (name, answer) => decisions.set(name, answer),
    reply: (name, text) => drafts.set(name, text),
    busyReads,
    calendar(value) {
      calendar = value;
    },
    model,
    work,
    inbox,
    enable: (revision = 0) => service.configure(f.workspace.id, f.member.userId, 'gmail', { enabled: true, revision }),
    hours: (hours, timeZone = 'UTC', userId = f.member.userId) =>
      service.setMeetingHours(f.workspace.id, userId, 'gmail', { ...hours, timeZone }),
    disable: revision => service.configure(f.workspace.id, f.member.userId, 'gmail', { enabled: false, revision }),
    async cycle(run = model) {
      const current = await work();
      await service.find(current);
      await service.prepare(current, run);
    },
    approve: (item, reply = item.reply, userId = f.member.userId) =>
      service.approve(f.workspace.id, userId, item.id, { revision: item.revision, reply }, { gmail: send }),
    draft: (item, userId = f.member.userId) =>
      service.requestDraft(f.workspace.id, userId, item.id, { revision: item.revision }),
    done: (item, userId = f.member.userId, notUseful = false) =>
      service.close(f.workspace.id, userId, item.id, { revision: item.revision, notUseful }),
    settings: (userId = f.member.userId) => service.read(f.workspace.id, userId, 'gmail'),
    items: async () =>
      (await f.db.platform.query(`SELECT * FROM ${f.table('tf_message_items')} ORDER BY received_at DESC,created_at`))
        .rows,
    sender(value) {
      sender = value;
    },
    beforeRead(value) {
      beforeRead = value;
    },
  };
}
export const bodyOf = mime => Buffer.from(mime.split('\r\n\r\n')[1], 'base64').toString('utf8');
