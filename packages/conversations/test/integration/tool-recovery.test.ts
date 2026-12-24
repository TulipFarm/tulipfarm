import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { commonCompatibility } from '@tulipfarm/workspace-storage/runtime';
import { createChatTools } from '../../../agents/src/tools.ts';
import { createTableWithRows, tableDefinition, textValues } from '../../../tables/test/fixture.ts';
import { createConversationRequests } from '../../src/requests.ts';
import { createConversationExecutor } from '../../src/runtime.ts';
import { conversationFixture } from '../fixture.ts';

async function send(f, text, conversationId = randomUUID()) {
  const { id: workspaceId, userId } = f.workspace;
  await f.store.create(workspaceId, userId, { chatId: conversationId, commandId: randomUUID() });
  const { turnId } = await f.store.send(workspaceId, userId, conversationId, {
    messageId: randomUUID(),
    commandId: randomUUID(),
    parts: [{ kind: 'text', text }],
  });
  return { workspaceId, conversationId, turnId, generation: 0 };
}

const invoke = (
  input,
  call,
  operation = context => createChatTools(context.runtime).invokeWithSources(context, call),
) => input.executeTool(call.tool, false, operation, [], call);

async function contacts(f) {
  const { id: owningTeamId } = (await f.db.platform.query(`SELECT id FROM ${f.table('tf_teams')} WHERE name='_admin'`))
    .rows[0];
  return createTableWithRows({ ...f, definition: tableDefinition({ owningTeamId, label: 'Contacts' }) });
}

test('missing schema runs once per turn, with healthy history and authorized discovery of a corrected ID', async t => {
  const f = await conversationFixture();
  t.after(() => f.close());
  const table = await contacts(f);
  const missing = { tool: 'schema.inspect', tableId: randomUUID() };
  const work = await send(f, 'Inspect Contacts.');
  const results = [];
  const executor = createConversationExecutor(f.runtime, async input => {
    results.push(...(await Promise.all(Array.from({ length: 5 }, () => invoke(input, missing)))));
    results.push(await invoke(input, { tool: 'tables.definitions', limit: 25 }));
    results.push(await invoke(input, { ...missing, tableId: table.tableId }));
    return 'Checked visible tables.';
  });
  assert.equal(await executor.process(work), 'completed');
  assert.equal(results[0].result.error, 'table-not-found');
  assert.ok(results.slice(1, 5).every(output => output.result.executed === false && !output.sources.length));
  assert.ok(results[5].result.tables.some(item => item.id === table.tableId));
  assert.equal(results[6].result.appliedRevision, table.revision);
  const history = await f.store.history(work.workspaceId, f.workspace.userId, work.conversationId);
  assert.deepEqual(
    history.messages[0].tools.map(row => row.tool),
    ['schema.inspect', 'tables.definitions', 'schema.inspect'],
  );
  assert.equal(history.messages[0].tools[0].activityStatus, 'completed');
  const next = await f.store.send(work.workspaceId, f.workspace.userId, work.conversationId, {
    messageId: randomUUID(),
    commandId: randomUUID(),
    parts: [{ kind: 'text', text: 'Check again.' }],
  });
  assert.equal(await executor.process({ ...work, turnId: next.turnId }), 'completed');
  assert.equal(results[7].result.error, 'table-not-found');
});

test('stale row revision permits one refresh and a corrected write', async t => {
  const f = await conversationFixture();
  t.after(() => f.close());
  const table = await contacts(f);
  const write = {
    tool: 'rows.create',
    tableId: table.tableId,
    expectedAppliedRevision: 'b'.repeat(40),
    values: textValues(table.definition.fields[0], 'Ada'),
  };
  const inspect = { tool: 'schema.inspect', tableId: table.tableId };
  const outputs = [];
  const executor = createConversationExecutor(f.runtime, async input => {
    for (const call of [write, write, inspect, inspect, { ...write, expectedAppliedRevision: table.revision }])
      outputs.push((await invoke(input, call)).result);
    return 'Checked Contacts.';
  });
  assert.equal(await executor.process(await send(f, 'Add Ada to Contacts.')), 'completed');
  assert.equal(outputs[0].error, 'stale-generation');
  assert.equal(outputs[1].executed, false);
  assert.equal(outputs[2].appliedRevision, table.revision);
  assert.equal(outputs[3].error, 'refresh-limit');
  assert.equal(outputs[4].error, undefined);
  assert.equal((await f.db.platform.query(`SELECT 1 FROM ${f.table(table.generation.physical_table)}`)).rowCount, 1);
});

test('failures before a Retry are marked, and failures after it are not', async t => {
  const f = await conversationFixture();
  t.after(() => f.close());
  const table = await contacts(f);
  const write = name => ({
    tool: 'rows.create',
    tableId: table.tableId,
    expectedAppliedRevision: 'b'.repeat(40),
    values: textValues(table.definition.fields[0], name),
  });
  const work = await send(f, 'Add people to Contacts.');
  const seen = [];
  const choice = {
    tool: 'present.choice',
    prompt: 'Add Alan too?',
    choices: [
      { id: 'yes', label: 'Yes' },
      { id: 'no', label: 'No' },
    ],
  };
  const executor = createConversationExecutor(f.runtime, async input => {
    seen.push(
      input.priorToolResults
        .filter(({ call }) => call.tool === 'rows.create')
        .map(({ output, beforeRetry }) => ({ error: output.error, beforeRetry })),
    );
    if (seen.length === 3) return 'Alan was not added.';
    await invoke(input, write(seen.length === 1 ? 'Ada' : 'Grace'));
    if (seen.length === 1) throw new Error('model-incomplete-response');
    await input.executeTool(choice.tool, false, async () => ({ result: {}, sources: [] }), [], choice);
    return '';
  });
  assert.equal(await executor.process(work), 'failed');
  const { generation } = await f.store.retry(work.workspaceId, f.workspace.userId, work.conversationId, work.turnId, {
    commandId: randomUUID(),
    expectedGeneration: 1,
  });
  assert.equal(await executor.process({ ...work, generation }), 'idle');
  const [{ id: requestId }] = (await f.db.platform.query(`SELECT id FROM ${f.table('tf_conversation_requests')}`)).rows;
  await createConversationRequests(f.runtime).answer(
    work.workspaceId,
    f.workspace.userId,
    work.conversationId,
    requestId,
    randomUUID(),
    { commandId: randomUUID(), expectedRevision: 1, answer: { kind: 'text', text: 'No' } },
  );
  const [resumed] = await executor.due(work.workspaceId);
  assert.equal(await executor.process(resumed), 'completed');
  const before = { error: 'stale-generation', beforeRetry: true };
  assert.deepEqual(seen, [[], [before], [before, { ...before, beforeRetry: false }]]);
});

test('PostgreSQL contention restarts whole reads in fresh transactions; programming errors fail closed', async t => {
  const f = await conversationFixture();
  t.after(() => f.close());
  const observed = [];
  const executor = createConversationExecutor(f.runtime, async input => {
    for (const [state, failures] of [
      ['40P01', 1],
      ['55P03', 3],
      ['42703', 1],
    ]) {
      const ids = [];
      const output = await invoke(input, { tool: 'schema.inspect', tableId: randomUUID() }, context =>
        context.runtime.transaction(f.workspace.id, commonCompatibility, async tx => {
          ids.push((await tx.client.query('SELECT txid_current() AS id')).rows[0].id);
          if (ids.length <= failures)
            await tx.client.query(`DO $$ BEGIN RAISE EXCEPTION 'private-diagnostic' USING ERRCODE='${state}'; END $$`);
          return { result: { ok: true }, sources: [] };
        }),
      );
      observed.push({ ids, output });
    }
    return 'Checked reads.';
  });
  assert.equal(await executor.process(await send(f, 'Inspect tables.')), 'completed');
  assert.deepEqual(
    observed.map(({ ids }) => ids.length),
    [2, 3, 1],
  );
  for (const { ids } of observed) assert.equal(new Set(ids).size, ids.length);
  assert.equal(observed[0].output.result.ok, true);
  assert.equal(observed[1].output.result.retryable, false);
  assert.equal(observed[2].output.result.error, 'tool-failed');
  assert.doesNotMatch(JSON.stringify(observed), /private-diagnostic/);
});

test('lost acknowledgments never duplicate committed writes or reviews across concurrent delivery and continuation', async t => {
  const f = await conversationFixture();
  t.after(() => f.close());
  const table = await contacts(f);
  const owningTeamId = table.definition.owningTeamId;
  const head = 'a'.repeat(40);
  await f.db.platform.query(`UPDATE ${f.table('tf_soul_head')} SET revision=$1 WHERE id=1`, [head]);
  const target = tableDefinition({ owningTeamId, label: 'Orders' });
  const calls = [
    {
      tool: 'rows.create',
      tableId: table.tableId,
      expectedAppliedRevision: table.revision,
      values: textValues(table.definition.fields[0], 'Ada'),
    },
    {
      tool: 'tables.propose',
      input: JSON.stringify({
        plans: [
          {
            kind: 'schema',
            tableId: target.id,
            expectedRevision: null,
            dependsOn: [],
            target,
            transforms: { outputs: [] },
          },
        ],
      }),
    },
    {
      tool: 'agents.draft',
      agent: 'new',
      input: {
        owningTeamId,
        expectedSoulRevision: head,
        definition: { name: 'Helper', instructions: 'Inspect only.', tools: [] },
      },
    },
    {
      tool: 'workflows.draft',
      activate: false,
      definition: JSON.stringify({
        version: 1,
        name: 'Review tickets',
        triggers: [{ id: 'cron', kind: 'cron', expression: '0 9 * * 1-5', timezone: 'America/New_York' }],
        steps: [{ id: 'review', kind: 'human', prompt: 'Review tickets.', timeoutSeconds: 86400 }],
      }),
    },
  ];
  for (const call of calls)
    for (const phase of ['before', 'after'])
      await t.test(`${call.tool}: ${phase} commit`, async () => {
        const work = await send(f, call.tool === 'rows.create' ? 'Add Ada to Contacts.' : 'Prepare for review.');
        const relation =
          call.tool === 'rows.create'
            ? table.generation.physical_table
            : call.tool === 'tables.propose'
              ? 'tf_table_proposals'
              : 'tf_chat_authoring_drafts';
        const count = async () => (await f.db.platform.query(`SELECT 1 FROM ${f.table(relation)}`)).rowCount;
        const initial = await count();
        let attempts = 0,
          armed = false,
          injected = false,
          actual;
        const runtime = {
          transaction: async (id, range, operation) => {
            let lost = false;
            const result = await f.runtime.transaction(id, range, async tx => {
              const value = await operation(tx);
              if (armed) {
                armed = false;
                injected = lost = true;
                if (phase === 'before') throw new Error('lost before commit');
              }
              return value;
            });
            if (lost) throw new Error('lost after commit');
            return result;
          },
        };
        const perform = async context => {
          attempts++;
          actual = await createChatTools(context.runtime).invokeWithSources(context, call);
          armed = true;
          return actual;
        };
        const executor = createConversationExecutor(runtime, async input => {
          await Promise.allSettled([invoke(input, call, perform), invoke(input, call, perform)]);
          throw new Error('lost reply');
        });
        assert.equal(await executor.process(work), 'retry');
        assert.equal(actual?.result.error, undefined, JSON.stringify(actual?.result));
        assert.equal(injected, true);
        assert.equal(attempts, 1);
        const expected = initial + Number(phase === 'after');
        assert.equal(await count(), expected);
        await f.db.platform.query(
          `UPDATE ${f.table('tf_conversation_turns')} SET retry_at=clock_timestamp()-interval '1 second' WHERE id=$1`,
          [work.turnId],
        );
        assert.equal(await executor.process({ ...work, generation: 1 }), 'stale');
        const history = await f.store.history(work.workspaceId, f.workspace.userId, work.conversationId);
        const { generation } = await f.store.retry(
          work.workspaceId,
          f.workspace.userId,
          work.conversationId,
          work.turnId,
          { commandId: randomUUID(), expectedGeneration: history.messages[0].turn.generation },
        );
        let resumed;
        const resume = createConversationExecutor(f.runtime, async input => {
          resumed = await invoke(input, call, perform);
          return 'Checked the prior request.';
        });
        const outcomes = await Promise.all([
          resume.process({ ...work, generation }),
          resume.process({ ...work, generation }),
        ]);
        assert.equal(outcomes.filter(outcome => outcome === 'completed').length, 1);
        assert.ok(outcomes.includes('idle') || outcomes.includes('stale'));
        assert.equal(resumed.result.executed, false);
        assert.equal(resumed.result.error, phase === 'after' ? 'operation-recorded' : 'outcome-unconfirmed');
        assert.equal(attempts, 1);
        assert.equal(await count(), expected);
        assert.equal(
          (
            await f.db.platform.query(`SELECT 1 FROM ${f.table('tf_conversation_tool_calls')} WHERE turn_id=$1`, [
              work.turnId,
            ])
          ).rowCount,
          1,
        );
      });
});
