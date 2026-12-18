import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import {
  closeRealtimePublisher,
  createRealtimeSubscriber,
  publishRealtimeEvent,
} from '@tulipfarm/workspace-storage/realtime';
import { createConversationEventHub } from '../src/conversation-events.ts';

async function until(check, message) {
  for (let attempt = 0; attempt < 400; attempt++) {
    if (await check()) return;
    await delay(25);
  }
  assert.fail(message);
}

test('a hub receives notifications published over realtime transport and recovers from a dropped subscriber', async t => {
  let currentSubscriber = null;
  const hub = createConversationEventHub({
    connect: async () => {
      const sub = await createRealtimeSubscriber();
      currentSubscriber = sub;
      return sub;
    },
    backoffMs: { initial: 50, maximum: 200 },
  });
  t.after(async () => {
    hub.close();
    await closeRealtimePublisher();
  });
  await until(() => hub.healthy(), 'hub passes its probe');

  const workspaceId = randomUUID();
  const conversationId = randomUUID();
  const turnId = randomUUID();
  const received = [];
  hub.subscribe(workspaceId, conversationId, event => received.push(event));
  const notify = payload => publishRealtimeEvent('tf_conversation_events', JSON.stringify(payload));
  await notify({
    kind: 'text',
    workspaceId,
    conversationId,
    turnId,
    generation: 1,
    epoch: 0,
    step: 0,
    seq: 0,
    offset: 0,
    text: 'Hello',
    reset: true,
  });
  await notify({ kind: 'changed', workspaceId: randomUUID(), conversationId, turnId });
  await notify({ kind: 'changed', workspaceId, conversationId, turnId, settled: true });
  await until(() => received.length === 2, 'notifications arrive');
  assert.deepEqual(received, [
    {
      event: 'text',
      data: { turnId, generation: 1, epoch: 0, step: 0, seq: 0, offset: 0, text: 'Hello', reset: true },
    },
    { event: 'changed', data: { turnId, settled: true } },
  ]);

  received.length = 0;
  await currentSubscriber.close();
  await until(() => received.length === 2 && hub.healthy(), 'hub resyncs and reconnects');
  assert.deepEqual(
    received.map(event => event.event),
    ['resync', 'resync'],
  );
  await notify({
    kind: 'text',
    workspaceId,
    conversationId,
    turnId,
    generation: 2,
    epoch: 0,
    step: 0,
    seq: 0,
    offset: 0,
    text: 'Again',
    reset: true,
  });
  await until(() => received.length === 3, 'notifications arrive after reconnecting');
  assert.deepEqual(
    hub.snapshot(workspaceId, conversationId).map(update => update.data.text),
    ['Again'],
  );
});
