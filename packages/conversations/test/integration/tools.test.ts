import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { lockAndResolveHuman, lockAuthorization } from '@tulipfarm/access';
import { commonCompatibility } from '@tulipfarm/workspace-storage/runtime';
import { createConversationExecutor } from '../../src/runtime.ts';
import { createChatTools } from '../../../agents/src/tools.ts';
import { conversationFixture } from '../fixture.ts';

test('continuing a reply carries review identities instead of frozen summaries', async () => {
  const f = await conversationFixture();
  try {
    const w = f.workspace;
    const chatId = randomUUID();
    await f.store.create(w.id, w.userId, { chatId, commandId: randomUUID() });
    const sent = await f.store.send(w.id, w.userId, chatId, {
      commandId: randomUUID(),
      messageId: randomUUID(),
      parts: [{ kind: 'text', text: 'Prepare Contacts for review.' }],
    });
    const team = (await f.db.platform.query(`SELECT id FROM ${f.table('tf_teams')} WHERE name='_admin'`)).rows[0].id;
    const tableId = randomUUID();
    const call = {
      tool: 'tables.propose',
      input: JSON.stringify({
        plans: [
          {
            kind: 'schema',
            tableId,
            expectedRevision: null,
            dependsOn: [],
            target: {
              formatVersion: 2,
              id: tableId,
              owningTeamId: team,
              label: 'Contacts',
              uniqueKeys: [],
              fields: [
                {
                  id: randomUUID(),
                  label: 'Name',
                  kind: 'text',
                  required: false,
                  maxLength: 10000,
                },
              ],
            },
            transforms: { outputs: [] },
          },
        ],
      }),
    };
    const work = { workspaceId: w.id, conversationId: chatId, turnId: sent.turnId, generation: 0 };
    let receipt;
    const interrupted = createConversationExecutor(f.runtime, async ({ executeTool }) => {
      receipt = (
        await executeTool(
          call.tool,
          false,
          context => createChatTools(context.runtime).invokeWithSources(context, call),
          [],
          call,
        )
      ).result;
      assert.equal(receipt.status, 'pending');
      throw new Error('lost final response');
    });
    assert.equal(await interrupted.process(work), 'retry');
    await f.db.platform.query(
      `UPDATE ${f.table('tf_conversation_turns')} SET retry_at=clock_timestamp()-interval '1 second' WHERE id=$1`,
      [sent.turnId],
    );
    assert.equal(await interrupted.process({ ...work, generation: 1 }), 'stale');
    const history = await f.store.history(w.id, w.userId, chatId);
    const retried = await f.store.retry(w.id, w.userId, chatId, sent.turnId, {
      commandId: randomUUID(),
      expectedGeneration: history.messages[0].turn.generation,
    });
    const resume = createConversationExecutor(f.runtime, async input => {
      assert.deepEqual(input.priorReviewCards, [{ kind: 'table', id: receipt.id }]);
      assert.equal('priorReviewSummaries' in input, false);
      return { text: 'Read the current review state before summarizing it.', sources: [] };
    });
    assert.equal(await resume.process({ ...work, generation: retried.generation }), 'completed');
  } finally {
    await f.close();
  }
});

for (const interruption of ['cancel', 'reclaim', 'membership'])
  test(`external receipts terminalize on ${interruption} and stale completion cannot overwrite them`, async t => {
    const f = await conversationFixture();
    let release;
    const gate = new Promise(resolve => {
      release = resolve;
    });
    let entered;
    const started = new Promise(resolve => {
      entered = resolve;
    });
    let work;
    try {
      const w = f.workspace,
        chatId = randomUUID();
      await f.store.create(w.id, w.userId, { chatId, commandId: randomUUID() });
      const sent = await f.store.send(w.id, w.userId, chatId, {
        commandId: randomUUID(),
        messageId: randomUUID(),
        parts: [{ kind: 'text', text: 'Read public text' }],
      });
      const ids = { workspaceId: w.id, conversationId: chatId, turnId: sent.turnId, generation: 0 };
      const executor = createConversationExecutor(f.runtime, async ({ executeTool }) => {
        await executeTool('skills.list', false, async () => ({ skills: [] }));
        await executeTool('web.fetch', true, async () => {
          entered();
          await gate;
          return { text: 'Late result' };
        });
        return 'Late answer';
      });
      work = executor.process(ids);
      await started;
      const statuses = async () =>
        (
          await f.db.platform.query(
            `SELECT tool, status FROM ${f.table('tf_conversation_tool_calls')} WHERE turn_id = $1 ORDER BY sequence`,
            [sent.turnId],
          )
        ).rows;
      assert.deepEqual(await statuses(), [
        { tool: 'skills.list', status: 'completed' },
        { tool: 'web.fetch', status: 'running' },
      ]);
      if (interruption === 'cancel')
        await f.store.cancel(w.id, w.userId, chatId, sent.turnId, { commandId: randomUUID(), expectedGeneration: 0 });
      if (interruption === 'reclaim') {
        await f.db.platform.query(
          `UPDATE ${f.table('tf_conversation_turns')} SET lease_until = clock_timestamp() - interval '1 second' WHERE id = $1`,
          [sent.turnId],
        );
        const lines = [];
        const write = process.stdout.write.bind(process.stdout);
        t.mock.method(process.stdout, 'write', (line, ...rest) => {
          if (String(line).includes('"conversation.reply"')) lines.push(JSON.parse(line));
          return write(line, ...rest);
        });
        const reclaimed = await executor.claim(ids);
        assert.equal(reclaimed.epoch, 2);
        assert.deepEqual(await statuses(), [
          { tool: 'skills.list', status: 'completed' },
          { tool: 'web.fetch', status: 'failed' },
        ]);
        assert.equal(await executor.complete(reclaimed), 'stale');
        assert.equal(
          (
            await f.db.platform.query(`SELECT error_code FROM ${f.table('tf_conversation_turns')} WHERE id=$1`, [
              sent.turnId,
            ])
          ).rows[0].error_code,
          'reply-interrupted',
        );
        assert.deepEqual(
          lines.map(line => [line['error.type'], line['error.code'], line['error.stage']]),
          [['ReplyStopped', 'reply-interrupted', 'context']],
        );
        t.mock.restoreAll();
      }
      if (interruption === 'membership') {
        await f.db.platform.query(`UPDATE ${f.table('tf_memberships')} SET removed_at = now() WHERE id = $1`, [
          w.membershipId,
        ]);
        assert.equal(await executor.claim(ids), null);
      }
      const expected = [
        { tool: 'skills.list', status: 'completed' },
        { tool: 'web.fetch', status: interruption === 'membership' ? 'blocked' : 'failed' },
      ];
      assert.deepEqual(await statuses(), expected);
      release();
      assert.equal(await work, 'stale');
      assert.deepEqual(await statuses(), expected);
    } finally {
      release();
      await work;
      await f.close();
    }
  });

test('chat executes authorized tools, persists safe receipts, and never replays after a lost answer', async () => {
  const f = await conversationFixture();
  try {
    const w = f.workspace;
    const chatId = randomUUID();
    await f.store.create(w.id, w.userId, { chatId, commandId: randomUUID() });
    const sent = await f.store.send(w.id, w.userId, chatId, {
      commandId: randomUUID(),
      messageId: randomUUID(),
      parts: [{ kind: 'text', text: 'List my resources' }],
    });
    const work = { workspaceId: w.id, conversationId: chatId, turnId: sent.turnId, generation: 0 };
    let calls = 0;
    const executor = createConversationExecutor(f.runtime, async ({ executeTool }) => {
      calls++;
      const result = await executeTool(
        'tables.definitions',
        false,
        context => createChatTools(context.runtime).invoke(context, { tool: 'tables.definitions', limit: 25 }),
        [],
        { tool: 'tables.definitions', limit: 25 },
        '  Listing your\n business records  ',
      );
      assert.ok(Array.isArray(result.tables));
      const skill = await executeTool(
        'skills.read',
        false,
        context =>
          createChatTools(context.runtime).invoke(context, { tool: 'skills.read', skillId: 'table-authoring' }),
        [],
        { tool: 'skills.read', skillId: 'table-authoring' },
      );
      assert.equal(skill.name, 'Create and update business tables');
      throw new Error('lost model answer');
    });
    assert.equal(await executor.process(work), 'retry');
    await f.db.platform.query(
      `UPDATE ${f.table('tf_conversation_turns')} SET retry_at = clock_timestamp() - interval '1 second' WHERE id = $1`,
      [sent.turnId],
    );
    assert.equal(await executor.process({ ...work, generation: 1 }), 'stale');
    assert.equal(calls, 1);
    const history = await f.store.history(w.id, w.userId, chatId);
    assert.deepEqual(
      history.messages[0].tools.map(({ tool, status }) => ({ tool, status })),
      [
        { tool: 'tables.definitions', status: 'completed' },
        { tool: 'skills.read', status: 'completed' },
      ],
    );
    assert.deepEqual(
      history.messages[0].tools.map(({ activity }) => activity),
      ['Listing business tables', 'Reading a procedure'],
    );
    assert.equal(history.messages.length, 1);
    assert.equal(history.messages[0].turn.status, 'failed');
    assert.equal(history.messages[0].turn.errorCode, 'transient-failure');
    assert.equal(JSON.stringify(history).includes('did not repeat'), false);
    assert.equal(JSON.stringify(history).includes('Discover resources first'), false);
    const retried = await f.store.retry(w.id, w.userId, chatId, sent.turnId, {
      commandId: randomUUID(),
      expectedGeneration: history.messages[0].turn.generation,
    });
    let resumed;
    const resume = createConversationExecutor(f.runtime, async input => {
      resumed = input;
      return 'Continued from the completed tools.';
    });
    assert.equal(await resume.process({ ...work, generation: retried.generation }), 'completed');
    assert.equal(calls, 1);
    assert.equal(resumed.priorCalls, 2);
    assert.equal(
      resumed.messages.filter(message =>
        /^Previously recorded tool receipt \S+ \(completed\)\. Do not repeat this call\./.test(message.text),
      ).length,
      2,
    );
    const continued = await f.store.history(w.id, w.userId, chatId);
    assert.equal(continued.messages[0].turn.status, 'completed');
    assert.equal(continued.messages[0].tools.length, 2);
    assert.equal(continued.messages[1].parts[0].text, 'Continued from the completed tools.');
  } finally {
    await f.close();
  }
});

test('cancellation fences a subsequent tool and hides raw failures from history', async () => {
  const f = await conversationFixture();
  try {
    const w = f.workspace;
    const chatId = randomUUID();
    await f.store.create(w.id, w.userId, { chatId, commandId: randomUUID() });
    const sent = await f.store.send(w.id, w.userId, chatId, {
      commandId: randomUUID(),
      messageId: randomUUID(),
      parts: [{ kind: 'text', text: 'Inspect a resource' }],
    });
    const executor = createConversationExecutor(f.runtime, async ({ executeTool }) => {
      await f.store.cancel(w.id, w.userId, chatId, sent.turnId, { commandId: randomUUID(), expectedGeneration: 0 });
      await executeTool('schema.inspect', false, async () => {
        throw new Error('operation must not execute');
      });
      return 'not published';
    });
    assert.equal(
      await executor.process({ workspaceId: w.id, conversationId: chatId, turnId: sent.turnId, generation: 0 }),
      'stale',
    );
    const history = await f.store.history(w.id, w.userId, chatId);
    assert.deepEqual(
      history.messages.map(message => [message.turn.status, message.tools]),
      [['cancelled', []]],
    );
  } finally {
    await f.close();
  }
});

test('competing deliveries of one reply execute its tool once', async () => {
  const f = await conversationFixture();
  try {
    const w = f.workspace,
      chatId = randomUUID();
    await f.store.create(w.id, w.userId, { chatId, commandId: randomUUID() });
    const sent = await f.store.send(w.id, w.userId, chatId, {
      commandId: randomUUID(),
      messageId: randomUUID(),
      parts: [{ kind: 'text', text: 'Run once' }],
    });
    let operations = 0;
    const executor = createConversationExecutor(f.runtime, async ({ executeTool }) => {
      await executeTool('skills.list', false, async () => {
        operations++;
        return { skills: [] };
      });
      return 'Done';
    });
    const work = { workspaceId: w.id, conversationId: chatId, turnId: sent.turnId, generation: 0 };
    const results = await Promise.all([executor.process(work), executor.process(work)]);
    assert.equal(operations, 1);
    assert.deepEqual(results.toSorted(), ['completed', 'idle']);
    assert.equal((await f.store.history(w.id, w.userId, chatId)).messages[0].tools.length, 1);
  } finally {
    await f.close();
  }
});

test('a reply stopped after tools keeps the failed attempt cause instead of a tool dump', async () => {
  const f = await conversationFixture();
  try {
    const w = f.workspace;
    const chatId = randomUUID();
    await f.store.create(w.id, w.userId, { chatId, commandId: randomUUID() });
    const sent = await f.store.send(w.id, w.userId, chatId, {
      commandId: randomUUID(),
      messageId: randomUUID(),
      parts: [{ kind: 'text', text: 'Read the procedure' }],
    });
    const work = { workspaceId: w.id, conversationId: chatId, turnId: sent.turnId, generation: 0 };
    const executor = createConversationExecutor(f.runtime, async ({ executeTool }) => {
      await executeTool('skills.read', false, context =>
        createChatTools(context.runtime).invoke(context, { tool: 'skills.read', skillId: 'table-authoring' }),
      );
      throw Object.assign(new Error('deadlock detected'), { code: '40P01' });
    });
    assert.equal(await executor.process(work), 'retry');
    assert.equal(
      (
        await f.db.platform.query(`SELECT error_code FROM ${f.table('tf_conversation_turns')} WHERE id=$1`, [
          sent.turnId,
        ])
      ).rows[0].error_code,
      'database-conflict',
    );
    await f.db.platform.query(
      `UPDATE ${f.table('tf_conversation_turns')} SET retry_at=clock_timestamp()-interval '1 second' WHERE id=$1`,
      [sent.turnId],
    );
    assert.equal(await executor.process({ ...work, generation: 1 }), 'stale');
    const history = await f.store.history(w.id, w.userId, chatId);
    assert.equal(history.messages.length, 1);
    assert.equal(history.messages[0].turn.status, 'failed');
    assert.equal(history.messages[0].turn.errorCode, 'database-conflict');
    assert.deepEqual(
      history.messages[0].tools.map(({ tool, status }) => [tool, status]),
      [['skills.read', 'completed']],
    );
    assert.equal(JSON.stringify(history).includes('interrupted'), false);
  } finally {
    await f.close();
  }
});

test('parallel chat tools that require write authorization locks complete without deadlocking', async () => {
  const f = await conversationFixture();
  try {
    const w = f.workspace;
    const chatId = randomUUID();
    await f.store.create(w.id, w.userId, { chatId, commandId: randomUUID() });
    const sent = await f.store.send(w.id, w.userId, chatId, {
      commandId: randomUUID(),
      messageId: randomUUID(),
      parts: [{ kind: 'text', text: 'Run parallel read and write tools' }],
    });
    const work = { workspaceId: w.id, conversationId: chatId, turnId: sent.turnId, generation: 0 };
    let conflictInjected = false;
    const executor = createConversationExecutor(f.runtime, async ({ executeTool }) => {
      const results = await Promise.all([
        executeTool('workflows.run', false, async context => {
          return context.runtime.transaction(w.id, commonCompatibility, async tx => {
            await lockAndResolveHuman(tx, w.userId, 'write');
            if (!conflictInjected) {
              conflictInjected = true;
              throw Object.assign(new Error('deadlock detected'), { code: '40P01' });
            }
            return { result: { slot: 1 }, sources: [] };
          });
        }),
        executeTool('workflows.run', false, async context => {
          return context.runtime.transaction(w.id, commonCompatibility, async tx => {
            await lockAuthorization(tx, 'write');
            return { result: { slot: 2 }, sources: [] };
          });
        }),
        executeTool('workflows.run', false, async context => {
          return context.runtime.transaction(w.id, commonCompatibility, async tx => {
            await lockAndResolveHuman(tx, w.userId, 'read');
            return { result: { slot: 3 }, sources: [] };
          });
        }),
        executeTool('files.create', true, async context => {
          return context.runtime.transaction(w.id, commonCompatibility, async tx => {
            await lockAuthorization(tx, 'write');
            return { result: { slot: 4 }, sources: [] };
          });
        }),
        executeTool('files.create', true, async context => {
          return context.runtime.transaction(w.id, commonCompatibility, async tx => {
            await lockAuthorization(tx, 'write');
            return { result: { slot: 5 }, sources: [] };
          });
        }),
      ]);
      assert.equal(results.length, 5);
      return { text: 'All parallel tools finished.', sources: [] };
    });
    assert.equal(await executor.process(work), 'completed');
    assert.equal(conflictInjected, true);
    const history = await f.store.history(w.id, w.userId, chatId);
    assert.equal(history.messages[0].turn.status, 'completed');
    assert.equal(history.messages[0].tools.length, 5);
    assert.ok(history.messages[0].tools.every(tool => tool.status === 'completed'));
  } finally {
    await f.close();
  }
});
