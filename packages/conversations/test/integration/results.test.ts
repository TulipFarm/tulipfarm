import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { conversationFixture } from '../fixture.ts';
import { createConversationExecutor } from '../../src/runtime.ts';
import { createConversationRequests } from '../../src/requests.ts';
import { ConversationConflict } from '../../src/index.ts';
import { commonCompatibility } from '@tulipfarm/workspace-storage/runtime';

async function send(f, chatId, text = 'Continue') {
  const turn = await f.store.send(f.workspace.id, f.workspace.userId, chatId, {
    commandId: randomUUID(),
    messageId: randomUUID(),
    parts: [{ kind: 'text', text }],
  });
  return { workspaceId: f.workspace.id, conversationId: chatId, turnId: turn.turnId, generation: 0 };
}
async function createTable(f) {
  const teamId = randomUUID(),
    tableId = randomUUID();
  await f.db.platform.query(`INSERT INTO ${f.table('tf_teams')} (id,name) VALUES ($1,$2)`, [teamId, teamId]);
  await f.db.platform.query(
    `INSERT INTO ${f.table('tf_table_catalog')} (id,owning_team_id,physical_table,display_name,target_revision) VALUES ($1,$2,$3,'Source','revision')`,
    [tableId, teamId, `r_${tableId.replaceAll('-', '')}`],
  );
  return tableId;
}
const results = async f =>
  (
    await f.db.platform.query(
      `SELECT turn_id, sources, publication FROM ${f.table('tf_conversation_results')} ORDER BY created_at`,
    )
  ).rows;

test('history hides an old trailing assistant marker without changing human or quoted text', async t => {
  t.mock.method(globalThis, 'fetch', () => assert.fail('This test must not call a model provider'));
  const f = await conversationFixture();
  try {
    const chatId = randomUUID();
    await f.store.create(f.workspace.id, f.workspace.userId, { chatId, commandId: randomUUID() });
    const work = await send(f, chatId, 'Human text.\nTULIPMEM');
    assert.equal(
      await createConversationExecutor(f.runtime, async () => ({
        text: 'Answer.',
        sources: [],
      })).process(work),
      'completed',
    );
    const saved = await f.store.history(f.workspace.id, f.workspace.userId, chatId);
    const assistantId = saved.messages.find(message => message.author === 'assistant').id;
    for (const [stored, visible] of [
      ['Answer.\nTULIPMEM', 'Answer.'],
      ['Answer. TULIPMEM', 'Answer. TULIPMEM'],
      ['> TULIPMEM', '> TULIPMEM'],
    ]) {
      await f.db.platform.query(
        `UPDATE ${f.table('tf_conversation_parts')} SET text=$2 WHERE message_id=$1 AND kind='text'`,
        [assistantId, stored],
      );
      const history = await f.store.history(f.workspace.id, f.workspace.userId, chatId);
      assert.equal(history.messages[0].parts[0].text, 'Human text.\nTULIPMEM');
      assert.equal(history.messages[1].parts[0].text, visible);
    }
  } finally {
    await f.close();
  }
});

test('queued B inherits completed A lineage despite physical message order, without another chat or later C', async () => {
  const f = await conversationFixture();
  try {
    const chatId = randomUUID(),
      otherId = randomUUID();
    const tableId = await createTable(f),
      otherTableId = await createTable(f);
    for (const id of [chatId, otherId])
      await f.store.create(f.workspace.id, f.workspace.userId, { chatId: id, commandId: randomUUID() });
    const other = await send(f, otherId, 'Other request');
    assert.equal(
      await createConversationExecutor(f.runtime, async () => ({
        text: 'Other answer',
        sources: [{ kind: 'table', tableId: otherTableId }],
      })).process(other),
      'completed',
    );
    const calls = [];
    const executor = createConversationExecutor(f.runtime, async ({ messages }) => {
      calls.push(messages);
      return messages.at(-1).text === 'A'
        ? { text: 'A answer', sources: [{ kind: 'table', tableId }] }
        : { text: 'B summary', sources: [] };
    });
    const a = await send(f, chatId, 'A');
    const fence = await executor.claim(a);
    const b = await send(f, chatId, 'B');
    const c = await send(f, chatId, 'C');
    assert.equal(await executor.claim(b), null);
    assert.equal(await executor.complete(fence), 'completed');
    assert.equal(await executor.process(b), 'completed');
    assert.deepEqual(calls, [
      [{ role: 'user', text: 'A' }],
      [
        { role: 'user', text: 'A' },
        { role: 'assistant', text: 'A answer' },
        { role: 'user', text: 'B' },
      ],
    ]);
    const expected = [
      { kind: 'private-conversation', conversationId: chatId, snapshot: true },
      { kind: 'table', tableId },
    ];
    assert.deepEqual(
      (await results(f)).filter(row => row.turn_id !== other.turnId),
      [
        { turn_id: a.turnId, sources: expected, publication: 'private' },
        { turn_id: b.turnId, sources: expected, publication: 'private' },
      ],
    );
    assert.deepEqual(
      (await f.store.history(f.workspace.id, f.workspace.userId, chatId)).messages.map(
        message => message.parts[0].text,
      ),
      ['A', 'A answer', 'B', 'B summary', 'C'],
    );
    assert.deepEqual(
      (await executor.due(f.workspace.id)).filter(work => work.conversationId === chatId),
      [c],
    );
  } finally {
    await f.close();
  }
});

test('answers persist lineage atomically, inherit sources after runtime restart, and cannot be rewritten by the runtime login', async () => {
  const f = await conversationFixture();
  let restarted;
  try {
    const chatId = randomUUID(),
      tableId = await createTable(f);
    await f.store.create(f.workspace.id, f.workspace.userId, { chatId, commandId: randomUUID() });
    const work = await send(f, chatId);
    const executor = createConversationExecutor(f.runtime, async () => ({
      text: 'Private records',
      sources: [
        { kind: 'table', tableId },
        { kind: 'table', tableId },
      ],
    }));
    assert.equal(await executor.process(work), 'completed');
    assert.equal(await executor.process(work), 'idle');
    const expected = [
      { kind: 'private-conversation', conversationId: chatId, snapshot: true },
      { kind: 'table', tableId },
    ];
    assert.deepEqual(await results(f), [{ turn_id: work.turnId, sources: expected, publication: 'private' }]);
    restarted = f.createRuntime();
    const next = await send(f, chatId);
    assert.equal(
      await createConversationExecutor(restarted, async () => ({ text: 'Summary', sources: [] })).process(next),
      'completed',
    );
    assert.deepEqual((await results(f))[1], { turn_id: next.turnId, sources: expected, publication: 'private' });
    assert.deepEqual(
      (await f.store.history(f.workspace.id, f.workspace.userId, chatId)).messages
        .filter(m => m.author === 'assistant')
        .map(m => m.parts[0].text),
      ['Private records', 'Summary'],
    );
    for (const sql of [
      `UPDATE ${f.table('tf_conversation_results')} SET sources='[]'`,
      `DELETE FROM ${f.table('tf_conversation_results')}`,
    ]) {
      await assert.rejects(
        f.runtime.transaction(f.workspace.id, commonCompatibility, tx => tx.client.query(sql)),
        error => error.code === '42501',
      );
    }
  } finally {
    await restarted?.close();
    await f.close();
  }
});

test(
  'stale Stop requests preserve saved completion and cannot cancel a newer generation',
  { timeout: 60000 },
  async t => {
    t.mock.method(globalThis, 'fetch', () => assert.fail('This test uses an injected responder, not network requests'));
    const f = await conversationFixture();
    try {
      const chatId = randomUUID();
      await f.store.create(f.workspace.id, f.workspace.userId, { chatId, commandId: randomUUID() });
      const work = await send(f, chatId);
      const executor = createConversationExecutor(f.runtime, async () => ({ text: 'The saved answer.', sources: [] }));
      assert.equal(await executor.process(work), 'completed');
      const saved = await f.store.history(f.workspace.id, f.workspace.userId, chatId);
      const receipts = await results(f);
      assert.equal(saved.messages[0].turn.status, 'completed');
      assert.equal(saved.messages[0].turn.generation, 0);
      assert.equal(saved.messages[1].parts[0].text, 'The saved answer.');
      await assert.rejects(
        f.store.cancel(f.workspace.id, f.workspace.userId, chatId, work.turnId, {
          commandId: randomUUID(),
          expectedGeneration: 0,
        }),
        error => error instanceof ConversationConflict && error.code === 'turn-conflict',
      );
      assert.deepEqual(await f.store.history(f.workspace.id, f.workspace.userId, chatId), saved);
      assert.deepEqual(await results(f), receipts);

      const next = await send(f, chatId);
      await f.db.platform.query(`UPDATE ${f.table('tf_conversation_turns')} SET generation=1 WHERE id=$1`, [
        next.turnId,
      ]);
      await assert.rejects(
        f.store.cancel(f.workspace.id, f.workspace.userId, chatId, next.turnId, {
          commandId: randomUUID(),
          expectedGeneration: 0,
        }),
        error => error instanceof ConversationConflict && error.code === 'turn-conflict',
      );
      assert.deepEqual(
        await f.store.cancel(f.workspace.id, f.workspace.userId, chatId, next.turnId, {
          commandId: randomUUID(),
          expectedGeneration: 1,
        }),
        { turnId: next.turnId, generation: 2, status: 'cancelled' },
      );
    } finally {
      await f.close();
    }
  },
);

test('cancelled and malformed replies publish neither an answer nor a source receipt', async () => {
  const f = await conversationFixture();
  try {
    const chatId = randomUUID();
    await f.store.create(f.workspace.id, f.workspace.userId, { chatId, commandId: randomUUID() });
    const work = await send(f, chatId);
    const cancelled = createConversationExecutor(f.runtime, async () => {
      await f.store.cancel(f.workspace.id, f.workspace.userId, chatId, work.turnId, {
        commandId: randomUUID(),
        expectedGeneration: 0,
      });
      return { text: 'Must not publish', sources: [] };
    });
    assert.equal(await cancelled.process(work), 'stale');
    assert.deepEqual(await results(f), []);
    const next = await send(f, chatId);
    assert.equal(
      await createConversationExecutor(f.runtime, async () => ({
        text: 'Invalid',
        sources: [{ kind: 'public' }],
      })).process(next),
      'retry',
    );
    assert.deepEqual(await results(f), []);
    const history = await f.store.history(f.workspace.id, f.workspace.userId, chatId);
    assert.equal(history.messages.length, 2);
    assert.equal(history.messages[1].turn.status, 'queued');
  } finally {
    await f.close();
  }
});

test('source receipt failure rolls back the answer and the next attempt publishes both exactly once', async () => {
  const f = await conversationFixture();
  try {
    const chatId = randomUUID();
    await f.store.create(f.workspace.id, f.workspace.userId, { chatId, commandId: randomUUID() });
    const work = await send(f, chatId);
    const executor = createConversationExecutor(f.runtime, async () => ({ text: 'Atomic answer', sources: [] }));
    await f.db.platform.query(
      `ALTER TABLE ${f.table('tf_conversation_results')} ADD CONSTRAINT fail_publication CHECK (false)`,
    );
    assert.equal(await executor.process(work), 'retry');
    assert.deepEqual(await results(f), []);
    assert.equal((await f.store.history(f.workspace.id, f.workspace.userId, chatId)).messages.length, 1);
    await f.db.platform.query(`ALTER TABLE ${f.table('tf_conversation_results')} DROP CONSTRAINT fail_publication`);
    await f.db.platform.query(`UPDATE ${f.table('tf_conversation_turns')} SET retry_at=clock_timestamp() WHERE id=$1`, [
      work.turnId,
    ]);
    assert.equal(await executor.process({ ...work, generation: 1 }), 'completed');
    assert.deepEqual(await results(f), [
      {
        turn_id: work.turnId,
        sources: [{ kind: 'private-conversation', conversationId: chatId, snapshot: true }],
        publication: 'private',
      },
    ]);
    assert.equal(
      (await f.store.history(f.workspace.id, f.workspace.userId, chatId)).messages[1].parts[0].text,
      'Atomic answer',
    );
  } finally {
    await f.close();
  }
});

test('a question card adds no unknown lineage to later replies in the chat', async () => {
  const f = await conversationFixture();
  try {
    const w = f.workspace,
      chatId = randomUUID();
    await f.store.create(w.id, w.userId, { chatId, commandId: randomUUID() });
    let asked = false;
    const choice = {
      tool: 'present.choice',
      prompt: 'Which day?',
      choices: [
        { id: 'mon', label: 'Monday' },
        { id: 'tue', label: 'Tuesday' },
      ],
    };
    const executor = createConversationExecutor(f.runtime, async ({ executeTool }) => {
      if (!asked) {
        asked = true;
        await executeTool(choice.tool, false, async () => ({ result: {}, sources: [] }), [], choice);
      }
      return { text: 'Tuesday it is', sources: [] };
    });
    const requests = createConversationRequests(f.runtime);
    assert.equal(await executor.process(await send(f, chatId, 'Book the review')), 'idle');
    const [{ requestId }] = (
      await f.db.platform.query(`SELECT id AS "requestId" FROM ${f.table('tf_conversation_requests')}`)
    ).rows;
    await requests.answer(w.id, w.userId, chatId, requestId, randomUUID(), {
      commandId: randomUUID(),
      expectedRevision: 1,
      answer: { kind: 'text', text: 'Tuesday' },
    });
    const [resumed] = await executor.due(w.id);
    assert.equal(await executor.process(resumed), 'completed');
    assert.equal(await executor.process(await send(f, chatId, 'Make it Wednesday')), 'completed');
    assert.deepEqual((await results(f)).at(-1).sources, [
      { kind: 'private-conversation', conversationId: chatId, snapshot: true },
    ]);
  } finally {
    await f.close();
  }
});

test('a recommended choice keeps a clean label and its recommended flag', async () => {
  const f = await conversationFixture();
  try {
    const w = f.workspace,
      chatId = randomUUID();
    await f.store.create(w.id, w.userId, { chatId, commandId: randomUUID() });
    const choice = {
      tool: 'present.choice',
      prompt: 'Which day?',
      choices: [
        { id: 'mon', label: 'Monday', recommended: true },
        { id: 'tue', label: 'Tuesday' },
      ],
    };
    const executor = createConversationExecutor(f.runtime, async ({ executeTool }) => {
      await executeTool(choice.tool, false, async () => ({ result: {}, sources: [] }), [], choice);
      return { text: '', sources: [] };
    });
    await executor.process(await send(f, chatId, 'Book the review'));
    const [{ answerSchema }] = (
      await f.db.platform.query(`SELECT answer_schema AS "answerSchema" FROM ${f.table('tf_conversation_requests')}`)
    ).rows;
    assert.deepEqual(answerSchema.choices, [
      { id: 'mon', label: 'Monday', recommended: true },
      { id: 'tue', label: 'Tuesday' },
    ]);
  } finally {
    await f.close();
  }
});

test('links to items saved in a reply use each item’s name', async () => {
  const f = await conversationFixture();
  try {
    const chatId = randomUUID();
    await f.store.create(f.workspace.id, f.workspace.userId, { chatId, commandId: randomUUID() });
    const work = await send(f, chatId, 'Set up my workspace');
    const items = [
      { action: 'create-table', name: 'Owners', link: 'Open Owners' },
      { action: 'create-table', name: 'Pets [2026](x)\n*', link: 'Open Pets \\[2026\\]\\(x\\) \\*' },
      { action: 'create-agent', name: 'Front desk', link: 'Open Front desk' },
      { action: 'create-skill', name: 'Book a visit', link: 'Open Book a visit' },
      { action: 'create-workflow', name: 'Daily recap', link: 'Open Daily recap' },
      { action: 'create-workflow', name: null, link: 'Open workflow' },
    ].map(item => ({ ...item, id: randomUUID(), callId: randomUUID() }));
    const url = item => `/clinic/${item.action.slice(7)}s/${item.id}`;
    const saveItems = async () => {
      const client = f.db.databaseAdmin;
      await client.query('BEGIN; SET LOCAL session_replication_role=replica');
      for (const [index, item] of items.entries()) {
        await client.query(
          `INSERT INTO ${f.table('tf_action_review_receipts')}(call_id,conversation_id,turn_id,action,revision,result,input_digest,created_at)
             VALUES($1,$2,$3,$4,1,$5,$6,now()+$7*interval '1 second')`,
          [
            item.callId,
            chatId,
            work.turnId,
            item.action,
            {
              url: url(item),
              ...(item.action === 'create-table' && { tableId: item.id }),
              ...(item.action === 'create-skill' && { skillName: item.name }),
            },
            'a'.repeat(64),
            index,
          ],
        );
        if (item.action === 'create-table') {
          await client.query(
            `INSERT INTO ${f.table('tf_table_catalog')}(id,owning_team_id,physical_table,display_name,target_revision) VALUES($1,$2,$3,$4,$5)`,
            [item.id, randomUUID(), `t_${index}`, item.name, 'a'.repeat(40)],
          );
          await client.query(
            `INSERT INTO ${f.table('tf_table_proposal_receipts')}(proposal_id,table_id,attempt,receipt) VALUES($1,$2,0,'{"status":"completed"}')`,
            [item.callId, item.id],
          );
        } else if (item.name && item.action !== 'create-skill')
          await client.query(
            `INSERT INTO ${f.table('tf_chat_authoring_drafts')}(id,conversation_id,turn_id,membership_id,user_id,proposal,digest,sources)
               VALUES($1,$2,$3,$4,$5,$6,$7,'[]')`,
            [
              item.callId,
              chatId,
              work.turnId,
              f.workspace.membershipId,
              f.workspace.userId,
              { kind: item.action.slice(7), targetId: item.id, input: { definition: { name: item.name } } },
              'a'.repeat(64),
            ],
          );
      }
      await client.query('COMMIT');
    };
    assert.equal(
      await createConversationExecutor(f.runtime, async () => {
        await saveItems();
        return { text: 'All set.', sources: [] };
      }).process(work),
      'completed',
    );
    const history = await f.store.history(f.workspace.id, f.workspace.userId, chatId);
    assert.deepEqual(
      history.messages.at(-1).parts.map(part => part.text),
      ['All set.', ...items.map(item => `[${item.link}](${url(item)})`)],
    );
  } finally {
    await f.close();
  }
});
