import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { createConversationExecutor } from '@tulipfarm/conversations/runtime';
import { createChatTools, frameworkCallSchema } from '@tulipfarm/agents/tools';
import { TableError } from '@tulipfarm/tables/service-contracts';
import { withOtherTableMatches } from '../../../packages/agents/src/other-table-matches.ts';
import { conversationFixture } from '../../../packages/conversations/test/fixture.ts';
import { createTableWithRows, tableDefinition, textField } from '../../../packages/tables/test/fixture.ts';
import { respondToConversation } from '../src/conversation-responder.ts';
import { completionReply, isCompletionRequest, anthropicTools, anthropicText } from './native-chat-fixture.ts';

test(
  'a chat row search points to a better match in another table the person can read',
  { timeout: 180000 },
  async t => {
    const f = await conversationFixture();
    t.after(() => f.close());
    const w = f.workspace,
      ops = randomUUID(),
      sales = randomUUID();
    await f.db.platform.query(`INSERT INTO ${f.table('tf_teams')}(id,name) VALUES($1,'Ops'),($2,'Sales')`, [
      ops,
      sales,
    ]);
    await f.db.platform.query(`INSERT INTO ${f.table('tf_member_teams')}(membership_id,team_id) VALUES($1,$2)`, [
      w.membershipId,
      ops,
    ]);
    const make = async (label, names, team = ops) => {
      const name = textField('Name');
      const email = textField('Email');
      const table = await createTableWithRows({
        db: f.db,
        workspace: w,
        runtime: f.runtime,
        definition: tableDefinition({ owningTeamId: team, label, fields: [name, email] }),
        records: names.map(value => ({
          id: randomUUID(),
          values: {
            [name.id]: { kind: 'text', value },
            [email.id]: { kind: 'text', value: `${value.toLowerCase().replaceAll(' ', '.')}@example.test` },
          },
        })),
      });
      return { ...table, name };
    };
    const leads = await make('Sales leads', ['Kofi Lopez', 'Elena Jones', 'Kofi Bose', 'Nora Smith']);
    const contacts = await make('Contacts', ['Kofi Jones', 'Kofi Diaz', 'Nora Smith']);
    await make('Board contacts', ['Kofi Jones', 'Zuri Hidden'], sales);
    const old = await make('Old contacts', ['Kofi Jones', 'Omar Archived']);
    await f.db.platform.query(`UPDATE ${f.table('tf_table_catalog')} SET archived_at=now() WHERE id=$1`, [old.tableId]);

    await f.db.platform.query(`UPDATE ${f.table('tf_memberships')} SET role='member' WHERE id=$1`, [w.membershipId]);
    const grant = tableId =>
      f.db.platform.query(
        `INSERT INTO ${f.table('tf_grants')}(team_id,asset_id,permission) VALUES($1,$2,'table.row.read')`,
        [ops, tableId],
      );
    for (const table of [leads, contacts, old]) await grant(table.tableId);

    let replies = [];
    let output;
    let addedSources = [];
    let chat = true;
    let watch = runtime => runtime;
    t.mock.method(globalThis, 'fetch', async (_url, options) =>
      Response.json(isCompletionRequest(JSON.parse(options.body)) ? completionReply('anthropic') : replies.shift()),
    );
    const executor = createConversationExecutor(
      f.runtime,
      input =>
        respondToConversation(
          { provider: 'anthropic', endpoint: 'https://api.anthropic.com/', model: 'fixture', apiKey: 'synthetic' },
          input.messages,
          (call, sources, activity) =>
            input.executeTool(
              call.tool,
              false,
              async context => {
                const { origin, ...rest } = context;
                output = await createChatTools(watch(context.runtime)).invokeWithSources(
                  chat ? { ...rest, origin: { ...origin, sources: [...origin.sources, ...addedSources] } } : rest,
                  call,
                );
                return output;
              },
              sources,
              call,
              activity,
            ),
          undefined,
          undefined,
          false,
          null,
          { priorCalls: input.priorCalls, sources: () => [] },
        ),
      undefined,
      undefined,
      () => assert.fail('No MCP action'),
    );
    const search = async (text, query, table = leads) => {
      output = undefined;
      replies = [
        anthropicTools([
          frameworkCallSchema.parse({
            tool: 'rows.list',
            tableId: table.tableId,
            expectedAppliedRevision: table.revision,
            query: { version: 2, mode: 'rows', ...query },
          }),
        ]),
        anthropicText('Done.'),
      ];
      const chatId = randomUUID();
      await f.store.create(w.id, w.userId, { chatId, commandId: randomUUID() });
      const sent = await f.store.send(w.id, w.userId, chatId, {
        messageId: randomUUID(),
        commandId: randomUUID(),
        model: 'claude-sonnet',
        parts: [{ kind: 'text', text }],
      });
      assert.equal(
        await executor.process({ workspaceId: w.id, conversationId: chatId, turnId: sent.turnId, generation: 0 }),
        'completed',
      );
      assert.ok(output, 'the row search ran');
      return output;
    };
    const found = ({ result }) =>
      (result.otherTables?.tables ?? []).map(item => [item.table, item.rows.map(row => row.text)]);
    const sourceTables = ({ sources }) =>
      sources
        .filter(source => source.kind === 'table-rows')
        .map(source => source.tableId)
        .sort();
    const move = 'Move Kofi Jones to Qualified and give Mia a task to call him tomorrow.';
    const inContacts = [['Contacts', ['Kofi Jones']]];

    await t.test('a first-name search with near matches still shows the full match elsewhere', async () => {
      const listed = await search(move, { search: 'Kofi' });
      assert.equal(listed.result.records.length, 2);
      assert.deepEqual(found(listed), inContacts);
      assert.deepEqual(
        [listed.result.otherTables.tables[0].tableId, listed.result.otherTables.tables[0].appliedRevision],
        [contacts.tableId, contacts.revision],
      );
      assert.deepEqual(sourceTables(listed), [leads.tableId, contacts.tableId].sort());
      assert.deepEqual(found(await search(move, { search: 'Jones' })), inContacts);
    });

    await t.test('an empty search or exact filter shows it too', async () => {
      assert.deepEqual(found(await search(move, { search: 'Kofi Jones' })), inContacts);
      const where = { kind: 'rule', fieldId: leads.name.id, op: 'eq', values: ['Kofi Jones'] };
      assert.deepEqual(found(await search(move, { where })), inContacts);
    });

    await t.test('tables the person cannot read and archived tables are never mentioned', async () => {
      for (const name of ['Zuri Hidden', 'Omar Archived']) {
        const listed = await search(`Find ${name}`, { search: name });
        assert.equal('otherTables' in listed.result, false);
        assert.deepEqual(sourceTables(listed), [leads.tableId]);
      }
      const listed = await search(move, { search: 'Kofi' });
      assert.doesNotMatch(JSON.stringify(listed), /Board contacts|Old contacts/);
    });

    await t.test('nothing is added when this table already has as good a match', async () => {
      assert.deepEqual(found(await search('Move Nora Smith to Qualified.', { search: 'Nora' })), []);
      assert.deepEqual(found(await search(move, { search: 'Kofi' }, contacts)), []);
    });

    await t.test('a list without a search term and a later page add nothing', async () => {
      assert.deepEqual(found(await search(move, {})), []);
      const first = await search(move, { search: 'Kofi', limit: 1 });
      assert.deepEqual(found(first), inContacts);
      assert.deepEqual(found(await search(move, { search: 'Kofi', limit: 1, after: first.result.nextCursor })), []);
    });

    await t.test('a shared Slack turn only hears about tables it has already read', async () => {
      addedSources = [{ kind: 'shared-slack-turn', eventId: randomUUID() }];
      assert.deepEqual(found(await search(move, { search: 'Kofi' })), []);
      addedSources.push({ kind: 'table-rows', tableId: contacts.tableId, revision: contacts.revision });
      assert.deepEqual(found(await search(move, { search: 'Kofi' })), inContacts);
      addedSources = [];
    });

    await t.test('a call from outside chat keeps its result', async () => {
      chat = false;
      const listed = await search(move, { search: 'Kofi' });
      assert.equal('otherTables' in listed.result, false);
      assert.deepEqual(sourceTables(listed), [leads.tableId]);
    });

    await t.test('a table that changes during the extra lookup never costs the person their search', async () => {
      chat = true;
      const listed = await search(move, { search: 'Kofi' });
      const { otherTables, ...page } = listed.result;
      assert.ok(otherTables);
      const visible = [leads, contacts].map(table => ({
        id: table.tableId,
        revision: table.revision,
        recordCount: '3',
        definition: {
          label: table === leads ? 'Sales leads' : 'Contacts',
          fields: [{ id: table.name.id, kind: 'text' }],
        },
      }));
      const chatId = randomUUID();
      await f.store.create(w.id, w.userId, { chatId, commandId: randomUUID() });
      const actor = { workspaceId: w.id, userId: w.userId, membershipId: w.membershipId, authorizationVersion: '1' };
      const row = (table, value) => ({
        ...page.records[0],
        id: randomUUID(),
        values: { [table.name.id]: { kind: 'text', value } },
      });
      const lookup = (queryRecords, definitions = async () => ({ tables: visible })) =>
        withOtherTableMatches(
          { runtime: f.runtime, records: { queryRecords }, tables: { definitions } },
          w.id,
          actor,
          { conversationId: chatId, sources: [] },
          { tableId: leads.tableId, query: { search: 'Kofi' } },
          page,
        );
      const answers = (_workspaceId, _actor, tableId) => ({
        ...page,
        records: tableId === leads.tableId ? [row(leads, 'Kofi Lopez')] : [row(contacts, 'Kofi Jones')],
      });
      const gone = () => {
        throw new TableError('table-not-found', 404);
      };
      assert.deepEqual(await lookup(async () => gone()), page);
      assert.deepEqual(
        await lookup(async (...args) => (args[2] === contacts.tableId ? gone() : answers(...args))),
        page,
      );
      assert.deepEqual(
        await lookup(
          async (...args) => answers(...args),
          async () => gone(),
        ),
        page,
      );
      const stale = { error: 'stale-revision' };
      assert.deepEqual(
        await lookup(async (...args) => (args[2] === leads.tableId ? stale : answers(...args))),
        page,
        'without a score for the searched table, no other table is called better',
      );
      const defect = Object.assign(new Error('column does not exist'), { code: '42703' });
      await assert.rejects(
        lookup(async () => {
          throw defect;
        }),
        defect,
      );
    });

    await t.test('a table the person loses during the search is left out, and the search still answers', async () => {
      let revoked = false;
      watch = runtime => ({
        ...runtime,
        transaction: async (...args) => {
          const value = await runtime.transaction(...args);
          if (!revoked && JSON.stringify(value)?.includes('kofi.jones@example.test')) {
            revoked = true;
            await f.db.platform.query(`DELETE FROM ${f.table('tf_grants')} WHERE asset_id=$1`, [contacts.tableId]);
          }
          return value;
        },
      });
      const listed = await search(move, { search: 'Kofi' });
      watch = runtime => runtime;
      assert.equal(revoked, true);
      assert.equal(listed.result.records.length, 2);
      assert.equal('otherTables' in listed.result, false);
      assert.deepEqual(sourceTables(listed), [leads.tableId]);
      await grant(contacts.tableId);
    });
  },
);
