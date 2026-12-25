import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { createServer } from 'node:http';
import { test } from 'node:test';
import Fastify from 'fastify';
import { AccessDenied, SourceAuthorizationUnavailable } from '@tulipfarm/access';
import {
  closeRealtimePublisher,
  conversationStreamKey,
  publishRealtimeEvent,
  readConversationStreamAfter,
  resetInMemoryRealtimeForTests,
} from '@tulipfarm/workspace-storage/realtime';
import { conversationEventChannel } from '@tulipfarm/conversations/events';
import { registerConversations } from '../src/conversations.ts';
import { registerSecurity } from '../src/security.ts';

process.env.ANTHROPIC_API_KEY ??= 'test-key';

const origin = 'http://localhost:5173';
const workspaceId = randomUUID();
const chatId = randomUUID();
const turnId = randomUUID();
const path = `/workspaces/${workspaceId}/conversations/${chatId}/events`;
const auth = {
  api: {
    getSession: async ({ headers }) =>
      headers.get('cookie') === 'session=valid' ? { session: { id: 'session' }, user: { id: 'user' } } : null,
  },
};
const preview = { turnId, generation: 1, epoch: 0, step: 0, seq: 2, offset: 0, text: 'Hello', reset: true };
const progress = { turnId, generation: 1, epoch: 0, step: 0, round: 1 };
const quietOpening = 'retry: 2000\n\nevent: current\ndata: {}\n\n';

function fakeHub({ healthy = true, snapshot = [] } = {}) {
  const listeners = new Set();
  return {
    listeners,
    healthy: () => healthy,
    snapshot: (workspace, conversation) => (workspace === workspaceId && conversation === chatId ? snapshot : []),
    subscribe: (_workspace, _conversation, listener) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    emit: (event, id) => {
      for (const listener of listeners) listener(event, id);
    },
  };
}

function fakeService() {
  const state = { denied: false, reads: 0, sourcesDenied: false, sourceReads: [] };
  return {
    state,
    read: async () => {
      state.reads++;
      if (state.denied) throw new AccessDenied();
      return {};
    },
    canReadStream: async (_workspace, _user, _chat, reference) => {
      state.sourceReads.push(reference);
      if (state.denied) throw new AccessDenied();
      return !state.sourcesDenied;
    },
  };
}

async function start(t, { service = fakeService(), events, eventTiming, server = {} } = {}) {
  const app = Fastify(server);
  registerSecurity(app, origin);
  registerConversations(app, { auth, service, events, eventTiming });
  t.after(() => app.close());
  const address = await app.listen({ port: 0, host: '127.0.0.1' });
  return { app, url: `${address}${path}` };
}

const open = (url, cookie = 'session=valid') => fetch(url, { headers: { cookie, origin } });

function reader(response) {
  const stream = response.body.getReader();
  const decoder = new TextDecoder();
  let body = '';
  return {
    get body() {
      return body;
    },
    async until(check, message) {
      while (!check(body)) {
        const { done, value } = await stream.read();
        if (done) assert.fail(`${message}; stream ended with ${JSON.stringify(body)}`);
        body += decoder.decode(value, { stream: true });
      }
    },
    async end() {
      for (;;) {
        const { done, value } = await stream.read();
        if (done) return body;
        body += decoder.decode(value, { stream: true });
      }
    },
    cancel: () => stream.cancel(),
  };
}

test('event streams require a session, conversation access, and a healthy hub', async t => {
  const service = fakeService();
  const { url } = await start(t, { service, events: fakeHub() });
  const anonymous = await open(url, '');
  assert.equal(anonymous.status, 401);
  assert.deepEqual(await anonymous.json(), { error: 'sign-in-required' });

  service.state.denied = true;
  const hidden = await open(url);
  assert.equal(hidden.status, 404);
  assert.deepEqual(await hidden.json(), { error: 'conversation-not-found' });

  const unhealthy = await start(t, { events: fakeHub({ healthy: false }) });
  const busy = await open(unhealthy.url);
  assert.equal(busy.status, 503);
  assert.deepEqual(await busy.json(), { error: 'conversation-events-unavailable' });

  const missing = await start(t);
  assert.equal((await open(missing.url)).status, 503);
});

test('chat events return a retryable 503 when a source check cannot reach its provider', async t => {
  const service = fakeService();
  service.read = async () => {
    throw new SourceAuthorizationUnavailable();
  };
  const { url } = await start(t, { service, events: fakeHub() });
  const response = await open(url);
  assert.equal(response.status, 503);
  assert.equal(response.headers.get('retry-after'), '5');
  assert.deepEqual(await response.json(), { error: 'conversations-unavailable' });
});

test('an event stream sends the snapshot, then live events, and unsubscribes when the reader leaves', async t => {
  const events = fakeHub({
    snapshot: [
      { event: 'progress', data: progress },
      { event: 'text', data: preview },
    ],
  });
  const { url } = await start(t, { events, eventTiming: { heartbeatMs: 40 } });
  const response = await open(url);
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'text/event-stream; charset=utf-8');
  assert.equal(response.headers.get('cache-control'), 'no-cache, no-transform');
  assert.equal(response.headers.get('x-accel-buffering'), 'no');
  assert.equal(response.headers.get('access-control-allow-origin'), origin);
  assert.equal(response.headers.get('access-control-allow-credentials'), 'true');
  const stream = reader(response);
  await stream.until(body => body.includes('event: text'), 'snapshot arrives');
  events.emit({ event: 'text', data: { ...preview, seq: 3, offset: 5, text: ' there', reset: false } });
  events.emit({ event: 'changed', data: { turnId, settled: true } });
  await stream.until(body => body.includes('event: changed'), 'live events arrive');
  await stream.until(body => body.includes(': keepalive\n\n'), 'heartbeat arrives');
  assert.equal(
    stream.body.split(': keepalive\n\n')[0],
    [
      'retry: 2000\n\n',
      `event: progress\ndata: ${JSON.stringify(progress)}\n\n`,
      `event: text\ndata: ${JSON.stringify(preview)}\n\n`,
      `event: text\ndata: ${JSON.stringify({ ...preview, seq: 3, offset: 5, text: ' there', reset: false })}\n\n`,
      `event: changed\ndata: {"turnId":"${turnId}","settled":true}\n\n`,
    ].join(''),
  );
  assert.equal(events.listeners.size, 1);
  await stream.cancel();
  for (let attempt = 0; events.listeners.size && attempt < 100; attempt++)
    await new Promise(resolve => setTimeout(resolve, 5));
  assert.equal(events.listeners.size, 0);
});

test('an event stream ends when a recheck finds access revoked', async t => {
  const service = fakeService();
  const events = fakeHub();
  const { url } = await start(t, { service, events, eventTiming: { recheckMs: 30 } });
  const stream = reader(await open(url));
  await stream.until(body => body.startsWith('retry: 2000\n\n'), 'stream opens');
  while (service.state.reads < 3) await new Promise(resolve => setTimeout(resolve, 5));
  service.state.denied = true;
  assert.equal(await stream.end(), quietOpening);
  assert.equal(events.listeners.size, 0);
});

test('snapshots and live tool fields recheck source access without dropping the tool step', async t => {
  const secret = 'PRIVATE SOURCE PASSAGE';
  const tool = {
    turnId,
    generation: 1,
    epoch: 0,
    id: randomUUID(),
    tool: 'api.request',
    sequence: 1,
    status: 'completed',
    presentation: { label: secret, brand: null },
  };
  const subagents = {
    turnId,
    generation: 1,
    epoch: 0,
    id: randomUUID(),
    seq: 0,
    agents: [
      {
        key: 'a0',
        kind: 'helper',
        name: secret,
        role: secret,
        step: secret,
        status: 'running',
        credits: 0,
        elapsedMs: 1,
      },
    ],
  };
  const service = fakeService();
  service.state.sourcesDenied = true;
  const events = fakeHub({
    snapshot: [
      { event: 'text', data: { ...preview, text: secret } },
      { event: 'tool', data: tool },
      { event: 'subagents', data: subagents },
      { event: 'progress', data: { ...progress, tool: secret } },
    ],
  });
  const { url } = await start(t, { service, events });
  const stream = reader(await open(url));
  await stream.until(body => body.includes('event: progress'), 'all snapshots are authorized');
  assert.doesNotMatch(stream.body, /PRIVATE SOURCE/);
  assert.match(stream.body, /Used a tool/);
  assert.match(stream.body, new RegExp(tool.id));
  assert.match(stream.body, /"text":"","reset":true/);
  service.state.sourcesDenied = false;
  events.emit({ event: 'tool', data: { ...tool, presentation: { label: 'Allowed label', brand: null } } });
  await stream.until(body => body.includes('Allowed label'), 'readable tool details are preserved');
  const before = stream.body.length;
  service.state.sourcesDenied = true;
  events.emit({ event: 'text', data: { ...preview, seq: 3, text: secret } });
  events.emit({ event: 'tool', data: tool });
  events.emit({ event: 'subagents', data: { ...subagents, seq: 1 } });
  events.emit({ event: 'changed', data: { turnId } });
  await stream.until(body => body.slice(before).includes('event: changed'), 'live source checks finish in order');
  assert.doesNotMatch(stream.body.slice(before), /PRIVATE SOURCE/);
  assert.equal(service.state.sourceReads.length, 8);
  await stream.cancel();
});

test('temporary source authorization failures never replay cached private text', async t => {
  const service = fakeService();
  service.canReadStream = async () => {
    throw new SourceAuthorizationUnavailable();
  };
  const events = fakeHub({ snapshot: [{ event: 'text', data: { ...preview, text: 'PRIVATE SOURCE' } }] });
  const { url } = await start(t, { service, events });
  const body = await reader(await open(url)).end();
  assert.equal(body, 'retry: 2000\n\n');
  assert.equal(events.listeners.size, 0);
});

test('heartbeats keep a stream past the connection and request timeouts until its lifetime ends', async t => {
  const events = fakeHub();
  const serverFactory = handler =>
    createServer({ requestTimeout: 120, connectionsCheckingInterval: 20 }, handler).setTimeout(120);
  const { url } = await start(t, {
    events,
    eventTiming: { heartbeatMs: 40, lifetimeMs: 400 },
    server: { serverFactory },
  });
  const started = Date.now();
  const body = await reader(await open(url)).end();
  const elapsed = Date.now() - started;
  assert.ok(elapsed >= 380 && elapsed < 2_000, `stream lasted ${elapsed} ms`);
  assert.ok(body.split(': keepalive\n\n').length >= 6, body);
  assert.equal(events.listeners.size, 0);
});

test('closing the server ends open event streams', async t => {
  const events = fakeHub();
  const { app, url } = await start(t, { events });
  const stream = reader(await open(url));
  await stream.until(body => body.startsWith('retry: 2000\n\n'), 'stream opens');
  const started = Date.now();
  await app.close();
  assert.ok(Date.now() - started < 1_000);
  assert.equal(await stream.end(), quietOpening);
  assert.equal(events.listeners.size, 0);
});

test('Last-Event-ID replays missed conversation stream entries through per-viewer authorization', async t => {
  const previousUrl = process.env.VALKEY_URL;
  delete process.env.VALKEY_URL;
  resetInMemoryRealtimeForTests();
  t.after(() => {
    resetInMemoryRealtimeForTests();
    if (previousUrl === undefined) delete process.env.VALKEY_URL;
    else process.env.VALKEY_URL = previousUrl;
  });
  const streamKey = conversationStreamKey(workspaceId, chatId);
  await publishRealtimeEvent(
    conversationEventChannel,
    JSON.stringify({ kind: 'text', workspaceId, conversationId: chatId, ...preview, seq: 1, text: 'already seen' }),
    { streamKey },
  );
  const entriesBefore = await readConversationStreamAfter(streamKey, '0-0');
  assert.equal(entriesBefore?.length, 1);
  const cursor = entriesBefore[0].id;
  await publishRealtimeEvent(
    conversationEventChannel,
    JSON.stringify({ kind: 'text', workspaceId, conversationId: chatId, ...preview, seq: 2, text: 'PRIVATE SECRET' }),
    { streamKey },
  );
  await publishRealtimeEvent(
    conversationEventChannel,
    JSON.stringify({ kind: 'changed', workspaceId, conversationId: chatId, turnId, settled: true }),
    { streamKey },
  );
  const service = fakeService();
  service.state.sourcesDenied = true;
  const events = fakeHub();
  const { url } = await start(t, { service, events });
  const response = await fetch(url, {
    headers: { cookie: 'session=valid', origin, 'last-event-id': cursor },
  });
  const stream = reader(response);
  await stream.until(body => body.includes('event: changed'), 'replayed entries arrive');
  assert.doesNotMatch(stream.body, /already seen/);
  assert.doesNotMatch(stream.body, /PRIVATE SECRET/);
  assert.match(stream.body, /^id: \d+-\d+\nevent: text\n/m);
  assert.match(stream.body, /"text":"","reset":true/);
  assert.match(stream.body, /^id: \d+-\d+\nevent: changed\n/m);
  await stream.cancel();
});

test('live conversation events emit SSE id lines when a stream cursor is present', async t => {
  const events = fakeHub();
  const { url } = await start(t, { events });
  const stream = reader(await open(url));
  await stream.until(body => body.startsWith('retry: 2000\n\n'), 'stream opens');
  events.emit({ event: 'text', data: preview }, '1765712345678-0');
  await stream.until(body => body.includes('event: text'), 'live event arrives');
  assert.equal(stream.body, `${quietOpening}id: 1765712345678-0\nevent: text\ndata: ${JSON.stringify(preview)}\n\n`);
  await stream.cancel();
});

test('a new stream says the chat is current only when its log is readable and quiet', async t => {
  const previousUrl = process.env.VALKEY_URL;
  delete process.env.VALKEY_URL;
  resetInMemoryRealtimeForTests();
  t.after(async () => {
    await closeRealtimePublisher();
    resetInMemoryRealtimeForTests();
    if (previousUrl === undefined) delete process.env.VALKEY_URL;
    else process.env.VALKEY_URL = previousUrl;
  });
  const opening = async (events = fakeHub()) => {
    const { url } = await start(t, { events, eventTiming: { heartbeatMs: 20 } });
    const stream = reader(await open(url));
    await stream.until(body => body.includes(': keepalive'), 'stream settles');
    await stream.cancel();
    return stream.body;
  };
  assert.match(await opening(), /event: current/);
  assert.doesNotMatch(await opening(fakeHub({ snapshot: [{ event: 'progress', data: progress }] })), /event: current/);
  await publishRealtimeEvent(
    conversationEventChannel,
    JSON.stringify({ kind: 'changed', workspaceId, conversationId: chatId, turnId, settled: true }),
    { streamKey: conversationStreamKey(workspaceId, chatId) },
  );
  assert.doesNotMatch(await opening(), /event: current/);
  process.env.VALKEY_URL = 'redis://127.0.0.1:1';
  assert.doesNotMatch(await opening(), /event: current/);
});
