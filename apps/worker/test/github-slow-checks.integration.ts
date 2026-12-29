import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { lockAuthorization, remoteSourceCheckLimits } from '@tulipfarm/access';
import { commonCompatibility } from '@tulipfarm/workspace-storage/runtime';
import { savedTaskAgent } from '../../../packages/agents/test/task-fixture.ts';
import { conversationCompactor } from '../src/conversation-compactor.ts';
import { conversationModel } from '../src/conversation-model.ts';
import { githubChatFixture } from './github-read-fixture.ts';

const chatText = 'Confidential chat plan';
const repositoryOf = url => new URL(url).pathname.split('/').at(-1);
const read = repo => ({
  tool: 'github.personal.read',
  operation: { kind: 'repository.read', owner: 'private-org', repo },
});

async function fixture(t) {
  const f = await githubChatFixture();
  const reuse = remoteSourceCheckLimits.reuseMilliseconds;
  t.after(async () => {
    remoteSourceCheckLimits.reuseMilliseconds = reuse;
    await f.close();
  });
  const accountId = await f.connect();
  const select = async () => {
    const chatId = await f.chat();
    await f.reads.select(f.one.id, f.member.userId, chatId, { accountId, expectedVersion: 0 });
    return chatId;
  };
  f.setProvider(async url => Response.json({ id: 1, name: repositoryOf(url) }));
  const actor = { kind: 'human', ...f.member };
  const origin = await select();
  const { turnId } = await f.store.send(f.one.id, actor.userId, origin, {
    commandId: randomUUID(),
    messageId: randomUUID(),
    model: 'claude-sonnet',
    parts: [{ kind: 'text', text: 'Read the repository.' }],
  });
  await f.db.platform.query(
    `UPDATE ${f.table('tf_conversation_turns')} SET status='processing',lease_until=clock_timestamp()+interval '5 minutes' WHERE id=$1`,
    [turnId],
  );
  const { sources } = await f.reads.read(
    f.one.id,
    actor,
    { conversationId: origin, turnId },
    read('agent-repo').operation,
  );
  const agent = await savedTaskAgent(f.db, f.one, f.runtime, actor.userId, actor.membershipId, [], []);
  const draftId = randomUUID();
  await f.db.platform.query(
    `WITH call AS (INSERT INTO ${f.table('tf_conversation_tool_calls')} (id,conversation_id,turn_id,sequence,tool,status) VALUES ($1,$2,$3,2,'agents.draft','completed') RETURNING id)
     INSERT INTO ${f.table('tf_chat_authoring_drafts')} (id,conversation_id,turn_id,membership_id,user_id,proposal,digest,sources) SELECT id,$2,$3,$4,$5,$6,$7,$8 FROM call`,
    [
      draftId,
      origin,
      turnId,
      actor.membershipId,
      actor.userId,
      JSON.stringify({ kind: 'agent', targetId: agent.agentId, input: {} }),
      'a'.repeat(64),
      JSON.stringify(sources),
    ],
  );
  await f.db.platform.query(
    `INSERT INTO ${f.table('tf_chat_authoring_decisions')} (draft_id,membership_id,command_id,input,outcome) VALUES ($1,$2,$3,'{}',$4)`,
    [draftId, actor.membershipId, randomUUID(), JSON.stringify({ kind: 'agent' })],
  );
  const chatId = await select();
  f.decide([read('chat-repo')], chatText);
  assert.equal((await f.send(chatId)).status, 'completed');
  remoteSourceCheckLimits.reuseMilliseconds = 0;
  f.modelRequests.length = 0;
  const change = () =>
    f.runtime.transaction(f.one.id, commonCompatibility, transaction => lockAuthorization(transaction, 'write'));
  const free = () =>
    Promise.race([change().then(() => true), new Promise(resolve => setTimeout(resolve, 1500, false))]);
  const seen = () => JSON.stringify(f.modelRequests);
  return { ...f, accountId, agentId: agent.agentId, chatId, change, free, seen };
}

test('no reply step holds the workspace lock during a GitHub check', { timeout: 60000 }, async t => {
  const f = await fixture(t);
  const checks = [];
  f.setProvider(async url => {
    checks.push({ repository: repositoryOf(url), step: f.modelRequests.length, free: await f.free() });
    return Response.json({ id: 1, name: repositoryOf(url) });
  });
  f.decide([read('chat-repo'), { tool: 'tables.list' }], 'Done');
  assert.equal((await f.send(f.chatId, 'Read it again.')).status, 'completed');
  assert.deepEqual(
    checks.filter(check => !check.free),
    [],
  );
  for (const step of [0, 1, 2])
    assert.ok(
      checks.some(check => check.step === step),
      `step ${step} checks GitHub`,
    );
  assert.ok(checks.some(check => check.repository === 'agent-repo'));
  assert.ok(f.seen().includes(chatText));
});

test('others keep working while GitHub takes 8 seconds to answer', { timeout: 90000 }, async t => {
  const f = await fixture(t);
  const other = f.one.userId;
  const colleagueChat = randomUUID();
  await f.store.create(f.one.id, other, { chatId: colleagueChat, commandId: randomUUID() });
  let asked = () => {};
  const waiting = new Promise<void>(resolve => (asked = resolve));
  let slow = true;
  f.setProvider(async url => {
    if (slow && repositoryOf(url) === 'agent-repo') {
      slow = false;
      asked();
      await new Promise(resolve => setTimeout(resolve, 8000));
    }
    return Response.json({ id: 1, name: repositoryOf(url) });
  });
  f.decide([], 'Done');
  let answered = false;
  const slowReply = f.send(f.chatId, 'Summarize.').finally(() => (answered = true));
  await waiting;
  const started = performance.now();
  const changed = f.change();
  await new Promise(resolve => setTimeout(resolve, 100));
  await f.store.read(f.one.id, other, colleagueChat);
  const page = performance.now() - started;
  await changed;
  const { turnId } = await f.store.send(f.one.id, other, colleagueChat, {
    commandId: randomUUID(),
    messageId: randomUUID(),
    model: 'claude-sonnet',
    parts: [{ kind: 'text', text: 'Hello.' }],
  });
  const colleague = await f.process(colleagueChat, turnId);
  const reply = performance.now() - started;
  const stillWaiting = !answered;
  assert.equal((await slowReply).status, 'completed');
  assert.equal(colleague, 'completed');
  assert.ok(page < 1500, `the chat page took ${Math.round(page)}ms`);
  assert.ok(reply < 6000 && stillWaiting, `the other reply took ${Math.round(reply)}ms`);
  t.diagnostic(`page ${Math.round(page)}ms, other reply ${Math.round(reply)}ms`);
});

test('an account disconnected during the first check keeps its content from the model', { timeout: 60000 }, async t => {
  const f = await fixture(t);
  let disconnected;
  f.setProvider(async url => {
    disconnected ??= f.service.disconnect(f.one.id, f.member.userId, f.accountId);
    await disconnected;
    return Response.json({ id: 1, name: repositoryOf(url) });
  });
  f.decide([], 'Done');
  await f.send(f.chatId, 'Summarize.');
  assert.ok(disconnected);
  assert.ok(!f.seen().includes(chatText));
});

test('an account disconnected during a checkpoint check stops the next model call', { timeout: 60000 }, async t => {
  const f = await fixture(t);
  let disconnected;
  f.setProvider(async url => {
    if (f.modelRequests.length === 1) {
      disconnected ??= f.service.disconnect(f.one.id, f.member.userId, f.accountId);
      await disconnected;
    }
    return Response.json({ id: 1, name: repositoryOf(url) });
  });
  f.decide([{ tool: 'tables.list' }], 'Done');
  const { status } = await f.send(f.chatId, 'Search.');
  assert.ok(disconnected);
  assert.equal(f.modelRequests.filter(request => JSON.stringify(request).includes(chatText)).length, 1);
  assert.notEqual(status, 'completed');
});

const answering = (repository, answer) => async (url, init) =>
  repositoryOf(url) === repository ? answer(init) : Response.json({ id: 1, name: repositoryOf(url) });
const saysUnchecked = f => f.seen().includes('Access to some agents could not be checked');

test('one unreachable repository leaves its agent out and every other chat answers', { timeout: 90000 }, async t => {
  const f = await fixture(t);
  const ask = async chatId => {
    f.modelRequests.length = 0;
    f.decide([], 'Hello');
    return (await f.send(chatId, 'What does Private assistant do?')).status;
  };
  assert.equal(await ask(await f.chat()), 'completed');
  assert.ok(f.seen().includes(f.agentId));
  assert.ok(!saysUnchecked(f));

  f.setProvider(answering('agent-repo', () => new Response('{}', { status: 503 })));
  assert.equal(await ask(await f.chat()), 'completed');
  assert.ok(!f.seen().includes(f.agentId));
  assert.ok(saysUnchecked(f));
  assert.equal(await ask(f.chatId), 'completed');
  assert.ok(f.seen().includes(chatText));
  assert.ok(!f.seen().includes(f.agentId));

  f.setProvider(answering('agent-repo', () => new Response('{}', { status: 404 })));
  assert.equal(await ask(await f.chat()), 'completed');
  assert.ok(!f.seen().includes(f.agentId));
  assert.ok(!saysUnchecked(f), 'lost access is not reported as unchecked');

  f.setProvider(answering('agent-repo', () => Response.json({ id: 1, name: 'agent-repo' })));
  assert.equal(await ask(await f.chat()), 'completed');
  assert.ok(f.seen().includes(f.agentId));
});

test('a reply that reads the workspace itself checks its own sources first', { timeout: 60000 }, async t => {
  const f = await fixture(t);
  f.setCompactor(conversationCompactor(f.runtime, family => conversationModel(family)));
  f.setProvider(answering('agent-repo', () => new Response('{}', { status: 503 })));
  f.decide([], 'Hello');
  assert.equal((await f.send(f.chatId, 'What does Private assistant do?')).status, 'completed');
  assert.ok(f.seen().includes(chatText));
  assert.ok(saysUnchecked(f));
  assert.ok(!f.seen().includes(f.agentId));
});

test('listing tables mid-reply keeps the content the chat already uses', { timeout: 60000 }, async t => {
  const f = await fixture(t);
  f.setProvider(answering('agent-repo', () => new Response('{}', { status: 503 })));
  f.decide([{ tool: 'tables.list' }], 'Done');
  assert.equal((await f.send(f.chatId, 'What does Private assistant do?')).status, 'completed');
  assert.ok(f.seen().includes(chatText));
  assert.ok(!f.seen().includes(f.agentId));
});

test('content from an unreachable repository still never reaches the model', { timeout: 60000 }, async t => {
  const f = await fixture(t);
  f.setProvider(answering('chat-repo', () => new Response('{}', { status: 503 })));
  f.decide([], 'Done');
  await f.send(f.chatId, 'Summarize.');
  assert.ok(!f.seen().includes(chatText));
});

test('a repository that never answers does not stop a chat', { timeout: 120000 }, async t => {
  const f = await fixture(t);
  f.setProvider(
    answering(
      'agent-repo',
      ({ signal }) => new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason))),
    ),
  );
  f.decide([], 'Hello');
  const started = Date.now();
  assert.equal((await f.send(await f.chat(), 'What does Private assistant do?')).status, 'completed');
  t.diagnostic(`answered in ${Date.now() - started} ms`);
  assert.ok(saysUnchecked(f));
  assert.ok(!f.seen().includes(f.agentId));
});
