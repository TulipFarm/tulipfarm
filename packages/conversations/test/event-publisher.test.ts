import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { applyStreamText, conversationEventChannel, conversationNotificationSchema } from '../src/events.ts';
import {
  createReplyTextPublisher,
  notifyConversationChange,
  notifyConversationTool,
  streamTextPayloads,
} from '../src/event-publisher.ts';
import {
  createRealtimeSubscriber,
  getTurnStreamBuffer,
  resetInMemoryRealtimeForTests,
  turnStreamKey,
} from '@tulipfarm/workspace-storage/realtime';
import { commonCompatibility } from '@tulipfarm/workspace-storage/runtime';

const address = {
  workspaceId: '00000000-0000-4000-8000-000000000001',
  conversationId: '00000000-0000-4000-8000-000000000002',
};
const identity = { turnId: '00000000-0000-4000-8000-000000000003', generation: 2, epoch: 3, step: 1 };
const fence = { ...address, turnId: identity.turnId, generation: 2, epoch: 3 };
const textUpdate = ({ kind: _kind, workspaceId: _workspaceId, conversationId: _conversationId, ...update }) => update;

async function collectNotifications(t) {
  resetInMemoryRealtimeForTests();
  const sent = [];
  const sub = await createRealtimeSubscriber();
  await sub.subscribe([conversationEventChannel]);
  sub.on('message', (channel, payload) => {
    if (channel !== conversationEventChannel) return;
    sent.push({ at: Date.now(), event: conversationNotificationSchema.parse(JSON.parse(payload)) });
  });
  t.after(async () => {
    await sub.close();
  });
  return sent;
}

test('transactional receipts publish distinct running and terminal lifecycle notifications without coalescing', async t => {
  const sent = await collectNotifications(t);
  const tx = {
    client: {
      query: async () => {
        assert.fail('realtime notifications should not execute SQL');
      },
    },
  };
  const call = {
    ...fence,
    id: address.conversationId,
    sequence: 1,
    tool: 'rows.get',
    presentation: { label: 'Reading a row', brand: null },
  };
  await notifyConversationTool(tx, { ...call, status: 'running' });
  await notifyConversationTool(tx, { ...call, status: 'completed' });
  await delay(10);
  assert.deepEqual(
    sent.map(({ event }) => [event.kind, event.id, event.status]),
    [
      ['tool', call.id, 'running'],
      ['tool', call.id, 'completed'],
    ],
  );
});

function replay(state, payloads) {
  for (const payload of payloads) {
    assert.ok(Buffer.byteLength(JSON.stringify(payload)) <= 7000, 'payload fits in one NOTIFY');
    assert.deepEqual(conversationNotificationSchema.parse(payload), payload);
    state = applyStreamText(state, textUpdate(payload));
  }
  return state;
}

test('a short reply is one full-text reset', () => {
  assert.deepEqual(streamTextPayloads(address, identity, 'Hel', 'Hello', 4), [
    { kind: 'text', ...address, ...identity, seq: 4, offset: 0, text: 'Hello', reset: true },
  ]);
  assert.deepEqual(streamTextPayloads(address, identity, 'Hello', 'Hello', 5), []);
});

test('long replies split into byte-bounded payloads that rebuild the exact text', () => {
  const cases = [
    { name: 'multi-byte prefix extension', published: 'é🌷漢'.repeat(900), next: 'é🌷漢'.repeat(2400) },
    { name: 'escape-heavy prefix extension', published: 'start', next: 'start' + '\u0001"\\\n\u001f'.repeat(2500) },
    { name: 'new identity', published: null, next: '🌷'.repeat(5000) + 'tail' },
    { name: 'rewritten text', published: 'x'.repeat(9000), next: 'y'.repeat(12000) },
  ];
  for (const { name, published, next } of cases) {
    const payloads = streamTextPayloads(address, identity, published, next, 7);
    assert.ok(payloads.length > 1, `${name} needs several payloads`);
    assert.deepEqual(
      payloads.map(payload => payload.seq),
      payloads.map((_, index) => 7 + index),
      `${name} sequence is consecutive`,
    );
    const before = published === null ? undefined : { identity, seq: 6, text: published, complete: true };
    assert.equal(
      payloads[0].reset,
      published === null || !next.startsWith(published),
      `${name} resets only when the text is not an extension`,
    );
    assert.deepEqual(
      replay(before, payloads),
      { identity, seq: 6 + payloads.length, text: next, complete: true },
      name,
    );
  }
});

const sleep = ms => delay(ms);
function recordingRuntime({ fail = () => false, hold = () => null } = {}) {
  const transactions = [];
  let open = 0,
    concurrent = 0,
    attempts = 0;
  return {
    transactions,
    concurrency: () => concurrent,
    async transaction(workspaceId, range, operation) {
      open++;
      concurrent = Math.max(concurrent, open);
      const attempt = attempts++;
      const startedAt = Date.now();
      try {
        await hold(attempt);
        await operation({
          commonVersion: commonCompatibility.maximum,
          schema: `"ws_${workspaceId}"`,
          client: {
            query: async () => ({ rows: [] }),
          },
        });
        if (fail(attempt)) throw new Error('database unavailable');
        transactions.push({ workspaceId, range, startedAt });
      } finally {
        open--;
      }
    },
  };
}

test('publisher coalesces bursts, throttles, records first-text timing once, updates live buffer, and flushes on close', async t => {
  const sent = await collectNotifications(t);
  const runtime = recordingRuntime();
  t.mock.timers.enable({ apis: ['setTimeout', 'Date'] });
  const advance = async ms => {
    t.mock.timers.tick(ms);
    for (let turn = 0; turn < 20; turn++) await new Promise(resolve => setImmediate(resolve));
  };
  const publisher = createReplyTextPublisher(runtime, fence, 100);
  publisher.update(0, 'H');
  publisher.update(0, 'He');
  await advance(0);
  assert.equal(sent.length, 1, 'first publication is immediate');
  publisher.update(0, 'Hel');
  publisher.update(0, 'Hello');
  await advance(99);
  assert.equal(sent.length, 1, 'second publication waits for the interval');
  await advance(1);
  assert.equal(sent.length, 2, 'second publication starts when the interval ends');
  publisher.update(1, 'Done');
  publisher.update(1, 'Done.');
  await publisher.close();
  publisher.update(1, 'ignored after close');
  await advance(150);
  assert.deepEqual(
    sent.map(({ event }) => {
      const { step, seq, text, reset } = textUpdate(event);
      return { step, seq, text, reset };
    }),
    [
      { step: 0, seq: 0, text: 'He', reset: true },
      { step: 0, seq: 1, text: 'Hello', reset: true },
      { step: 1, seq: 0, text: 'Done.', reset: true },
    ],
  );
  assert.equal(runtime.transactions.length, 1, 'Postgres is touched once for timing_first_text_at');
  assert.deepEqual(runtime.transactions[0].range, commonCompatibility);
  assert.equal(runtime.transactions[0].workspaceId, address.workspaceId);
  const buffered = JSON.parse(
    await getTurnStreamBuffer(
      turnStreamKey(address.workspaceId, address.conversationId, identity.turnId, identity.generation, identity.epoch),
    ),
  );
  assert.equal(buffered.text, 'Done.');
});

test('publisher keeps one transaction in flight', async t => {
  const sent = await collectNotifications(t);
  const runtime = recordingRuntime({ hold: () => sleep(60) });
  const publisher = createReplyTextPublisher(runtime, fence, 5);
  for (let index = 1; index <= 10; index++) {
    publisher.update(0, 'x'.repeat(index));
    await sleep(15);
  }
  await publisher.close();
  await sleep(10);
  assert.equal(runtime.concurrency(), 1);
  assert.equal(sent.at(-1).event.text, 'x'.repeat(10));
  assert.ok(sent.length < 10, 'updates during a publication coalesce');
});

test('publisher swallows first-text timing failures and continues streaming subsequent chunks', async t => {
  const sent = await collectNotifications(t);
  const runtime = recordingRuntime({ fail: attempt => attempt === 0 });
  const publisher = createReplyTextPublisher(runtime, fence, 10);
  publisher.update(0, 'first');
  await sleep(30);
  publisher.update(0, 'first second');
  await publisher.close();
  await sleep(10);
  assert.deepEqual(
    sent.map(({ event }) => {
      const { step, seq, text, reset } = textUpdate(event);
      return { step, seq, text, reset };
    }),
    [
      { step: 0, seq: 0, text: 'first', reset: true },
      { step: 0, seq: 1, text: 'first second', reset: true },
    ],
  );
});

test('progress publishes each round in order and stops after close without touching Postgres', async t => {
  const sent = await collectNotifications(t);
  const runtime = {
    async transaction() {
      assert.fail('progress should not open a Postgres transaction');
    },
  };
  const publisher = createReplyTextPublisher(runtime, fence, 10);
  publisher.progress({ step: 0, round: 1 });
  publisher.progress({ step: 1, round: 2, status: 'tool', tool: 'Knowledge', toolRounds: 0 });
  publisher.progress({ step: 1, round: 2, status: 'tool', tool: 'x'.repeat(80), toolRounds: 0 });
  publisher.progress({ step: 2, round: 3, status: 'done', tool: 'Knowledge', toolRounds: 1 });
  await publisher.close();
  publisher.progress({ step: 3, round: 4, status: 'thinking', toolRounds: 1 });
  await sleep(20);
  for (const { event } of sent) assert.match(event.streamId ?? '', /^\d+-\d+$/);
  assert.deepEqual(
    sent.map(({ event: { streamId: _streamId, ...event } }) => event),
    [
      { kind: 'progress', ...address, ...identity, step: 0, round: 1 },
      {
        kind: 'progress',
        ...address,
        ...identity,
        step: 1,
        round: 2,
        status: 'tool',
        toolRounds: 0,
        seq: 0,
        tool: 'Knowledge',
      },
      {
        kind: 'progress',
        ...address,
        ...identity,
        step: 1,
        round: 2,
        status: 'tool',
        toolRounds: 0,
        seq: 1,
        tool: 'x'.repeat(64),
      },
      { kind: 'progress', ...address, ...identity, step: 2, round: 3, status: 'done', toolRounds: 1, seq: 2 },
    ],
  );
});

test('close is bounded when the database hangs', async () => {
  const publisher = createReplyTextPublisher({ transaction: () => new Promise(() => {}) }, fence, 10, 50);
  publisher.update(0, 'stuck');
  const started = Date.now();
  await publisher.close();
  assert.ok(Date.now() - started < 500, 'close returns after its timeout');
});

test('change notifications carry a parseable changed payload', async t => {
  const sent = await collectNotifications(t);
  await notifyConversationChange(
    {
      client: {
        query: async () => {
          assert.fail('change notifications should not execute SQL');
        },
      },
    },
    { ...address, turnId: identity.turnId, settled: true },
  );
  await sleep(10);
  for (const { event } of sent) assert.match(event.streamId ?? '', /^\d+-\d+$/);
  assert.deepEqual(
    sent.map(({ event: { streamId: _streamId, ...event } }) => event),
    [{ kind: 'changed', ...address, turnId: identity.turnId, settled: true }],
  );
});

test('sub-agent cards coalesce per call, carry the reply fence, and flush on close', async t => {
  const sent = await collectNotifications(t);
  const runtime = {
    async transaction() {
      assert.fail('subagent cards should not open a Postgres transaction');
    },
  };
  const card = (status, step) => ({
    key: 'a0',
    kind: 'helper',
    name: 'Scout',
    role: 'Researcher',
    status,
    ...(step ? { step } : {}),
    credits: 0.5,
    elapsedMs: 10,
  });
  const callId = '00000000-0000-4000-8000-000000000009';
  const publisher = createReplyTextPublisher(runtime, fence, 20);
  publisher.subagents(callId, [card('queued')]);
  publisher.subagents(callId, [card('running', 'Searching the web')]);
  await delay(40);
  publisher.subagents(callId, [card('done')]);
  await publisher.close();
  publisher.subagents(callId, [card('failed')]);
  await delay(40);
  assert.deepEqual(
    sent.map(({ event: { kind, id, turnId, generation, epoch, seq, agents } }) => ({
      kind,
      id,
      turnId,
      generation,
      epoch,
      seq,
      states: agents.map(agent => [agent.status, agent.step]),
    })),
    [
      { kind: 'subagents', id: callId, ...fenceOf(), seq: 0, states: [['running', 'Searching the web']] },
      { kind: 'subagents', id: callId, ...fenceOf(), seq: 1, states: [['done', undefined]] },
    ],
  );
});

function fenceOf() {
  return { turnId: identity.turnId, generation: 2, epoch: 3 };
}
