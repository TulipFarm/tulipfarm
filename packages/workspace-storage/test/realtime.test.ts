import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import {
  conversationStreamKey,
  createRealtimeSubscriber,
  deleteTurnStreamBuffer,
  getTurnStreamBuffer,
  publishRealtimeEvent,
  readConversationStreamAfter,
  resetInMemoryRealtimeForTests,
  setTurnStreamBuffer,
  turnStreamKey,
} from '../src/realtime.ts';

test('realtime pub/sub delivers events to subscribers and isolates channels', async t => {
  resetInMemoryRealtimeForTests();
  const received: Array<[string, string]> = [];
  const sub = await createRealtimeSubscriber();
  t.after(async () => {
    await sub.close();
  });
  sub.on('message', (channel, payload) => {
    received.push([channel, payload]);
  });
  await sub.subscribe(['ch_a']);
  await publishRealtimeEvent('ch_a', '{"ok":1}');
  await publishRealtimeEvent('ch_b', '{"ok":2}');
  await delay(10);
  assert.deepEqual(received, [['ch_a', '{"ok":1}']]);
});

test('turn stream buffers store, read, and delete ephemeral state', async () => {
  resetInMemoryRealtimeForTests();
  const key = turnStreamKey('ws1', 'conv1', 'turn1', 1, 1);
  assert.equal(await getTurnStreamBuffer(key), null);
  await setTurnStreamBuffer(key, '{"text":"hello"}', 60);
  assert.equal(await getTurnStreamBuffer(key), '{"text":"hello"}');
  await deleteTurnStreamBuffer(key);
  assert.equal(await getTurnStreamBuffer(key), null);
});

test('createRealtimeSubscriber rejects cleanly on connection failure without unhandled error events', async () => {
  await assert.rejects(() => createRealtimeSubscriber({ url: 'redis://127.0.0.1:1' }));
});

test('conversation streams append bounded entries and replay entries after a cursor', async () => {
  resetInMemoryRealtimeForTests();
  const key = conversationStreamKey('ws1', 'conv1');
  await publishRealtimeEvent('ch_s', '{"seq":1}', { streamKey: key, streamMaxLen: 2, streamTtlSeconds: 60 });
  await publishRealtimeEvent('ch_s', '{"seq":2}', { streamKey: key, streamMaxLen: 2, streamTtlSeconds: 60 });
  await publishRealtimeEvent('ch_s', '{"seq":3}', { streamKey: key, streamMaxLen: 2, streamTtlSeconds: 60 });
  const all = await readConversationStreamAfter(key, '0-0');
  assert.ok(all);
  assert.deepEqual(
    all.map(entry => entry.payload),
    ['{"seq":2}', '{"seq":3}'],
  );
  const afterSecond = await readConversationStreamAfter(key, all[0].id);
  assert.ok(afterSecond);
  assert.deepEqual(
    afterSecond.map(entry => entry.payload),
    ['{"seq":3}'],
  );
});
