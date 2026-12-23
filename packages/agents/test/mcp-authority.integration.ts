import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { AccessDenied, PersonalMemoryDenied } from '@tulipfarm/access';
import { commonCompatibility, createWorkspaceRuntime } from '@tulipfarm/workspace-storage/runtime';
import { workspaceTableMigrations } from '@tulipfarm/workspaces/table-migrations';
import { conversationFixture } from '../../conversations/test/fixture.ts';
import { fixture } from '../../workspace-storage/test/integration/fixture.ts';
import { authorizeMcpSelection, authorizeMcpSources } from '../src/mcp-authority.ts';
import { agentCompatibility } from '../src/store.ts';
import { savedTaskAgent } from './task-fixture.ts';

test('an MCP selection uses the newest live activation and empties for a task whose activation was revoked', async t => {
  const db = await fixture();
  let runtime;
  t.after(async () => {
    await runtime?.close();
    await db.close();
  });
  const w = await db.create(await workspaceTableMigrations()),
    table = name => `"${w.names.schema}".${name}`;
  runtime = createWorkspaceRuntime({
    replicaCount: 1,
    reservedConnections: 2,
    databaseConnectionBudget: 20,
    resolveCredential: async id => ({ workspaceId: id, generation: 1, connectionString: db.login(w) }),
  });
  const actor = { kind: 'human', userId: w.userId, membershipId: w.membershipId };
  const slot = { id: 'tickets', serverIdentity: 'b'.repeat(64), tools: [{ name: 'create', revision: 'a'.repeat(64) }] };
  const agent = await savedTaskAgent(db, w, runtime, w.userId, w.membershipId, [], ['rows.list'], [slot]);
  await db.platform.query(`UPDATE ${table('tf_agents')} SET enabled=true WHERE id=$1`, [agent.agentId]);
  const authorize = subject =>
    runtime.transaction(w.id, agentCompatibility, transaction =>
      authorizeMcpSelection({ transaction, actor, subject }),
    );
  const { id: slotId, ...granted } = slot,
    slots = [{ slotId, ...granted }];
  const draft = { kind: 'task-draft', id: randomUUID(), agentId: agent.agentId };

  await agent.activate();
  assert.equal(
    (
      await db.platform.query(
        `SELECT count(*)::integer AS n FROM ${table('tf_agent_activations')} WHERE agent_id=$1 AND revoked_at IS NULL`,
        [agent.agentId],
      )
    ).rows[0].n,
    2,
  );
  assert.deepEqual((await authorize(draft)).slots, slots, 'two live activations still allow a selection');

  const taskId = randomUUID();
  await db.platform.query(
    `INSERT INTO ${table('tf_agent_tasks')} (id,owner_user_id,owner_membership_id,agent_id,activation_id,definition_revision,skills,scope,limits,flow_id,status)
    VALUES ($1,$2,$3,$4,$5,$6,'[]','[]','{}',gen_random_uuid(),'completed')`,
    [taskId, w.userId, w.membershipId, agent.agentId, agent.activationId, agent.revision],
  );
  await db.platform.query(
    `INSERT INTO ${table('tf_agent_task_messages')} (task_id,sequence,generation,role,text,sources) VALUES ($1,0,0,'owner','Open a ticket.','[]'::jsonb)`,
    [taskId],
  );
  assert.deepEqual((await authorize({ kind: 'task', id: taskId })).slots, slots);

  await db.platform.query(`UPDATE ${table('tf_agent_activations')} SET revoked_at=now() WHERE agent_id=$1`, [
    agent.agentId,
  ]);
  const revoked = await authorize({ kind: 'task', id: taskId });
  assert.deepEqual(revoked.slots, [], 'a task whose activation was revoked opens with no MCP integrations');
  assert.deepEqual(revoked.sources[0], { kind: 'private-task', taskId });
  await assert.rejects(authorize(draft), AccessDenied, 'an agent without a live activation offers no selection');
});

test("MCP source checks accept the requester's own personal memory and refuse other memory, Slack turns and unknown provenance", async t => {
  const db = await fixture();
  let runtime;
  t.after(async () => {
    await runtime?.close();
    await db.close();
  });
  const w = await db.create(await workspaceTableMigrations());
  runtime = createWorkspaceRuntime({
    replicaCount: 1,
    reservedConnections: 2,
    databaseConnectionBudget: 20,
    resolveCredential: async id => ({ workspaceId: id, generation: 1, connectionString: db.login(w) }),
  });
  const actor = { kind: 'human', userId: w.userId, membershipId: w.membershipId };
  const other = randomUUID();
  await db.platform.query(`INSERT INTO "${w.names.schema}".tf_memberships (id,user_id,role) VALUES ($1,$2,'member')`, [
    other,
    randomUUID(),
  ]);
  const authorize = sources =>
    runtime.transaction(w.id, agentCompatibility, transaction => authorizeMcpSources({ transaction, actor, sources }));

  await authorize([{ kind: 'personal-memory', membershipId: w.membershipId }]);
  await assert.rejects(
    authorize([{ kind: 'personal-memory', membershipId: other }]),
    PersonalMemoryDenied,
    "another member's memory is refused",
  );
  for (const source of [
    { kind: 'shared-slack-turn', eventId: randomUUID() },
    { kind: 'unknown' },
    { kind: 'unavailable' },
  ])
    await assert.rejects(authorize([source]), AccessDenied, `${source.kind} is refused`);
});

test('an MCP source check follows a table a chat read before its columns changed, but not lost table access', async t => {
  const f = await conversationFixture();
  t.after(() => f.close());
  const w = f.workspace;
  const actor = { kind: 'human', membershipId: randomUUID(), userId: randomUUID() };
  const team = randomUUID();
  const tableId = randomUUID();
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
    `INSERT INTO ${f.table('tf_table_catalog')} (id,owning_team_id,physical_table,display_name,target_revision,applied_revision) VALUES ($1,$2,$3,'Source','first','first')`,
    [tableId, team, `r_${tableId.replaceAll('-', '')}`],
  );
  await sql(`INSERT INTO ${f.table('tf_grants')} (team_id,asset_id,permission) VALUES ($1,$2,'table.row.read')`, [
    team,
    tableId,
  ]);
  const chatId = randomUUID();
  await f.store.create(w.id, actor.userId, { chatId, commandId: randomUUID() });
  const { turnId } = await f.store.send(w.id, actor.userId, chatId, {
    commandId: randomUUID(),
    messageId: randomUUID(),
    parts: [{ kind: 'text', text: 'What is in this table?' }],
  });
  const read = [
    { kind: 'table-rows', tableId, revision: 'first' },
    { kind: 'table-schema', tableId, revision: 'first' },
  ];
  await sql(`INSERT INTO ${f.table('tf_conversation_model_sources')} (turn_id,epoch,step,sources) VALUES ($1,1,1,$2)`, [
    turnId,
    JSON.stringify(read),
  ]);
  const sources = [{ kind: 'private-conversation', conversationId: chatId }, ...read];
  const authorize = () =>
    f.runtime.transaction(w.id, commonCompatibility, transaction =>
      authorizeMcpSources({ transaction, actor, sources }),
    );
  await authorize();
  await sql(
    `UPDATE ${f.table('tf_table_catalog')} SET target_revision='second',applied_revision='second' WHERE id=$1`,
    [tableId],
  );
  await authorize();
  await sql(`DELETE FROM ${f.table('tf_grants')} WHERE asset_id=$1`, [tableId]);
  await assert.rejects(authorize(), AccessDenied);
});
