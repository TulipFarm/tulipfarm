import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { NativeConnection, Worker } from '@temporalio/worker';
import { conversationFixture } from '../../../packages/conversations/test/fixture.ts';
import { createConversationActivities } from '../dist/conversation-activities.js';
import { createReplyDispatcher } from '../dist/reply-dispatch.js';
import {
  anthropicChat,
  anthropicText,
  completionReply,
  isCompletionRequest,
  isTitleRequest,
} from './native-chat-fixture.ts';
import { useModelCatalog } from './model-catalog-fixture.ts';

const run = { tool: 'execution.run', language: 'python', code: 'print(1)' };
const latch = () => Promise.withResolvers<void>();

async function harness(
  t,
  options: { execute?: (signal?: AbortSignal) => Promise<unknown>; model: (request) => unknown },
) {
  const address = process.env.TASK_TEST_TEMPORAL_ADDRESS;
  assert.ok(address, 'Owned Temporal is required');
  const taskQueue = `reply-handover-${randomUUID()}`;
  const saved = { ...process.env };
  Object.assign(process.env, {
    ANTHROPIC_API_KEY: 'synthetic',
    TEMPORAL_ADDRESS: address,
    TEMPORAL_TASK_QUEUE: taskQueue,
    TULIPFARM_EXECUTION_BACKEND: 'local',
  });
  const restore = useModelCatalog();
  const f = await conversationFixture();
  const connection = await NativeConnection.connect({ address });
  const dispatcher = createReplyDispatcher(f.runtime);
  t.after(async () => {
    await dispatcher.close();
    await connection.close();
    await f.close();
    restore();
    for (const key of ['ANTHROPIC_API_KEY', 'TEMPORAL_ADDRESS', 'TEMPORAL_TASK_QUEUE', 'TULIPFARM_EXECUTION_BACKEND'])
      if (saved[key] === undefined) delete process.env[key];
      else process.env[key] = saved[key];
  });
  const seen: string[] = [];
  const network = globalThis.fetch;
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    if (!String(url).includes('anthropic')) return network(url, init);
    const body = JSON.parse(init.body);
    if (isTitleRequest(body)) return Response.json(anthropicText('Hello'));
    if (isCompletionRequest(body)) return Response.json(completionReply('anthropic', 'completed'));
    seen.push(JSON.stringify(body.messages));
    return options.model({ body, signal: init.signal, attempt: seen.length });
  });
  const start = async (grace = '100ms') => {
    const activities = createConversationActivities(
      f.runtime,
      undefined,
      undefined,
      null,
      ...Array.from({ length: 7 }, () => undefined),
      options.execute && ((_input, signal) => options.execute(signal)),
      ...Array.from({ length: 6 }, () => undefined),
      dispatcher.next,
    );
    const worker = await Worker.create({
      connection,
      taskQueue,
      workflowsPath: fileURLToPath(new URL('../dist/workflows.js', import.meta.url)),
      activities,
      shutdownGraceTime: grace,
    });
    const ended = worker.run();
    return {
      async stop() {
        const at = Date.now();
        worker.shutdown();
        await ended;
        return Date.now() - at;
      },
    };
  };
  const { id, userId } = f.workspace;
  const chatId = randomUUID();
  await f.store.create(id, userId, { chatId, commandId: randomUUID() });
  const { turnId } = await f.store.send(id, userId, chatId, {
    messageId: randomUUID(),
    commandId: randomUUID(),
    model: 'claude-sonnet',
    parts: [{ kind: 'text', text: 'Run this code and tell me the result.' }],
  });
  await dispatcher.next(id, chatId);
  const turn = async () =>
    (
      await f.db.platform.query(
        `SELECT status,error_code,attempts,generation,lease_until FROM ${f.table('tf_conversation_turns')} WHERE id=$1`,
        [turnId],
      )
    ).rows[0];
  return {
    f,
    chatId,
    turnId,
    seen,
    start,
    turn,
    async until(status: string) {
      for (let tries = 0; tries < 200; tries++) {
        if ((await turn()).status === status) return;
        await sleep(50);
      }
      assert.fail(`turn stayed ${JSON.stringify(await turn())}`);
    },
    answers: async () =>
      (await f.store.history(id, userId, chatId)).messages
        .filter(message => message.author === 'assistant')
        .map(message => message.parts.map(part => part.text).join('')),
  };
}

const silent = signal =>
  new Promise((_, reject) => signal.addEventListener('abort', () => reject(signal.reason), { once: true }));

test(
  'restarts during a model call hand the reply over at once and never use up its attempts',
  { timeout: 120_000 },
  async t => {
    const restarts = 6;
    let asked = latch();
    const h = await harness(t, {
      model: ({ signal, attempt }) => {
        asked.resolve();
        return attempt <= restarts ? silent(signal) : Response.json(anthropicText('The result is 1.'));
      },
    });
    for (let restart = 1; restart <= restarts; restart++) {
      const worker = await h.start();
      await asked.promise;
      asked = latch();
      const stopped = await worker.stop();
      t.diagnostic(`restart ${restart}: worker stopped in ${stopped} ms`);
      assert.ok(stopped < 5_000);
      const { lease_until, ...turn } = await h.turn();
      assert.deepEqual(turn, { status: 'queued', error_code: 'worker-restart', attempts: 0, generation: restart });
      assert.equal(lease_until, null);
    }
    const at = Date.now();
    const worker = await h.start();
    await h.until('completed');
    t.diagnostic(`new worker finished the reply in ${Date.now() - at} ms`);
    await worker.stop();
    assert.deepEqual(await h.answers(), ['The result is 1.']);
  },
);

test('a tool that finishes while the worker stops keeps its result and runs once', { timeout: 60_000 }, async t => {
  const started = latch();
  const release = latch();
  let runs = 0;
  const h = await harness(t, {
    execute: async () => {
      runs++;
      started.resolve();
      await release.promise;
      return { state: 'succeeded', stdout: 'tool-result-4711', stderr: '', exitCode: 0, truncated: false };
    },
    model: ({ attempt }) =>
      Response.json(
        attempt === 1
          ? anthropicChat({ kind: 'tool', text: 'Running your code', call: run })
          : anthropicText('The result is 4711.'),
      ),
  });
  const first = await h.start();
  await started.promise;
  const stopping = first.stop();
  await sleep(1_500);
  assert.equal((await h.turn()).status, 'processing');
  assert.equal(h.seen.length, 1);
  release.resolve();
  await stopping;
  assert.equal((await h.turn()).error_code, 'worker-restart');
  assert.equal(h.seen.length, 1);
  const second = await h.start();
  await h.until('completed');
  await second.stop();
  assert.equal(runs, 1);
  assert.match(h.seen[1], /tool-result-4711/);
  assert.deepEqual(await h.answers(), ['The result is 4711.']);
});

test('a tool that outlasts the stop limit is not repeated', { timeout: 90_000 }, async t => {
  const started = latch();
  let runs = 0;
  const h = await harness(t, {
    execute: () => {
      runs++;
      started.resolve();
      return new Promise(() => undefined);
    },
    model: ({ attempt }) =>
      Response.json(
        attempt === 1
          ? anthropicChat({ kind: 'tool', text: 'Running your code', call: run })
          : anthropicText('The code did not finish.'),
      ),
  });
  const first = await h.start();
  await started.promise;
  const stopped = await first.stop();
  t.diagnostic(`worker stopped in ${stopped} ms`);
  assert.ok(stopped > 29_000 && stopped < 40_000);
  const second = await h.start();
  await h.until('completed');
  await second.stop();
  assert.equal(runs, 1);
  assert.match(h.seen[1], /Do not repeat this call/);
});

test('a reply stopped by the person stays stopped when the worker stops too', { timeout: 60_000 }, async t => {
  const asked = latch();
  const h = await harness(t, {
    model: ({ signal }) => {
      asked.resolve();
      return silent(signal);
    },
  });
  const worker = await h.start();
  await asked.promise;
  const { id, userId } = h.f.workspace;
  await h.f.store.cancel(id, userId, h.chatId, h.turnId, { commandId: randomUUID(), expectedGeneration: 0 });
  await worker.stop();
  assert.equal((await h.turn()).status, 'cancelled');
  assert.deepEqual(await h.answers(), []);
});
