import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { fixture, connect } from '../../workspace-storage/test/integration/fixture.ts';
import { createWorkspaceRuntime } from '@tulipfarm/workspace-storage/runtime';
import { inTransaction } from '@tulipfarm/workspace-storage/provisioning';
import { workspaceTableMigrations } from '@tulipfarm/workspaces/table-migrations';
import { createGeneration, activateGeneration } from '@tulipfarm/tables/store';
import { createTableService } from '@tulipfarm/tables/service';
import { createTableExecution, createTablePublication, executionCompatibility } from '@tulipfarm/tables/execution';
import { tableExecutionAccess } from '../../../apps/worker/src/table-access.ts';
import { createTableProposalDecisions, createTableProposals } from '@tulipfarm/tables/proposals';
import { importWorkbook, importObjectFixture } from '../../tables/test/import-object-fixture.ts';
import { createChatTools } from '../src/tools.ts';
import { AccessDenied } from '@tulipfarm/access';
import { withFileSources } from '@tulipfarm/conversations/file-references';
import { createFiles } from '@tulipfarm/files';
import { createChatTableProposals, tableProposalOptions } from '../src/table-proposals.ts';
import { requireTableSources, requireTableImportReference } from '../src/table-sources.ts';
import { tableDefinitionMessages } from '@tulipfarm/tables/definition';
import { tableProposalRules } from '@tulipfarm/tables/proposal-contracts';
import { tableProposalInputSchema } from '../src/tools-catalog.ts';
import { conversationFixture } from '../../conversations/test/fixture.ts';
import { tableDefinition, textField } from '../../tables/test/fixture.ts';
import { createConversationExecutor } from '@tulipfarm/conversations/runtime';
import { createTableReplyUpdates } from '@tulipfarm/conversations/table-updates';
import { conversationStreamKey, readConversationStreamAfter } from '@tulipfarm/workspace-storage/realtime';
import { createActionReviewService } from '@tulipfarm/workspaces/action-review';

test('direct private Bud saves every requested table in Auto and honors a saved table review rule', async t => {
  const f = await conversationFixture();
  t.after(() => f.close());
  await f.db.platform.query(`UPDATE ${f.table('tf_action_review')} SET mode='auto' WHERE id=1`);
  const { workspace: w, runtime } = f;
  const actor = { kind: 'human', userId: w.userId, membershipId: w.membershipId };
  const team = (await f.db.platform.query(`SELECT id FROM ${f.table('tf_teams')} WHERE name='_everyone'`)).rows[0].id;
  await f.db.platform.query(`UPDATE ${f.table('tf_soul_head')} SET revision=$1 WHERE id=1`, ['a'.repeat(40)]);
  const tools = createChatTools(runtime, { privateBud: { link: async (_, kind, id) => `/test/${kind}/${id}` } });
  async function request(text, who = actor) {
    const conversationId = randomUUID();
    await f.store.create(w.id, who.userId, { chatId: conversationId, commandId: randomUUID() });
    const { turnId } = await f.store.send(w.id, who.userId, conversationId, {
      model: 'gpt-astra',
      messageId: randomUUID(),
      commandId: randomUUID(),
      parts: [{ kind: 'text', text }],
    });
    const target = tableDefinition({ owningTeamId: team, label: 'Orders' });
    const invoke = async (label = target.label, callId = randomUUID()) =>
      (
        await tools.invokeWithSources(
          { workspaceId: w.id, actor, callId, origin: { conversationId, turnId, sources: [] } },
          {
            tool: 'tables.propose',
            input: JSON.stringify({
              plans: [
                {
                  kind: 'schema',
                  tableId: target.id,
                  expectedRevision: null,
                  dependsOn: [],
                  target: { ...target, label },
                  transforms: { outputs: [] },
                },
              ],
            }),
          },
        )
      ).result;
    return { invoke, target, origin: { conversationId, turnId, sources: [] } };
  }
  const direct = await request('Create a table named Orders.');
  const callId = randomUUID();
  const queued = await direct.invoke('Orders', callId);
  assert.equal(queued.status, 'saving');
  assert.equal(queued.decision, 'workspace-policy');
  assert.equal(queued.url, undefined);
  assert.deepEqual(await direct.invoke(), queued);
  assert.equal((await direct.invoke('Orders revised', callId)).error, 'idempotency-conflict');
  const related = [
    tableDefinition({ owningTeamId: team, label: 'Suppliers' }),
    tableDefinition({ owningTeamId: team, label: 'Shipments' }),
  ];
  const many = (
    await tools.invokeWithSources(
      { workspaceId: w.id, actor, callId: randomUUID(), origin: direct.origin },
      {
        tool: 'tables.propose',
        input: JSON.stringify({
          plans: related.map(target => ({
            kind: 'schema',
            tableId: target.id,
            expectedRevision: null,
            dependsOn: [],
            target,
            transforms: { outputs: [] },
          })),
        }),
      },
    )
  ).result;
  assert.equal(many.status, 'saving', JSON.stringify(many));
  assert.equal(many.decision, 'workspace-policy');
  assert.deepEqual([...many.tableIds].sort(), related.map(target => target.id).sort());
  const advance = createTableExecution({
    ...tableExecutionAccess,
    resolveMigrationCredential: async () => f.db.login(w, 'migration'),
  });
  const commits = ['b', 'd', 'e'].map(digit => digit.repeat(40));
  const publish = createTablePublication({
    runtime,
    ...tableExecutionAccess,
    prepareRevision: async input => ({
      commit: commits.shift(),
      parentCommit: input.expectedParentCommit,
      bundle: { key: `test/${input.commandId}`, sha256: 'c'.repeat(64) },
      projection: { definition: input.definition },
    }),
  });
  const changeState = async () =>
    (await tools.reviewCards(w.id, actor, direct.origin.conversationId, [{ kind: 'table', id: queued.id }]))[0];
  assert.equal((await changeState()).status, 'running');
  for (const id of [queued.id, many.id]) {
    let state;
    for (let i = 0; i < 20 && state !== 'completed' && state !== 'blocked'; i++) {
      state = await advance(w.id, id);
      if (state === 'publish') await publish(w.id, id);
    }
    assert.equal(state, 'completed');
  }
  const settledState = await changeState();
  assert.equal(settledState.status, 'completed');
  assert.equal(settledState.createsTable, true);
  assert.equal(
    (
      await f.db.platform.query(
        `SELECT id FROM ${f.table('tf_table_catalog')} WHERE id=ANY($1::uuid[]) AND applied_revision IS NOT NULL`,
        [[direct.target.id, ...related.map(target => target.id)]],
      )
    ).rowCount,
    3,
  );
  assert.equal(
    (await (await request('Show me what a table named Orders would look like.')).invoke()).status,
    'pending',
  );
  const autoMode = mode => f.db.platform.query(`UPDATE ${f.table('tf_action_review')} SET mode=$1 WHERE id=1`, [mode]);
  const change = async (kind, plan = {}) => {
    const { origin } = await request(`Please ${kind} Suppliers.`);
    return (
      await tools.invokeWithSources(
        { workspaceId: w.id, actor, callId: randomUUID(), origin },
        {
          tool: 'tables.propose',
          input: JSON.stringify({
            plans: [
              {
                kind,
                tableId: related[0].id,
                dependsOn: [],
                expectedRevision: (
                  await f.db.platform.query(`SELECT applied_revision FROM ${f.table('tf_table_catalog')} WHERE id=$1`, [
                    related[0].id,
                  ])
                ).rows[0].applied_revision,
                ...plan,
              },
            ],
          }),
        },
      )
    ).result;
  };
  const settle = async id => {
    for (let i = 0; i < 20; i++) {
      const state = await advance(w.id, id);
      if (state === 'completed' || state === 'blocked') return state;
    }
  };
  const added = () => ({
    changes: [
      {
        kind: 'create',
        recordId: randomUUID(),
        expectedToken: null,
        values: { [related[0].fields[0].id]: { kind: 'text', value: 'Willow' } },
      },
    ],
  });
  for (const [kind, plan] of [['records', added()], ['archive'], ['restore']]) {
    const saved = await change(kind, plan);
    assert.equal(saved.status, 'saving', `${kind} ${JSON.stringify(saved)}`);
    assert.equal(await settle(saved.id), 'completed', kind);
  }
  const interrupted = await change('records', added());
  await autoMode('legacy');
  assert.notEqual(await settle(interrupted.id), 'completed');
  for (const [kind, plan] of [['records', added()], ['archive']])
    assert.equal((await change(kind, plan)).status, 'pending', kind);
  await autoMode('auto');

  const settings = createActionReviewService({ runtime });
  async function addRow(value, table = direct.target, revision = 'b'.repeat(40), who = actor) {
    const { origin } = await request(`Can you add ${value} to ${table.label}?`, who);
    const callId = randomUUID();
    await f.db.platform.query(
      `INSERT INTO ${f.table('tf_conversation_tool_calls')}(id,conversation_id,turn_id,sequence,tool,status) VALUES ($1,$2,$3,1,'rows.create','running')`,
      [callId, origin.conversationId, origin.turnId],
    );
    return (
      await tools.invokeWithSources(
        { workspaceId: w.id, actor: who, callId, origin },
        {
          tool: 'rows.create',
          tableId: table.id,
          expectedAppliedRevision: revision,
          values: { [table.fields[0].id]: { kind: 'text', value } },
        },
      )
    ).result;
  }
  assert.ok((await addRow('Acme')).id);
  const member = { kind: 'human', userId: randomUUID(), membershipId: randomUUID() };
  const crew = randomUUID();
  await f.db.platform.query(`INSERT INTO ${f.table('tf_memberships')}(id,user_id,role) VALUES($1,$2,'member')`, [
    member.membershipId,
    member.userId,
  ]);
  await f.db.platform.query(`INSERT INTO ${f.table('tf_teams')}(id,name) VALUES($1,'Crew')`, [crew]);
  await f.db.platform.query(`INSERT INTO ${f.table('tf_member_teams')}(membership_id,team_id) VALUES($1,$2)`, [
    member.membershipId,
    crew,
  ]);
  for (const table of related) {
    await f.db.platform.query(
      `INSERT INTO ${f.table('tf_grants')}(team_id,asset_id,permission) VALUES($1,$2,'table.row.create'),($1,$2,'table.row.read')`,
      [crew, table.id],
    );
    const { applied_revision: revision } = (
      await f.db.platform.query(`SELECT applied_revision FROM ${f.table('tf_table_catalog')} WHERE id=$1`, [table.id])
    ).rows[0];
    for (const [writer, value] of [
      [actor, 'Pine'],
      [member, 'Birch'],
    ]) {
      const row = await addRow(value, table, revision, writer);
      assert.ok(row.id, JSON.stringify(row));
      for (const reader of [actor, member]) {
        const { origin } = await request(`Show ${value}.`, reader);
        const { result } = await tools.invokeWithSources(
          { workspaceId: w.id, actor: reader, callId: randomUUID(), origin },
          { tool: 'rows.get', tableId: table.id, expectedAppliedRevision: revision, recordId: row.id },
        );
        assert.deepEqual(result.values[table.fields[0].id], { kind: 'text', value }, JSON.stringify(result));
      }
    }
  }
  const { revision } = await settings.snapshot(w.id, w.userId);
  const authoring = await settings.save(w.id, w.userId, {
    mode: 'ask',
    expectedRevision: revision,
    actions: ['create-table', 'create-agent'],
  });
  assert.ok((await addRow('Maple')).id);
  assert.equal((await (await request('Create a table named Orders.')).invoke()).status, 'pending');
  await settings.save(w.id, w.userId, {
    mode: 'ask',
    expectedRevision: authoring.revision,
    actions: ['create-row'],
  });
  assert.ok((await addRow('Elm')).draftId);
  assert.equal(
    (
      await f.db.platform.query(
        `SELECT call_id FROM ${f.table('tf_action_review_receipts')} WHERE action='create-table'`,
      )
    ).rowCount,
    6,
  );
  assert.equal(
    (await f.db.platform.query(`SELECT proposal_id FROM ${f.table('tf_table_proposal_decisions')}`)).rowCount,
    0,
  );
});

test('a CSV saved to Files by the agent imports into the table created in the same chat', async t => {
  const f = await conversationFixture();
  t.after(() => f.close());
  await f.db.platform.query(`UPDATE ${f.table('tf_action_review')} SET mode='auto' WHERE id=1`);
  const { workspace: w } = f;
  const runtime = withFileSources(f.runtime);
  const actor = { kind: 'human', userId: w.userId, membershipId: w.membershipId };
  const other = { kind: 'human', userId: `user-${randomUUID()}`, membershipId: randomUUID() };
  await f.db.platform.query(`INSERT INTO ${f.table('tf_memberships')}(id,user_id,role) VALUES($1,$2,'member')`, [
    other.membershipId,
    other.userId,
  ]);
  const team = (await f.db.platform.query(`SELECT id FROM ${f.table('tf_teams')} WHERE name='_everyone'`)).rows[0].id;
  await f.db.platform.query(`UPDATE ${f.table('tf_soul_head')} SET revision=$1 WHERE id=1`, ['a'.repeat(40)]);
  const objects = new Map();
  const store = {
    putIfAbsent: async (key, bytes) => {
      if (!objects.has(key)) objects.set(key, Buffer.from(bytes));
    },
    read: async key => Buffer.from(objects.get(key)),
  };
  const files = createFiles(runtime, store);
  const tools = createChatTools(runtime, {
    objects: { attachments: store, snapshots: store },
    privateBud: { link: async (_, kind, id) => `/test/${kind}/${id}` },
  });
  const advance = createTableExecution({
    ...tableExecutionAccess,
    resolveMigrationCredential: async () => f.db.login(w, 'migration'),
  });
  const publish = createTablePublication({
    runtime,
    ...tableExecutionAccess,
    prepareRevision: async input => ({
      commit: createHash('sha1').update(input.commandId).digest('hex'),
      parentCommit: input.expectedParentCommit,
      bundle: { key: `test/${input.commandId}`, sha256: 'c'.repeat(64) },
      projection: { definition: input.definition },
    }),
  });
  const apply = async id => {
    for (let i = 0; i < 40; i++) {
      const state = await advance(w.id, id);
      if (state === 'publish') await publish(w.id, id);
      else if (state !== 'more' && state !== 'wait') return state;
    }
    return 'unfinished';
  };
  const reviewOptions = tableProposalOptions(f.runtime, { attachments: store, snapshots: store });
  const reviews = createTableProposals(reviewOptions);
  const decisions = createTableProposalDecisions({
    ...reviewOptions,
    resolveConfirmationCredential: async () => f.db.login(w, 'confirmation'),
  });
  const conversationId = randomUUID();
  await f.store.create(w.id, w.userId, { chatId: conversationId, commandId: randomUUID() });
  let turnId;
  const say = async text => {
    if (turnId) {
      const responseId = randomUUID();
      await f.db.platform.query(
        `WITH next AS (UPDATE ${f.table('tf_conversations')} SET next_message_sequence=next_message_sequence+1 WHERE id=$2 RETURNING next_message_sequence-1 AS sequence)
         INSERT INTO ${f.table('tf_conversation_messages')}(id,conversation_id,sequence,author_kind) SELECT $1,$2,sequence,'assistant' FROM next`,
        [responseId, conversationId],
      );
      await f.db.platform.query(
        `UPDATE ${f.table('tf_conversation_turns')} SET status='completed',lease_until=NULL,response_message_id=$2 WHERE id=$1`,
        [turnId, responseId],
      );
    }
    ({ turnId } = await f.store.send(w.id, w.userId, conversationId, {
      model: 'gpt-astra',
      messageId: randomUUID(),
      commandId: randomUUID(),
      parts: [{ kind: 'text', text }],
    }));
  };
  let sources = [];
  const call = async input => {
    const output = await tools.invokeWithSources(
      { workspaceId: w.id, actor, callId: randomUUID(), origin: { conversationId, turnId, sources } },
      input,
    );
    if (input.tool === 'tables.import.file') sources = output.sources;
    return output.result;
  };
  const propose = plans => call({ tool: 'tables.propose', input: JSON.stringify({ plans }) });
  const csv = rows => Buffer.from(`Variety,Breeder\n${rows.join('\n')}\n`);
  const save = async (who, name, rows) => {
    const id = randomUUID();
    await files.createDerived(w.id, who.userId, id, { name, parentId: null, mediaType: 'text/csv' }, csv(rows));
    return id;
  };
  const prepare = (fileId, extra = {}) =>
    call({
      tool: 'tables.import.file',
      ...(fileId ? { fileId } : {}),
      ...extra,
      selection: JSON.stringify({
        format: 'csv',
        delimiter: ',',
        header: { kind: 'row', row: 1 },
        conversions: {},
        empty: 'null',
      }),
    });
  const fields = [textField('Variety'), textField('Breeder')];
  const seeds = {
    ...tableDefinition({ owningTeamId: team, label: 'Seeds', fields }),
    uniqueKeys: [{ id: randomUUID(), fieldIds: [fields[0].id], nulls: 'distinct' }],
  };
  const create = target => ({
    kind: 'schema',
    tableId: target.id,
    expectedRevision: null,
    dependsOn: [],
    target,
    transforms: { outputs: [] },
  });
  const revision = async id =>
    (await f.db.platform.query(`SELECT applied_revision FROM ${f.table('tf_table_catalog')} WHERE id=$1`, [id])).rows[0]
      .applied_revision;
  const load = async (target, reference) => ({
    kind: 'import',
    tableId: target.id,
    dependsOn: [],
    expectedRevision: await revision(target.id),
    reference,
    matchFieldIds: [target.fields[0].id],
    mappings: target.fields.map(field => ({ sourceColumn: field.label, fieldId: field.id })),
  });
  const rowCount = async target => {
    const { rows } = await f.db.platform.query(
      `SELECT physical_table FROM ${f.table('tf_table_catalog')} WHERE id=$1`,
      [target.id],
    );
    return (await f.db.platform.query(`SELECT count(*)::int AS count FROM ${f.table(rows[0].physical_table)}`)).rows[0]
      .count;
  };

  await say('Build me a catalogue of the seeds in this list.');
  const created = await propose([create(seeds)]);
  assert.equal(created.status, 'saving', JSON.stringify(created));
  assert.equal(await apply(created.id), 'completed');

  await t.test('the file is prepared by its file ID, proposed, and its rows are written', async () => {
    const fileId = await save(actor, 'seeds.csv', ['Tulip Sunrise,Green Acre', 'Poppy Red,Hill Farm']);
    const prepared = await prepare(fileId);
    assert.equal(prepared.kind, 'stored-file', JSON.stringify(prepared));
    assert.equal(prepared.fileId, fileId);
    assert.deepEqual(prepared.columns, ['Variety', 'Breeder']);
    assert.deepEqual(
      sources.map(source => [source.kind, source.fileId]),
      [['library-file', fileId]],
    );
    const { fileId: id, contentDigest } = prepared;
    const proposal = await propose([await load(seeds, { kind: 'stored-file', fileId: id, contentDigest })]);
    assert.ok(['saving', 'pending'].includes(proposal.status), JSON.stringify(proposal));
    if (proposal.status === 'pending')
      await decisions.decide(w.id, w.userId, conversationId, proposal.id, {
        digest: proposal.digest,
        commandId: randomUUID(),
        decision: 'approve',
      });
    assert.equal(await apply(proposal.id), 'completed');
    assert.equal(await rowCount(seeds), 2);
  });

  await t.test('the person can open and approve an import that waits for review', async () => {
    const before = await rowCount(seeds);
    const waiting = async name => {
      const fileId = await save(actor, name, [`${name},Green Acre`]);
      const { contentDigest } = await prepare(fileId);
      const plan = await load(seeds, { kind: 'stored-file', fileId, contentDigest });
      const origin = { conversationId, turnId, sources: [{ kind: 'private-conversation', conversationId }] };
      return { fileId, ...(await reviews.propose(w.id, actor, randomUUID(), origin, { plans: [plan] })) };
    };
    const approve = proposal =>
      decisions.decide(w.id, w.userId, conversationId, proposal.id, {
        digest: proposal.digest,
        commandId: randomUUID(),
        decision: 'approve',
      });
    const proposal = await waiting('review.csv');
    assert.equal(proposal.status, 'pending');
    assert.equal((await reviews.read(w.id, w.userId, conversationId, proposal.id)).manifest.plans[0].effectCount, 1);
    assert.deepEqual(await reviews.outcome(w.id, w.userId, conversationId, proposal.id), { kind: 'proposal' });
    await approve(proposal);
    assert.equal(await apply(proposal.id), 'completed');
    assert.equal(await rowCount(seeds), before + 1);

    const lost = await waiting('lost.csv');
    await f.db.platform.query(`UPDATE ${f.table('tf_files')} SET trashed_at=now() WHERE id=$1`, [lost.fileId]);
    await assert.rejects(approve(lost));
    assert.equal(await rowCount(seeds), before + 1);
    sources = [];
  });

  await t.test('a file ID the agent put in attachmentId still prepares that file', async () => {
    const fileId = await save(actor, 'more.csv', ['Dune,Frank Herbert']);
    const prepared = await prepare(undefined, { attachmentId: fileId, contentDigest: 'f'.repeat(64) });
    assert.equal(prepared.fileId, fileId, JSON.stringify(prepared));
  });

  await t.test('a private, trashed or invented file is refused the same way', async () => {
    const theirs = await save(other, 'private.csv', ['Secret,Nobody']);
    const gone = await save(actor, 'gone.csv', ['Old,Nobody']);
    await f.db.platform.query(`UPDATE ${f.table('tf_files')} SET trashed_at=now() WHERE id=$1`, [gone]);
    const refusals = [];
    for (const id of [theirs, gone, randomUUID()]) refusals.push(await prepare(id));
    for (const refusal of refusals) {
      assert.equal(refusal.code, 'file-not-found');
      assert.deepEqual(refusal, refusals[0]);
    }
  });

  await t.test('a file changed or lost after it was prepared cannot be proposed', async () => {
    for (const change of [`sha256=repeat('d',64)`, 'trashed_at=now()']) {
      const fileId = await save(actor, 'changing.csv', ['Tulip Sunrise,Green Acre']);
      const { contentDigest } = await prepare(fileId);
      const plan = await load(seeds, { kind: 'stored-file', fileId, contentDigest });
      await f.db.platform.query(`UPDATE ${f.table('tf_files')} SET ${change} WHERE id=$1`, [fileId]);
      const outcome = await propose([plan]).then(
        result => result.status ?? 'refused',
        () => 'refused',
      );
      assert.equal(outcome, 'refused', change);
    }
    sources = [];
  });

  await t.test('losing the file after the import is queued stops the rows', async () => {
    const before = await rowCount(seeds);
    const fileId = await save(actor, 'queued.csv', ['Ulysses,James Joyce']);
    const { contentDigest } = await prepare(fileId);
    const proposal = await propose([await load(seeds, { kind: 'stored-file', fileId, contentDigest })]);
    assert.ok(['saving', 'pending'].includes(proposal.status), JSON.stringify(proposal));
    if (proposal.status === 'pending')
      await decisions.decide(w.id, w.userId, conversationId, proposal.id, {
        digest: proposal.digest,
        commandId: randomUUID(),
        decision: 'approve',
      });
    await f.db.platform.query(`UPDATE ${f.table('tf_files')} SET trashed_at=now() WHERE id=$1`, [fileId]);
    assert.notEqual(await apply(proposal.id).catch(() => 'refused'), 'completed');
    assert.equal(await rowCount(seeds), before);
    sources = [];
  });

  await t.test('rows never go to the created table when the person names another one', async () => {
    const toolTable = tableDefinition({ owningTeamId: team, label: 'Tools', fields: [textField('Variety')] });
    const paste = tableId =>
      call({
        tool: 'tables.import.paste',
        tableId,
        csv: 'Variety,Breeder\nAster Blue,Green Acre\n',
      });
    const added = await propose([create(toolTable)]);
    assert.equal(await apply(added.id), 'completed');
    await say('Carry on.');
    assert.notEqual((await paste(seeds.id)).error, 'table-not-found');
    await say('Now load these into tools.');
    assert.equal((await paste(seeds.id)).error, 'table-not-found');
    await say('Import this list into Records.');
    assert.equal((await paste(seeds.id)).error, 'table-not-found');
  });
});

test('a finished reply reports how its table change ended', async t => {
  const f = await conversationFixture();
  t.after(() => f.close());
  await f.db.platform.query(`UPDATE ${f.table('tf_action_review')} SET mode='auto' WHERE id=1`);
  const { workspace: w, runtime } = f;
  const admin = { kind: 'human', userId: w.userId, membershipId: w.membershipId };
  const member = { kind: 'human', userId: randomUUID(), membershipId: randomUUID() };
  const team = randomUUID();
  await f.db.platform.query(`INSERT INTO ${f.table('tf_memberships')}(id,user_id,role) VALUES($1,$2,'member')`, [
    member.membershipId,
    member.userId,
  ]);
  await f.db.platform.query(`INSERT INTO ${f.table('tf_teams')}(id,name) VALUES($1,'Crew')`, [team]);
  await f.db.platform.query(`INSERT INTO ${f.table('tf_member_teams')}(membership_id,team_id) VALUES($1,$3),($2,$3)`, [
    member.membershipId,
    admin.membershipId,
    team,
  ]);
  await f.db.platform.query(
    `INSERT INTO ${f.table('tf_grants')}(team_id,asset_id,permission) VALUES($1,$1,'table.create')`,
    [team],
  );
  await f.db.platform.query(`UPDATE ${f.table('tf_soul_head')} SET revision=$1 WHERE id=1`, ['a'.repeat(40)]);
  const tools = createChatTools(runtime, { privateBud: { link: async (_, kind, id) => `/test/${kind}/${id}` } });
  const advance = createTableExecution({
    ...tableExecutionAccess,
    resolveMigrationCredential: async () => f.db.login(w, 'migration'),
  });
  const publish = createTablePublication({
    runtime,
    ...tableExecutionAccess,
    prepareRevision: async input => ({
      commit: createHash('sha1').update(input.commandId).digest('hex'),
      parentCommit: input.expectedParentCommit,
      bundle: { key: `test/${input.commandId}`, sha256: 'c'.repeat(64) },
      projection: { definition: input.definition },
    }),
  });
  const settle = createTableReplyUpdates(runtime);
  const apply = async id => {
    for (let i = 0; i < 20; i++) {
      const state = await advance(w.id, id);
      if (state === 'completed' || state === 'blocked') return state;
      if (state === 'publish') await publish(w.id, id);
    }
  };
  const stale = 'It was queued, but publication is unconfirmed. Please try again later.';
  const finished = 'Update: the table change has now finished.';
  const failed = 'Update: the table change failed. Check its card for details.';
  const partly = 'Update: the table change only partly finished. Check its card for details.';
  const unfinished = 'Update: the table change has not finished yet. Check its card for its current state.';
  const notices = async conversationId => {
    await delay(20);
    return (await readConversationStreamAfter(conversationStreamKey(w.id, conversationId), '0')).length;
  };
  const join = () =>
    f.db.platform.query(`INSERT INTO ${f.table('tf_member_teams')}(membership_id,team_id) VALUES($1,$2)`, [
      member.membershipId,
      team,
    ]);
  const leave = () =>
    f.db.platform.query(`DELETE FROM ${f.table('tf_member_teams')} WHERE membership_id=$1`, [member.membershipId]);
  const ask = async (who, labels, during = async () => ({}), status = 'saving', together = false) => {
    const conversationId = randomUUID();
    await f.store.create(w.id, who.userId, { chatId: conversationId, commandId: randomUUID() });
    const { turnId } = await f.store.send(w.id, who.userId, conversationId, {
      model: 'gpt-astra',
      messageId: randomUUID(),
      commandId: randomUUID(),
      parts: [{ kind: 'text', text: `Create ${labels.join(' and ')}.` }],
    });
    const saved = [];
    const outcome = await createConversationExecutor(runtime, async () => {
      for (const group of together ? [labels] : labels.map(label => [label])) {
        const targets = group.map(label => tableDefinition({ owningTeamId: team, label }));
        const { result } = await tools.invokeWithSources(
          { workspaceId: w.id, actor: who, callId: randomUUID(), origin: { conversationId, turnId, sources: [] } },
          {
            tool: 'tables.propose',
            input: JSON.stringify({
              plans: targets.map(target => ({
                kind: 'schema',
                tableId: target.id,
                expectedRevision: null,
                dependsOn: [],
                target,
                transforms: { outputs: [] },
              })),
            }),
          },
        );
        assert.equal(result.status, status, JSON.stringify(result));
        saved.push({
          id: result.id,
          digest: result.digest,
          link: `[Open ${group[0]}](/test/tables/${targets[0].id})`,
          links: targets.map((target, index) => `[Open ${group[index]}](/test/tables/${target.id})`),
        });
      }
      return { text: stale, sources: [], ...(await during(saved, conversationId)) };
    }).process({ workspaceId: w.id, conversationId, turnId, generation: 0 });
    assert.equal(outcome, 'completed');
    const parts = async () =>
      (await f.store.history(w.id, who.userId, conversationId)).messages.at(-1).parts.map(part => part.text);
    return { saved, parts, conversationId };
  };

  for (const [who, label] of [
    [admin, 'Orders'],
    [member, 'Suppliers'],
  ]) {
    const { saved, parts } = await ask(who, [label]);
    await settle(w.id, saved[0].id);
    assert.deepEqual(await parts(), [stale], 'a running change is not called done');
    assert.equal(await apply(saved[0].id), 'completed');
    await settle(w.id, saved[0].id);
    assert.deepEqual(await parts(), [stale, finished, saved[0].link]);
    await settle(w.id, saved[0].id);
    assert.deepEqual(await parts(), [stale, finished, saved[0].link], 'a retry adds nothing');
  }

  const pair = await ask(admin, ['Pets', 'Owners']);
  assert.equal(await apply(pair.saved[0].id), 'completed');
  await settle(w.id, pair.saved[0].id);
  assert.deepEqual(await pair.parts(), [stale], 'one table is still being created');
  assert.equal(await apply(pair.saved[1].id), 'completed');
  await settle(w.id, pair.saved[1].id);
  assert.deepEqual(await pair.parts(), [stale, finished, ...pair.saved.map(item => item.link)]);

  const late = await ask(admin, ['Visits'], async ([item]) => {
    assert.equal(await apply(item.id), 'completed');
    return { savingTables: [item.id] };
  });
  assert.deepEqual(await late.parts(), [stale, finished, late.saved[0].link], 'finished while the reply was saved');
  await settle(w.id, late.saved[0].id);
  assert.deepEqual(await late.parts(), [stale, finished, late.saved[0].link]);

  const told = await ask(admin, ['Rooms'], async ([item]) => {
    assert.equal(await apply(item.id), 'completed');
    await f.db.platform.query(
      `UPDATE ${f.table('tf_table_proposal_receipts')} SET created_at=created_at-interval '1 minute' WHERE proposal_id=$1`,
      [item.id],
    );
    return { text: 'I created Rooms.' };
  });
  await settle(w.id, told.saved[0].id);
  assert.deepEqual(await told.parts(), ['I created Rooms.', told.saved[0].link], 'the reply already knew');

  const repeated = await ask(admin, ['Beds'], async () => ({ text: `${stale}\n\n${finished}` }));
  assert.equal(await apply(repeated.saved[0].id), 'completed');
  let heard = await notices(repeated.conversationId);
  await settle(w.id, repeated.saved[0].id);
  assert.deepEqual(await repeated.parts(), [`${stale}\n\n${finished}`, repeated.saved[0].link]);
  assert.equal(await notices(repeated.conversationId), ++heard, 'the same wording never hides the link or the refresh');
  await settle(w.id, repeated.saved[0].id);
  assert.equal(await notices(repeated.conversationId), ++heard, 'a retry refreshes the open chat again');

  const state = async conversationId =>
    (
      await f.db.platform.query(
        `SELECT is_closed,activity_generation,activity_at,(SELECT count(*)::int FROM ${f.table('tf_conversation_parts')}
          WHERE conversation_id=c.id) AS parts FROM ${f.table('tf_conversations')} c WHERE id=$1`,
        [conversationId],
      )
    ).rows[0];
  const closed = await ask(admin, ['Lamps']);
  assert.equal(await apply(closed.saved[0].id), 'completed');
  await f.db.platform.query(`UPDATE ${f.table('tf_conversations')} SET is_closed=true WHERE id=$1`, [
    closed.conversationId,
  ]);
  const resting = await state(closed.conversationId);
  heard = await notices(closed.conversationId);
  await settle(w.id, closed.saved[0].id);
  assert.deepEqual(
    await state(closed.conversationId),
    { ...resting, parts: resting.parts + 2 },
    'an update does not reopen a closed chat',
  );
  assert.equal(await notices(closed.conversationId), heard + 1);

  const removed = await ask(admin, ['Rugs']);
  assert.equal(await apply(removed.saved[0].id), 'completed');
  await f.db.platform.query(`UPDATE ${f.table('tf_conversations')} SET deleted_at=clock_timestamp() WHERE id=$1`, [
    removed.conversationId,
  ]);
  const gone = await state(removed.conversationId);
  await settle(w.id, removed.saved[0].id);
  assert.deepEqual(await state(removed.conversationId), gone, 'a deleted chat is left alone');

  const interrupted = await ask(admin, ['Doors']);
  await settle(w.id, interrupted.saved[0].id, true);
  await settle(w.id, interrupted.saved[0].id, true);
  assert.deepEqual(await interrupted.parts(), [stale, unfinished]);
  assert.equal(await apply(interrupted.saved[0].id), 'completed');
  await settle(w.id, interrupted.saved[0].id);
  assert.deepEqual(await interrupted.parts(), [stale, unfinished, finished, interrupted.saved[0].link]);

  const expire = id =>
    f.db.platform.query(
      `UPDATE ${f.table('tf_table_proposals')} SET expires_at=created_at+interval '1 millisecond' WHERE id=$1`,
      [id],
    );
  const lapsed = await ask(admin, ['Vans']);
  await settle(w.id, lapsed.saved[0].id, true);
  await expire(lapsed.saved[0].id);
  assert.deepEqual(await lapsed.parts(), [stale, unfinished], 'the wording stays true after the change expires');

  const whole = await ask(admin, ['Boats', 'Docks'], undefined, 'saving', true);
  assert.equal(await apply(whole.saved[0].id), 'completed');
  await settle(w.id, whole.saved[0].id);
  assert.deepEqual(await whole.parts(), [stale, finished, ...whole.saved[0].links]);

  const receipts = async id =>
    (
      await f.db.platform.query(
        `SELECT table_id FROM ${f.table('tf_table_proposal_receipts')} WHERE proposal_id=$1 AND receipt->>'status'='completed'`,
        [id],
      )
    ).rows.map(row => row.table_id);
  const half = async (who, labels) => {
    const chat = await ask(who, labels, undefined, 'saving', true);
    const [{ id, links }] = chat.saved;
    for (let i = 0; i < 20 && !(await receipts(id)).length; i++)
      if ((await advance(w.id, id)) === 'publish') await publish(w.id, id);
    const done = await receipts(id);
    assert.equal(done.length, 1);
    return { ...chat, done: links.filter(link => link.includes(done[0])) };
  };
  for (const [labels, end] of [
    [
      ['Farms', 'Fields'],
      ({ id, digest }) =>
        f.db.platform.query(
          `INSERT INTO ${f.table('tf_table_proposal_controls')}(proposal_id,sequence,digest,membership_id,command_id,operation)
            VALUES($1,0,$2,$3,$4,'cancel')`,
          [id, digest, admin.membershipId, randomUUID()],
        ),
    ],
    [['Crops', 'Seeds'], ({ id }) => expire(id)],
  ]) {
    const chat = await half(admin, labels);
    await end(chat.saved[0]);
    await settle(w.id, chat.saved[0].id);
    assert.deepEqual(await chat.parts(), [stale, partly, ...chat.done], 'the finished table is linked');
    const [card] = await tools.reviewCards(w.id, admin, chat.conversationId, [{ kind: 'table', id: chat.saved[0].id }]);
    assert.equal(card.partlyFinished, true);
  }

  const split = await half(member, ['Leads', 'Deals']);
  await settle(w.id, split.saved[0].id);
  assert.deepEqual(await split.parts(), [stale], 'the second table is still being created');
  await leave();
  assert.equal(await apply(split.saved[0].id), 'blocked');
  await settle(w.id, split.saved[0].id);
  assert.deepEqual(await split.parts(), [stale, partly, ...split.done]);
  await join();

  const mixed = await ask(member, ['Chairs', 'Tables two']);
  assert.equal(await apply(mixed.saved[0].id), 'completed');
  await leave();
  assert.equal(await apply(mixed.saved[1].id), 'blocked');
  await settle(w.id, mixed.saved[1].id);
  assert.deepEqual(await mixed.parts(), [stale, partly, mixed.saved[0].link]);
  await join();

  const refused = await ask(member, ['Staff']);
  await leave();
  assert.equal(await apply(refused.saved[0].id), 'blocked');
  await settle(w.id, refused.saved[0].id);
  assert.deepEqual(await refused.parts(), [stale, failed]);
  await f.db.platform.query(
    `INSERT INTO ${f.table('tf_table_proposal_controls')}(proposal_id,sequence,digest,membership_id,command_id,operation)
      VALUES($1,0,$2,$3,$4,'resume')`,
    [refused.saved[0].id, refused.saved[0].digest, member.membershipId, randomUUID()],
  );
  await settle(w.id, refused.saved[0].id, true);
  assert.equal(await apply(refused.saved[0].id), 'blocked');
  await settle(w.id, refused.saved[0].id);
  assert.deepEqual(await refused.parts(), [stale, failed, unfinished, failed], 'the last line is the current outcome');

  const settings = createActionReviewService({ runtime });
  await settings.save(w.id, w.userId, {
    mode: 'ask',
    expectedRevision: (await settings.snapshot(w.id, w.userId)).revision,
    actions: ['create-table'],
  });
  const approve = (item, conversationId) =>
    createTableProposalDecisions({
      ...tableProposalOptions(runtime, {}),
      resolveConfirmationCredential: async () => f.db.login(w, 'confirmation'),
    }).decide(w.id, admin, conversationId, item.id, {
      digest: item.digest,
      commandId: randomUUID(),
      decision: 'approve',
    });
  const approved = await ask(
    admin,
    ['Suites'],
    async ([item], conversationId) => {
      await approve(item, conversationId);
      return {};
    },
    'pending',
  );
  assert.equal(await apply(approved.saved[0].id), 'completed');
  await settle(w.id, approved.saved[0].id);
  assert.deepEqual(await approved.parts(), [stale, finished], 'an approved card that was still being applied');

  const card = 'The card is ready for your approval.';
  const later = await ask(admin, ['Keys'], async () => ({ text: card }), 'pending');
  await approve(later.saved[0], later.conversationId);
  assert.equal(await apply(later.saved[0].id), 'completed');
  await settle(w.id, later.saved[0].id);
  assert.deepEqual(await later.parts(), [card], 'a card approved after the reply updates only itself');
});

test('chat distinguishes creation eligibility, validates proposal arguments, and enforces current authority', async t => {
  const db = await fixture();
  let runtime;
  t.after(async () => {
    await runtime?.close();
    await db.close();
  });
  await db.platform.query(`SET search_path TO app; DROP TABLE IF EXISTS app.accounts;
${await readFile(new URL('../../../apps/database/migrations/0001_baseline.sql', import.meta.url), 'utf8')}`);
  const ws = await db.create(await workspaceTableMigrations());
  runtime = createWorkspaceRuntime({
    resolveCredential: async () => ({ workspaceId: ws.id, generation: 1, connectionString: db.login(ws) }),
    replicaCount: 1,
    reservedConnections: 2,
    databaseConnectionBudget: 30,
  });
  const s = `"${ws.names.schema}"`,
    team = randomUUID(),
    tableId = randomUUID();
  const actor = { kind: 'human', userId: ws.userId, membershipId: ws.membershipId };
  const conversationId = randomUUID(),
    turnId = randomUUID(),
    message = randomUUID();
  await db.platform.query(`INSERT INTO ${s}.tf_teams(id,name) VALUES($1,'qa-20261003-cloud-operations')`, [team]);
  await db.platform.query(`INSERT INTO ${s}.tf_member_teams(membership_id,team_id) VALUES($1,$2)`, [
    actor.membershipId,
    team,
  ]);
  await db.platform.query(`UPDATE ${s}.tf_soul_head SET revision=$1 WHERE id=1`, ['a'.repeat(40)]);
  await db.platform.query(`INSERT INTO ${s}.tf_conversations(id,owner_user_id,owner_membership_id) VALUES($1,$2,$3)`, [
    conversationId,
    actor.userId,
    actor.membershipId,
  ]);
  await db.platform.query(
    `INSERT INTO ${s}.tf_conversation_messages(id,conversation_id,sequence,author_kind,membership_id) VALUES($1,$2,1,'human',$3)`,
    [message, conversationId, actor.membershipId],
  );
  await db.platform.query(
    `INSERT INTO ${s}.tf_conversation_turns(id,conversation_id,source_message_id,accepted_sequence) VALUES($1,$2,$3,1)`,
    [turnId, conversationId, message],
  );
  const adminTeam = {
    id: (await db.platform.query(`SELECT id FROM ${s}.tf_teams WHERE name='_admin'`)).rows[0].id,
    name: 'Admin',
  };
  const everyoneTeam = {
    id: (await db.platform.query(`SELECT id FROM ${s}.tf_teams WHERE name='_everyone'`)).rows[0].id,
    name: 'Everyone',
  };
  const tools = createChatTools(runtime);
  const context = { workspaceId: ws.id, actor, callId: randomUUID(), origin: { conversationId, turnId, sources: [] } };
  const input = {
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
          label: 'qa-20261003-cloud-menu-item',
          uniqueKeys: [],
          fields: [
            { id: randomUUID(), label: 'name', kind: 'text', required: true, maxLength: 10000 },
            { id: randomUUID(), label: 'priceInr', kind: 'numeric', required: true, precision: 30, scale: 10 },
            { id: randomUUID(), label: 'available', kind: 'boolean', required: true },
            { id: randomUUID(), label: 'description', kind: 'text', required: true, maxLength: 10000 },
          ],
        },
        transforms: { outputs: [] },
      },
    ],
  };
  const count = async table =>
    (await db.platform.query(`SELECT count(*)::int AS count FROM ${s}.${table}`)).rows[0].count;
  const catalogTables = await count('tf_table_catalog');
  await t.test('eligible admin can prepare an exact review without creating data', async () => {
    const discovery = (await tools.invokeWithSources(context, { tool: 'schema.context' })).result;
    assert.equal(discovery.capabilityTableId, null);
    assert.deepEqual(discovery.creation, {
      allowed: true,
      eligibleOwningTeams: [
        everyoneTeam,
        ...[adminTeam, { id: team, name: 'qa-20261003-cloud-operations' }].sort((a, b) => (a.id < b.id ? -1 : 1)),
      ],
    });
    assert.equal(discovery.capabilities.manageSchema, false);
    assert.equal(discovery.tableFound, undefined);
    assert.equal(new Set(discovery.newIds).size, 32);
    for (const id of discovery.newIds)
      assert.match(id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    const madeUp = (await tools.invokeWithSources(context, { tool: 'schema.context', tableId: randomUUID() })).result;
    assert.equal(madeUp.tableFound, false);
    assert.equal(madeUp.appliedDefinition, null);
    assert.deepEqual(madeUp.creation, discovery.creation);
    assert.ok(Object.values(madeUp.capabilities).every(allowed => allowed === false));
    const output = (await tools.invokeWithSources(context, { tool: 'tables.propose', input: JSON.stringify(input) }))
      .result;
    assert.equal(output.status, 'pending');
    assert.ok(output.reviewSummary.includes(JSON.stringify(input.plans[0].target.label)));
    assert.match(output.reviewSummary, /no rows are included/);
    assert.equal(output.rowsIncluded, false);
    assert.match(output.instruction, /holds no rows/);
    const review = await createChatTableProposals(runtime).read(ws.id, actor, conversationId, output.id);
    assert.equal(review.manifest.plans[0].effectCount, 0);
    assert.equal(review.content, 'available');
    assert.equal(review.status, 'pending');
    assert.deepEqual(review.manifest.plans[0].after, input.plans[0].target);
    assert.equal(await count('tf_table_proposals'), 1);
    assert.equal(await count('tf_table_catalog'), catalogTables);
  });
  await t.test('invalid JSON and incomplete definitions are argument errors, not permission denials', async () => {
    for (const input of [
      '{',
      JSON.stringify({ plans: [] }),
      JSON.stringify({
        plans: [
          {
            kind: 'schema',
            tableId,
            expectedRevision: null,
            dependsOn: [],
            target: { formatVersion: 2 },
            transforms: { outputs: [] },
          },
        ],
      }),
    ]) {
      const result = (
        await tools.invokeWithSources({ ...context, callId: randomUUID() }, { tool: 'tables.propose', input })
      ).result;
      assert.equal(result.error, 'invalid-arguments');
      assert.match(result.instruction, /not a permission denial/);
    }
    const newTable = randomUUID();
    const madeUp = structuredClone(input);
    madeUp.plans[0].tableId = newTable;
    madeUp.plans[0].target.id = newTable;
    madeUp.plans[0].target.fields[0].id = 'vendor-name-field';
    madeUp.plans[0].target.uniqueKeys = [{ id: 'by-vendor', fieldIds: ['vendor-name-field'], nulls: 'distinct' }];
    const repaired = (
      await tools.invokeWithSources(
        { ...context, callId: randomUUID() },
        { tool: 'tables.propose', input: JSON.stringify(madeUp) },
      )
    ).result;
    assert.equal(repaired.status, 'pending');
    const saved = (await db.platform.query(`SELECT manifest FROM ${s}.tf_table_proposals WHERE id=$1`, [repaired.id]))
      .rows[0].manifest.plans[0].after;
    assert.match(saved.fields[0].id, /^[0-9a-f-]{36}$/);
    assert.deepEqual(saved.uniqueKeys[0].fieldIds, [saved.fields[0].id]);
    await db.platform.query(`DELETE FROM ${s}.tf_table_proposal_capture WHERE proposal_id=$1`, [repaired.id]);
    await db.platform.query(`DELETE FROM ${s}.tf_table_proposals WHERE id=$1`, [repaired.id]);
    const malformed = structuredClone(input);
    malformed.plans[0].target.uniqueKeys = [{ id: randomUUID(), fieldIds: ['vendor-name-field'], nulls: 'distinct' }];
    const result = (
      await tools.invokeWithSources(
        { ...context, callId: randomUUID() },
        { tool: 'tables.propose', input: JSON.stringify(malformed) },
      )
    ).result;
    assert.equal(result.error, 'invalid-arguments');
    assert.equal(result.newIds.length, 32);
    assert.match(result.idInstruction, /newIds/);
    assert.equal(await count('tf_table_proposals'), 1);
  });
  await t.test('rule failures explain which rule was broken', async () => {
    const proposals = await count('tf_table_proposals');
    const [plan] = input.plans;
    const [first, numeric] = plan.target.fields;
    const invalid = {
      plans: [
        {
          ...plan,
          target: { ...plan.target, fields: [first, first, { ...numeric, id: randomUUID(), precision: 3, scale: 5 }] },
        },
      ],
    };
    const result = (
      await tools.invokeWithSources(
        { ...context, callId: randomUUID() },
        { tool: 'tables.propose', input: JSON.stringify(invalid) },
      )
    ).result;
    assert.equal(result.error, 'invalid-arguments');
    assert.match(result.instruction, /not a permission denial/);
    assert.deepEqual(result.issues, [
      {
        path: ['plans', 0, 'target', 'fields', 2],
        code: 'custom',
        message: tableDefinitionMessages.decimalPrecisionScale,
      },
      { path: ['plans', 0, 'target', 'fields'], code: 'custom', message: tableDefinitionMessages.duplicateField },
    ]);
    const echoed = (
      await tools.invokeWithSources(
        { ...context, callId: randomUUID() },
        { tool: 'tables.propose', input: JSON.stringify({ plans: [{ ...plan, ['k'.repeat(5000)]: true }] }) },
      )
    ).result;
    assert.equal(echoed.issues[0].code, 'unrecognized_keys');
    assert.equal(echoed.issues[0].message.length, 200);
    const malformed = (
      await tools.invokeWithSources({ ...context, callId: randomUUID() }, { tool: 'tables.propose', input: '{' })
    ).result;
    assert.deepEqual(
      malformed.issues.map(({ code }) => code),
      ['invalid-json'],
    );
    const skill = (
      await tools.invokeWithSources(
        { ...context, callId: randomUUID() },
        { tool: 'skills.read', skillId: 'table-authoring' },
      )
    ).result;
    for (const { rule, message } of tableProposalRules) {
      assert.ok(skill.constraints.includes(rule), rule);
      assert.ok(skill.constraints.includes(message), message);
    }
    assert.match(skill.constraints, /Call tables\.propose with input set to the plans as one JSON-encoded string\./);
    assert.deepEqual(skill.proposalInputSchema, tableProposalInputSchema);
    assert.equal(await count('tf_table_proposals'), proposals);
  });
  await t.test('an admin sees creatable teams they do not belong to only as opaque ids', async () => {
    const hidden = randomUUID();
    await db.platform.query(`INSERT INTO ${s}.tf_teams(id,name) VALUES($1,'Private payroll')`, [hidden]);
    try {
      const discovery = (
        await tools.invokeWithSources({ ...context, callId: randomUUID() }, { tool: 'schema.context' })
      ).result;
      assert.deepEqual(
        [...discovery.creation.eligibleOwningTeams].sort((a, b) => a.id.localeCompare(b.id)),
        [adminTeam, everyoneTeam, { id: team, name: 'qa-20261003-cloud-operations' }, { id: hidden, name: null }].sort(
          (a, b) => a.id.localeCompare(b.id),
        ),
      );
    } finally {
      await db.platform.query(`DELETE FROM ${s}.tf_teams WHERE id=$1`, [hidden]);
    }
  });
  await t.test('team membership alone does not authorize creation', async () => {
    await db.platform.query(`UPDATE ${s}.tf_memberships SET role='member' WHERE id=$1`, [actor.membershipId]);
    const discovery = (await tools.invokeWithSources(context, { tool: 'schema.context' })).result;
    assert.deepEqual(discovery.creation, { allowed: false, eligibleOwningTeams: [] });
    await assert.rejects(
      tools.invokeWithSources(
        { ...context, callId: randomUUID() },
        { tool: 'tables.propose', input: JSON.stringify(input) },
      ),
      AccessDenied,
    );
    assert.equal(await count('tf_table_proposals'), 1);
    assert.equal(await count('tf_table_catalog'), catalogTables);
  });
  await t.test('chat cites the requester’s own memory, but never another member’s', async () => {
    await db.platform.query(`UPDATE ${s}.tf_memberships SET role='admin' WHERE id=$1`, [actor.membershipId]);
    const other = randomUUID();
    await db.platform.query(`INSERT INTO ${s}.tf_memberships(id,user_id,role) VALUES($1,'other-member','member')`, [
      other,
    ]);
    const newTable = randomUUID();
    const plans = JSON.stringify({
      plans: [{ ...input.plans[0], tableId: newTable, target: { ...input.plans[0].target, id: newTable } }],
    });
    const memory = membershipId => ({
      ...context,
      callId: randomUUID(),
      origin: { ...context.origin, sources: [{ kind: 'personal-memory', membershipId }] },
    });
    await assert.rejects(
      tools.invokeWithSources(memory(other), { tool: 'tables.propose', input: plans }),
      AccessDenied,
    );
    assert.equal(await count('tf_table_proposals'), 1);
    const output = (await tools.invokeWithSources(memory(actor.membershipId), { tool: 'tables.propose', input: plans }))
      .result;
    assert.equal(output.status, 'pending');
    assert.equal(await count('tf_table_proposals'), 2);
  });
  await t.test('a schema change to a table listed earlier in the chat does not deny later imports', async () => {
    const listed = randomUUID();
    await db.platform.query(
      `INSERT INTO ${s}.tf_table_catalog(id,owning_team_id,physical_table,display_name,target_revision,applied_revision) VALUES($1,$2,'listed_earlier','Listed','r2','r2')`,
      [listed, team],
    );
    const stale = sources => ({ ...context, callId: randomUUID(), origin: { ...context.origin, sources } });
    const earlier = [
      { kind: 'table-rows', tableId: listed, revision: 'r1' },
      { kind: 'table-schema', tableId: listed, revision: 'r1' },
    ];
    assert.deepEqual((await tools.invokeWithSources(stale(earlier), { tool: 'tables.import.attachments' })).result, {
      attachments: [],
    });
    const newTable = randomUUID();
    const output = (
      await tools.invokeWithSources(stale(earlier), {
        tool: 'tables.propose',
        input: JSON.stringify({
          plans: [{ ...input.plans[0], tableId: newTable, target: { ...input.plans[0].target, id: newTable } }],
        }),
      })
    ).result;
    assert.equal(output.status, 'pending');
    const saved = (await db.platform.query(`SELECT manifest FROM ${s}.tf_table_proposals WHERE id=$1`, [output.id]))
      .rows[0].manifest.sources;
    assert.deepEqual(
      saved.filter(source => source.tableId === listed),
      [
        { kind: 'table-rows', tableId: listed, revision: 'r2' },
        { kind: 'table-schema', tableId: listed, revision: 'r2' },
      ],
    );
    const lookup = await tools.invokeWithSources(
      { ...context, callId: randomUUID() },
      { tool: 'rows.get', tableId: listed, expectedAppliedRevision: 'r2', recordId: randomUUID() },
    );
    const missing = lookup.result;
    assert.equal(missing.error, 'table-not-found');
    assert.equal(missing.category, 'NotFound');
    assert.match(missing.instruction, /visible to you/);
    assert.deepEqual(
      lookup.sources,
      missing.tables.map(table => ({ kind: 'table-schema', tableId: table.id, revision: table.revision })),
    );
    assert.match(missing.instruction, /not a permission problem/);
    assert.ok(Array.isArray(missing.tables));
    await assert.rejects(
      tools.invokeWithSources(stale([{ kind: 'table-rows', tableId: randomUUID(), revision: 'r1' }]), {
        tool: 'tables.import.attachments',
      }),
      AccessDenied,
    );
  });
  await t.test(
    'a guessed attachment ID or digest prepares the chat’s only file, and asks with the list otherwise',
    async () => {
      const objects = new Map();
      const store = {
        putIfAbsent: async (key, bytes) => {
          if (!objects.has(key)) objects.set(key, Buffer.from(bytes));
        },
        read: async (key, length) => {
          const bytes = objects.get(key);
          if (!bytes || bytes.length !== length) throw new Error('private-storage-value');
          return Buffer.from(bytes);
        },
      };
      const files = createChatTools(runtime, { objects: { attachments: store, snapshots: store } });
      const attach = async (ordinal, csv) => {
        const id = randomUUID(),
          key = randomUUID(),
          bytes = Buffer.from(csv),
          digest = createHash('sha256').update(bytes).digest('hex');
        objects.set(`${ws.id}/${key}`, bytes);
        await db.platform.query(
          `INSERT INTO ${s}.tf_conversation_attachments(id,conversation_id,membership_id,object_key,filename,media_type,size,sha256,state,message_id) VALUES($1,$2,$3,$4,'orders.csv','text/csv',$5,$6,'bound',$7)`,
          [id, conversationId, actor.membershipId, key, bytes.length, digest, message],
        );
        await db.platform.query(
          `INSERT INTO ${s}.tf_conversation_parts(conversation_id,message_id,ordinal,kind,attachment_id) VALUES($1,$2,$3,'attachment',$4)`,
          [conversationId, message, ordinal, id],
        );
        return { attachmentId: id, contentDigest: digest };
      };
      const only = await attach(0, 'Order ID,Customer\nRV-1,Hooli\n');
      const call = (attachmentId, contentDigest) =>
        files.invokeWithSources(
          { ...context, callId: randomUUID() },
          {
            tool: 'tables.import.file',
            attachmentId,
            contentDigest,
            selection: JSON.stringify({
              format: 'csv',
              delimiter: ',',
              header: { kind: 'row', row: 1 },
              conversions: {},
              empty: 'null',
            }),
          },
        );
      const guessed = (await call(randomUUID(), createHash('sha256').update('').digest('hex'))).result;
      assert.deepEqual(
        { kind: guessed.kind, attachmentId: guessed.attachmentId, contentDigest: guessed.contentDigest },
        { kind: 'file', ...only },
      );
      assert.deepEqual(guessed.columns, ['Order ID', 'Customer']);
      const malformed = (await call('orders.csv', 'unknown')).result;
      assert.equal(malformed.attachmentId, only.attachmentId);
      const other = await attach(1, 'Order ID\nRV-2\n');
      const ambiguous = (await call(randomUUID(), only.contentDigest)).result;
      assert.equal(ambiguous.code, 'attachment-unknown');
      assert.deepEqual(
        ambiguous.attachments.map(item => item.attachmentId).sort(),
        [only.attachmentId, other.attachmentId].sort(),
      );
      assert.match(ambiguous.instruction, /Do not ask the person to attach a listed file again/);
      assert.equal((await call(other.attachmentId, 'f'.repeat(64))).result.attachmentId, other.attachmentId);
    },
  );
  await t.test('a proposal with stray closing brackets after its JSON is read as the JSON before them', async () => {
    const newTable = randomUUID();
    const plans = [{ ...input.plans[0], tableId: newTable, target: { ...input.plans[0].target, id: newTable } }];
    const output = (
      await tools.invokeWithSources(
        { ...context, callId: randomUUID() },
        { tool: 'tables.propose', input: `${JSON.stringify({ plans })}]}` },
      )
    ).result;
    assert.equal(output.status, 'pending');
  });
  await t.test('file import tools prepare and propose CSV and XLSX without sheet or header hints', async importTest => {
    const definition = {
      formatVersion: 2,
      id: randomUUID(),
      owningTeamId: team,
      label: 'Current Orders',
      fields: [
        { id: randomUUID(), label: 'Order ID', kind: 'text', required: true, maxLength: 100 },
        { id: randomUUID(), label: 'Total', kind: 'numeric', required: false, precision: 8, scale: 2 },
      ],
      uniqueKeys: [],
    };
    definition.uniqueKeys.push({ id: randomUUID(), fieldIds: [definition.fields[0].id], nulls: 'distinct' });
    const revision = 'b'.repeat(40);
    const other = {
      ...definition,
      id: randomUUID(),
      label: 'Historical Orders',
      fields: definition.fields.map(field => ({ ...field, id: randomUUID() })),
    };
    other.uniqueKeys = [{ ...definition.uniqueKeys[0], id: randomUUID(), fieldIds: [other.fields[0].id] }];
    const pending = { ...other, id: randomUUID(), label: 'Pending Orders' };
    const punctuated = { ...other, id: randomUUID(), label: 'Current Orders, Priority' };
    const suffixed = { ...other, id: randomUUID(), label: 'Priority Orders Table' };
    const unsuffixed = { ...other, id: randomUUID(), label: 'Priority Orders' };
    const physicalTables = new Map();
    const migration = await connect(db.login(ws, 'migration'));
    try {
      await inTransaction(migration, async client => {
        await client.query(`SET LOCAL ROLE "${ws.names.customOwner}"`);
        const tx = { client, schema: ws.names.schema };
        for (const table of [definition, other, pending, punctuated, suffixed, unsuffixed]) {
          const generation = await createGeneration(tx, { definition: table, revision });
          physicalTables.set(table.id, generation.physical_table);
          if (table === pending) continue;
          await activateGeneration(tx, { generationId: generation.id, expectedActiveGenerationId: null });
          await client.query(
            `UPDATE ${s}.tf_table_catalog SET applied_revision=$2,target_revision=$2,applied_definition=$3,physical_table=$4 WHERE id=$1`,
            [table.id, revision, table, generation.physical_table],
          );
        }
      });
    } finally {
      await migration.end();
    }
    const physicalTable = physicalTables.get(definition.id);
    await db.platform.query(`INSERT INTO ${s}.tf_grants(team_id,asset_id,permission) VALUES($1,$2,'table.row.read')`, [
      team,
      definition.id,
    ]);
    await db.platform.query(
      `INSERT INTO ${s}.tf_conversation_parts(conversation_id,message_id,ordinal,kind,text) VALUES($1,$2,5,'text',$3)`,
      [conversationId, message, `Import the attached file into the existing table ${definition.label}`],
    );
    const request = name =>
      db.platform.query(`UPDATE ${s}.tf_conversation_parts SET text=$2 WHERE message_id=$1 AND kind='text'`, [
        message,
        `Import the attached file into the existing table ${name}`,
      ]);
    const objects = importObjectFixture();
    const files = createChatTools(runtime, { objects });
    await createTableService(runtime, {}, executionCompatibility).mutate(ws.id, actor, {
      kind: 'create',
      tableId: definition.id,
      revision,
      recordId: randomUUID(),
      values: {
        [definition.fields[0].id]: { kind: 'text', value: 'A-1' },
        [definition.fields[1].id]: { kind: 'numeric', value: '1' },
      },
    });
    const rows = [
      ['Order ID', 'Total'],
      ['A-1', 12],
      ['A-2', 15],
      ['A-3', 18],
    ];
    const sheet = await importWorkbook([['Orders export'], [], ...rows], book =>
      book.addWorksheet('Notes').addRow(['Read me']),
    );
    for (const [ordinal, bytes, selection] of [
      [2, Buffer.from(rows.map(row => row.join(',')).join('\n')), {}],
      [3, Buffer.from(rows.map(row => row.join(';')).join('\n')), {}],
      [4, sheet, { format: 'xlsx' }],
    ]) {
      const attachmentId = randomUUID(),
        key = randomUUID(),
        contentDigest = createHash('sha256').update(bytes).digest('hex');
      await objects.attachments.putIfAbsent(`${ws.id}/${key}`, bytes);
      await db.platform.query(
        `INSERT INTO ${s}.tf_conversation_attachments(id,conversation_id,membership_id,object_key,filename,media_type,size,sha256,state,message_id) VALUES($1,$2,$3,$4,'orders','application/octet-stream',$5,$6,'bound',$7)`,
        [attachmentId, conversationId, actor.membershipId, key, bytes.length, contentDigest, message],
      );
      await db.platform.query(
        `INSERT INTO ${s}.tf_conversation_parts(conversation_id,message_id,ordinal,kind,attachment_id) VALUES($1,$2,$3,'attachment',$4)`,
        [conversationId, message, ordinal, attachmentId],
      );
      const prepared = (
        await files.invokeWithSources(
          { ...context, callId: randomUUID() },
          {
            tool: 'tables.import.file',
            attachmentId,
            contentDigest,
            selection: JSON.stringify(selection),
          },
        )
      ).result;
      assert.equal(prepared.error, undefined, JSON.stringify(prepared));
      assert.deepEqual(prepared.columns, ['Order ID', 'Total']);
      const importPlan = table => ({
        kind: 'import',
        tableId: table.id,
        dependsOn: [],
        expectedRevision: revision,
        reference: { kind: 'file', attachmentId, contentDigest },
        matchFieldIds: table.uniqueKeys[0].fieldIds,
        mappings: table.fields.map(field => ({ sourceColumn: field.label, fieldId: field.id })),
      });
      const propose = plans =>
        files.invokeWithSources(
          { ...context, callId: randomUUID() },
          { tool: 'tables.propose', input: JSON.stringify({ plans }) },
        );
      await importTest.test(`partial destination names cannot select an existing table (${ordinal})`, async () => {
        const before = await count('tf_table_proposals');
        try {
          for (const name of ['Missing Current Orders', 'Current', 'Current Orders Extended', 'Current-Orders']) {
            await request(name);
            const wrong = (await propose([importPlan(definition)])).result;
            assert.equal(wrong.error, 'table-not-found', JSON.stringify(wrong));
          }
          assert.equal(await count('tf_table_proposals'), before);
        } finally {
          await request(definition.label);
        }
      });
      await importTest.test(`destination names end at sentence and clause boundaries (${ordinal})`, async () => {
        try {
          for (const suffix of [
            '.',
            ', please',
            ';',
            '!',
            '?',
            ':',
            ' thanks',
            '\nand then show the review',
            ' and then show the review',
          ]) {
            await request(`${definition.label}${suffix}`);
            const output = (await propose([importPlan(definition)])).result;
            assert.equal(output.status, 'pending', JSON.stringify(output));
            assert.deepEqual(output.tables, [{ id: definition.id, name: definition.label }]);
          }
          await db.platform.query(`UPDATE ${s}.tf_conversation_parts SET text=$2 WHERE message_id=$1 AND kind='text'`, [
            message,
            `${definition.label}, please`,
          ]);
          assert.equal((await propose([importPlan(definition)])).result.status, 'pending');
          await request(`${punctuated.label}, please`);
          assert.equal((await propose([importPlan(definition)])).result.error, 'table-not-found');
          const exact = (await propose([importPlan(punctuated)])).result;
          assert.equal(exact.status, 'pending', JSON.stringify(exact));
          assert.deepEqual(exact.tables, [{ id: punctuated.id, name: punctuated.label }]);
          await request(`Missing ${definition.label}, please`);
          assert.equal((await propose([importPlan(definition)])).result.error, 'table-not-found');
        } finally {
          await request(definition.label);
        }
      });
      if (ordinal === 2)
        await importTest.test('a destination name can be followed by the word table', async () => {
          const say = text =>
            db.platform.query(`UPDATE ${s}.tf_conversation_parts SET text=$2 WHERE message_id=$1 AND kind='text'`, [
              message,
              text,
            ]);
          const expectOnly = async table => {
            const output = (await propose([importPlan(table)])).result;
            assert.equal(output.status, 'pending', JSON.stringify(output));
            assert.deepEqual(output.tables, [{ id: table.id, name: table.label }]);
            for (const unwanted of [definition, punctuated, suffixed, unsuffixed].filter(item => item !== table))
              assert.equal((await propose([importPlan(unwanted)])).result.error, 'table-not-found');
          };
          try {
            for (const text of [
              `Import this file into the ${definition.label} table. Match rows on Order ID.`,
              `Import this file into the ${definition.label} table`,
              `Import this file to the existing ${definition.label} TABLE, please`,
              `Import this file into the "${definition.label}" table. Match rows on Order ID.`,
              `Import this file into ${definition.label}. Match rows on Order ID.`,
              `Import this file into the table ${definition.label}. Match rows on Order ID.`,
              `${definition.label} table`,
            ]) {
              await say(text);
              await expectOnly(definition);
            }
            await say(`Import this file into the ${punctuated.label} table. Match rows on Order ID.`);
            await expectOnly(punctuated);
            await say(`Import this file into the ${suffixed.label}. Match rows on Order ID.`);
            await expectOnly(suffixed);
            const before = await count('tf_table_proposals');
            for (const name of [
              `Missing ${definition.label} table`,
              'Current table',
              `${definition.label} Extended table`,
            ]) {
              await say(`Import this file into the ${name}. Match rows on Order ID.`);
              for (const table of [definition, other, punctuated, suffixed])
                assert.equal((await propose([importPlan(table)])).result.error, 'table-not-found', name);
            }
            assert.equal(await count('tf_table_proposals'), before);
          } finally {
            await request(definition.label);
          }
        });
      const before = await count('tf_table_proposals');
      for (let attempt = 0; attempt < 10; attempt++) {
        const wrong = (await propose([importPlan(other)])).result;
        assert.equal(wrong.error, 'table-not-found', JSON.stringify(wrong));
        assert.equal(wrong.tables[0].id, definition.id);
        assert.equal(wrong.tables[0].name, definition.label);
      }
      const repairedWrong = (
        await propose([{ kind: 'import', tableName: other.label, reference: importPlan(other).reference }])
      ).result;
      assert.equal(repairedWrong.error, 'table-not-found', JSON.stringify(repairedWrong));
      const mixed = (await propose([importPlan(definition), importPlan(other)])).result;
      assert.equal(mixed.error, 'table-not-found', JSON.stringify(mixed));
      for (const name of ['Missing Orders', pending.label]) {
        await request(name);
        const wrong = (await propose([importPlan(other)])).result;
        assert.equal(wrong.error, 'table-not-found', JSON.stringify(wrong));
        assert.match(wrong.instruction, /no table.*exists or is ready/i);
        const loose = (await propose([{ kind: 'import', tableName: name, reference: importPlan(other).reference }]))
          .result;
        assert.equal(loose.error, 'import-table-not-found', JSON.stringify(loose));
      }
      const notApplied = (await propose([importPlan(pending)])).result;
      assert.equal(notApplied.error, 'table-not-found', JSON.stringify(notApplied));
      await request(definition.label);
      await db.platform.query(`UPDATE ${s}.tf_table_catalog SET maintenance=true WHERE id=$1`, [definition.id]);
      try {
        const unavailable = (await propose([importPlan(definition)])).result;
        assert.equal(unavailable.error, 'table-not-ready', JSON.stringify(unavailable));
      } finally {
        await db.platform.query(`UPDATE ${s}.tf_table_catalog SET maintenance=false WHERE id=$1`, [definition.id]);
      }
      assert.equal(await count('tf_table_proposals'), before);
      await request(ordinal === 2 ? '  CURRENT \t ORDERS  ' : ordinal === 3 ? `"${definition.label}"` : definition.id);
      const output = (await propose([importPlan(definition)])).result;
      assert.equal(output.status, 'pending', JSON.stringify(output));
      assert.deepEqual(output.tables, [{ id: definition.id, name: definition.label }]);
      assert.ok(output.instruction.includes(definition.label));
      assert.ok(!output.instruction.includes(other.label));
      const proposals = createChatTableProposals(runtime, objects);
      const review = await proposals.read(ws.id, actor, conversationId, output.id);
      const plan = review.manifest.plans[0];
      assert.equal(plan.input.tableId, definition.id);
      assert.equal(plan.after.label, definition.label);
      assert.equal(plan.effectCount, 3);
      assert.equal(plan.audience.administrators, true);
      assert.deepEqual(plan.audience.teams, [team]);
      assert.deepEqual(
        plan.input.mappings.map(mapping => mapping.sourceColumn),
        ['Order ID', 'Total'],
      );
      const effects = await proposals.effects(ws.id, actor, conversationId, output.id, definition.id, { limit: 10 });
      assert.deepEqual(effects.items.map(item => item.effect.kind).sort(), ['create', 'create', 'update']);
      assert.equal(effects.items[0].effect.after[definition.fields[1].id].kind, 'numeric');
      assert.equal(
        (await db.platform.query(`SELECT count(*)::int AS count FROM ${s}."${physicalTable}"`)).rows[0].count,
        1,
      );
      if (ordinal === 4) {
        await createTableProposalDecisions({
          ...tableProposalOptions(runtime, objects),
          resolveConfirmationCredential: async () => db.login(ws, 'confirmation'),
        }).decide(ws.id, actor, conversationId, output.id, {
          digest: output.digest,
          commandId: randomUUID(),
          decision: 'approve',
        });
        await importTest.test('a post-approval import follow-up keeps the approved destination', async () => {
          const nextMessage = randomUUID(),
            nextTurn = randomUUID();
          await db.platform.query(
            `INSERT INTO ${s}.tf_conversation_messages(id,conversation_id,sequence,author_kind,membership_id) VALUES($1,$2,2,'human',$3)`,
            [nextMessage, conversationId, actor.membershipId],
          );
          await db.platform.query(
            `INSERT INTO ${s}.tf_conversation_parts(conversation_id,message_id,ordinal,kind,text) VALUES($1,$2,0,'text','Import the file now')`,
            [conversationId, nextMessage],
          );
          await db.platform.query(
            `INSERT INTO ${s}.tf_conversation_turns(id,conversation_id,source_message_id,accepted_sequence) VALUES($1,$2,$3,2)`,
            [nextTurn, conversationId, nextMessage],
          );
          const followUp = { ...context, origin: { ...context.origin, turnId: nextTurn } };
          await files.invokeWithSources(
            { ...followUp, callId: randomUUID() },
            {
              tool: 'tables.import.file',
              attachmentId,
              contentDigest,
              selection: JSON.stringify(selection),
            },
          );
          const followUpPlan = async table =>
            (
              await files.invokeWithSources(
                { ...followUp, callId: randomUUID() },
                { tool: 'tables.propose', input: JSON.stringify({ plans: [importPlan(table)] }) },
              )
            ).result;
          const wrong = await followUpPlan(other);
          assert.equal(wrong.error, 'table-not-found', JSON.stringify(wrong));
          const continued = await followUpPlan(definition);
          assert.equal(continued.status, 'pending', JSON.stringify(continued));
          assert.deepEqual(continued.tables, [{ id: definition.id, name: definition.label }]);
          await db.platform.query(
            `UPDATE ${s}.tf_conversation_parts SET text='Import into the existing table Missing Current Orders' WHERE message_id=$1`,
            [nextMessage],
          );
          const missing = await followUpPlan(definition);
          assert.equal(missing.error, 'table-not-found', JSON.stringify(missing));
        });
        const advance = createTableExecution({
          requireSources: requireTableSources,
          requireImportReference: requireTableImportReference,
          resolveMigrationCredential: async () => db.login(ws, 'migration'),
        });
        let state;
        for (let attempt = 0; attempt < 10; attempt++) {
          state = await advance(ws.id, output.id);
          if (state === 'completed' || state === 'blocked') break;
        }
        assert.equal(state, 'completed');
        const reference = { kind: 'table', id: output.id };
        assert.deepEqual(await tools.reviewCards(ws.id, actor, conversationId, [reference]), [
          { reference, status: 'completed' },
        ]);
        const status = await proposals.status(ws.id, actor, conversationId, output.id);
        assert.deepEqual(status.plans[0].importProgress, { applied: 3, remaining: 0 });
        assert.equal(
          (await db.platform.query(`SELECT count(*)::int AS count FROM ${s}."${physicalTable}"`)).rows[0].count,
          3,
        );
        assert.equal(
          (await db.platform.query(`SELECT count(*)::int AS count FROM ${s}."${physicalTables.get(other.id)}"`)).rows[0]
            .count,
          0,
        );
      }
    }
  });
  await t.test('review summaries follow supersession, rejection, and expiry', async () => {
    const propose = async (label, revises) => {
      const id = randomUUID();
      const plan = { ...input.plans[0], tableId: id, target: { ...input.plans[0].target, id, label } };
      return (
        await tools.invokeWithSources(
          { ...context, callId: randomUUID() },
          {
            tool: 'tables.propose',
            input: JSON.stringify({ ...(revises && { revises }), plans: [plan] }),
          },
        )
      ).result;
    };
    const first = await propose('Vendors');
    const second = await propose('Partners', first.id);
    const references = [
      { kind: 'table', id: first.id },
      { kind: 'table', id: second.id },
    ];
    const current = await tools.reviewCards(ws.id, actor, conversationId, references);
    assert.deepEqual(current[0], { reference: references[0], status: 'superseded' });
    assert.equal(current[1].status, 'pending');
    assert.match(current[1].summary, /"Partners"/);
    assert.doesNotMatch(current[1].summary, /Vendors/);
    await createTableProposalDecisions({
      ...tableProposalOptions(runtime),
      resolveConfirmationCredential: async () => db.login(ws, 'confirmation'),
    }).decide(ws.id, actor, conversationId, second.id, {
      digest: second.digest,
      commandId: randomUUID(),
      decision: 'reject',
    });
    const rejected = await tools.reviewCards(ws.id, actor, conversationId, references);
    assert.equal(rejected[0].status, 'pending');
    assert.match(rejected[0].summary, /"Vendors"/);
    assert.deepEqual(rejected[1], { reference: references[1], status: 'rejected' });
    await db.platform.query(
      `UPDATE ${s}.tf_table_proposals SET created_at=clock_timestamp()-interval '2 minutes',expires_at=clock_timestamp()-interval '1 minute' WHERE id=$1`,
      [first.id],
    );
    const expired = await tools.reviewCards(ws.id, actor, conversationId, [references[0]]);
    assert.equal(expired[0].summary, undefined);
    assert.notEqual(expired[0].status, 'pending');
  });
});
