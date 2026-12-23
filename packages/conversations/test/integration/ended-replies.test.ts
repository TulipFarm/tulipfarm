import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { test, type TestContext } from 'node:test';
import { TurnSuperseded } from '@tulipfarm/access';
import { observeTool } from '@tulipfarm/observability';
import { chatSkills } from '../../../agents/src/chat-skills.ts';
import { coordinatorReplyBudget } from '../../../agents/src/plan-runtime.ts';
import { createAgentPlans } from '../../../agents/src/plans.ts';
import { conversationPlanning, createChatTools, frameworkCallSchema } from '../../../agents/src/tools.ts';
import { createConversations } from '../../src/index.ts';
import { createConversationExecutor, type ConversationReply } from '../../src/runtime.ts';
import { conversationFixture } from '../fixture.ts';

const plan = {
  title: 'Check table inventory',
  planning: {
    requirements: [{ key: 'inventory', description: 'Tables checked', tasks: ['inspect'] }],
    prerequisites: [],
    verificationTask: 'verify',
  },
  tasks: [
    { key: 'inspect', title: 'Inspect tables', criteria: ['Inventory checked'], assignee: { kind: 'coordinator' } },
    {
      key: 'verify',
      title: 'Verify result',
      criteria: ['Request met'],
      dependsOn: ['inspect'],
      assignee: { kind: 'coordinator' },
    },
  ],
};

type Fixture = Awaited<ReturnType<typeof conversationFixture>>;

function captureLogs(t: TestContext) {
  const lines: Record<string, unknown>[] = [];
  const write = process.stdout.write.bind(process.stdout);
  t.mock.method(process.stdout, 'write', (chunk: string | Uint8Array) => {
    try {
      lines.push(JSON.parse(String(chunk)));
      return true;
    } catch {
      return write(chunk);
    }
  });
  return (operation: string) =>
    lines.filter(line => line.operation === operation).map(line => [line.level, line.outcome, line['error.code']]);
}

async function chat(f: Fixture) {
  const w = f.workspace;
  const store = createConversations(f.runtime, chatSkills);
  const chatId = randomUUID();
  await store.create(w.id, w.userId, { chatId, commandId: randomUUID() });
  const send = (text: string) =>
    store.send(w.id, w.userId, chatId, {
      commandId: randomUUID(),
      messageId: randomUUID(),
      parts: [{ kind: 'text', text }],
    });
  const sent = await send('Check the tables.');
  const executor = (reply: ConversationReply) =>
    createConversationExecutor(
      f.runtime,
      reply,
      undefined,
      undefined,
      undefined,
      undefined,
      undefined,
      chatSkills,
      undefined,
      conversationPlanning,
    );
  const work = { workspaceId: w.id, conversationId: chatId, turnId: sent.turnId, generation: 0 };
  const turn = async (id = sent.turnId) =>
    (
      await f.db.platform.query(
        `SELECT t.status,t.error_code,p.text FROM ${f.table('tf_conversation_turns')} t
         LEFT JOIN ${f.table('tf_conversation_parts')} p ON p.message_id=t.response_message_id AND p.kind='text' WHERE t.id=$1`,
        [id],
      )
    ).rows[0];
  return { w, store, chatId, send, sent, executor, work, turn };
}

test('a plan reply overtaken by a newer message ends cleanly and lets the newer message run', async t => {
  const f = await conversationFixture();
  try {
    const c = await chat(f);
    const plans = createAgentPlans(f.runtime);
    const logged = captureLogs(t);
    let planId = '';
    let next = '';
    const overtaken = c.executor(async input => {
      planId = (await plans.create(c.w.id, c.w.userId, c.chatId, randomUUID(), plan, c.sent.turnId)).id;
      next = (await c.send('Answer this instead.')).turnId;
      await f.runtime.transaction(c.w.id, { minimum: 1, maximum: Number.MAX_SAFE_INTEGER }, tx =>
        coordinatorReplyBudget(tx, input.fence),
      );
      return { text: 'Not reached.', sources: [] };
    });
    assert.equal(await overtaken.process(c.work), 'completed');
    const ended = await c.turn();
    assert.equal(ended.status, 'completed');
    assert.equal(ended.error_code, null);
    assert.match(ended.text, /paused for your newer message/);
    assert.equal((await plans.read(c.w.id, c.w.userId, planId)).lifecycle, 'paused');
    assert.deepEqual(logged('conversation.reply'), [['info', 'stopped', 'turn-superseded']]);

    const answering = c.executor(async () => ({ text: 'Here is the answer.', sources: [] }));
    assert.equal(await answering.process({ ...c.work, turnId: next }), 'completed');
    assert.equal((await c.turn(next)).text, 'Here is the answer.');
    const history = await c.store.history(c.w.id, c.w.userId, c.chatId);
    assert.equal(new Set(history.messages.map(message => message.sequence)).size, 4);
  } finally {
    await f.close();
  }
});

test('a plan reply out of working time pauses the plan and lets the next message run', async t => {
  const f = await conversationFixture();
  try {
    const c = await chat(f);
    const plans = createAgentPlans(f.runtime);
    const logged = captureLogs(t);
    let planId = '';
    const exhausted = c.executor(async input => {
      const invoke = async (call: { tool: string } & Record<string, unknown>) =>
        (
          await input.executeTool(
            call.tool,
            false,
            context => createChatTools(context.runtime).invokeWithSources(context, frameworkCallSchema.parse(call)),
            [],
            call,
          )
        ).result as { planId: string; version: number };
      const created = await invoke({ tool: 'plans.create', ...plan });
      planId = created.planId;
      await invoke({ tool: 'plans.claim', planId, task: 'inspect', expectedVersion: created.version });
      await f.db.platform.query(
        `UPDATE ${f.table('tf_agent_plan_attempts')} SET active_milliseconds=(allowance->>'activeMilliseconds')::bigint WHERE plan_id=$1`,
        [planId],
      );
      await f.runtime.transaction(c.w.id, { minimum: 1, maximum: Number.MAX_SAFE_INTEGER }, tx =>
        coordinatorReplyBudget(tx, input.fence),
      );
      return { text: 'Not reached.', sources: [] };
    });
    assert.equal(await exhausted.process(c.work), 'completed');
    const ended = await c.turn();
    assert.equal(ended.status, 'completed');
    assert.equal(ended.error_code, null);
    assert.match(ended.text, /reached its budget/);
    const paused = await plans.read(c.w.id, c.w.userId, planId);
    assert.equal(paused.lifecycle, 'paused');
    assert.equal(paused.pause, 'budget');
    assert.deepEqual(logged('conversation.reply'), [['info', 'stopped', 'plan-budget']]);

    const next = (await c.send('What did you find?')).turnId;
    const answering = c.executor(async () => ({ text: 'Here is what I found.', sources: [] }));
    assert.equal(await answering.process({ ...c.work, turnId: next }), 'completed');
    assert.equal((await c.turn(next)).text, 'Here is what I found.');
    assert.equal((await plans.read(c.w.id, c.w.userId, planId)).pause, 'budget');

    const budget = { ...paused.budget, activeMilliseconds: paused.budget.activeMilliseconds * 2 };
    await plans.control(c.w.id, c.w.userId, planId, {
      requestId: randomUUID(),
      action: 'resume',
      expectedVersion: paused.version,
      budget,
    });
    assert.equal((await plans.read(c.w.id, c.w.userId, planId)).lifecycle, 'active');
  } finally {
    await f.close();
  }
});

test('an overtaken reply without an open plan still says why it ended', async () => {
  const f = await conversationFixture();
  try {
    const c = await chat(f);
    const overtaken = c.executor(async () => {
      await c.send('Answer this instead.');
      throw new TurnSuperseded();
    });
    assert.equal(await overtaken.process(c.work), 'completed');
    assert.match((await c.turn()).text, /you sent a newer message/);
  } finally {
    await f.close();
  }
});

test('stopping a reply during a tool call is not logged as a failure', async t => {
  const f = await conversationFixture();
  try {
    const c = await chat(f);
    const logged = captureLogs(t);
    const stopped = c.executor(async input => {
      await input.executeTool(
        'web.fetch',
        true,
        context =>
          observeTool('web.fetch', 'chat', async () => {
            await c.store.cancel(c.w.id, c.w.userId, c.chatId, c.sent.turnId, {
              commandId: randomUUID(),
              expectedGeneration: 0,
            });
            await once(context.signal!, 'abort');
            throw new DOMException('This operation was aborted', { name: 'AbortError', cause: context.signal!.reason });
          }),
        [],
        { tool: 'web.fetch' },
      );
      return { text: 'Not reached.', sources: [] };
    });
    assert.equal(await stopped.process(c.work), 'stale');
    assert.equal((await c.turn()).status, 'cancelled');
    assert.deepEqual(logged('web.fetch'), [['info', 'stopped', 'reply-stopped']]);
    assert.deepEqual(logged('conversation.reply'), [['info', 'stopped', 'reply-stopped']]);
  } finally {
    await f.close();
  }
});

test('a reply that lost its lease warns, and a real failure is still an error', async t => {
  const f = await conversationFixture();
  try {
    const logged = captureLogs(t);
    const lost = await chat(f);
    const expired = lost.executor(async input => {
      await f.db.platform.query(
        `UPDATE ${f.table('tf_conversation_turns')} SET lease_until=clock_timestamp()-interval '1 second' WHERE id=$1`,
        [lost.sent.turnId],
      );
      await input.executeTool('tables.list', false, async () => ({ result: {}, sources: [] }), [], {
        tool: 'tables.list',
      });
      return { text: 'Not reached.', sources: [] };
    });
    assert.equal(await expired.process(lost.work), 'stale');
    assert.deepEqual(
      logged('conversation.reply').map(([level]) => level),
      ['warn'],
    );

    const broken = await chat(f);
    const failing = broken.executor(async () => {
      throw new Error('broken');
    });
    assert.equal(await failing.process(broken.work), 'retry');
    assert.deepEqual(
      logged('conversation.reply').map(([level]) => level),
      ['warn', 'error'],
    );
  } finally {
    await f.close();
  }
});
