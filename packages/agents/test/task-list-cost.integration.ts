import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import {
  createWorkspaceRuntime,
  StorageUnavailableError,
  withCallerSignal,
} from '@tulipfarm/workspace-storage/runtime';
import { workspaceTableMigrations } from '@tulipfarm/workspaces/table-migrations';
import { fixture } from '../../workspace-storage/test/integration/fixture.ts';
import { createAgentTasks } from '../src/tasks.ts';
import { savedTaskAgent } from './task-fixture.ts';

const messagesPerTask = 8;
const taskCount = 25;

async function setup(t) {
  const db = await fixture();
  let runtime;
  t.after(async () => {
    await runtime?.close();
    await db.close();
  });
  await db.platform.query(`SET search_path TO app; DROP TABLE IF EXISTS app.accounts;
${await readFile(new URL('../../../apps/database/migrations/0001_baseline.sql', import.meta.url), 'utf8')}`);
  const w = await db.create(await workspaceTableMigrations());
  runtime = createWorkspaceRuntime({
    replicaCount: 1,
    reservedConnections: 2,
    databaseConnectionBudget: 20,
    resolveCredential: async () => ({ workspaceId: w.id, generation: 1, connectionString: db.login(w) }),
  });
  const table = name => `"${w.names.schema}".${name}`;
  const user = randomUUID(),
    member = randomUUID();
  await db.platform.query(`INSERT INTO ${table('tf_memberships')} (id,user_id,role) VALUES ($1,$2,'member')`, [
    member,
    user,
  ]);
  const agent = await savedTaskAgent(db, w, runtime, user, member);
  const integrationId = randomUUID();
  await db.platform.query(
    `INSERT INTO ${table('tf_mcp_integrations')} (id,ownership,owner_membership_id,name,endpoint,server_identity,auth_method,lifecycle,credential) VALUES ($1,'personal',$2,'Fixture','https://example.com/mcp','fixture','none','active','{}')`,
    [integrationId, member],
  );
  const tableIds = [randomUUID(), randomUUID()];
  for (const [index, id] of tableIds.entries()) {
    await db.platform.query(
      `INSERT INTO ${table('tf_table_catalog')} (id,owning_team_id,physical_table,display_name,target_revision,applied_revision) VALUES ($1,$2,$3,'Source','revision','revision')`,
      [id, agent.teamId, `list_source_${index}`],
    );
    await db.platform.query(
      `INSERT INTO ${table('tf_grants')} (team_id,asset_id,permission) VALUES ($1,$2,'table.row.read')`,
      [agent.teamId, id],
    );
  }
  const integration = { kind: 'mcp-integration', integrationId, authorizationEpoch: 1 };
  const tasks = createAgentTasks(runtime);
  const ids = [];
  for (let index = 0; index < taskCount; index++) {
    const { id } = await tasks.start(w.id, user, {
      requestId: randomUUID(),
      agentId: agent.agentId,
      text: `Listed task ${index}`,
      sources: [integration],
    });
    ids.push(id);
    const sources = JSON.stringify([integration, { kind: 'table', tableId: tableIds[index === 0 ? 1 : 0] }]);
    await db.platform.query(
      `INSERT INTO ${table('tf_agent_task_messages')} (task_id,sequence,generation,role,text,sources) SELECT $1,n,0,'agent','Answer '||n,$2 FROM generate_series(1,$3::int) n`,
      [id, sources, messagesPerTask - 1],
    );
    const runId = randomUUID();
    await db.platform.query(
      `INSERT INTO ${table('tf_agent_runs')} (id,agent_id,activation_id,definition_revision,kind,user_id,membership_id,scope,task_id,task_generation) SELECT $1,agent_id,activation_id,definition_revision,'delegated',owner_user_id,owner_membership_id,scope,id,generation FROM ${table('tf_agent_tasks')} WHERE id=$2`,
      [runId, id],
    );
    await db.platform.query(
      `INSERT INTO ${table('tf_agent_task_steps')} (task_id,generation,run_id,step,mcp_sources) VALUES ($1,0,$2,0,$3)`,
      [id, runId, sources],
    );
  }
  const statements = [];
  let onQuery = () => undefined;
  const counted = {
    ...runtime,
    transaction: (id, compatibility, operation) =>
      runtime.transaction(id, compatibility, async tx => {
        const query = tx.client.query;
        tx.client.query = function (...input) {
          statements.push(typeof input[0] === 'string' ? input[0] : input[0].text);
          onQuery(statements.length);
          return query.apply(this, input);
        };
        try {
          return await operation(tx);
        } finally {
          tx.client.query = query;
        }
      }),
  };
  return {
    db,
    w,
    table,
    user,
    ids,
    tableIds,
    runtime,
    statements,
    tasks: createAgentTasks(counted),
    startTask: () =>
      tasks.start(w.id, user, { requestId: randomUUID(), agentId: agent.agentId, text: 'New task', sources: [] }),
    watch: listener => (onQuery = listener),
  };
}

test('listing tasks checks each shared source once and hides only the task whose table was revoked', async t => {
  const f = await setup(t);
  const listed = await f.tasks.list(f.w.id, f.user);
  assert.equal(listed.tasks.length, taskCount);
  assert.ok(listed.tasks.every(task => task.historyAvailable && task.title));
  const checks = relation => f.statements.filter(sql => sql.includes(`"${relation}"`)).length;
  t.diagnostic(`${f.statements.length} statements`);
  assert.ok(checks('tf_mcp_integrations') > 0 && checks('tf_table_catalog') > 0);
  assert.ok(checks('tf_mcp_integrations') <= 5, `${checks('tf_mcp_integrations')} integration checks`);
  assert.ok(checks('tf_table_catalog') <= 10, `${checks('tf_table_catalog')} table checks`);
  assert.ok(f.statements.length <= taskCount * 40, `${f.statements.length} statements`);

  await f.db.platform.query(`DELETE FROM ${f.table('tf_grants')} WHERE asset_id=$1`, [f.tableIds[1]]);
  const remaining = await f.tasks.list(f.w.id, f.user);
  assert.deepEqual(remaining.tasks.map(task => task.id).sort(), f.ids.slice(1).sort());
});

test('a task list whose caller left stops and frees the workspace for a new task', async t => {
  const f = await setup(t);
  const caller = new AbortController();
  f.watch(count => {
    if (count === 50) caller.abort();
  });
  await assert.rejects(
    withCallerSignal(caller.signal, () => f.tasks.list(f.w.id, f.user)),
    error => error instanceof StorageUnavailableError && error.code === 'caller_left',
  );
  assert.ok(f.statements.length < 100, `${f.statements.length} statements ran after the caller left`);
  const { id } = await f.startTask();
  assert.ok(id);
});
