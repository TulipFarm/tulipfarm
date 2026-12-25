import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { createConversationExecutor } from '@tulipfarm/conversations/runtime';
import { createChatTools, frameworkCallSchema } from '@tulipfarm/agents/tools';
import { createAuthoringDrafts } from '@tulipfarm/agents/drafts';
import { conversationFixture } from '../../../packages/conversations/test/fixture.ts';
import { createTableWithRows, tableDefinition, textField } from '../../../packages/tables/test/fixture.ts';
import { respondToConversation } from '../src/conversation-responder.ts';
import {
  completionReply,
  isCompletionRequest,
  anthropicTools,
  anthropicText,
  toolResults,
} from './native-chat-fixture.ts';

test('chat writes at most five requested rows directly to a named table and sends other row writes to review', async t => {
  const f = await conversationFixture();
  t.after(() => f.close());
  await f.db.platform.query(`UPDATE ${f.table('tf_action_review')} SET mode='legacy' WHERE id=1`);
  const w = f.workspace,
    team = randomUUID();
  await f.db.platform.query(`INSERT INTO ${f.table('tf_teams')}(id,name) VALUES($1,'Ops')`, [team]);
  const item = { ...textField('Item'), required: true, maxLength: 100 };
  const amount = { ...textField('Amount'), maxLength: 100 };
  const table = await createTableWithRows({
    db: f.db,
    workspace: w,
    runtime: f.runtime,
    definition: tableDefinition({ owningTeamId: team, label: 'stock-schema-mig', fields: [item, amount] }),
  });
  const batch = names =>
    frameworkCallSchema.parse({
      tool: 'rows.create.batch',
      tableId: table.tableId,
      expectedAppliedRevision: table.revision,
      rows: names.map(name => ({ values: { [item.id]: { kind: 'text', value: name } } })),
    });
  const count = async () =>
    Number(
      (
        await f.db.platform.query(`SELECT count(*) FROM ${f.table('tf_table_identities')} WHERE table_id=$1 AND live`, [
          table.tableId,
        ])
      ).rows[0].count,
    );
  const requests = [];
  let replies = [];
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    requests.push(JSON.parse(options.body));
    if (isCompletionRequest(requests.at(-1))) return Response.json(completionReply('anthropic'));
    return Response.json(replies.shift());
  });
  const route = {
    provider: 'anthropic',
    endpoint: 'https://api.anthropic.com/',
    model: 'fixture',
    apiKey: 'synthetic',
  };
  let waitingCards;
  let requestCards;
  const reply = input => {
    waitingCards = input.waitingCards;
    requestCards = input.requestCards;
    return respondToConversation(
      route,
      input.messages,
      (call, sources, activity) =>
        input.executeTool(
          call.tool,
          false,
          context => createChatTools(context.runtime).invokeWithSources(context, call),
          sources,
          call,
          activity,
        ),
      undefined,
      undefined,
      false,
      null,
      { priorCalls: input.priorCalls, sources: () => [] },
    );
  };
  const executor = createConversationExecutor(f.runtime, reply, undefined, undefined, () =>
    assert.fail('No MCP action'),
  );
  const chat = async () => {
    const chatId = randomUUID();
    await f.store.create(w.id, w.userId, { chatId, commandId: randomUUID() });
    return chatId;
  };
  const send = async (chatId, text) => {
    const sent = await f.store.send(w.id, w.userId, chatId, {
      messageId: randomUUID(),
      commandId: randomUUID(),
      model: 'claude-sonnet',
      parts: [{ kind: 'text', text }],
    });
    return { workspaceId: w.id, conversationId: chatId, turnId: sent.turnId, generation: 0 };
  };

  const one = name =>
    frameworkCallSchema.parse({
      tool: 'rows.create',
      tableId: table.tableId,
      expectedAppliedRevision: table.revision,
      values: { [item.id]: { kind: 'text', value: name } },
    });
  const drafts = async chatId =>
    Number(
      (
        await f.db.platform.query(
          `SELECT count(*) FROM ${f.table('tf_chat_authoring_drafts')} WHERE conversation_id=$1 AND proposal->>'kind'='row'`,
          [chatId],
        )
      ).rows[0].count,
    );
  const results = () => toolResults(requests.findLast(body => !isCompletionRequest(body))).map(String);
  const outputs = () => results().map(text => JSON.parse(text.slice(text.indexOf('{'))));
  const names = (prefix, size) => Array.from({ length: size }, (_, index) => `${prefix} ${index + 1}`);

  await t.test('rows meant for a table that is not ready go to review, not straight into a similar table', async () => {
    replies = [
      anthropicTools([batch(['Apple', 'Banana'])]),
      anthropicTools([one('Apple')]),
      anthropicText('The table stock-rv3-mig is not ready yet.'),
    ];
    const chatId = await chat();
    assert.equal(
      await executor.process(await send(chatId, 'Add Apple and Banana to stock-rv3-mig (Item, Amount).')),
      'completed',
    );
    assert.equal(await count(), 0);
    assert.equal(await drafts(chatId), 1);
    const [card, again] = outputs().slice(-2);
    assert.equal(card.reason, 'table-not-named');
    assert.equal(card.rows, 2);
    assert.match(card.instruction, /never named the table "stock-schema-mig"/);
    assert.equal(again.error, 'approval-pending');
  });

  await t.test('a field change request cannot add or fix rows without approval', async () => {
    replies = [
      anthropicTools([{ tool: 'tables.propose', input: '{}' }]),
      anthropicTools([batch(['Fixed 1', 'Fixed 2'])]),
      anthropicTools([one('Fixed 1')]),
      anthropicText('Some values block the change.'),
    ];
    const chatId = await chat();
    assert.equal(
      await executor.process(await send(chatId, 'In stock-schema-mig, convert Amount from text to a number.')),
      'completed',
    );
    assert.equal(await count(), 0);
    assert.equal(await drafts(chatId), 1);
    const [card, again] = outputs().slice(-2);
    assert.ok(card.draftId);
    assert.equal(card.reason, 'table-change-pending');
    assert.equal(again.error, 'approval-pending');
  });

  await t.test('up to five rows are written directly to the table the person named', async () => {
    replies = [anthropicTools([batch(names('Fruit', 5))]), anthropicText('Added five rows to stock-schema-mig.')];
    const chatId = await chat();
    assert.equal(
      await executor.process(await send(chatId, 'Add five fruits to the Stock Schema Mig table.')),
      'completed',
    );
    assert.equal(await count(), 5);
    assert.equal(await drafts(chatId), 0);
  });

  await t.test('more than five rows wait on one approval card for the whole batch', async () => {
    replies = [
      anthropicTools([batch(names('Veg', 9))]),
      anthropicTools([one('Veg 1')]),
      anthropicText('One card holds the nine rows.'),
    ];
    const big = await chat();
    assert.equal(await executor.process(await send(big, 'Add nine vegetables to stock-schema-mig.')), 'completed');
    assert.equal(await count(), 5);
    assert.equal(await drafts(big), 1);
    const [card, again] = outputs().slice(-2);
    assert.equal(card.reason, 'too-many-rows');
    assert.equal(card.rows, 9);
    assert.equal(card.alreadyWritten, undefined);
    assert.equal(again.error, 'approval-pending');
    assert.equal(again.waitingDraftId, card.draftId);

    replies = [anthropicTools([one('Veg 1')]), anthropicText('Approve the card first.')];
    assert.equal(await executor.process(await send(big, 'Just add them to stock-schema-mig now.')), 'completed');
    assert.equal(await count(), 5);
    assert.equal(await drafts(big), 1);
    assert.equal(outputs().at(-1).error, 'approval-pending');
    assert.equal(await waitingCards(), 1);
    assert.deepEqual(await requestCards([card.draftId, randomUUID()]), { open: 1, uncounted: 0 });
    assert.deepEqual(await requestCards([]), { open: 0, uncounted: 0 });
    const [first, next] = (await f.store.history(w.id, w.userId, big)).messages
      .map(message => message.tools ?? [])
      .filter(tools => tools.length);
    assert.equal(first.find(tool => tool.tool === 'rows.create.batch').rowDraftId, card.draftId);
    assert.deepEqual(
      first.flatMap(tool => tool.waitingRowDraft ?? []),
      [],
    );
    assert.deepEqual(
      next.flatMap(tool => tool.waitingRowDraft ?? []),
      [{ id: card.draftId, table: 'stock-schema-mig' }],
    );

    const approved = await createAuthoringDrafts(f.runtime).decide(w.id, w.userId, big, card.draftId, {
      commandId: randomUUID(),
      digest: card.digest,
      decision: 'save',
    });
    assert.equal(approved.recordIds.length, 9);
    assert.equal(await waitingCards(), 0);
    assert.deepEqual(await requestCards([card.draftId]), { open: 0, uncounted: 0 });
    assert.equal(await count(), 14);
  });

  await t.test('cards of every kind made by this request are counted until they are decided', async () => {
    const id = await chat();
    replies = [anthropicText('Hello.')];
    assert.equal(await executor.process(await send(id, 'Say hello.')), 'completed');
    const turn = (
      await f.db.platform.query(
        `SELECT t.id,c.owner_membership_id AS membership FROM ${f.table('tf_conversation_turns')} t
          JOIN ${f.table('tf_conversations')} c ON c.id=t.conversation_id WHERE c.id=$1`,
        [id],
      )
    ).rows[0];
    const client = f.db.databaseAdmin;
    const digest = 'a'.repeat(64);
    const insert = async (
      kind,
      { membership = turn.membership, expired = false, label = randomUUID(), age = 120_000 } = {},
    ) => {
      const card = randomUUID();
      const expires = new Date(Date.now() + (expired ? -60_000 : 600_000));
      const created = new Date(Date.now() - age);

      try {
        await client.query('BEGIN');
        await client.query("SET LOCAL session_replication_role='replica'");
        if (kind === 'table')
          await client.query(
            `INSERT INTO ${f.table('tf_table_proposals')} (id,conversation_id,turn_id,membership_id,user_id,input_digest,digest,manifest,expires_at,created_at) VALUES ($1,$2,$3,$4,$5,$6,$6,$9,$7,$8)`,
            [
              card,
              id,
              turn.id,
              membership,
              w.userId,
              digest,
              expires,
              created,
              { plans: [{ input: { kind: 'schema' }, before: null, after: { label } }] },
            ],
          );
        if (kind === 'google')
          await client.query(
            `INSERT INTO ${f.table('tf_google_proposals')} (id,membership_id,user_id,command_id,integration_id,account_id,generation,scopes,required_scopes,operation,digest,expires_at) VALUES ($1,$2,$3,$4,$4,'x',1,'{}','{}','{}',$5,$6)`,
            [card, membership, w.userId, randomUUID(), digest, expires],
          );
        if (kind === 'github')
          await client.query(
            `INSERT INTO ${f.table('tf_github_batches')} (id,membership_id,command_id,account_id,conversation_id,snapshot,digest,expires_at) VALUES ($1,$2,$3,$3,$4,'{}',$5,$6)`,
            [card, membership, randomUUID(), id, digest, expires],
          );
        if (kind === 'skill')
          await client.query(
            `INSERT INTO ${f.table('tf_skill_imports')} (id,membership_id,input,sources,status,expires_at) VALUES ($1,$2,'{}','[]','ready',$3)`,
            [card, membership, expires],
          );
        if (kind === 'api')
          await client.query(
            `INSERT INTO ${f.table('tf_api_calls')} (id,membership_id,origin_kind,conversation_id,turn_id,generation,method,redacted_url,host,request,purpose,digest,timeout_ms,status,expires_at) VALUES ($1,$2,'chat',$3,$4,0,'POST','https://example.com','example.com','{}','Test',$5,1000,'awaiting-approval',$6)`,
            [card, membership, id, turn.id, digest, expires],
          );
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      }
      return card;
    };
    const decide = async (kind, card, decision = 'approve') => {
      try {
        await client.query('BEGIN');
        await client.query("SET LOCAL session_replication_role='replica'");
        if (kind === 'table')
          await client.query(
            `INSERT INTO ${f.table('tf_table_proposal_decisions')} (proposal_id,digest,membership_id,command_id,decision) VALUES ($1,$2,$3,$4,$5)`,
            [card, digest, turn.membership, randomUUID(), decision],
          );
        if (kind === 'google')
          await client.query(
            `INSERT INTO ${f.table('tf_google_decisions')} (proposal_id,membership_id,digest,decision) VALUES ($1,$2,$3,'reject')`,
            [card, turn.membership, digest],
          );
        if (kind === 'github')
          await client.query(
            `INSERT INTO ${f.table('tf_github_batch_decisions')} (batch_id,membership_id,digest,decision) VALUES ($1,$2,$3,'approve')`,
            [card, turn.membership, digest],
          );
        if (kind === 'skill')
          await client.query(`UPDATE ${f.table('tf_skill_imports')} SET status='installed' WHERE id=$1`, [card]);
        if (kind === 'api')
          await client.query(`UPDATE ${f.table('tf_api_calls')} SET status='rejected' WHERE id=$1`, [card]);
        await client.query('COMMIT');
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      }
    };
    for (const kind of ['table', 'google', 'github', 'api', 'skill']) {
      const card = await insert(kind);
      assert.deepEqual(await requestCards([card]), { open: 1, uncounted: 1 }, kind);
      await decide(kind, card);
      assert.deepEqual(await requestCards([card]), { open: 0, uncounted: 0 }, `${kind} decided`);
      const hidden = [await insert(kind, { membership: randomUUID() }), await insert(kind, { expired: true })];
      assert.deepEqual(await requestCards(hidden), { open: 0, uncounted: 0 }, `${kind} hidden or expired`);
    }
    const label = 'Replaced table';
    const first = await insert('table', { label });
    const second = await insert('table', { label, age: 60_000 });
    assert.deepEqual(await requestCards([first, second]), { open: 1, uncounted: 1 });
    await decide('table', second, 'reject');
    assert.deepEqual(await requestCards([first, second]), { open: 1, uncounted: 1 });
    const third = await insert('table', { label, age: 30_000 });
    await decide('table', third);
    assert.deepEqual(await requestCards([first, second, third]), { open: 0, uncounted: 0 });
  });

  await t.test('a reply cannot split a large request into single-row writes', async () => {
    replies = [
      anthropicTools([one('Herb 1')]),
      anthropicTools([one('Herb 2')]),
      anthropicTools([batch(names('Herb', 7).slice(1))]),
      anthropicText('Added one row; one card holds the other six.'),
    ];
    const chatId = await chat();
    assert.equal(await executor.process(await send(chatId, 'Add seven herbs to stock-schema-mig.')), 'completed');
    assert.equal(await count(), 15);
    assert.equal(await drafts(chatId), 1);
    const [first, second, third] = outputs().slice(-3);
    assert.ok(first.id);
    assert.equal(second.error, 'batch-required');
    assert.equal(third.reason, 'too-many-rows');
    assert.equal(third.rows, 6);
    assert.equal(third.alreadyWritten, 1);
  });

  await t.test('rows over the limit across several writes in one reply go to one card', async () => {
    replies = [
      anthropicTools([batch(names('Nut', 3))]),
      anthropicTools([batch(names('Seed', 3))]),
      anthropicText('Added three rows; the rest need approval.'),
    ];
    const split = await chat();
    assert.equal(await executor.process(await send(split, 'Add nuts and seeds to stock-schema-mig.')), 'completed');
    assert.equal(await count(), 18);
    assert.equal(await drafts(split), 1);
    const card = outputs().at(-1);
    assert.equal(card.reason, 'too-many-rows');
    assert.equal(card.alreadyWritten, 3);
    assert.match(card.instruction, /already wrote 3 rows directly, which stay written/);
    const view = await createAuthoringDrafts(f.runtime).read(w.id, w.userId, split, card.draftId);
    assert.equal(view.proposal.written.count, 3);
    assert.deepEqual(
      view.proposal.written.rows.map(row => row.values[item.id].value),
      names('Nut', 3),
    );
    assert.deepEqual(
      view.proposal.input.rows.map(row => row.values[item.id].value),
      names('Seed', 3),
    );
  });
});
