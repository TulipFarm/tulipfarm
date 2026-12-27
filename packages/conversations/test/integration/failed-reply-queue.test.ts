import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { createConversationExecutor, type ConversationReply } from '../../src/runtime.ts';
import { conversationFixture } from '../fixture.ts';

type Fixture = Awaited<ReturnType<typeof conversationFixture>>;

const answer: ConversationReply = async () => ({ text: 'Answered.', sources: [] });
const broken: ConversationReply = async () => {
  throw new Error('model-configuration');
};

async function chat(f: Fixture) {
  const w = f.workspace,
    chatId = randomUUID();
  await f.store.create(w.id, w.userId, { chatId, commandId: randomUUID() });
  const message = (text: string) => ({
    commandId: randomUUID(),
    messageId: randomUUID(),
    parts: [{ kind: 'text', text }],
  });
  const submit = (command: ReturnType<typeof message>) => f.store.send(w.id, w.userId, chatId, command);
  const send = async (text: string) => (await submit(message(text))).turnId as string;
  const turns = async () =>
    (
      await f.db.platform.query(
        `SELECT id,status,error_code,generation FROM ${f.table('tf_conversation_turns')} WHERE conversation_id=$1 ORDER BY accepted_sequence`,
        [chatId],
      )
    ).rows as { id: string; status: string; error_code: string | null; generation: number }[];
  const statuses = async () => (await turns()).map(turn => turn.status);
  const due = () => createConversationExecutor(f.runtime, answer).due(w.id, chatId);
  const runNext = async (reply: ConversationReply) => {
    const [work] = await due();
    assert.ok(work, 'a reply is ready to run');
    return { turnId: work.turnId, outcome: await createConversationExecutor(f.runtime, reply).process(work) };
  };
  const control = async (operation: 'retry' | 'cancel', turnId: string) =>
    f.store[operation](w.id, w.userId, chatId, turnId, {
      commandId: randomUUID(),
      expectedGeneration: (await turns()).find(turn => turn.id === turnId)!.generation,
    });
  return { w, chatId, message, submit, send, turns, statuses, due, runNext, control };
}

test('a new message moves the chat past a failed reply and keeps why it failed', async () => {
  const f = await conversationFixture();
  try {
    const c = await chat(f);
    const first = await c.send('Set this up.');
    assert.deepEqual(await c.runNext(broken), { turnId: first, outcome: 'failed' });
    assert.deepEqual(await c.statuses(), ['failed'], 'without a newer message the reply can still be retried');

    const command = c.message('Try again please.');
    const next = (await c.submit(command)).turnId;
    assert.deepEqual(await c.statuses(), ['blocked', 'queued']);
    assert.equal((await c.turns())[0]!.error_code, 'model-configuration');
    await assert.rejects(c.control('retry', first), /turn-conflict/);

    let seen: string[] = [];
    const ran = await c.runNext(async input => {
      seen = input.messages.map(message => message.text);
      return { text: 'Answered.', sources: [] };
    });
    assert.deepEqual(ran, { turnId: next, outcome: 'completed' });
    assert.ok(seen.includes('Set this up.'), 'the unanswered request reaches the model without a stopped notice');

    const third = await c.send('And this?');
    await c.runNext(broken);
    assert.equal((await c.submit(command)).turnId, next);
    assert.deepEqual(await c.statuses(), ['blocked', 'completed', 'failed'], 'a replayed send changes nothing');
    await c.control('retry', third);
    assert.deepEqual(await c.runNext(answer), { turnId: third, outcome: 'completed' });
  } finally {
    await f.close();
  }
});

test('a reply that fails with follow-ups waiting lets them run in order', async () => {
  const f = await conversationFixture();
  try {
    const c = await chat(f);
    const first = await c.send('One');
    const waiting: string[] = [];
    const ran = await c.runNext(async () => {
      waiting.push(await c.send('Two'), await c.send('Three'));
      throw new Error('model-configuration');
    });
    assert.deepEqual(ran, { turnId: first, outcome: 'failed' });
    assert.deepEqual(await c.statuses(), ['blocked', 'queued', 'queued']);
    for (const turnId of waiting) assert.deepEqual(await c.runNext(answer), { turnId, outcome: 'completed' });
    assert.deepEqual(await c.due(), []);
  } finally {
    await f.close();
  }
});

test('a chat already stuck behind a failed reply stays idle until its next message, then answers in order', async () => {
  const f = await conversationFixture();
  try {
    const c = await chat(f);
    await c.send('Old');
    const waiting = [await c.send('One'), await c.send('Two')];
    await f.db.platform.query(
      `UPDATE ${f.table('tf_conversation_turns')} SET status='failed',error_code='model-configuration' WHERE conversation_id=$1 AND accepted_sequence=1`,
      [c.chatId],
    );
    await f.db.platform.query(
      `UPDATE ${f.table('tf_conversation_outbox')} SET next_attempt_at=clock_timestamp()+interval '1 day' WHERE conversation_id=$1`,
      [c.chatId],
    );
    assert.deepEqual(await c.due(), []);
    waiting.push(await c.send('Three'));
    for (const turnId of waiting) assert.deepEqual(await c.runNext(answer), { turnId, outcome: 'completed' });
    assert.deepEqual(await c.statuses(), ['blocked', 'completed', 'completed', 'completed']);
  } finally {
    await f.close();
  }
});

test('a new message does not pass a reply that waits for an answer or is still running', async () => {
  const f = await conversationFixture();
  try {
    const c = await chat(f);
    const first = await c.send('One');
    await c.runNext(async () => {
      await c.send('Two');
      assert.deepEqual(await c.statuses(), ['processing', 'queued']);
      return { text: 'Answered.', sources: [] };
    });
    await f.db.platform.query(
      `UPDATE ${f.table('tf_conversation_turns')} SET status='waiting',response_message_id=NULL WHERE id=$1`,
      [first],
    );
    await c.send('Three');
    assert.deepEqual(await c.statuses(), ['waiting', 'queued', 'queued']);
    assert.deepEqual(await c.due(), []);
  } finally {
    await f.close();
  }
});
