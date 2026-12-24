import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { test } from 'node:test';
import { setTimeout as pause } from 'node:timers/promises';
import { inferWithTools } from '../src/inference.ts';
import { sendChatRequest } from '../src/inference-transport.ts';
import { planSessionFetch, planSessionsForTest } from '../src/plan-sessions.ts';
import { completionReply, isCompletionRequest, nativeReply, nativeRoutes, use } from './native-fixture.ts';

const messages = [{ role: 'user', text: 'Hello' }];
const noTools = () => assert.fail('No tool expected');
const idleMs = 300;
const usage = { input: 10, output: 5, cacheRead: 0, cacheWrite: 0 };
const claudePlan = {
  provider: 'claude',
  endpoint: 'https://api.anthropic.com/',
  model: 'claude-haiku-4-5',
  accessToken: 'synthetic-token',
  timeoutMs: idleMs,
};

const event = data => `event: ${data.type}\ndata: ${JSON.stringify(data)}\n\n`;
const start = event({
  type: 'message_start',
  message: { id: 'msg_1', type: 'message', role: 'assistant', content: [], usage: { input_tokens: 5 } },
});
const block = content_block => event({ type: 'content_block_start', index: 0, content_block });
const delta = delta => event({ type: 'content_block_delta', index: 0, delta });
const words = text => delta({ type: 'text_delta', text });
const stop = reason =>
  event({ type: 'content_block_stop', index: 0 }) +
  event({ type: 'message_delta', delta: { stop_reason: reason }, usage: { output_tokens: 5 } }) +
  event({ type: 'message_stop' });

async function provider(t, script, elsewhere = undefined) {
  const bodies = [];
  const server = createServer(async (req, res) => {
    let raw = '';
    for await (const chunk of req) raw += chunk;
    const body = JSON.parse(raw);
    if (isCompletionRequest(body)) return res.end(JSON.stringify(completionReply('anthropic')));
    bodies.push(body);
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    await script(res, bodies.length);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const real = globalThis.fetch;
  const origin = new URL(nativeRoutes.anthropic.endpoint).origin;
  t.mock.method(globalThis, 'fetch', (url, init) =>
    elsewhere && !String(url).startsWith(origin)
      ? elsewhere(init)
      : real(String(url).replace(origin, `http://127.0.0.1:${server.address().port}`), init),
  );
  t.after(() => {
    server.closeAllConnections();
    server.close();
  });
  return {
    bodies,
    route: { ...nativeRoutes.anthropic, timeoutMs: idleMs },
  };
}

function vendor(t, steps) {
  let opened = 0;
  planSessionsForTest.useVendors(async () => {
    opened++;
    const next = (_value, onText, onActivity) => steps.shift()(onText, onActivity);
    return { send: next, resume: next, close: () => {} };
  });
  t.after(() => {
    planSessionsForTest.useVendors();
    planSessionsForTest.sessions.clear();
  });
  return { opened: () => opened };
}

test('a reply that keeps arriving outlives the silence limit', async t => {
  const { route, bodies } = await provider(t, async res => {
    res.write(start + block({ type: 'text', text: '' }));
    for (const text of ['One ', 'two ', 'three ', 'four ', 'five.']) {
      res.write(words(text));
      await pause(150);
    }
    res.end(stop('end_turn'));
  });
  const reply = await inferWithTools(route, messages, noTools);
  assert.equal(reply.text, 'One two three four five.');
  assert.equal(bodies.length, 1);
});

test('a reply that goes silent is a timeout: retried once, then answered by the fallback, never called malformed', async t => {
  const fallbackBodies = [];
  const { route, bodies } = await provider(
    t,
    async res => {
      res.write(start + block({ type: 'text', text: '' }));
    },
    async init => {
      const body = JSON.parse(init.body);
      if (isCompletionRequest(body)) return Response.json(completionReply('azure'));
      fallbackBodies.push(body);
      return Response.json(nativeReply('azure', { text: 'Hello from the fallback' }));
    },
  );
  const reply = await inferWithTools(route, messages, noTools, undefined, false, null, {
    fallback: { route: nativeRoutes.azure, label: 'backup' },
  });
  assert.equal(reply.text, 'Hello from the fallback');
  assert.equal(reply.fallbackReason, 'timeout');
  assert.equal(bodies.length, 2);
  assert.equal(fallbackBodies.length, 1);
  assert.doesNotMatch(JSON.stringify([bodies, fallbackBodies]), /empty or malformed/);
});

test('a reply that goes silent after words were shown is cleared, retried once and then fails as a timeout', async t => {
  const { route, bodies } = await provider(t, async res => {
    res.write(start + block({ type: 'text', text: '' }) + words('Partial'));
  });
  const shown = [];
  await assert.rejects(
    inferWithTools(route, messages, noTools, undefined, false, null, { answerText: update => shown.push(update.text) }),
    error => error.reason === 'timeout',
  );
  assert.equal(bodies.length, 2);
  assert.deepEqual(shown, ['Partial', '', 'Partial', '']);
});

test('a reply that trickles without end stops at the total limit', async t => {
  const { route } = await provider(t, async res => {
    res.write(start + block({ type: 'text', text: '' }));
    while (!res.destroyed) {
      res.write(words('.'));
      await pause(50);
    }
  });
  const started = Date.now();
  await assert.rejects(
    sendChatRequest(
      { ...route, maxOutputTokens: 100 },
      0,
      undefined,
      { url: new URL('v1/messages', route.endpoint).href, headers: {}, body: { messages: [] }, turns: [] },
      () => assert.fail('no complete reply'),
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      { totalMs: 700 },
    ),
    error => error.reason === 'timeout',
  );
  assert.ok(Date.now() - started >= 690);
});

test('a tool call being written may be silent past the silence limit', async t => {
  const { route, bodies } = await provider(t, async (res, request) => {
    if (request > 1) {
      res.end(start + block({ type: 'text', text: '' }) + words('Done.') + stop('end_turn'));
      return;
    }
    const call = use('web.fetch', { url: 'https://example.com/' });
    res.write(start + block({ type: 'tool_use', id: 'toolu_1', name: call.name, input: {} }));
    await pause(idleMs * 3);
    res.end(delta({ type: 'input_json_delta', partial_json: JSON.stringify(call.input) }) + stop('tool_use'));
  });
  const ran = [];
  await inferWithTools(route, messages, async call => {
    ran.push(call.tool);
    return { text: 'Page' };
  });
  assert.deepEqual(ran, ['web.fetch']);
  assert.equal(bodies.length, 2);
});

for (const [name, work] of [
  [
    'thinking',
    async active => {
      for (let i = 0; i < 5; i++) {
        await pause(150);
        active('output');
      }
    },
  ],
  [
    'writing a tool call',
    async active => {
      active('tool-call');
      active('output');
      await pause(idleMs * 3);
    },
  ],
])
  test(`a plan session that is ${name} is not cut off by the silence limit`, async t => {
    const sessions = vendor(t, [
      async (onText, onActivity) => {
        await work(onActivity);
        onText('Hello');
        return { kind: 'answer', text: 'Hello', usage };
      },
    ]);
    assert.equal((await inferWithTools(claudePlan, messages, noTools)).text, 'Hello');
    assert.equal(sessions.opened(), 1);
  });

test('a plan session that never opens ends at the silence limit and closes if it opens later', async t => {
  let closed = 0;
  let open;
  planSessionsForTest.useVendors(
    () =>
      new Promise(resolve => {
        open = () =>
          resolve({
            send: () => assert.fail('abandoned'),
            resume: () => assert.fail('abandoned'),
            close: () => closed++,
          });
      }),
  );
  t.after(() => {
    planSessionsForTest.useVendors();
    planSessionsForTest.sessions.clear();
  });
  await assert.rejects(
    planSessionFetch(
      'claude',
      'token',
      JSON.stringify({ model: 'claude-haiku-4-5', stream: true, messages: [{ role: 'user', content: 'Hi' }] }),
      AbortSignal.timeout(100),
    ),
    { name: 'TimeoutError' },
  );
  open();
  await pause(10);
  assert.equal(closed, 1);
});

const planBody = JSON.stringify({ model: 'model', stream: true, messages: [{ role: 'user', content: 'Hi' }] });

test('Claude thinking and tool writing count as activity', async t => {
  planSessionsForTest.useClaudeQuery(async function* ({ prompt }) {
    await prompt[Symbol.asyncIterator]().next();
    const stream = event => ({ type: 'stream_event', parent_tool_use_id: null, event });
    yield stream({ type: 'message_start' });
    yield stream({ type: 'content_block_delta', delta: { type: 'thinking_delta', thinking: 'Hm' } });
    yield stream({ type: 'content_block_start', content_block: { type: 'tool_use', id: 'a', name: 'b' } });
    yield stream({ type: 'content_block_delta', delta: { type: 'input_json_delta', partial_json: '{' } });
    yield { type: 'result', subtype: 'success', result: 'Hi' };
  });
  t.after(() => {
    planSessionsForTest.useClaudeQuery();
    planSessionsForTest.sessions.clear();
  });
  const seen = [];
  await (await planSessionFetch('claude', 'token', planBody, undefined, kind => seen.push(kind))).text();
  assert.deepEqual(seen, ['output', 'output', 'tool-call', 'output']);
});

test('Copilot thinking and tool writing count as activity, session housekeeping does not', async t => {
  let listener;
  planSessionsForTest.useCopilotClient({
    createSession: async () => ({
      on: handler => (listener = handler),
      send: async () => {
        for (const type of [
          'session.usage_info',
          'assistant.reasoning_delta',
          'assistant.tool_call_delta',
          'assistant.streaming_delta',
          'session.idle',
        ])
          listener({ type, data: {} });
      },
      disconnect: async () => {},
    }),
  });
  t.after(() => {
    planSessionsForTest.useCopilotClient();
    planSessionsForTest.sessions.clear();
  });
  const seen = [];
  await (await planSessionFetch('copilot', 'token', planBody, undefined, kind => seen.push(kind))).text();
  assert.deepEqual(seen, ['output', 'tool-call', 'output']);
});
