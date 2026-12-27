import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { createProjects } from '../../src/projects.ts';
import { createConversations } from '../../src/index.ts';
import { createConversationExecutor } from '../../src/runtime.ts';
import { conversationFixture } from '../fixture.ts';

async function setup(t) {
  const f = await conversationFixture();
  t.after(() => f.close());
  const { workspace: w, store } = f;
  const people = Array.from({ length: 2 }, () => ({ id: randomUUID(), user: randomUUID() }));
  for (const person of people)
    await f.db.platform.query(`INSERT INTO ${f.table('tf_memberships')} (id,user_id,role) VALUES ($1,$2,'member')`, [
      person.id,
      person.user,
    ]);
  const [colleague, outsider] = people;
  const projectId = randomUUID();
  const projects = createProjects(f.runtime);
  await projects.create(w.id, w.userId, { id: projectId, name: 'Shared work' });
  await projects.member(w.id, w.userId, projectId, { membershipId: colleague.id, role: 'member', removed: false });
  const answered = async (project = null) => {
    const chatId = randomUUID();
    await store.create(w.id, w.userId, {
      chatId,
      commandId: randomUUID(),
      ...(project ? { projectId: project } : {}),
    });
    const question = randomUUID();
    const sent = await store.send(w.id, w.userId, chatId, {
      commandId: randomUUID(),
      messageId: question,
      parts: [{ kind: 'text', text: 'Hello' }],
    });
    await createConversationExecutor(f.runtime, async () => ({ text: 'Hi.', sources: [] })).process({
      workspaceId: w.id,
      conversationId: chatId,
      turnId: sent.turnId,
      generation: 0,
    });
    const reply = (await store.history(w.id, w.userId, chatId)).messages.find(
      ({ author }) => author === 'assistant',
    ).id;
    return { chatId, question, reply };
  };
  return { ...f, colleague, outsider, projectId, answered };
}

test('each member keeps one rating per reply, and can change or remove it', { timeout: 60000 }, async t => {
  const { workspace: w, store, table, db, colleague, outsider, projectId, answered } = await setup(t);
  const { chatId, question, reply } = await answered(projectId);
  const elsewhere = await answered();
  const ratings = async user => (await store.ratings(w.id, user, chatId)).ratings;

  assert.deepEqual(await ratings(w.userId), []);
  await store.rate(w.id, w.userId, chatId, reply, { rating: 'up' });
  await store.rate(w.id, colleague.user, chatId, reply, { rating: 'down' });
  assert.deepEqual(await ratings(w.userId), [{ messageId: reply, rating: 'up', lesson: null }]);
  assert.deepEqual(await ratings(colleague.user), [{ messageId: reply, rating: 'down', lesson: null }]);

  await Promise.all(
    Array.from({ length: 6 }, (_, index) =>
      store.rate(w.id, w.userId, chatId, reply, { rating: index % 2 ? 'up' : 'down' }),
    ),
  );
  assert.equal((await ratings(w.userId)).length, 1);
  await store.rate(w.id, w.userId, chatId, reply, { rating: null });
  await store.rate(w.id, w.userId, chatId, reply, { rating: null });
  assert.deepEqual(await ratings(w.userId), []);
  assert.deepEqual(await ratings(colleague.user), [{ messageId: reply, rating: 'down', lesson: null }]);

  await assert.rejects(store.ratings(w.id, outsider.user, chatId), /Resource not found/);
  for (const [user, message] of [
    [outsider.user, reply],
    [w.userId, question],
    [w.userId, elsewhere.reply],
    [w.userId, randomUUID()],
  ])
    await assert.rejects(store.rate(w.id, user, chatId, message, { rating: 'up' }), /Resource not found/);
  await assert.rejects(store.rate(w.id, w.userId, chatId, reply, { rating: 'maybe' }));

  await db.platform.query(`UPDATE ${table('tf_conversations')} SET erased_at=clock_timestamp() WHERE id=$1`, [chatId]);
  assert.equal((await db.platform.query(`SELECT 1 FROM ${table('tf_conversation_ratings')}`)).rowCount, 0);
});

test('a workspace without the ratings migration shows none and refuses to save one', { timeout: 60000 }, async t => {
  const { workspace: w, runtime, answered } = await setup(t);
  const { chatId, reply } = await answered();
  const older = new Proxy(runtime, {
    get: (target, key) =>
      key === 'transaction'
        ? (id, compatibility, operation, ...rest) =>
            target.transaction(
              id,
              compatibility,
              tx => operation(new Proxy(tx, { get: (t, k) => (k === 'commonVersion' ? 197 : Reflect.get(t, k)) })),
              ...rest,
            )
        : Reflect.get(target, key),
  });
  const store = createConversations(older);
  assert.deepEqual(await store.ratings(w.id, w.userId, chatId), { ratings: [] });
  await assert.rejects(store.rate(w.id, w.userId, chatId, reply, { rating: 'up' }), {
    name: 'StorageUnavailableError',
  });
});
