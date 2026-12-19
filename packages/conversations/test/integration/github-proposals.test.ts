import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { flushDeferredRemoteSourceChecks, isRemoteSourceCheckRemembered, remoteSourceCheck } from '@tulipfarm/access';
import { trace } from '@tulipfarm/observability';
import { commonCompatibility } from '@tulipfarm/workspace-storage/runtime';
import { createConversations } from '../../src/index.ts';
import { createConversationExecutor } from '../../src/runtime.ts';
import { conversationFixture } from '../fixture.ts';

test('sampled history separates query, processing and source checks across retries', async t => {
  const f = await conversationFixture();
  t.after(() => f.close());
  const { id, userId } = f.workspace;
  const chatId = randomUUID();
  await f.store.create(id, userId, { chatId, commandId: randomUUID() });
  await f.store.send(id, userId, chatId, {
    commandId: randomUUID(),
    messageId: randomUUID(),
    parts: [{ kind: 'text', text: 'Private timing fixture' }],
  });
  let sampled = false;
  const spans = [];
  t.mock.method(trace, 'getSpan', () => ({
    spanContext: () => ({ traceId: '1'.repeat(32), spanId: '2'.repeat(16), traceFlags: Number(sampled) }),
  }));
  t.mock.method(trace, 'getTracer', () => ({
    startSpan(name, options) {
      const attributes = { ...options?.attributes };
      const record = { name, attributes, started: performance.now(), ended: null };
      if (name.startsWith('conversation.history.')) spans.push(record);
      return {
        setAttribute(key, value) {
          attributes[key] = value;
        },
        setStatus() {},
        end() {
          record.ended = performance.now();
        },
      };
    },
  }));
  const expected = await f.store.history(id, userId, chatId);
  assert.equal(spans.length, 0);
  sampled = true;
  let checkedAt = 0;
  const store = createConversations({
    transaction: (workspace, range, action) =>
      f.runtime.transaction(workspace, range, async tx => {
        const result = await action(tx);
        remoteSourceCheck(chatId, async () => {
          checkedAt = performance.now();
          assert.equal(isRemoteSourceCheckRemembered(userId), false);
          assert.equal(isRemoteSourceCheckRemembered(userId), false);
        });
        flushDeferredRemoteSourceChecks();
        return result;
      }),
  });
  assert.deepEqual(await store.history(id, userId, chatId), expected);
  const deferred = spans.find(span => span.name === 'conversation.history.deferred_sources');
  assert.ok(deferred && deferred.started <= checkedAt && checkedAt <= deferred.ended);
  assert.equal(deferred.attributes['targets.checked'], 2);
  assert.equal(deferred.attributes['targets.distinct'], 1);
  assert.equal(deferred.attributes['targets.reused'], 0);
  for (const phase of ['messages_query', 'messages_process', 'details_query', 'sources']) {
    const attempts = spans.filter(span => span.name === `conversation.history.${phase}`);
    assert.equal(attempts.length, 2);
    assert.ok(attempts[0].ended <= deferred.started && attempts[1].started >= deferred.ended);
  }
  t.diagnostic(spans.map(span => `${span.name}: ${(span.ended - span.started).toFixed(2)}ms`).join(', '));
  const failure = Object.assign(new Error(chatId), { name: 'AbortError', code: userId });
  const cancelled = createConversations({
    transaction: (workspace, range, action) =>
      f.runtime.transaction(workspace, range, async tx => {
        const query = tx.client.query.bind(tx.client);
        const mock = t.mock.method(tx.client, 'query', (...args) => {
          if (spans.at(-1)?.name === 'conversation.history.messages_query') return Promise.reject(failure);
          return query(...args);
        });
        try {
          return await action(tx);
        } finally {
          mock.mock.restore();
        }
      }),
  });
  await assert.rejects(cancelled.history(id, userId, chatId), error => error === failure);
  assert.ok(spans.every(span => span.ended !== null));
  for (const value of [id, userId, chatId, 'Private timing fixture']) assert.ok(!JSON.stringify(spans).includes(value));
});

test('history reports GitHub proposals across pages and only for the owned chat', async () => {
  const f = await conversationFixture();
  try {
    const w = f.workspace;
    const chatId = randomUUID(),
      otherChatId = randomUUID();
    for (const id of [chatId, otherChatId])
      await f.store.create(w.id, w.userId, { chatId: id, commandId: randomUUID() });
    assert.equal((await f.store.history(w.id, w.userId, chatId)).hasGitHubProposals, false);
    const first = await f.store.send(w.id, w.userId, chatId, {
      commandId: randomUUID(),
      messageId: randomUUID(),
      parts: [{ kind: 'text', text: 'Prepare a GitHub issue.' }],
    });
    const executor = createConversationExecutor(f.runtime, async ({ executeTool }) => {
      await executeTool('github.personal.propose', false, async () => ({ id: randomUUID() }));
      return 'Review the proposed issue.';
    });
    assert.equal(
      await executor.process({ workspaceId: w.id, conversationId: chatId, turnId: first.turnId, generation: 0 }),
      'completed',
    );
    assert.equal((await f.store.history(w.id, w.userId, chatId)).hasGitHubProposals, true);
    for (let index = 0; index < 51; index++)
      await f.store.send(w.id, w.userId, chatId, {
        commandId: randomUUID(),
        messageId: randomUUID(),
        parts: [{ kind: 'text', text: `Later message ${index}` }],
      });
    const latest = await f.store.history(w.id, w.userId, chatId);
    assert.equal(latest.hasGitHubProposals, true);
    assert.equal(latest.messages.length, 50);
    assert.equal(
      latest.messages.some(message => message.tools.some(tool => tool.tool === 'github.personal.propose')),
      false,
    );
    assert.equal(latest.nextBefore, 4);
    const older = await f.store.history(w.id, w.userId, chatId, { before: latest.nextBefore });
    assert.equal(older.hasGitHubProposals, true);
    assert.equal(older.messages[0].tools[0].tool, 'github.personal.propose');
    assert.equal((await f.store.history(w.id, w.userId, otherChatId)).hasGitHubProposals, false);
    await assert.rejects(f.store.history(w.id, randomUUID(), chatId));
  } finally {
    await f.close();
  }
});

test('external chat tool transactions defer remote source checks outside Postgres and run actions once', async () => {
  const f = await conversationFixture();
  try {
    const w = f.workspace;
    const chatId = randomUUID();
    await f.store.create(w.id, w.userId, { chatId, commandId: randomUUID() });
    const first = await f.store.send(w.id, w.userId, chatId, {
      commandId: randomUUID(),
      messageId: randomUUID(),
      parts: [{ kind: 'text', text: 'Check GitHub PR.' }],
    });
    let openTransactions = 0;
    const trackedRuntime = {
      transaction: async (workspaceId, range, action) => {
        openTransactions++;
        try {
          return await f.runtime.transaction(workspaceId, range, action);
        } finally {
          openTransactions--;
        }
      },
    };
    const checkStates: number[] = [];
    let actionRuns = 0;
    const executor = createConversationExecutor(trackedRuntime, async ({ executeTool }) => {
      const value = await executeTool('github.personal.read', true, async ({ runtime }) =>
        runtime.transaction(w.id, { minimum: 1, maximum: commonCompatibility.maximum }, async () => {
          const mode = remoteSourceCheck('github-proof-test', async () => {
            checkStates.push(openTransactions);
          });
          if (mode === 'inline') checkStates.push(openTransactions);
          flushDeferredRemoteSourceChecks();
          actionRuns++;
          return { ok: true };
        }),
      );
      assert.deepEqual(value, { ok: true });
      return 'Done.';
    });
    assert.equal(
      await executor.process({ workspaceId: w.id, conversationId: chatId, turnId: first.turnId, generation: 0 }),
      'completed',
    );
    assert.deepEqual(checkStates, [0]);
    assert.equal(actionRuns, 1);
  } finally {
    await f.close();
  }
});
