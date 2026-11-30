import assert from 'node:assert/strict';
import { once } from 'node:events';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { createBrowserHostClient } from '@tulipfarm/browser';
import { HostError } from '../src/host.ts';
import { createBrowserHostServer } from '../src/server.ts';

const token = 'test-token-0123456789-0123456789-abcdef';
const sessionId = '00000000-0000-4000-8000-000000000001';
const state = {
  sessionId,
  url: 'about:blank',
  title: '',
  needsPerson: null,
  signIn: null,
  logins: [],
};

async function serve(host) {
  const server = createBrowserHostServer({ size: () => 0, ...host }, token);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const base = `http://127.0.0.1:${server.address().port}`;
  const call = (path, init = {}) =>
    fetch(`${base}${path}`, {
      ...init,
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json', ...init.headers },
    });
  return { server, base, call };
}

test('every route except health needs the bearer token', async t => {
  const { server, base } = await serve({ open: async () => state });
  t.after(() => server.close());
  assert.equal((await fetch(`${base}/health`)).status, 200);
  const denied = await fetch(`${base}/v1/sessions`, {
    method: 'POST',
    headers: { authorization: 'Bearer wrong' },
    body: JSON.stringify({ sessionId }),
  });
  assert.equal(denied.status, 401);
});

test('actions are validated before they reach the browser', async t => {
  const acted = [];
  const { server, call } = await serve({ act: async (id, action) => (acted.push(action), { state }) });
  t.after(() => server.close());
  const bad = await call(`/v1/sessions/${sessionId}/actions`, {
    method: 'POST',
    body: JSON.stringify({ action: 'navigate', url: 'file:///etc/passwd' }),
  });
  assert.equal(bad.status, 400);
  assert.equal((await bad.json()).error, 'invalid-request');
  const ok = await call(`/v1/sessions/${sessionId}/actions`, {
    method: 'POST',
    body: JSON.stringify({ action: 'type', ref: 'e3', text: 'hello' }),
  });
  assert.equal(ok.status, 200);
  assert.deepEqual(acted, [{ action: 'type', ref: 'e3', text: 'hello', submit: false }]);
});

test('host errors keep their code and status', async t => {
  const { server, call } = await serve({
    act: async () => {
      throw new HostError('ref-not-found', 'No such ref.', 404);
    },
  });
  t.after(() => server.close());
  const response = await call(`/v1/sessions/${sessionId}/actions`, {
    method: 'POST',
    body: JSON.stringify({ action: 'snapshot' }),
  });
  assert.equal(response.status, 404);
  assert.deepEqual(await response.json(), { error: 'ref-not-found', message: 'No such ref.' });
});

test('a busy workspace’s open request gets its place in line, and a request that ends leaves the line', async t => {
  const workspaceId = '00000000-0000-4000-8000-0000000000aa';
  let signal;
  const { server, call } = await serve({
    open: async (id, sites, workspace, ended) => {
      if (workspace !== workspaceId) throw new Error('no workspace');
      signal = ended;
      const error = new HostError('browser-busy', 'All 3 browsers for this workspace are in use.', 429);
      error.position = 2;
      throw error;
    },
  });
  t.after(() => server.close());
  const response = await call('/v1/sessions', { method: 'POST', body: JSON.stringify({ sessionId, workspaceId }) });
  assert.equal(response.status, 429);
  assert.deepEqual(await response.json(), {
    error: 'browser-busy',
    message: 'All 3 browsers for this workspace are in use.',
    position: 2,
  });
  assert.equal(signal.aborted, true);
});

test('the live view streams state and frames as server-sent events', async t => {
  let unsubscribed = false;
  const { server, call } = await serve({
    subscribe: async (id, listener) => {
      listener({ type: 'state', state });
      listener({ type: 'frame', frame: { data: 'abc', width: 1280, height: 800 } });
      return () => {
        unsubscribed = true;
      };
    },
  });
  t.after(() => server.close());
  const controller = new AbortController();
  const response = await call(`/v1/sessions/${sessionId}/frames`, { signal: controller.signal });
  assert.equal(response.headers.get('content-type'), 'text/event-stream');
  const reader = response.body.getReader();
  let text = '';
  while (!text.includes('event: frame')) text += new TextDecoder().decode((await reader.read()).value);
  assert.match(text, /event: state\ndata: \{"sessionId"/);
  controller.abort();
  await new Promise(resolve => setTimeout(resolve, 50));
  assert.equal(unsubscribed, true);
});

test('the live view flushes SSE headers immediately before the first frame arrives', async t => {
  const { server, call } = await serve({
    subscribe: async () => () => {},
  });
  t.after(() => server.close());
  const controller = new AbortController();
  const response = await call(`/v1/sessions/${sessionId}/frames`, { signal: controller.signal });
  assert.equal(response.status, 200);
  assert.equal(response.headers.get('content-type'), 'text/event-stream');
  const reader = response.body.getReader();
  const chunk = new TextDecoder().decode((await reader.read()).value);
  assert.match(chunk, /: connected/);
  controller.abort();
});

test('the client uploads a file as the body and takes a download once', async t => {
  const uploads = [];
  let taken = 0;
  let deleted = 0;
  const { server, base } = await serve({
    upload: async (id, input, bytes) => (
      uploads.push([input, bytes.toString()]),
      { state, snapshot: '', truncated: false }
    ),
    takeDownload: () => {
      if (taken++) throw new HostError('download-not-found', 'No download with this ID is waiting.', 404);
      return {
        name: 'März report.csv',
        size: 5,
        read: async () => Readable.from([Buffer.from('a,b\n1')]),
        done: async () => void deleted++,
      };
    },
  });
  t.after(() => server.close());
  const client = createBrowserHostClient({ endpoint: base, headers: { authorization: `Bearer ${token}` } });
  await client.upload(sessionId, { ref: 'e4', name: 'invoice.pdf', mediaType: 'application/pdf' }, Buffer.from('%PDF'));
  assert.deepEqual(uploads, [[{ ref: 'e4', name: 'invoice.pdf', mediaType: 'application/pdf' }, '%PDF']]);
  await assert.rejects(client.upload(sessionId, { ref: 'e4', name: 'x', mediaType: 'not a type' }, Buffer.from('x')), {
    code: 'invalid-request',
  });

  const downloadId = '00000000-0000-4000-8000-000000000002';
  const download = await client.download(sessionId, downloadId);
  assert.equal(download.name, 'März report.csv');
  assert.equal(Buffer.from(download.bytes).toString(), 'a,b\n1');
  assert.equal(deleted, 1);
  await assert.rejects(client.download(sessionId, downloadId), { code: 'download-not-found' });
});
