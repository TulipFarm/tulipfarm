import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import { createChatTools } from '@tulipfarm/agents/tools';
import { createConversationExecutor } from '@tulipfarm/conversations/runtime';
import { createTableExecution, createTablePublication } from '@tulipfarm/tables/execution';
import { createTableProposalDecisions, createTableProposals } from '@tulipfarm/tables/proposals';
import { generationProposalData } from '@tulipfarm/tables/store';
import { conversationFixture } from '../../../packages/conversations/test/fixture.ts';
import { createTableWithRows, tableDefinition, textField } from '../../../packages/tables/test/fixture.ts';
import { meteredReply } from '../src/conversation-activities.ts';
import { useModelCatalog } from './model-catalog-fixture.ts';
import {
  anthropicText,
  anthropicTools,
  completionReply,
  isCompletionRequest,
  toolResults,
} from './native-chat-fixture.ts';

test('a chat tool waits for a table change without blocking it', { timeout: 180_000 }, async t => {
  const f = await conversationFixture();
  t.after(() => f.close());
  const previous = process.env.ANTHROPIC_API_KEY;
  process.env.ANTHROPIC_API_KEY = 'synthetic';
  t.after(() => {
    if (previous === undefined) delete process.env.ANTHROPIC_API_KEY;
    else process.env.ANTHROPIC_API_KEY = previous;
  });
  t.after(useModelCatalog());
  const w = f.workspace;
  const team = randomUUID();
  await f.db.platform.query(`INSERT INTO ${f.table('tf_teams')}(id,name) VALUES($1,'Ops')`, [team]);
  await f.db.platform.query(`UPDATE ${f.table('tf_soul_head')} SET revision=$1`, ['a'.repeat(40)]);
  const actor = { kind: 'human', userId: w.userId, membershipId: w.membershipId };
  const requireSources = async () => {};
  const options = { runtime: f.runtime, requireSources, data: generationProposalData };
  const proposals = createTableProposals(options);
  const decisions = createTableProposalDecisions({
    ...options,
    resolveConfirmationCredential: async () => f.db.login(w, 'confirmation'),
  });
  const advance = createTableExecution({
    requireSources,
    resolveMigrationCredential: async () => f.db.login(w, 'migration'),
  });
  let revision = 0;
  const publish = createTablePublication({
    runtime: f.runtime,
    requireSources,
    prepareRevision: async input => ({
      commit: (++revision).toString(16).padStart(40, '0'),
      parentCommit: input.expectedParentCommit,
      bundle: { key: `test/${input.commandId}`, sha256: 'b'.repeat(64) },
      projection: { definition: input.definition },
    }),
  });

  let replies = [];
  let requests = [];
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    const body = JSON.parse(init.body);
    if (isCompletionRequest(body)) return Response.json(completionReply('anthropic'));
    if (!body.tools) return Response.json(anthropicText('Tables'));
    requests.push(body);
    return Response.json(replies.shift() ?? anthropicText('Done.'));
  });
  const executor = createConversationExecutor(f.runtime, meteredReply(f.runtime, { mcp: null }));

  const start = async text => {
    const chatId = randomUUID();
    await f.store.create(w.id, w.userId, { chatId, commandId: randomUUID() });
    const sent = await f.store.send(w.id, w.userId, chatId, {
      messageId: randomUUID(),
      commandId: randomUUID(),
      model: 'claude-sonnet',
      parts: [{ kind: 'text', text }],
    });
    requests = [];
    return { workspaceId: w.id, conversationId: chatId, turnId: sent.turnId, generation: 0 };
  };
  const approved = async (work, target, expectedRevision = null) => {
    const proposal = await proposals.propose(
      w.id,
      actor,
      randomUUID(),
      { conversationId: work.conversationId, turnId: work.turnId, sources: [] },
      {
        plans: [
          {
            kind: 'schema',
            tableId: target.id,
            expectedRevision,
            dependsOn: [],
            target,
            transforms: { outputs: [] },
          },
        ],
      },
    );
    await decisions.decide(w.id, w.userId, work.conversationId, proposal.id, {
      commandId: randomUUID(),
      decision: 'approve',
      digest: proposal.digest,
    });
    return proposal;
  };
  const unchecked = async statements => {
    const client = f.db.databaseAdmin;
    await client.query('BEGIN');
    try {
      await client.query("SET LOCAL session_replication_role='replica'");
      for (const [sql, values] of statements) await client.query(sql, values);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    }
  };
  const approvedInPlace = async (work, tableId) => {
    const id = randomUUID();
    const digest = 'b'.repeat(64);
    await unchecked([
      [
        `INSERT INTO ${f.table('tf_table_proposals')}
         (id,conversation_id,turn_id,membership_id,user_id,input_digest,digest,manifest,expires_at)
         VALUES($1,$2,$3,$4,$5,$6,$6,$7,clock_timestamp()+interval '10 minutes')`,
        [
          id,
          work.conversationId,
          work.turnId,
          w.membershipId,
          w.userId,
          digest,
          { plans: [{ input: { kind: 'schema', tableId }, before: null, after: { label: 'written-after-wait' } }] },
        ],
      ],
      [
        `INSERT INTO ${f.table('tf_table_proposal_decisions')}(proposal_id,digest,membership_id,command_id,decision)
         VALUES($1,$2,$3,$4,'approve')`,
        [id, digest, w.membershipId, randomUUID()],
      ],
    ]);
    return id;
  };
  const toolStatus = async work =>
    (
      await f.db.platform.query(
        `SELECT status FROM ${f.table('tf_conversation_tool_calls')} WHERE turn_id=$1 ORDER BY sequence DESC LIMIT 1`,
        [work.turnId],
      )
    ).rows[0]?.status;
  const waiting = async work => {
    for (let attempt = 0; attempt < 200; attempt++) {
      if ((await toolStatus(work)) === 'running') {
        await sleep(300);
        return;
      }
      await sleep(25);
    }
    assert.fail('The tool did not start');
  };
  const heldLocks = async () =>
    (
      await f.db.databaseAdmin.query(
        `SELECT l.mode FROM pg_locks l JOIN pg_stat_activity a USING (pid)
         WHERE l.locktype='advisory' AND l.granted AND a.datname=current_database()
           AND a.xact_start<clock_timestamp()-interval '200 milliseconds'`,
      )
    ).rows;
  const finish = async proposal => {
    for (let attempt = 0; attempt < 30; attempt++) {
      const state = await advance(w.id, proposal.id);
      assert.ok(['more', 'publish', 'completed'].includes(state), `Table change was held up: ${state}`);
      if (state === 'publish') await publish(w.id, proposal.id);
      if (state === 'completed') return;
    }
    assert.fail('The table change did not complete');
  };
  const output = () => {
    const text = toolResults(requests.at(-1)).map(String).at(-1);
    return JSON.parse(text.slice(text.indexOf('{')));
  };
  const target = label => tableDefinition({ owningTeamId: team, label, fields: [textField('Item')] });

  await t.test('a new table is created during the wait and the tool then reads it', async () => {
    const work = await start('What is the status of the new table?');
    const definition = target('created-during-wait');
    const proposal = await approved(work, definition);
    replies = [anthropicTools([{ tool: 'schema.status', tableId: definition.id }])];
    const started = performance.now();
    const running = executor.process(work);
    await waiting(work);
    assert.deepEqual(await heldLocks(), []);
    await finish(proposal);
    assert.equal(await running, 'completed');
    assert.ok(performance.now() - started < 15_000);
    assert.equal(output().id, definition.id);
    assert.equal(output().appliedRevision, output().savedRevision);
  });

  await t.test('a row write waits without the exclusive lock and writes once', async () => {
    const field = textField('Item');
    const table = await createTableWithRows({
      db: f.db,
      workspace: w,
      runtime: f.runtime,
      definition: tableDefinition({ owningTeamId: team, label: 'written-after-wait', fields: [field] }),
    });
    const work = await start('Add Apple to written-after-wait.');
    const proposalId = await approvedInPlace(work, table.tableId);
    replies = [
      anthropicTools([
        {
          tool: 'rows.create',
          tableId: table.tableId,
          expectedAppliedRevision: table.revision,
          values: { [field.id]: { kind: 'text', value: 'Apple' } },
        },
      ]),
    ];
    const running = executor.process(work);
    await waiting(work);
    assert.deepEqual(await heldLocks(), []);
    await unchecked([
      [`UPDATE ${f.table('tf_table_proposals')} SET expires_at=clock_timestamp() WHERE id=$1`, [proposalId]],
    ]);
    assert.equal(await running, 'completed');
    const rows = await f.db.platform.query(
      `SELECT count(*)::int AS count FROM ${f.table('tf_table_identities')} WHERE table_id=$1 AND live`,
      [table.tableId],
    );
    assert.equal(rows.rows[0].count, 1);
  });

  await t.test('a change in another chat does not delay the tool', async () => {
    const owner = await start('Create the other table.');
    const definition = target('other-chat');
    await approved(owner, definition);
    const work = await start('Check a table.');
    replies = [anthropicTools([{ tool: 'schema.status', tableId: definition.id }])];
    const started = performance.now();
    assert.equal(await executor.process(work), 'completed');
    assert.ok(performance.now() - started < 5_000);
    assert.equal('appliedRevision' in output(), false);
  });

  await t.test('a turn stopped during the wait does not run the tool', async () => {
    const work = await start('Check the stopped table.');
    const definition = target('stopped-chat');
    const proposal = await approved(work, definition);
    replies = [anthropicTools([{ tool: 'schema.status', tableId: definition.id }])];
    const running = executor.process(work);
    await waiting(work);
    await f.store.cancel(w.id, w.userId, work.conversationId, work.turnId, {
      commandId: randomUUID(),
      expectedGeneration: 0,
    });
    await finish(proposal);
    assert.equal(await running, 'stale');
    assert.equal(requests.length, 1);
    assert.notEqual(await toolStatus(work), 'completed');
  });

  await t.test('a helper agent still waits, and stopping it ends the wait', async () => {
    const work = await start('Ask a helper about the table.');
    const definition = target('helper-table');
    await approved(work, definition);
    const stop = new AbortController();
    let settled = false;
    const running = createChatTools(f.runtime)
      .invokeWithSources(
        {
          workspaceId: w.id,
          actor,
          callId: randomUUID(),
          signal: stop.signal,
          origin: { conversationId: work.conversationId, turnId: work.turnId, sources: [] },
        },
        { tool: 'schema.status', tableId: definition.id },
      )
      .finally(() => (settled = true));
    const rejected = assert.rejects(running, { name: 'AbortError' });
    await sleep(1_500);
    assert.equal(settled, false);
    const stopped = performance.now();
    stop.abort();
    await rejected;
    assert.ok(performance.now() - stopped < 500);
  });

  await t.test('a member removed during the wait gets nothing', async () => {
    const work = await start('Check the private table.');
    const definition = target('removed-member');
    await approved(work, definition);
    replies = [anthropicTools([{ tool: 'schema.status', tableId: definition.id }])];
    const running = executor.process(work);
    await waiting(work);
    await f.db.platform.query(`UPDATE ${f.table('tf_memberships')} SET removed_at=clock_timestamp() WHERE id=$1`, [
      w.membershipId,
    ]);
    assert.notEqual(await running, 'completed');
    assert.equal(requests.length, 1);
    assert.notEqual(await toolStatus(work), 'completed');
  });
});
