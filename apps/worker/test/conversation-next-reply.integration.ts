import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { NativeConnection, Worker } from '@temporalio/worker';
import { conversationFixture, reverseReply } from '../../../packages/conversations/test/fixture.ts';
import { createConversationActivities } from '../src/conversation-activities.ts';
import { createReplyDispatcher } from '../src/reply-dispatch.ts';

process.env.ANTHROPIC_API_KEY ??= 'synthetic-test-key';

const activitiesWith = (runtime, reply, startNext) =>
  createConversationActivities(runtime, reply, ...Array.from({ length: 15 }, () => undefined), undefined, startNext);

async function queue(f, texts) {
  const id = randomUUID();
  await f.store.create(f.workspace.id, f.workspace.userId, { chatId: id, commandId: randomUUID() });
  for (const text of texts)
    await f.store.send(f.workspace.id, f.workspace.userId, id, {
      commandId: randomUUID(),
      messageId: randomUUID(),
      parts: [{ kind: 'text', text }],
    });
  return id;
}

const turns = async (f, id) =>
  (
    await f.db.platform.query(
      `SELECT id,status,generation FROM ${f.table('tf_conversation_turns')} WHERE conversation_id=$1 ORDER BY accepted_sequence`,
      [id],
    )
  ).rows;

test('queued replies start as soon as the one before them ends, without the sweep', { timeout: 60000 }, async () => {
  const f = await conversationFixture();
  const taskQueue = `next-reply-${randomUUID()}`;
  const previousQueue = process.env.TEMPORAL_TASK_QUEUE;
  process.env.TEMPORAL_TASK_QUEUE = taskQueue;
  const connection = await NativeConnection.connect({ address: '127.0.0.1:7233' });
  const replies = createReplyDispatcher(f.runtime);
  const worker = await Worker.create({
    connection,
    taskQueue,
    workflowsPath: fileURLToPath(new URL('../dist/workflows.js', import.meta.url)),
    activities: {
      ...activitiesWith(f.runtime, reverseReply, replies.next),
      generateConversationTitle: async () => 'skipped',
    },
  });
  const running = worker.run();
  try {
    const id = await queue(f, ['first', 'second', 'third']);
    const untouched = await queue(f, ['elsewhere']);
    await replies.next(f.workspace.id, id);
    const deadline = Date.now() + 15000;
    while (Date.now() < deadline && (await turns(f, id)).some(turn => turn.status !== 'completed')) await delay(100);
    assert.deepEqual(
      (await turns(f, id)).map(turn => turn.status),
      ['completed', 'completed', 'completed'],
    );
    assert.equal((await turns(f, untouched))[0].status, 'queued');
  } finally {
    worker.shutdown();
    await running;
    await replies.close();
    await connection.close();
    if (previousQueue === undefined) delete process.env.TEMPORAL_TASK_QUEUE;
    else process.env.TEMPORAL_TASK_QUEUE = previousQueue;
    await f.close();
  }
});

test('a reply still counts when starting the next one fails, and a repeated delivery starts nothing', async () => {
  const f = await conversationFixture();
  try {
    const id = await queue(f, ['first', 'second']);
    const [first] = await turns(f, id);
    const work = { workspaceId: f.workspace.id, conversationId: id, turnId: first.id, generation: first.generation };
    const started = [];
    const activities = activitiesWith(f.runtime, reverseReply, async (...args) => {
      started.push(args);
      throw new Error('temporal-unavailable');
    });
    assert.equal((await activities.deliverConversationReply(work)).outcome, 'completed');
    assert.equal((await activities.deliverConversationReply(work)).outcome, 'idle');
    assert.deepEqual(started, [[f.workspace.id, id]]);
    assert.deepEqual(
      (await turns(f, id)).map(turn => turn.status),
      ['completed', 'queued'],
    );
  } finally {
    await f.close();
  }
});
