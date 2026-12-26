import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { Client } from 'pg';
import {
  AccessDenied,
  lockAuthorization,
  requireProtectedSource,
  requireWorkflowDefinitionSources,
  withCheckedSources,
} from '@tulipfarm/access';
import { conversationFixture } from '../../conversations/test/fixture.ts';
import { conversationResult, mergeSources } from '../../conversations/src/results.ts';
import { readableReplies } from '../../conversations/src/source-access.ts';
import { requireDraftSources } from '../src/draft-sources.ts';
import { resultSources } from '../src/tool-sources.ts';
import { createChatTools } from '../src/tools.ts';
import { readWorkspaceInventory } from '../src/workspace-inventory.ts';
import { commonCompatibility } from '@tulipfarm/workspace-storage/runtime';

test('finite resource results retain every returned source and distinguish schema from record rights', async t => {
  const f = await conversationFixture();
  t.after(() => f.close());
  const w = f.workspace,
    actor = { kind: 'human', membershipId: randomUUID(), userId: randomUUID() },
    team = randomUUID();
  await f.db.platform.query(`INSERT INTO ${f.table('tf_memberships')} (id,user_id,role) VALUES ($1,$2,'member')`, [
    actor.membershipId,
    actor.userId,
  ]);
  await f.db.platform.query(`INSERT INTO ${f.table('tf_teams')} (id,name) VALUES ($1,'Source readers')`, [team]);
  await f.db.platform.query(`INSERT INTO ${f.table('tf_member_teams')} (membership_id,team_id) VALUES ($1,$2)`, [
    actor.membershipId,
    team,
  ]);
  const first = randomUUID(),
    second = randomUUID();
  for (const [id, permission] of [
    [first, 'table.schema.manage'],
    [second, 'table.row.read'],
  ]) {
    await f.db.platform.query(
      `INSERT INTO ${f.table('tf_table_catalog')} (id,owning_team_id,physical_table,display_name,target_revision) VALUES ($1,$2,$3,'Source','revision')`,
      [id, team, `r_${id.replaceAll('-', '')}`],
    );
    await f.db.platform.query(`INSERT INTO ${f.table('tf_grants')} (team_id,asset_id,permission) VALUES ($1,$2,$3)`, [
      team,
      id,
      permission,
    ]);
  }
  const { tables } = (
    await createChatTools(f.runtime).invokeWithSources(
      { workspaceId: w.id, actor, callId: randomUUID() },
      { tool: 'tables.list' },
    )
  ).result;
  assert.deepEqual(
    tables.filter(table => table.id === first || table.id === second),
    [],
  );
  const listed = {
    tables: [
      { id: first, savedRevision: 'revision' },
      { id: second, savedRevision: 'revision' },
    ],
    total: 2,
    nextCursor: null,
  };
  const sources = await f.runtime.transaction(w.id, commonCompatibility, tx =>
    resultSources(tx, { tool: 'tables.list', limit: 25 }, listed),
  );
  assert.deepEqual(sources, [
    { kind: 'table-schema', tableId: first, revision: 'revision' },
    { kind: 'table-schema', tableId: second, revision: 'revision' },
  ]);
  const check = sources =>
    f.runtime.transaction(w.id, commonCompatibility, async tx => {
      await lockAuthorization(tx);
      await requireDraftSources(tx, actor, sources);
    });
  await check(sources);
  await assert.rejects(check([{ kind: 'table', tableId: first }]), AccessDenied);
  await f.db.platform.query(`DELETE FROM ${f.table('tf_grants')} WHERE asset_id=$1`, [second]);
  await assert.rejects(check(sources), AccessDenied);
  assert.deepEqual(conversationResult('Legacy text'), { text: 'Legacy text', sources: [{ kind: 'unknown' }] });
  const overflow = mergeSources(
    Array.from({ length: 1001 }, (_, index) => ({ kind: 'public-web', url: `https://example.com/${index}` })),
  );
  assert.deepEqual(overflow, [{ kind: 'unknown' }]);
  await assert.rejects(check(overflow), AccessDenied);
  await assert.rejects(check([{ kind: 'unavailable' }]), AccessDenied);
});

test('a saved definition outlives edited tables and deleted agents and skills its chat listed, but not lost access', async t => {
  const f = await conversationFixture();
  t.after(() => f.close());
  const w = f.workspace,
    actor = { kind: 'human', membershipId: randomUUID(), userId: randomUUID() },
    team = randomUUID(),
    tableId = randomUUID(),
    agentId = randomUUID(),
    skillId = randomUUID(),
    skillRevision = 'c'.repeat(64),
    soul = 'a'.repeat(40),
    command = randomUUID();
  const sql = (text, values = []) => f.db.platform.query(text, values);
  await sql(`INSERT INTO ${f.table('tf_memberships')} (id,user_id,role) VALUES ($1,$2,'member')`, [
    actor.membershipId,
    actor.userId,
  ]);
  await sql(`INSERT INTO ${f.table('tf_teams')} (id,name) VALUES ($1,'Readers')`, [team]);
  await sql(`INSERT INTO ${f.table('tf_member_teams')} (membership_id,team_id) VALUES ($1,$2)`, [
    actor.membershipId,
    team,
  ]);
  await sql(
    `INSERT INTO ${f.table('tf_table_catalog')} (id,owning_team_id,physical_table,display_name,target_revision) VALUES ($1,$2,$3,'Source','first')`,
    [tableId, team, `r_${tableId.replaceAll('-', '')}`],
  );
  await sql(`INSERT INTO ${f.table('tf_grants')} (team_id,asset_id,permission) VALUES ($1,$2,'table.row.read')`, [
    team,
    tableId,
  ]);
  const definition = { name: 'Listed', instructions: 'Only listed.', tools: [] };
  const revision = createHash('sha256').update(JSON.stringify(definition)).digest('hex');
  await sql(
    `INSERT INTO ${f.table('tf_agents')} (id,enabled,owning_team_id,display_name) VALUES ($1,true,$2,'Listed')`,
    [agentId, team],
  );
  await sql(`INSERT INTO ${f.table('tf_agent_definitions')} (agent_id,revision,definition) VALUES ($1,$2,$3)`, [
    agentId,
    revision,
    definition,
  ]);
  await sql(
    `INSERT INTO ${f.table('tf_agent_commands')} (id,agent_id,membership_id,user_id,request_id,input,status) VALUES ($1,$2,$3,$4,$1,'{}','accepted')`,
    [command, agentId, actor.membershipId, actor.userId],
  );
  await sql(
    `INSERT INTO ${f.table('tf_soul_revisions')} (revision,parent_revision,agent_command_id,bundle_key,bundle_sha256) VALUES ($1,$2,$3,'fixture',$4)`,
    [soul, '0'.repeat(40), command, 'b'.repeat(64)],
  );
  await sql(
    `INSERT INTO ${f.table('tf_agent_saved_revisions')} (agent_id,soul_revision,definition_revision,projection) VALUES ($1,$2,$3,'{}')`,
    [agentId, soul, revision],
  );
  await sql(`UPDATE ${f.table('tf_agents')} SET saved_revision=$2 WHERE id=$1`, [agentId, soul]);
  await sql(`INSERT INTO ${f.table('tf_agent_grants')} (agent_id,team_id,permission) VALUES ($1,$2,'read')`, [
    agentId,
    team,
  ]);
  await sql('BEGIN');
  await sql(
    `INSERT INTO ${f.table('tf_workspace_skills')} (id,creator_id,saved_revision,active_revision,enabled) VALUES ($1,$2,$3,$3,true)`,
    [skillId, actor.membershipId, skillRevision],
  );
  await sql(
    `INSERT INTO ${f.table('tf_workspace_skill_revisions')} (skill_id,revision,definition,author_id) VALUES ($1,$2,$3,$4)`,
    [skillId, skillRevision, { name: 'Listed', instructions: 'Only listed.' }, actor.membershipId],
  );
  await sql(`INSERT INTO ${f.table('tf_workspace_skill_reviews')} (skill_id,revision,reviewer_id) VALUES ($1,$2,$3)`, [
    skillId,
    skillRevision,
    actor.membershipId,
  ]);
  await sql('COMMIT');
  await sql(
    `INSERT INTO ${f.table('tf_skill_person_grants')} (skill_id,membership_id,permission) VALUES ($1,$2,'read')`,
    [skillId, actor.membershipId],
  );
  const sources = [
    { kind: 'table-schema', tableId, revision: 'first' },
    { kind: 'agent-definition', agentId, revision: soul },
    { kind: 'workspace-skill', skillId, revision: skillRevision },
  ];
  const inTransaction = check =>
    f.runtime.transaction(w.id, commonCompatibility, async tx => {
      await lockAuthorization(tx);
      await check(tx);
    });
  const pinned = () => inTransaction(tx => requireDraftSources(tx, actor, sources));
  const saved = async () => {
    await inTransaction(tx => requireDraftSources(tx, actor, sources, new Set(), undefined, { savedDefinition: true }));
    await inTransaction(tx => requireWorkflowDefinitionSources(tx, actor, sources));
  };
  await saved();
  await sql(`UPDATE ${f.table('tf_table_catalog')} SET target_revision='second' WHERE id=$1`, [tableId]);
  await sql(`UPDATE ${f.table('tf_agents')} SET deleted_at=now() WHERE id=$1`, [agentId]);
  await sql(`UPDATE ${f.table('tf_workspace_skills')} SET enabled=false WHERE id=$1`, [skillId]);
  await assert.rejects(pinned(), AccessDenied);
  await saved();
  await inTransaction(tx => requireProtectedSource(tx, actor, sources[1]));
  await sql(`DELETE FROM ${f.table('tf_skill_person_grants')} WHERE skill_id=$1`, [skillId]);
  await assert.rejects(saved(), AccessDenied);
  await sql(
    `INSERT INTO ${f.table('tf_skill_person_grants')} (skill_id,membership_id,permission) VALUES ($1,$2,'read')`,
    [skillId, actor.membershipId],
  );
  await sql(`UPDATE ${f.table('tf_workspace_skills')} SET deleted_at=now() WHERE id=$1`, [skillId]);
  await saved();
  await sql(`UPDATE ${f.table('tf_agents')} SET deleted_at=NULL WHERE id=$1`, [agentId]);
  await sql(`DELETE FROM ${f.table('tf_agent_grants')} WHERE agent_id=$1`, [agentId]);
  await assert.rejects(saved(), AccessDenied);
  await sql(`UPDATE ${f.table('tf_agents')} SET deleted_at=now() WHERE id=$1`, [agentId]);
  await assert.rejects(
    inTransaction(tx => requireProtectedSource(tx, actor, sources[1])),
    AccessDenied,
  );
  await sql(`UPDATE ${f.table('tf_agents')} SET deleted_at=NULL WHERE id=$1`, [agentId]);
  await sql(`INSERT INTO ${f.table('tf_agent_grants')} (agent_id,team_id,permission) VALUES ($1,$2,'read')`, [
    agentId,
    team,
  ]);
  await saved();
  await sql(`DELETE FROM ${f.table('tf_grants')} WHERE asset_id=$1`, [tableId]);
  await assert.rejects(saved(), AccessDenied);
});

test('a shared inventory read walks each definition once and still hides everything built on lost access', async t => {
  const f = await conversationFixture();
  const url = new URL(process.env.TEST_ADMIN_DATABASE_URL!);
  url.pathname = new URL(f.db.login(f.workspace)).pathname;
  const admin = new Client({ connectionString: url.href });
  await admin.connect();
  t.after(async () => {
    await admin.end();
    await f.close();
  });
  const actor = { kind: 'human' as const, membershipId: randomUUID(), userId: randomUUID() };
  const sql = (text: string, values: unknown[] = []) => admin.query(text, values);
  const digest = (value: string) => createHash('sha256').update(value).digest('hex');
  const team = randomUUID(),
    conversation = randomUUID(),
    soul = 'a'.repeat(40);
  const agents = Array.from({ length: 12 }, () => randomUUID());
  const tables = [randomUUID(), randomUUID()];
  await sql('SET session_replication_role=replica');
  await sql(`INSERT INTO ${f.table('tf_memberships')} (id,user_id,role) VALUES ($1,$2,'member')`, [
    actor.membershipId,
    actor.userId,
  ]);
  await sql(`INSERT INTO ${f.table('tf_teams')} (id,name) VALUES ($1,'Readers')`, [team]);
  await sql(`INSERT INTO ${f.table('tf_member_teams')} (membership_id,team_id) VALUES ($1,$2)`, [
    actor.membershipId,
    team,
  ]);
  const allow = (tableId: string) =>
    sql(`INSERT INTO ${f.table('tf_grants')} (team_id,asset_id,permission) VALUES ($1,$2,'table.row.read')`, [
      team,
      tableId,
    ]);
  for (const [index, id] of tables.entries()) {
    await sql(
      `INSERT INTO ${f.table('tf_table_catalog')} (id,owning_team_id,physical_table,display_name,target_revision,applied_revision) VALUES ($1,$2,$3,$4,$5,$5)`,
      [id, team, `r_${id.replaceAll('-', '')}`, `Table ${index}`, soul],
    );
    await allow(id);
  }
  await sql(
    `INSERT INTO ${f.table('tf_soul_revisions')} (revision,parent_revision,agent_command_id,bundle_key,bundle_sha256) VALUES ($1,$2,$3,'fixture',$4)`,
    [soul, '0'.repeat(40), randomUUID(), digest('bundle')],
  );
  for (const [index, id] of agents.entries()) {
    const command = randomUUID(),
      draft = randomUUID();
    const definition = { name: `Agent ${index}`, instructions: 'Help.', tools: [] };
    const sources = [
      { kind: 'table-schema', tableId: tables[index === 5 ? 1 : 0], revision: soul },
      ...(index ? [{ kind: 'agent-definition', agentId: agents[index - 1], revision: soul }] : []),
    ];
    await sql(
      `INSERT INTO ${f.table('tf_agents')} (id,enabled,owning_team_id,display_name,saved_revision) VALUES ($1,true,$2,$3,$4)`,
      [id, team, definition.name, soul],
    );
    await sql(`INSERT INTO ${f.table('tf_agent_definitions')} (agent_id,revision,definition) VALUES ($1,$2,$3)`, [
      id,
      digest(id),
      definition,
    ]);
    await sql(
      `INSERT INTO ${f.table('tf_agent_commands')} (id,agent_id,membership_id,user_id,request_id,input,status,accepted_revision) VALUES ($1,$2,$3,$4,$1,'{}','accepted',$5)`,
      [command, id, actor.membershipId, actor.userId, soul],
    );
    await sql(
      `INSERT INTO ${f.table('tf_agent_saved_revisions')} (agent_id,soul_revision,definition_revision,projection) VALUES ($1,$2,$3,'{}')`,
      [id, soul, digest(id)],
    );
    await sql(`INSERT INTO ${f.table('tf_agent_grants')} (agent_id,team_id,permission) VALUES ($1,$2,'read')`, [
      id,
      team,
    ]);
    await sql(
      `INSERT INTO ${f.table('tf_chat_authoring_drafts')} (id,conversation_id,turn_id,membership_id,user_id,proposal,digest,sources) VALUES ($1,$2,$1,$3,$4,$5,$6,$7)`,
      [
        draft,
        conversation,
        actor.membershipId,
        actor.userId,
        { kind: 'agent', targetId: id },
        digest(draft),
        JSON.stringify(sources),
      ],
    );
    await sql(
      `INSERT INTO ${f.table('tf_chat_authoring_decisions')} (draft_id,membership_id,command_id,input,outcome) VALUES ($1,$2,$1,'{}',$3)`,
      [draft, actor.membershipId, { kind: 'agent', receipt: { commandId: command } }],
    );
  }
  const draftReads: string[] = [];
  const counted = {
    transaction: (id, range, operation) =>
      f.runtime.transaction(id, range, async tx => {
        const query = tx.client.query.bind(tx.client);
        tx.client.query = (...args) => {
          if (String(args[0]).includes('tf_chat_authoring_drafts')) draftReads.push(JSON.stringify(args));
          return query(...args);
        };
        try {
          return await operation(tx);
        } finally {
          delete (tx.client as { query?: unknown }).query;
        }
      }),
  };
  const listed = () =>
    counted.transaction(f.workspace.id, commonCompatibility, tx =>
      withCheckedSources(tx, async () => {
        const shared = { transaction: (_id, _range, operation) => operation(tx) };
        const read = await readWorkspaceInventory(shared, f.workspace.id, actor);
        return read.inventory!.agents.map(agent => agent.id).toSorted();
      }),
    );
  assert.deepEqual(await listed(), agents.toSorted());
  assert.equal(new Set(draftReads).size, draftReads.length);
  await sql(`DELETE FROM ${f.table('tf_grants')} WHERE asset_id=$1`, [tables[1]]);
  assert.deepEqual(await listed(), agents.slice(0, 5).toSorted());
  await allow(tables[1]!);
  assert.deepEqual(await listed(), agents.toSorted());
});

test('answers from a looser file check are never reused by a strict one, or after the shared read ends', async t => {
  const f = await conversationFixture();
  t.after(() => f.close());
  const actor = { kind: 'human' as const, membershipId: f.workspace.membershipId, userId: f.workspace.userId };
  const source = {
    kind: 'library-file' as const,
    fileId: randomUUID(),
    membershipId: actor.membershipId,
    read: null,
  };
  await f.runtime.transaction(f.workspace.id, commonCompatibility, async tx => {
    let checks = 0;
    const loose = { ...tx, requireTulipFarmFile: async () => void checks++ };
    const strict = {
      ...tx,
      requireTulipFarmFile: async () => {
        throw new AccessDenied();
      },
    };
    await withCheckedSources(tx, async () => {
      await requireProtectedSource(loose, actor, source);
      await requireProtectedSource(loose, actor, source);
      assert.equal(checks, 1);
      await assert.rejects(requireProtectedSource(strict, actor, source), AccessDenied);
      await requireProtectedSource(loose, actor, source);
      assert.equal(checks, 1);
    });
    await requireProtectedSource(loose, actor, source);
    assert.equal(checks, 2);
  });
});

test('earlier replies check each table once, without mixing columns with rows, people, or a later read', async t => {
  const f = await conversationFixture();
  t.after(() => f.close());
  const sql = (text: string, values: unknown[]) => f.db.platform.query(text, values);
  const person = () => ({ kind: 'human' as const, membershipId: randomUUID(), userId: randomUUID() });
  const [reader, outsider] = [person(), person()];
  const [team, rows, columns] = [randomUUID(), randomUUID(), randomUUID()];
  for (const { membershipId, userId } of [reader, outsider])
    await sql(`INSERT INTO ${f.table('tf_memberships')} (id,user_id,role) VALUES ($1,$2,'member')`, [
      membershipId,
      userId,
    ]);
  await sql(`INSERT INTO ${f.table('tf_teams')} (id,name) VALUES ($1,'Table readers')`, [team]);
  await sql(`INSERT INTO ${f.table('tf_member_teams')} (membership_id,team_id) VALUES ($1,$2)`, [
    reader.membershipId,
    team,
  ]);
  for (const [id, permission] of [
    [rows, 'table.row.read'],
    [columns, 'table.schema.manage'],
  ] as const) {
    await sql(
      `INSERT INTO ${f.table('tf_table_catalog')} (id,owning_team_id,physical_table,display_name,target_revision) VALUES ($1,$2,$3,'Shared','revision')`,
      [id, team, `r_${id.replaceAll('-', '')}`],
    );
    await sql(`INSERT INTO ${f.table('tf_grants')} (team_id,asset_id,permission) VALUES ($1,$2,$3)`, [
      team,
      id,
      permission,
    ]);
  }
  const reply = (kind: 'table-rows' | 'table-schema', tableId: string, revision = 'revision') => ({
    message_id: randomUUID(),
    sources: [{ kind, tableId, revision }],
  });
  const read = async (replies: ReturnType<typeof reply>[], people = [reader]) =>
    f.runtime.transaction(f.workspace.id, commonCompatibility, async tx => {
      let queries = 0;
      const query = tx.client.query.bind(tx.client) as (...args: unknown[]) => unknown;
      Object.assign(tx.client, { query: (...args: unknown[]) => (queries++, query(...args)) });
      try {
        const seen = await withCheckedSources(tx, async () => {
          const answers: string[][] = [];
          for (const actor of people)
            answers.push([...(await readableReplies(tx, actor, randomUUID(), replies, false))]);
          return answers;
        });
        return { seen, queries };
      } finally {
        delete (tx.client as { query?: unknown }).query;
      }
    });

  const [first, second, schema, denied] = [
    reply('table-rows', rows),
    reply('table-rows', rows, 'older revision'),
    reply('table-schema', columns),
    reply('table-rows', columns),
  ];
  assert.equal((await read([first, second, second, second])).queries, (await read([first])).queries);
  const everything = [first, second, schema, denied];
  const allowed = [first, second, schema].map(item => item.message_id);
  assert.deepEqual((await read(everything, [reader, outsider])).seen, [allowed, []]);
  assert.deepEqual((await read(everything.toReversed(), [outsider, reader])).seen, [[], allowed.toReversed()]);

  await sql(`DELETE FROM ${f.table('tf_grants')} WHERE asset_id=$1`, [rows]);
  assert.deepEqual((await read(everything)).seen, [[schema.message_id]]);
});
