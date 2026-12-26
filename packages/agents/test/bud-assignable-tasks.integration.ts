import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { AccessDenied, lockAndResolveHuman, requireTaskInvocation } from '@tulipfarm/access';
import { createWorkspaceRuntime, commonCompatibility } from '@tulipfarm/workspace-storage/runtime';
import { workspaceTableMigrations } from '@tulipfarm/workspaces/table-migrations';
import { createTableService } from '@tulipfarm/tables/service';
import { activeGeneration } from '@tulipfarm/tables/store';
import { budAgentActor, budAgentId, taskFields } from '@tulipfarm/tables/tasks-table';
import { markTaskPrivate, setTaskSharing } from '@tulipfarm/tables/task-privacy';
import { fixture, loadPlatformBaseline } from '../../workspace-storage/test/integration/fixture.ts';
import { createActorDirectory } from '../src/actors.ts';
import { createRowAssignments } from '../src/row-assignments.ts';
import { createRowWork } from '../src/row-work.ts';
import { createSavedAgentService } from '../src/saved-service.ts';
import { listTasks, taskOfKey, taskValues } from '../src/task-tools.ts';
import { createTaskRuntime } from '../src/task-runtime.ts';
import { createAgentTasks } from '../src/tasks.ts';
import { syntheticContinuity } from './continuity-fixture.ts';

async function setup(t: test.TestContext) {
  const db = await fixture();
  let runtime: ReturnType<typeof createWorkspaceRuntime> | undefined;
  t.after(async () => {
    await runtime?.close();
    await db.close();
  });
  await loadPlatformBaseline(db.platform);
  const workspace = await db.create(await workspaceTableMigrations());
  const s = `"${workspace.names.schema}"`;
  runtime = createWorkspaceRuntime({
    resolveCredential: async () => ({
      workspaceId: workspace.id,
      generation: 1,
      connectionString: db.login(workspace),
    }),
    replicaCount: 1,
    reservedConnections: 2,
    databaseConnectionBudget: 30,
  });
  const query = async (sql: string, params?: unknown[]) => (await db.platform.query(sql, params)).rows;
  const otherUserId = randomUUID();
  const otherMembershipId = randomUUID();
  await query(`INSERT INTO ${s}.tf_memberships(id,user_id,role) VALUES($1,$2,'member')`, [
    otherMembershipId,
    otherUserId,
  ]);
  const [{ id: tableId }] = (await query(
    `SELECT core_definition->>'id' AS id FROM ${s}.tf_system_tables WHERE kind='tasks'`,
  )) as [{ id: string }];
  const { revision: tableRevision } = await runtime.transaction(workspace.id, commonCompatibility, tx =>
    activeGeneration(tx, tableId),
  );
  const tables = createTableService(runtime, { readableFiles: async () => new Set() }, commonCompatibility);
  return {
    runtime,
    workspace,
    otherUserId,
    otherMembershipId,
    tableId,
    tableRevision,
    tables,
    query,
    s,
  };
}

test('an agent the person cannot run is listed as unavailable without failing the directory', async t => {
  const { runtime, workspace, query, s } = await setup(t);
  const agentId = randomUUID();
  const revision = 'a'.repeat(40);
  const definitionRevision = 'b'.repeat(64);
  await query(`INSERT INTO ${s}.tf_agents(id,enabled,display_name) VALUES($1,true,'Unshared agent')`, [agentId]);
  await query(`INSERT INTO ${s}.tf_agent_definitions(agent_id,revision,definition) VALUES($1,$2,'{}')`, [
    agentId,
    definitionRevision,
  ]);
  const command = randomUUID();
  await query(
    `INSERT INTO ${s}.tf_agent_commands(id,agent_id,membership_id,user_id,request_id,input) VALUES($1,$2,$3,$4,$5,'{}')`,
    [command, agentId, workspace.membershipId, workspace.userId, randomUUID()],
  );
  await query(
    `INSERT INTO ${s}.tf_soul_revisions(revision,agent_command_id,bundle_key,bundle_sha256) VALUES($1,$2,'k','s')`,
    [revision, command],
  );
  await query(
    `INSERT INTO ${s}.tf_agent_saved_revisions(agent_id,soul_revision,definition_revision,projection) VALUES($1,$2,$3,'{}')`,
    [agentId, revision, definitionRevision],
  );
  await query(`UPDATE ${s}.tf_agents SET saved_revision=$2 WHERE id=$1`, [agentId, revision]);
  const read = async () =>
    (await createActorDirectory(runtime).read(workspace.id, workspace.userId, commonCompatibility)).agents;
  assert.deepEqual(await read(), [
    { id: budAgentId, name: 'Bud', available: true },
    { id: agentId, name: 'Unshared agent', available: false },
  ]);
  await query(`INSERT INTO ${s}.tf_agent_person_grants(agent_id,membership_id,permission) VALUES($1,$2,'invoke')`, [
    agentId,
    workspace.membershipId,
  ]);
  assert.equal((await read()).find(agent => agent.id === agentId)?.available, true);
});

test('built-in Bud is assignable, starts runs without saved-agent setup, and stays out of saved agents list', async t => {
  const { runtime, workspace, tableId, tableRevision, tables } = await setup(t);
  const actors = createActorDirectory(runtime);
  const directory = await actors.read(workspace.id, workspace.userId, commonCompatibility);
  assert.equal(directory.agents[0]?.id, budAgentId);
  assert.equal(directory.agents[0]?.name, 'Bud');
  assert.equal(directory.agents[0]?.available, true);

  const saved = createSavedAgentService(runtime);
  const savedList = await saved.list(workspace.id, workspace.userId, {});
  assert.equal(
    savedList.agents.some(agent => agent.id === budAgentId),
    false,
  );

  const defaultValues = await runtime.transaction(workspace.id, commonCompatibility, tx =>
    taskValues(tx, tableId, { tool: 'tasks.create', title: 'File visa' }, { defaultToBud: true }),
  );
  assert.deepEqual(defaultValues[taskFields.assignee], { kind: 'actor', actor: budAgentActor });

  const boardValues = await runtime.transaction(workspace.id, commonCompatibility, tx =>
    taskValues(tx, tableId, { tool: 'tasks.create', title: 'Board task' }),
  );
  assert.equal(boardValues[taskFields.assignee], undefined);

  const recordId = randomUUID();
  await tables.mutate(workspace.id, workspace.userId, {
    tableId,
    revision: tableRevision,
    kind: 'create',
    recordId,
    values: {
      [taskFields.title]: { kind: 'text', value: 'Claim airline refund' },
      [taskFields.assignee]: { kind: 'actor', actor: budAgentActor },
    },
  });

  const agentTasks = createAgentTasks(runtime);
  const woken: string[] = [];
  const assignments = createRowAssignments({
    runtime,
    start: (wsId, userId, input) => agentTasks.startForWorkflow(wsId, userId, input),
    pause: async () => {},
    wake: async (_wsId, taskId) => {
      woken.push(taskId);
    },
  });

  await assignments.step(workspace.id);
  assert.equal(woken.length, 1);

  const rowWork = createRowWork(runtime, commonCompatibility);
  const thread = await rowWork.thread(workspace.id, workspace.userId, tableId, recordId);
  assert.equal(thread.assignment?.agentId, budAgentId);
  assert.equal(thread.assignment?.runState, 'working');
  assert.equal(thread.assignment?.canRunNow, true);
});

test('built-in Bud starts and checks sources when an assigned task has a row attachment', async t => {
  const { runtime, workspace, tableId, tableRevision, tables, query, s } = await setup(t);
  const recordId = randomUUID();
  await tables.mutate(workspace.id, workspace.userId, {
    tableId,
    revision: tableRevision,
    kind: 'create',
    recordId,
    values: {
      [taskFields.title]: { kind: 'text', value: 'Fix inbox layout' },
      [taskFields.assignee]: { kind: 'actor', actor: budAgentActor },
    },
  });
  const attachmentId = randomUUID();
  await query(
    `INSERT INTO ${s}.tf_row_attachments(id,table_id,row_id,thread_item_id,object_key,filename,media_type,size,sha256,creator_membership_id)
      VALUES($1,$2,$3,NULL,gen_random_uuid(),'screenshot.png','image/png',10,$4,$5)`,
    [attachmentId, tableId, recordId, 'a'.repeat(64), workspace.membershipId],
  );

  const agentTasks = createAgentTasks(runtime);
  const woken: string[] = [];
  const assignments = createRowAssignments({
    runtime,
    start: (wsId, userId, input) => agentTasks.startForWorkflow(wsId, userId, input),
    pause: async () => {},
    wake: async (_wsId, taskId) => {
      woken.push(taskId);
    },
  });

  await assignments.step(workspace.id);
  assert.equal(woken.length, 1);

  const taskId = woken[0]!;
  const task = await agentTasks.read(workspace.id, workspace.userId, taskId);
  const [message] = (await query(
    `SELECT sources FROM ${s}.tf_agent_task_messages WHERE task_id=$1 ORDER BY sequence LIMIT 1`,
    [taskId],
  )) as [{ sources: unknown }];
  assert.deepEqual(message.sources, [{ kind: 'row-attachment', tableId, attachmentId }]);

  const runId = randomUUID();
  await query(
    `INSERT INTO ${s}.tf_agent_runs (id,agent_id,activation_id,definition_revision,kind,user_id,membership_id,status,scope,task_id,task_generation)
      VALUES ($1,$2,$3,$4,'delegated',$5,$6,'ready','[]',$7,$8)`,
    [
      runId,
      task.agentId,
      task.activationId,
      task.definitionRevision,
      workspace.userId,
      workspace.membershipId,
      taskId,
      task.generation,
    ],
  );
  await agentTasks.checkSources(
    workspace.id,
    workspace.userId,
    [{ kind: 'row-attachment', tableId, attachmentId }],
    runId,
  );
  await assert.rejects(
    agentTasks.checkSources(
      workspace.id,
      workspace.userId,
      [{ kind: 'row-attachment', tableId, attachmentId }],
      randomUUID(),
    ),
    AccessDenied,
  );
});

test('an assigned Bud task runs to completion with only the access of the member who assigned it', async t => {
  const { runtime, workspace, otherUserId, otherMembershipId, tableId, tableRevision, tables, query, s } =
    await setup(t);
  const agentTasks = createAgentTasks(runtime);
  const woken: string[] = [];
  const assignments = createRowAssignments({
    runtime,
    start: (wsId, userId, input) => agentTasks.startForWorkflow(wsId, userId, input),
    pause: async () => {},
    wake: async (_wsId, taskId) => {
      woken.push(taskId);
    },
  });
  const engine = createTaskRuntime(
    runtime,
    syntheticContinuity(async () => ({ kind: 'answer', text: 'The refund is claimed.' })),
  );
  const assign = async (userId: string) => {
    await tables.mutate(workspace.id, userId, {
      tableId,
      revision: tableRevision,
      kind: 'create',
      recordId: randomUUID(),
      values: {
        [taskFields.title]: { kind: 'text', value: 'Claim airline refund' },
        [taskFields.assignee]: { kind: 'actor', actor: budAgentActor },
      },
    });
    woken.length = 0;
    await assignments.step(workspace.id);
    assert.equal(woken.length, 1);
    return woken[0]!;
  };
  const status = async (taskId: string) =>
    (await query(`SELECT status FROM ${s}.tf_agent_tasks WHERE id=$1`, [taskId]))[0]!.status;

  const taskId = await assign(workspace.userId);
  await engine.process(workspace.id, taskId);
  assert.equal(await status(taskId), 'completed');
  const [run] = await query(`SELECT agent_id,membership_id FROM ${s}.tf_agent_runs WHERE task_id=$1`, [taskId]);
  assert.deepEqual(run, { agent_id: budAgentId, membership_id: workspace.membershipId });

  const theirs = await assign(otherUserId);
  await query(`UPDATE ${s}.tf_memberships SET removed_at=now() WHERE id=$1`, [otherMembershipId]);
  await engine.process(workspace.id, theirs).catch(error => assert.ok(error instanceof AccessDenied));
  assert.notEqual(await status(theirs), 'completed');
  await assert.rejects(
    runtime.transaction(workspace.id, commonCompatibility, tx =>
      requireTaskInvocation(tx, { kind: 'human', userId: otherUserId, membershipId: otherMembershipId }, budAgentId),
    ),
    AccessDenied,
  );

  const agentId = randomUUID();
  await query(`INSERT INTO ${s}.tf_agents(id,enabled,display_name) VALUES($1,true,'Unshared agent')`, [agentId]);
  await assert.rejects(
    runtime.transaction(workspace.id, commonCompatibility, tx =>
      requireTaskInvocation(
        tx,
        { kind: 'human', userId: workspace.userId, membershipId: workspace.membershipId },
        agentId,
      ),
    ),
    AccessDenied,
  );
});

test('Bud answers a task whose table it cannot open instead of losing the whole task', async t => {
  const { runtime, workspace, tableId, tableRevision, tables, query, s } = await setup(t);
  const agentTasks = createAgentTasks(runtime);
  const woken: string[] = [];
  const assignments = createRowAssignments({
    runtime,
    start: (wsId, userId, input) => agentTasks.startForWorkflow(wsId, userId, input),
    pause: async () => {},
    wake: async (_wsId, taskId) => {
      woken.push(taskId);
    },
  });
  const assign = async () => {
    const recordId = randomUUID();
    await tables.mutate(workspace.id, workspace.userId, {
      tableId,
      revision: tableRevision,
      kind: 'create',
      recordId,
      values: {
        [taskFields.title]: { kind: 'text', value: 'Say hello' },
        [taskFields.description]: { kind: 'text', value: 'Reply with one friendly sentence.' },
        [taskFields.assignee]: { kind: 'actor', actor: budAgentActor },
      },
    });
    woken.length = 0;
    await assignments.step(workspace.id);
    assert.equal(woken.length, 1);
    return { taskId: woken[0]!, recordId };
  };
  const statusOf = async (taskId: string) =>
    (await query(`SELECT status,failure_reason FROM ${s}.tf_agent_tasks WHERE id=$1`, [taskId]))[0]!;

  for (const parallel of [false, true]) {
    const { taskId, recordId } = await assign();
    const [first] = await query(
      `SELECT text FROM ${s}.tf_agent_task_messages WHERE task_id=$1 ORDER BY sequence LIMIT 1`,
      [taskId],
    );
    assert.match(String(first?.text), /You cannot open this table/);
    const prompts: { rejectedSteps?: { reasons: string[] } }[] = [];
    const read = { tool: 'rows.get', tableId, expectedAppliedRevision: tableRevision, recordId };
    const engine = createTaskRuntime(
      runtime,
      syntheticContinuity(async (input: { prompt: string }) => {
        prompts.push(JSON.parse(input.prompt));
        if (prompts.length > 1) return { kind: 'answer', text: 'Hello there!' };
        return parallel
          ? {
              kind: 'tools',
              text: 'Reading the row.',
              calls: [
                { activity: 'Listing tables', call: { tool: 'tables.list' } },
                { activity: 'Reading the row', call: read },
              ],
            }
          : { kind: 'tool', text: 'Reading the row.', call: read };
      }),
    );
    await engine.process(workspace.id, taskId);
    assert.deepEqual(await statusOf(taskId), { status: 'pending', failure_reason: null });
    assert.deepEqual(
      await query(
        `SELECT c.id FROM ${s}.tf_agent_tool_calls c JOIN ${s}.tf_agent_task_runs b ON b.run_id=c.run_id WHERE b.task_id=$1`,
        [taskId],
      ),
      [],
      'the refused read never ran',
    );
    await engine.process(workspace.id, taskId);
    assert.match(prompts[1]?.rejectedSteps?.reasons[0] ?? '', /table this task cannot open/);
    assert.deepEqual(await statusOf(taskId), { status: 'completed', failure_reason: null });
  }
});

test('private tasks are visible only to their creator across tables, task tools, and row work', async t => {
  const { runtime, workspace, otherUserId, tableId, tableRevision, tables } = await setup(t);
  const privateId = randomUUID();
  const sharedId = randomUUID();

  await tables.mutate(workspace.id, workspace.userId, {
    tableId,
    revision: tableRevision,
    kind: 'create',
    recordId: privateId,
    values: {
      [taskFields.title]: { kind: 'text', value: 'Private visa errand' },
      [taskFields.assignee]: { kind: 'actor', actor: budAgentActor },
    },
  });
  await runtime.transaction(workspace.id, commonCompatibility, tx =>
    markTaskPrivate(tx, { tableId, rowId: privateId, ownerMembershipId: workspace.membershipId }),
  );

  await tables.mutate(workspace.id, workspace.userId, {
    tableId,
    revision: tableRevision,
    kind: 'create',
    recordId: sharedId,
    values: {
      [taskFields.title]: { kind: 'text', value: 'Shared team task' },
    },
  });
  await runtime.transaction(workspace.id, commonCompatibility, tx =>
    setTaskSharing(tx, {
      tableId,
      rowId: sharedId,
      actorMembershipId: workspace.membershipId,
      visibility: 'workspace',
      workspaceRole: 'write',
      grants: [],
    }),
  );

  const ownerPage = await tables.listPage(workspace.id, workspace.userId, {
    tableId,
    revision: tableRevision,
    query: { limit: 20 },
  });
  assert.equal(ownerPage.records.length, 2);

  const otherPage = await tables.listPage(workspace.id, otherUserId, {
    tableId,
    revision: tableRevision,
    query: { limit: 20 },
  });
  assert.deepEqual(
    otherPage.records.map(record => record.id),
    [sharedId],
  );
  assert.equal(
    await tables.read(workspace.id, otherUserId, { tableId, revision: tableRevision, recordId: privateId }),
    null,
  );

  const ownerList = await runtime.transaction(workspace.id, commonCompatibility, async tx => {
    const actor = await lockAndResolveHuman(tx, workspace.userId);
    return listTasks(tx, actor, { tool: 'tasks.list', limit: 20 });
  });
  assert.equal(ownerList.tasks.length, 2);
  const privateKey = ownerList.tasks.find(task => task.title === 'Private visa errand')?.key;
  assert.ok(privateKey);

  const otherList = await runtime.transaction(workspace.id, commonCompatibility, async tx => {
    const actor = await lockAndResolveHuman(tx, otherUserId);
    return listTasks(tx, actor, { tool: 'tasks.list', limit: 20 });
  });
  assert.deepEqual(
    otherList.tasks.map(task => task.title),
    ['Shared team task'],
  );

  await assert.rejects(
    runtime.transaction(workspace.id, commonCompatibility, async tx => {
      const actor = await lockAndResolveHuman(tx, otherUserId);
      return taskOfKey(tx, actor, privateKey);
    }),
  );

  const rowWork = createRowWork(runtime, commonCompatibility);
  await assert.rejects(rowWork.thread(workspace.id, otherUserId, tableId, privateId), AccessDenied);
  const otherKeys = await rowWork.taskKeys(workspace.id, otherUserId);
  assert.deepEqual(
    otherKeys.keys.map(item => item.rowId),
    [sharedId],
  );
  const otherActivity = await rowWork.taskActivity(workspace.id, otherUserId);
  assert.equal(
    otherActivity.tasks.some(task => task.rowId === privateId),
    false,
  );
});

test('an agent run shares a new task with its assignee only when the run may update tasks', async t => {
  const { runtime, workspace, otherUserId, otherMembershipId, tableId, tableRevision, query, s } = await setup(t);
  const tables = createTableService(
    runtime,
    { readableFiles: async () => new Set(), admitMutation: async () => {} },
    commonCompatibility,
  );
  const permissions = ['table.row.create', 'table.row.read', 'table.row.update'];
  const scopeOf = (allowed: string[]) => JSON.stringify([{ assetId: tableId, permissions: allowed }]);
  const definitionRevision = 'b'.repeat(64);
  const [activationId, teamId] = [randomUUID(), randomUUID()];
  await query(
    `INSERT INTO ${s}.tf_agent_definitions(agent_id,revision,definition) VALUES($1,$2,'{}') ON CONFLICT DO NOTHING`,
    [budAgentId, definitionRevision],
  );
  await query(`INSERT INTO ${s}.tf_agent_activations(id,agent_id,definition_revision,scope) VALUES($1,$2,$3,$4)`, [
    activationId,
    budAgentId,
    definitionRevision,
    scopeOf(permissions),
  ]);
  await query(
    `INSERT INTO ${s}.tf_agent_limits(agent_id,scope) VALUES($1,$2) ON CONFLICT(agent_id) DO UPDATE SET scope=EXCLUDED.scope`,
    [budAgentId, scopeOf(permissions)],
  );
  await query(`INSERT INTO ${s}.tf_teams(id,name) VALUES($1,'Task agents')`, [teamId]);
  await query(`INSERT INTO ${s}.tf_agent_teams(agent_id,team_id) VALUES($1,$2)`, [budAgentId, teamId]);
  for (const permission of permissions)
    await query(`INSERT INTO ${s}.tf_grants(team_id,asset_id,permission) VALUES($1,$2,$3)`, [
      teamId,
      tableId,
      permission,
    ]);
  const createAs = async (allowed: string[]) => {
    const [runId, recordId] = [randomUUID(), randomUUID()];
    await query(
      `INSERT INTO ${s}.tf_agent_runs(id,agent_id,activation_id,definition_revision,kind,user_id,membership_id,status,scope)
       VALUES($1,$2,$3,$4,'delegated',$5,$6,'ready',$7)`,
      [runId, budAgentId, activationId, definitionRevision, workspace.userId, workspace.membershipId, scopeOf(allowed)],
    );
    await tables.mutate(
      workspace.id,
      { kind: 'agent', runId },
      {
        tableId,
        revision: tableRevision,
        kind: 'create',
        recordId,
        values: {
          [taskFields.title]: { kind: 'text', value: 'Claim airline refund' },
          [taskFields.assignee]: { kind: 'actor', actor: { type: 'member', id: otherMembershipId } },
        },
      },
    );
    const notices = await query(`SELECT membership_id,kind FROM ${s}.tf_inbox_items WHERE row_id=$1`, [recordId]);
    const visible = await tables.read(workspace.id, otherUserId, { tableId, revision: tableRevision, recordId });
    return { notices, visible: visible !== null };
  };

  assert.deepEqual(await createAs(['table.row.create', 'table.row.read']), { notices: [], visible: false });
  assert.deepEqual(await createAs(permissions), {
    notices: [{ membership_id: otherMembershipId, kind: 'assigned' }],
    visible: true,
  });
});

test('a waiting assistant task and its subtask notes never show the built-in name', async t => {
  const { runtime, workspace, tableId, tableRevision, tables, query, s } = await setup(t);
  await query(
    `INSERT INTO ${s}.tf_agent_assignment_limits(agent_id,concurrent) VALUES($1,1)
     ON CONFLICT(agent_id) DO UPDATE SET concurrent=1`,
    [budAgentId],
  );
  const create = async (title: string) => {
    const recordId = randomUUID();
    await tables.mutate(workspace.id, workspace.userId, {
      tableId,
      revision: tableRevision,
      kind: 'create',
      recordId,
      values: {
        [taskFields.title]: { kind: 'text', value: title },
        [taskFields.assignee]: { kind: 'actor', actor: budAgentActor },
      },
    });
    return recordId;
  };
  const ids = [await create('Claim airline refund'), await create('Book the hotel')];
  const agentTasks = createAgentTasks(runtime);
  await createRowAssignments({
    runtime,
    start: (wsId, userId, input) => agentTasks.startForWorkflow(wsId, userId, input),
    pause: async () => {},
    wake: async () => {},
  }).step(workspace.id);

  const rowWork = createRowWork(runtime, commonCompatibility);
  const read = (rowId: string) => rowWork.thread(workspace.id, workspace.userId, tableId, rowId);
  const reasons = (await Promise.all(ids.map(read))).map(thread => thread.assignment?.reason ?? null);
  assert.deepEqual(reasons.sort(), ['Waiting: this assignee is already working on 1 row', null]);

  const addNote = (body: string) =>
    query(
      `INSERT INTO ${s}.tf_row_thread_items(id,table_id,row_id,kind,author_agent_id,body) VALUES($1,$2,$3,'progress',$4,$5)`,
      [randomUUID(), tableId, ids[0], budAgentId, body],
    );
  await addNote('I assigned to Bud finished: as my own words');
  await addNote('Subtask TUL-9 ("Pay the fee") assigned to Bud finished: Paid.');
  assert.deepEqual(
    (await read(ids[0]!)).items.filter(item => item.kind === 'progress').map(item => item.body),
    ['I assigned to Bud finished: as my own words', 'Subtask TUL-9 ("Pay the fee") finished: Paid.'],
  );
  const activity = await rowWork.taskActivity(workspace.id, workspace.userId);
  assert.equal(
    activity.tasks.find(task => task.rowId === ids[0])?.note?.body,
    'Subtask TUL-9 ("Pay the fee") finished: Paid.',
  );
});
