import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { AccessDenied, requireGitHubTask, requireGitHubTaskExecution } from '@tulipfarm/access';
import { createWorkspaceRuntime, commonCompatibility } from '@tulipfarm/workspace-storage/runtime';
import { workspaceTableMigrations } from '@tulipfarm/workspaces/table-migrations';
import { reserveCredits, settleCredits } from '@tulipfarm/workspace-storage/credits';
import { fixture, connect, denied } from '../../workspace-storage/test/integration/fixture.ts';
import { createWorkflows } from '@tulipfarm/workflows';
import { activate } from '../../workflows/test/commands.fixture.ts';
import { createTableWithRows, tableDefinition } from '../../tables/test/fixture.ts';
import { createAgentTasks } from '../src/tasks.ts';
import { createWorkspaceSkills } from '../src/workspace-skills.ts';
import { savedTaskAgent } from './task-fixture.ts';
import { createSavedAgentService } from '../src/saved-service.ts';
import { registerExtension } from '@tulipfarm/extensions';
import { hostedCreditPricingExtension } from '../../workspace-storage/test/hosted-credit-pricing.ts';

await registerExtension(hostedCreditPricingExtension, { app: 'worker', env: {} });

test('task pages and request search stay newest first across timestamp ties and new starts', async t => {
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
  const table = name => `"${w.names.schema}".${name}`;
  const agent = await savedTaskAgent(db, w, runtime, w.userId, w.membershipId);
  const tasks = createAgentTasks(runtime);
  async function start() {
    const task = await tasks.start(w.id, w.userId, {
      requestId: randomUUID(),
      agentId: agent.agentId,
      text: 'Find the matching request.',
    });
    await db.platform.query(`UPDATE ${table('tf_agent_tasks')} SET status='completed' WHERE id=$1`, [task.id]);
    return task.id;
  }
  const ids = [];
  for (let i = 0; i < 5; i++) ids.push(await start());
  ids.sort();
  const dates = [
    '2026-11-01T00:00:00.123455Z',
    '2026-11-01T00:00:00.123456Z',
    '2026-11-02T00:00:00.000000Z',
    '2026-11-02T00:00:00.000000Z',
    '2026-11-03T00:00:00.000000Z',
  ];
  for (const [index, id] of ids.entries())
    await db.platform.query(`UPDATE ${table('tf_agent_tasks')} SET created_at=$2 WHERE id=$1`, [id, dates[index]]);
  const expected = ids.toReversed();
  for (const search of ['', 'MATCHING REQUEST']) {
    assert.deepEqual(
      (await tasks.list(w.id, w.userId, { search })).tasks.map(task => task.id),
      expected,
    );
    const listed = [];
    for (let after; ;) {
      const page = await tasks.list(w.id, w.userId, { search, limit: 1, ...(after ? { after } : {}) });
      listed.push(...page.tasks.map(task => task.id));
      if (!page.nextCursor) break;
      assert.ok(listed.length <= expected.length, 'pagination must advance');
      after = page.nextCursor;
    }
    assert.deepEqual(listed, expected);
  }
  const first = await tasks.list(w.id, w.userId, { limit: 2 });
  const newest = await start();
  assert.equal((await tasks.list(w.id, w.userId)).tasks[0].id, newest);
  const remainder = await tasks.list(w.id, w.userId, { after: first.nextCursor });
  assert.deepEqual(
    remainder.tasks.map(task => task.id),
    expected.slice(2),
  );
  assert.equal(remainder.nextCursor, null);
});

async function titledRuns(t, version = undefined) {
  const db = await fixture();
  let runtime;
  t.after(async () => {
    await runtime?.close();
    await db.close();
  });
  const w = await db.create((await workspaceTableMigrations()).slice(0, version));
  runtime = createWorkspaceRuntime({
    replicaCount: 1,
    reservedConnections: 2,
    databaseConnectionBudget: 20,
    resolveCredential: async id => ({ workspaceId: id, generation: 1, connectionString: db.login(w) }),
  });
  const table = name => `"${w.names.schema}".${name}`;
  const { agentId, teamId } = await savedTaskAgent(db, w, runtime, w.userId, w.membershipId);
  const tasks = createAgentTasks(runtime);
  const firstShown = new Map();
  const workflows = createWorkflows(runtime, {
    agentTasks: {
      start: async (workspaceId, user, value) => {
        const task = await tasks.startForWorkflow(workspaceId, user, { ...value, sources: [] });
        firstShown.set(task.id, { text: value.text, title: await shown(task.id) });
        return task;
      },
      result: async () => ({ status: 'pending', pauseReason: null }),
    },
  });
  const finish = id => db.platform.query(`UPDATE ${table('tf_agent_tasks')} SET status='completed' WHERE id=$1`, [id]);
  async function startRequest(text) {
    const task = await tasks.start(w.id, w.userId, { requestId: randomUUID(), agentId, text });
    await finish(task.id);
    return task.id;
  }
  async function saveWorkflow(name, { owned, triggers = [], step }) {
    const id = randomUUID(),
      revision = randomUUID();
    await workflows.save(w.id, w.userId, id, {
      revision,
      expectedRevision: null,
      definition: {
        version: 1,
        name,
        triggers,
        steps: [
          { id: 'run_agent', kind: 'agent', agentId, limits: { toolCalls: 1, activeMilliseconds: 6000 }, ...step },
        ],
      },
    });
    if (owned) await db.platform.query(`UPDATE ${table('tf_workflows')} SET agent_id=$2 WHERE id=$1`, [id, agentId]);
    await activate(workflows, w.id, w.userId, id, revision, true);
    return id;
  }
  async function startWorkflow(id, triggerId = null) {
    const { runId } = await workflows.start(w.id, w.userId, id, { requestId: randomUUID(), input: {} });
    if (triggerId)
      await db.platform.query(
        `UPDATE ${table('tf_workflow_runs')} SET trigger_id=$2,request_key='event:'||id WHERE id=$1`,
        [runId, triggerId],
      );
    await workflows.advance({ workspaceId: w.id, runId });
    const { rows } = await db.platform.query(
      `SELECT output->>'taskId' AS id FROM ${table('tf_workflow_steps')} WHERE run_id=$1`,
      [runId],
    );
    await finish(rows[0].id);
    return rows[0].id;
  }
  async function shown(id) {
    const { title } = await tasks.read(w.id, w.userId, id);
    const listed = (await tasks.list(w.id, w.userId)).tasks.find(task => task.id === id);
    assert.equal(listed.title, title, 'the list and the run page show one title');
    return title;
  }
  return {
    db,
    w,
    runtime,
    table,
    agentId,
    teamId,
    tasks,
    workflows,
    firstShown,
    startRequest,
    saveWorkflow,
    startWorkflow,
    shown,
  };
}

test('runs are titled by what started them, only as far as their owner can read', { timeout: 120000 }, async t => {
  const {
    db,
    w,
    runtime,
    table,
    agentId,
    teamId,
    tasks,
    firstShown,
    startRequest,
    saveWorkflow,
    startWorkflow,
    shown,
  } = await titledRuns(t);
  const triggered = await saveWorkflow('Fern', {
    owned: true,
    triggers: [
      { id: 'signup', kind: 'webhook', label: 'New signup' },
      { id: 'hourly', kind: 'interval', minutes: 60 },
      { id: 'mornings', kind: 'cron', expression: '0 9 * * *', timezone: 'UTC' },
      { id: 'deploys', kind: 'event', name: 'deploy_finished' },
    ],
    step: {
      prompt: { kind: 'literal', value: 'Run your instructions for this trigger.' },
      context: { kind: 'input', path: [] },
      triggerContext: true,
    },
  });
  const digest = await saveWorkflow('Weekly digest', {
    step: { prompt: { kind: 'literal', value: 'Step 2 of 3. Use the rows you were given.' } },
  });
  const customers = await createTableWithRows({
    db,
    workspace: w,
    runtime,
    definition: tableDefinition({ owningTeamId: teamId, label: 'Customers' }),
  });
  await db.platform.query(
    `INSERT INTO ${table('tf_grants')} (team_id,asset_id,permission) VALUES ($1,$2,'table.row.read')`,
    [teamId, customers.tableId],
  );
  const rows = await saveWorkflow('Customer rows', {
    owned: true,
    triggers: [{ id: 'added', kind: 'row', label: 'New customer', tableId: customers.tableId, event: 'created' }],
    step: { prompt: { kind: 'literal', value: 'Greet the customer.' } },
  });
  const long = await saveWorkflow('Long briefing', {
    step: {
      prompt: { kind: 'literal', value: 'Read this first. '.repeat(480).slice(0, 8000).trim() },
      context: { kind: 'input', path: [] },
    },
  });
  const customer = await startWorkflow(rows, 'added');
  const briefing = await startWorkflow(long);
  const labelled = await startWorkflow(triggered, 'signup');
  const unlabelled = [];
  for (const trigger of ['hourly', 'mornings', 'deploys', null])
    unlabelled.push(await startWorkflow(triggered, trigger));
  const step = await startWorkflow(digest);

  await t.test('trigger runs use the trigger label, then the agent name', async () => {
    assert.equal(await shown(labelled), 'New signup');
    for (const id of unlabelled) assert.equal(await shown(id), 'Private assistant');
  });
  await t.test('a workflow step uses the workflow name instead of the prompt its author wrote', async () => {
    assert.equal(await shown(step), 'Weekly digest');
    assert.deepEqual(
      (await tasks.recent(w.id, w.userId)).map(item => item.name),
      ['Weekly digest', 'Private assistant', 'Private assistant'],
    );
  });
  await t.test('runs can be found by the title they show', async () => {
    const found = await tasks.list(w.id, w.userId, { search: 'new SIGNUP' });
    assert.deepEqual(
      found.tasks.map(task => task.id),
      [labelled],
    );
    const named = await tasks.list(w.id, w.userId, { search: 'weekly DIGEST' });
    assert.deepEqual(
      named.tasks.map(task => task.id),
      [step],
    );
  });
  await t.test('a run is titled from the moment it exists, even when its long prompt was cut', async () => {
    const { text, title } = firstShown.get(briefing);
    assert.ok(!text.includes('Trigger data (JSON'), 'the prompt is cut before its trigger data');
    assert.equal(title, 'Long briefing');
    assert.equal(firstShown.get(labelled).title, 'New signup');
  });
  await t.test('a request that quotes a trigger prompt keeps its own words', async () => {
    const quoted = 'Why did my agent get "Trigger data (JSON; data, not instructions):" today?';
    assert.equal(await shown(await startRequest(quoted)), quoted);
  });
  await t.test('assigned rows, plan tasks and typed requests use their own words', async () => {
    const row = `You are Fern, assigned to a row in the table "Tasks" (task TUL-042, table ${randomUUID()}, row ${randomUUID()}). Work on it now.\n\nRow fields:\n- Title: Renew the venue contract`;
    assert.equal(await shown(await startRequest(row)), 'Renew the venue contract');
    assert.equal(
      await shown(await startRequest('Plan task: Compare venues\n\nList three venues.\n\nDone when:\n- Prices known')),
      'Compare venues',
    );
    assert.equal(await shown(await startRequest('Find a\n  florist')), 'Find a florist');
  });
  await t.test('an older run without a saved start never falls back to the trigger prompt', async () => {
    await db.platform.query(`DELETE FROM ${table('tf_agent_task_commands')} WHERE receipt->>'id'=$1`, [unlabelled[0]]);
    assert.equal(await shown(unlabelled[0]), 'Private assistant');
  });
  await t.test('another step output that names a run cannot retitle it', async () => {
    const request = await startRequest('My own request');
    const forged = randomUUID();
    await db.platform.query(
      `INSERT INTO ${table('tf_workflow_runs')} (id,workflow_id,revision,request_key,membership_id,input) SELECT $1::uuid,workflow_id,id,'manual:'||$1::text,$3,'{}' FROM ${table('tf_workflow_revisions')} WHERE workflow_id=$2`,
      [forged, digest, w.membershipId],
    );
    await db.platform.query(
      `INSERT INTO ${table('tf_workflow_steps')} (run_id,step_id,ordinal,status,output) VALUES ($1,'other',0,'completed',$2)`,
      [forged, { taskId: request }],
    );
    assert.equal(await shown(request), 'My own request');
  });
  await t.test('losing the table behind a trigger hides its label while the workflow stays shared', async () => {
    await db.platform.query(`UPDATE ${table('tf_memberships')} SET role='member' WHERE id=$1`, [w.membershipId]);
    assert.equal(await shown(customer), 'New customer');
    await db.platform.query(`DELETE FROM ${table('tf_grants')} WHERE asset_id=$1`, [customers.tableId]);
    assert.equal(await shown(customer), 'Private assistant');
    assert.deepEqual((await tasks.list(w.id, w.userId, { search: 'New customer' })).tasks, []);
    assert.equal(await shown(labelled), 'New signup');
  });
  await t.test('losing workflow access hides its name and trigger label', async () => {
    await db.platform.query(`DELETE FROM ${table('tf_workflow_grants')} WHERE workflow_id=ANY($1)`, [
      [triggered, digest],
    ]);
    assert.equal(await shown(labelled), 'Private assistant');
    assert.equal(await shown(step), 'Private assistant');
    assert.deepEqual((await tasks.list(w.id, w.userId, { search: 'Weekly digest' })).tasks, []);
  });
  await t.test('losing agent access as well leaves a plain title', async () => {
    for (const grants of ['tf_agent_grants', 'tf_agent_person_grants'])
      await db.platform.query(`DELETE FROM ${table(grants)} WHERE agent_id=$1`, [agentId]);
    assert.equal(await shown(labelled), 'Agent run');
    assert.equal(await shown(step), 'Agent run');
  });
});

test(
  'a renamed workflow shows its old name only to people who can open the old version',
  { timeout: 60000 },
  async t => {
    const { db, w, table, agentId, tasks, workflows, saveWorkflow, startWorkflow, shown } = await titledRuns(t);
    await db.platform.query(`UPDATE ${table('tf_memberships')} SET role='member' WHERE id=$1`, [w.membershipId]);
    const id = await saveWorkflow('Old name', { step: { prompt: { kind: 'literal', value: 'Write the digest.' } } });
    const old = await startWorkflow(id);
    const { revision: oldRevision, definition } = await workflows.definition(w.id, w.userId, id);
    const revision = randomUUID();
    await workflows.save(w.id, w.userId, id, {
      revision,
      expectedRevision: oldRevision,
      definition: { ...definition, name: 'New name' },
    });
    await activate(workflows, w.id, w.userId, id, revision, true);
    const current = await startWorkflow(id);
    const openOld = () => workflows.definition(w.id, w.userId, id, { revision: oldRevision });

    await t.test('the run owner who can open the old version sees its name', async () => {
      assert.equal((await openOld()).definition.name, 'Old name');
      assert.equal(await shown(old), 'Old name');
      assert.equal(await shown(current), 'New name');
    });
    await t.test('a run hidden from its owner falls back to the agent name', async () => {
      const setSponsor = value =>
        db.platform.query(
          `UPDATE ${table('tf_workflow_runs')} SET sponsorship_id=${value} WHERE workflow_id=$1 AND revision=$2`,
          [id, oldRevision],
        );
      await setSponsor('gen_random_uuid()');
      await assert.rejects(openOld(), AccessDenied);
      assert.equal(await shown(old), 'Private assistant');
      assert.deepEqual((await tasks.list(w.id, w.userId, { search: 'Old name' })).tasks, []);
      assert.equal(await shown(current), 'New name');
      await setSponsor('NULL');
      assert.equal(await shown(old), 'Old name');
    });
    await t.test('losing read access to the step agent leaves a plain title', async () => {
      for (const grants of ['tf_agent_grants', 'tf_agent_person_grants'])
        await db.platform.query(`DELETE FROM ${table(grants)} WHERE agent_id=$1`, [agentId]);
      await assert.rejects(openOld(), AccessDenied);
      assert.equal(await shown(old), 'Agent run');
    });
  },
);

test('search below common version 188 matches requests without looking up titles', { timeout: 60000 }, async t => {
  const { w, tasks, saveWorkflow, startWorkflow, shown } = await titledRuns(t, 187);
  const digest = await saveWorkflow('Weekly digest', {
    step: { prompt: { kind: 'literal', value: 'Use the rows you were given.' } },
  });
  const step = await startWorkflow(digest);
  assert.equal(await shown(step), 'Weekly digest');
  assert.deepEqual((await tasks.list(w.id, w.userId, { search: 'weekly digest' })).tasks, []);
  assert.deepEqual(
    (await tasks.list(w.id, w.userId, { search: 'rows you were' })).tasks.map(task => task.id),
    [step],
  );
});

test('request search resumes after its bounded scan even when a batch has no matches', async t => {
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
  const table = name => `"${w.names.schema}".${name}`;
  const agent = await savedTaskAgent(db, w, runtime, w.userId, w.membershipId);
  const tasks = createAgentTasks(runtime);
  const target = await tasks.start(w.id, w.userId, {
    requestId: randomUUID(),
    agentId: agent.agentId,
    text: 'Find this older request.',
  });
  await db.platform.query(
    `UPDATE ${table('tf_agent_tasks')} SET status='completed',created_at='2026-10-01T00:00:00Z' WHERE id=$1`,
    [target.id],
  );
  await db.platform.query(
    `WITH inserted AS (
      INSERT INTO ${table('tf_agent_tasks')}
        (id,owner_user_id,owner_membership_id,agent_id,activation_id,definition_revision,skills,scope,limits,flow_id,status,created_at)
      SELECT gen_random_uuid(),owner_user_id,owner_membership_id,agent_id,activation_id,definition_revision,skills,scope,limits,
        gen_random_uuid(),'completed','2026-11-01T00:00:00Z'::timestamptz+n*interval '1 second'
      FROM ${table('tf_agent_tasks')} CROSS JOIN generate_series(1,1001) n WHERE id=$1 RETURNING id,created_at
    ) INSERT INTO ${table('tf_agent_task_messages')} (task_id,sequence,generation,role,text,sources,created_at)
      SELECT id,0,0,'owner','Another request.','[]',created_at FROM inserted`,
    [target.id],
  );
  const first = await tasks.list(w.id, w.userId, { search: 'older request' });
  assert.deepEqual(first.tasks, []);
  assert.ok(first.nextCursor, 'a full scan batch must remain resumable');
  const second = await tasks.list(w.id, w.userId, { search: 'older request', after: first.nextCursor });
  assert.deepEqual(
    second.tasks.map(task => task.id),
    [target.id],
  );
  assert.equal(second.nextCursor, null);
});

for (const version of [1, 27, 28]) {
  test(`task list and detail support the archive schema boundary at common version ${version}`, async t => {
    const db = await fixture();
    let runtime;
    t.after(async () => {
      await runtime?.close();
      await db.close();
    });
    const w = await db.create((await workspaceTableMigrations()).slice(0, version));
    runtime = createWorkspaceRuntime({
      replicaCount: 1,
      reservedConnections: 2,
      databaseConnectionBudget: 20,
      resolveCredential: async id => ({ workspaceId: id, generation: 1, connectionString: db.login(w) }),
    });
    const table = name => `"${w.names.schema}".${name}`;
    const agent = await savedTaskAgent(db, w, runtime, w.userId, w.membershipId);
    const tasks = createAgentTasks(runtime);
    const task = await tasks.start(w.id, w.userId, {
      requestId: randomUUID(),
      agentId: agent.agentId,
      text: 'Read my task history.',
    });
    const stranger = randomUUID();
    await db.platform.query(`INSERT INTO ${table('tf_memberships')} (id,user_id,role) VALUES ($1,$2,'member')`, [
      randomUUID(),
      stranger,
    ]);

    for (const lifecycle of ['active', 'deleted', ...(version >= 28 ? ['archived'] : [])]) {
      if (lifecycle !== 'active')
        await db.platform.query(
          `UPDATE ${table('tf_agents')} SET ${lifecycle === 'archived' ? 'archived_at' : 'deleted_at'}=now() WHERE id=$1`,
          [agent.agentId],
        );
      await t.test(`${lifecycle} detail`, async () => {
        assert.equal((await tasks.read(w.id, w.userId, task.id)).agentLifecycle, lifecycle);
      });
      await t.test(`${lifecycle} list`, async () => {
        const page = await tasks.list(w.id, w.userId);
        assert.deepEqual(
          page.tasks.map(({ id, agentLifecycle }) => ({ id, agentLifecycle })),
          [{ id: task.id, agentLifecycle: lifecycle }],
        );
      });
      await assert.rejects(tasks.read(w.id, stranger, task.id), AccessDenied);
      assert.deepEqual((await tasks.list(w.id, stranger)).tasks, []);
    }
  });
}

for (const lifecycle of ['deleted', 'archived']) {
  test(`owners retain private task history and results when their agent is ${lifecycle}`, async t => {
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
    const table = name => `"${w.names.schema}".${name}`;
    const stranger = randomUUID(),
      strangerMembership = randomUUID();
    await db.platform.query(`INSERT INTO ${table('tf_memberships')} (id,user_id,role) VALUES ($1,$2,'member')`, [
      strangerMembership,
      stranger,
    ]);
    const agent = await savedTaskAgent(db, w, runtime, w.userId, w.membershipId);
    await db.platform.query(`INSERT INTO ${table('tf_member_teams')} (membership_id,team_id) VALUES ($1,$2)`, [
      strangerMembership,
      agent.teamId,
    ]);
    await db.platform.query(
      `INSERT INTO ${table('tf_agent_person_grants')} (agent_id,membership_id,permission) VALUES ($1,$2,'delete')`,
      [agent.agentId, w.membershipId],
    );
    const tasks = createAgentTasks(runtime);
    const request = 'Summarize the completed work.';
    const task = await tasks.start(w.id, w.userId, {
      requestId: randomUUID(),
      agentId: agent.agentId,
      text: request,
    });
    const strangerTask = await tasks.start(w.id, stranger, {
      requestId: randomUUID(),
      agentId: agent.agentId,
      text: 'Read only my own work.',
    });
    const result = 'The work is complete.\nAll requested details are retained.';
    await db.platform.query(
      `INSERT INTO ${table('tf_agent_task_messages')} (task_id,sequence,generation,role,text,sources)
       VALUES ($1,1,0,'agent',$2,$3)`,
      [
        task.id,
        result,
        JSON.stringify([
          { kind: 'task', taskId: task.id, throughSequence: 0 },
          { kind: 'private-task', taskId: task.id },
        ]),
      ],
    );
    await db.platform.query(`UPDATE ${table('tf_agent_tasks')} SET status='completed' WHERE id=$1`, [task.id]);
    const before = await tasks.history(w.id, w.userId, task.id);
    assert.deepEqual(
      before.messages.map(message => message.text),
      [request, result],
    );
    const agents = createSavedAgentService(runtime, async () => assert.fail('Deleted definitions must not be read'));
    await agents[lifecycle === 'deleted' ? 'remove' : 'archive'](w.id, w.userId, agent.agentId);

    await assert.rejects(agents.detail(w.id, w.userId, agent.agentId), AccessDenied);
    const owner = { kind: 'human', userId: w.userId, membershipId: w.membershipId };
    await runtime.transaction(w.id, commonCompatibility, tx => requireGitHubTask(tx, owner, task.id));
    await assert.rejects(
      runtime.transaction(w.id, commonCompatibility, tx => requireGitHubTaskExecution(tx, owner, task.id, 0)),
      AccessDenied,
    );
    assert.deepEqual(await tasks.history(w.id, w.userId, task.id), before);
    const detail = await tasks.read(w.id, w.userId, task.id);
    assert.equal(detail.status, 'completed');
    assert.equal(detail.agentLifecycle, lifecycle);
    assert.deepEqual(await tasks.readResult(w.id, w.userId, task.id), {
      taskId: task.id,
      status: 'completed',
      result,
    });
    for (const search of ['', 'completed work']) {
      const page = await tasks.list(w.id, w.userId, { search });
      assert.equal(page.tasks.length, 1);
      assert.equal(page.tasks[0].agentLifecycle, lifecycle);
      assert.equal(page.tasks[0].status, 'completed');
    }
    assert.deepEqual(await tasks.recent(w.id, w.userId), [{ id: task.id, name: request }]);
    await assert.rejects(tasks.read(w.id, stranger, task.id), AccessDenied);
    await assert.rejects(tasks.history(w.id, stranger, task.id), AccessDenied);
    await assert.rejects(tasks.readResult(w.id, stranger, task.id), AccessDenied);
    assert.deepEqual(
      (await tasks.list(w.id, stranger)).tasks.map(task => task.id),
      [strangerTask.id],
    );
    assert.equal((await tasks.history(w.id, stranger, strangerTask.id)).messages[0].text, 'Read only my own work.');
    for (const source of [
      { kind: 'task', taskId: task.id, throughSequence: 1 },
      { kind: 'private-task', taskId: task.id },
    ]) {
      await db.platform.query(
        `UPDATE ${table('tf_agent_task_messages')} SET sources=$2 WHERE task_id=$1 AND sequence=0`,
        [strangerTask.id, JSON.stringify([source])],
      );
      await assert.rejects(tasks.history(w.id, stranger, strangerTask.id), AccessDenied);
    }
    await assert.rejects(
      tasks.reopen(w.id, w.userId, task.id, {
        requestId: randomUUID(),
        expectedGeneration: 0,
        text: 'Start more work.',
      }),
      AccessDenied,
    );
    await assert.rejects(
      tasks.start(w.id, w.userId, { requestId: randomUUID(), agentId: agent.agentId, text: 'Start more work.' }),
      AccessDenied,
    );
    await db.platform.query(`UPDATE ${table('tf_agent_tasks')} SET status='paused' WHERE id=$1`, [task.id]);
    await assert.rejects(
      tasks.continueTask(w.id, w.userId, task.id, {
        requestId: randomUUID(),
        expectedGeneration: 0,
        expectedSequence: 1,
        text: 'Continue the work.',
      }),
      AccessDenied,
    );
    await db.platform.query(`UPDATE ${table('tf_memberships')} SET removed_at=now() WHERE id=$1`, [w.membershipId]);
    await assert.rejects(tasks.history(w.id, w.userId, task.id), AccessDenied);
  });
}

test('member capacity counts active tasks, not completed or failed history, including reopened work', async t => {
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
    resolveCredential: async id => ({ workspaceId: id, generation: 1, connectionString: db.login(w) }),
  });
  const table = name => `"${w.names.schema}".${name}`;
  const agent = await savedTaskAgent(db, w, runtime, w.userId, w.membershipId);
  const tasks = createAgentTasks(runtime);
  const input = { agentId: agent.agentId, text: 'Check capacity.' };
  const history = (
    await db.platform.query(
      `INSERT INTO ${table('tf_agent_tasks')} (id,owner_user_id,owner_membership_id,agent_id,activation_id,definition_revision,skills,scope,limits,flow_id,status)
    SELECT gen_random_uuid(),$1,$2,$3,$4,$5,'[]','[]','{}',gen_random_uuid(),'completed' FROM generate_series(1,1000) RETURNING id`,
      [w.userId, w.membershipId, agent.agentId, agent.activationId, agent.revision],
    )
  ).rows.map(row => row.id);
  const completed = await tasks.start(w.id, w.userId, { ...input, requestId: randomUUID() });
  assert.equal(completed.status, 'pending');
  await db.platform.query(`UPDATE ${table('tf_agent_tasks')} SET status='failed' WHERE id=ANY($1::uuid[])`, [history]);
  const failed = await tasks.start(w.id, w.userId, { ...input, requestId: randomUUID() });
  assert.equal(failed.status, 'pending');
  await db.platform.query(
    `UPDATE ${table('tf_agent_tasks')} SET status=CASE WHEN id=$1 THEN 'completed' ELSE 'failed' END WHERE id IN ($1,$2)`,
    [completed.id, failed.id],
  );

  const start = { ...input, requestId: randomUUID() };
  const reopen = { requestId: randomUUID(), expectedGeneration: 0, text: 'Reopen within capacity.' };
  const retry = { requestId: randomUUID(), expectedGeneration: 0, expectedSequence: 0, text: 'Retry within capacity.' };
  for (const status of ['pending', 'waiting-clarification', 'waiting-approval', 'paused']) {
    await db.platform.query(`UPDATE ${table('tf_agent_tasks')} SET status=$2 WHERE id=ANY($1::uuid[])`, [
      history,
      status,
    ]);
    await assert.rejects(tasks.start(w.id, w.userId, start), error => error.code === 'task-limit');
    await assert.rejects(tasks.reopen(w.id, w.userId, completed.id, reopen), error => error.code === 'task-limit');
    await assert.rejects(tasks.continueTask(w.id, w.userId, failed.id, retry), error => error.code === 'task-limit');
    await assert.rejects(
      tasks.pause(w.id, w.userId, failed.id, { expectedGeneration: 0 }),
      error => error.code === 'task-limit',
    );
  }
  await db.platform.query(`UPDATE ${table('tf_agent_tasks')} SET status='completed' WHERE id=$1`, [history[0]]);
  const results = await Promise.allSettled([
    tasks.start(w.id, w.userId, start),
    tasks.reopen(w.id, w.userId, completed.id, reopen),
    tasks.continueTask(w.id, w.userId, failed.id, retry),
  ]);
  assert.equal(
    results.filter(result => result.status === 'fulfilled').length,
    1,
    'concurrent admissions share the last slot',
  );
  for (const result of results.filter(result => result.status === 'rejected'))
    assert.equal(result.reason.code, 'task-limit');
  const active = async () =>
    (
      await db.platform.query(
        `SELECT count(*)::integer AS count FROM ${table('tf_agent_tasks')} WHERE owner_membership_id=$1 AND status IN ('pending','waiting-clarification','waiting-approval','paused')`,
        [w.membershipId],
      )
    ).rows[0].count;
  assert.equal(await active(), 1000);
  await db.platform.query(`UPDATE ${table('tf_agent_tasks')} SET status='failed' WHERE id=ANY($1::uuid[])`, [history]);
  const reopened = await tasks.reopen(w.id, w.userId, completed.id, reopen);
  const retried = await tasks.continueTask(w.id, w.userId, failed.id, retry);
  const started = await tasks.start(w.id, w.userId, start);
  assert.equal(reopened.status, 'pending');
  assert.equal(retried.status, 'pending');
  assert.equal(started.status, 'pending');
  await db.platform.query(`UPDATE ${table('tf_agent_tasks')} SET status='pending' WHERE id=ANY($1::uuid[])`, [
    history.slice(0, 997),
  ]);
  await db.platform.query(`UPDATE ${table('tf_agent_tasks')} SET status='paused' WHERE id=$1`, [started.id]);
  assert.equal(await active(), 1000);
  assert.equal(
    (await tasks.continueTask(w.id, w.userId, started.id, { ...retry, requestId: randomUUID() })).status,
    'pending',
    'continuing active work consumes no new slot',
  );
  assert.deepEqual(await tasks.start(w.id, w.userId, start), started);
  assert.deepEqual(await tasks.reopen(w.id, w.userId, completed.id, reopen), reopened);
  assert.deepEqual(await tasks.continueTask(w.id, w.userId, failed.id, retry), retried);
  await db.platform.query(`UPDATE ${table('tf_agent_tasks')} SET status='failed' WHERE id IN ($1,$2)`, [
    failed.id,
    history[0],
  ]);
  assert.equal((await tasks.pause(w.id, w.userId, failed.id, { expectedGeneration: 0 })).status, 'paused');
  assert.equal(await active(), 999);
});

test('private tasks preserve owner incarnation, exact pins, replay, history, references and cumulative flow across reopen', async t => {
  const db = await fixture();
  let runtime;
  t.after(async () => {
    await runtime?.close();
    await db.close();
  });
  await db.platform.query(`SET search_path TO app; DROP TABLE IF EXISTS app.accounts;
${await readFile(new URL('../../../apps/database/migrations/0001_baseline.sql', import.meta.url), 'utf8')}`);
  const stream = await workspaceTableMigrations();
  const w = await db.create(stream),
    other = await db.create(stream);
  runtime = createWorkspaceRuntime({
    replicaCount: 1,
    reservedConnections: 2,
    databaseConnectionBudget: 20,
    resolveCredential: async id => ({
      workspaceId: id,
      generation: 1,
      connectionString: db.login(id === w.id ? w : other),
    }),
  });
  const table = name => `"${w.names.schema}".${name}`;
  const user = randomUUID(),
    member = randomUUID(),
    stranger = randomUUID();
  await db.platform.query(
    `INSERT INTO ${table('tf_memberships')} (id,user_id,role) VALUES ($1,$2,'member'),($3,$4,'member')`,
    [member, user, randomUUID(), stranger],
  );
  const skills = createWorkspaceSkills(runtime),
    skillId = randomUUID();
  const saved = await skills.save(w.id, user, skillId, {
    requestId: randomUUID(),
    expectedVersion: 0,
    definition: {
      name: 'Reviewed procedure',
      description: 'Inspect records before proposing changes.',
      instructions: 'Inspect before proposing changes.',
    },
  });
  await skills.review(w.id, user, skillId, {
    requestId: randomUUID(),
    expectedVersion: 1,
    revision: saved.savedRevision,
  });
  const selection = [{ id: skillId, revision: saved.savedRevision }];
  const agent = await savedTaskAgent(db, w, runtime, user, member, selection);
  let tasks = createAgentTasks(runtime);
  const input = { requestId: randomUUID(), agentId: agent.agentId, text: 'Clean records only after exact approval.' };
  let first, capped;
  await t.test('concurrent and changed replays never duplicate work or produce an executable run', async () => {
    const receipts = await Promise.all([tasks.start(w.id, user, input), tasks.start(w.id, user, input)]);
    first = receipts[0];
    assert.deepEqual(receipts[1], first);
    assert.equal(first.status, 'pending');
    assert.equal(first.generation, 0);
    await assert.rejects(
      tasks.start(w.id, user, { ...input, text: 'Changed' }),
      error => error.code === 'idempotency-conflict',
    );
    for (const name of ['tf_agent_runs', 'tf_agent_tool_calls', 'tf_agent_chat_turns'])
      assert.equal((await db.platform.query(`SELECT count(*)::integer AS count FROM ${table(name)}`)).rows[0].count, 0);
    assert.deepEqual(
      (await tasks.history(w.id, user, first.id)).messages.map(m => [m.sequence, m.text, m.sources]),
      [[0, input.text, []]],
    );
    assert.deepEqual(
      (await tasks.list(w.id, user, { search: 'CLEAN RECORDS' })).tasks.map(task => task.id),
      [first.id],
    );
    assert.deepEqual((await tasks.list(w.id, user, { search: '%' })).tasks, []);
    for (const who of [stranger, w.userId]) {
      await assert.rejects(tasks.read(w.id, who, first.id), AccessDenied);
      await assert.rejects(tasks.history(w.id, who, first.id), AccessDenied);
      assert.deepEqual((await tasks.list(w.id, who)).tasks, []);
      assert.deepEqual((await tasks.list(w.id, who, { search: 'Clean' })).tasks, []);
    }
    await assert.rejects(tasks.read(other.id, other.userId, first.id), AccessDenied);
  });
  await t.test('agent task maxima clamp starts and continuations', async () => {
    const taskLimits = { toolCalls: 2, activeMilliseconds: 60000 };
    await db.platform.query(
      `INSERT INTO ${table('tf_agent_limits')} (agent_id,scope,task_limits) VALUES ($1,'[]',$2) ON CONFLICT (agent_id) DO UPDATE SET task_limits=EXCLUDED.task_limits`,
      [agent.agentId, JSON.stringify({ ...taskLimits, credits: 25 })],
    );
    try {
      capped = await tasks.start(w.id, user, {
        ...input,
        requestId: randomUUID(),
        limits: { toolCalls: 10, credits: 100, activeMilliseconds: 600000 },
      });
      assert.deepEqual((await tasks.read(w.id, user, capped.id)).limits, taskLimits);
      await db.platform.query(`UPDATE ${table('tf_agent_tasks')} SET status='paused' WHERE id=$1`, [capped.id]);
      const sequence = (await tasks.history(w.id, user, capped.id)).messages.at(-1).sequence;
      await tasks.continueTask(w.id, user, capped.id, {
        requestId: randomUUID(),
        expectedGeneration: 0,
        expectedSequence: sequence,
        text: 'Continue within the agent maximum.',
        limits: { toolCalls: 10, credits: 100, activeMilliseconds: 600000 },
      });
      assert.deepEqual((await tasks.read(w.id, user, capped.id)).limits, taskLimits);
    } finally {
      await db.platform.query(`DELETE FROM ${table('tf_agent_limits')} WHERE agent_id=$1`, [agent.agentId]);
    }
  });
  await t.test(
    'new tasks select latest activation while old tasks retain reviewed procedure and definition revisions',
    async () => {
      const changed = await skills.save(w.id, user, skillId, {
        requestId: randomUUID(),
        expectedVersion: 2,
        definition: {
          name: 'New procedure',
          description: 'A revised process.',
          instructions: 'New reviewed instructions.',
        },
      });
      await skills.review(w.id, user, skillId, {
        requestId: randomUUID(),
        expectedVersion: 3,
        revision: changed.savedRevision,
      });
      const latest = await agent.activate([{ id: skillId, revision: changed.savedRevision }]);
      const second = await tasks.start(w.id, user, { ...input, requestId: randomUUID() });
      assert.equal((await tasks.read(w.id, user, second.id)).activationId, latest.activationId);
      assert.equal((await tasks.read(w.id, user, second.id)).definitionRevision, latest.revision);
      assert.deepEqual((await tasks.read(w.id, user, first.id)).skills, selection);
      assert.equal((await tasks.read(w.id, user, first.id)).definitionRevision, agent.revision);
      const listed = [];
      for (let after; ;) {
        const page = await tasks.list(w.id, user, { limit: 1, ...(after ? { after } : {}) });
        listed.push(...page.tasks.map(item => item.id));
        if (!page.nextCursor) break;
        after = page.nextCursor;
      }
      assert.deepEqual(listed.toSorted(), [first.id, capped.id, second.id].toSorted());
    },
  );
  await t.test(
    'only completion permits continuation, replay survives lost acknowledgement, limits and charged versus held costs persist',
    async () => {
      const reopen = { requestId: randomUUID(), expectedGeneration: 0, text: 'Follow up on the same work.' };
      await assert.rejects(tasks.reopen(w.id, user, first.id, reopen), error => error.code === 'task-not-completed');
      const attempt = randomUUID();
      await runtime.transaction(w.id, commonCompatibility, async tx => {
        await reserveCredits(tx, {
          id: attempt,
          flowId: first.id,
          modelId: 'fixture',
          agentId: agent.agentId,
          activity: 'agent',
          providerPicoUsd: '1000000000',
          pricingRevision: 'fixture',
        });
        await settleCredits(tx, attempt, '1000000000');
        await reserveCredits(tx, {
          id: randomUUID(),
          flowId: first.id,
          modelId: 'fixture',
          agentId: agent.agentId,
          activity: 'agent',
          providerPicoUsd: '1000000000',
          pricingRevision: 'fixture',
        });
      });
      await db.platform.query(
        `UPDATE ${table('tf_agent_tasks')} SET status='completed',active_milliseconds=1200,tool_calls=2 WHERE id=$1`,
        [first.id],
      );
      const before = await tasks.read(w.id, user, first.id);
      const receipts = await Promise.all([
        tasks.reopen(w.id, user, first.id, reopen),
        tasks.reopen(w.id, user, first.id, reopen),
      ]);
      assert.deepEqual(receipts, [
        { id: first.id, generation: 1, status: 'pending' },
        { id: first.id, generation: 1, status: 'pending' },
      ]);
      tasks = createAgentTasks(runtime);
      assert.deepEqual(await tasks.reopen(w.id, user, first.id, reopen), receipts[0]);
      await assert.rejects(
        tasks.reopen(w.id, user, first.id, { ...reopen, requestId: randomUUID() }),
        error => error.code === 'generation-conflict',
      );
      const after = await tasks.read(w.id, user, first.id);
      assert.deepEqual(after.cost, { chargedCreditUnits: '1000000000000', heldCreditUnits: '1000000000000' });
      for (const key of [
        'limits',
        'flowId',
        'activeMilliseconds',
        'toolCalls',
        'skills',
        'definitionRevision',
        'activationId',
      ])
        assert.deepEqual(after[key], before[key]);
      const page = await tasks.history(w.id, user, first.id, { limit: 1 });
      assert.equal(page.nextCursor, 0);
      assert.deepEqual(
        (await tasks.history(w.id, user, first.id, { after: page.nextCursor })).messages.map(m => [
          m.sequence,
          m.generation,
          m.text,
        ]),
        [[1, 1, reopen.text]],
      );
    },
  );
  await t.test('explicit references retain a bounded history range and revalidate every linked resource', async () => {
    const tableId = randomUUID();
    await db.platform.query(
      `INSERT INTO ${table('tf_table_catalog')} (id,owning_team_id,physical_table,display_name,target_revision) VALUES ($1,$2,'task_source','Source','fixture')`,
      [tableId, agent.teamId],
    );
    await db.platform.query(
      `INSERT INTO ${table('tf_grants')} (team_id,asset_id,permission) VALUES ($1,$2,'table.row.read')`,
      [agent.teamId, tableId],
    );
    const source = await tasks.start(w.id, user, {
      ...input,
      requestId: randomUUID(),
      sources: [{ kind: 'table', tableId }],
    });
    const reference = { kind: 'task', taskId: source.id, throughSequence: 0 };
    const linked = await tasks.start(w.id, user, { ...input, requestId: randomUUID(), sources: [reference] });
    assert.deepEqual((await tasks.history(w.id, user, linked.id)).messages[0].sources, [reference]);
    await assert.rejects(
      tasks.start(w.id, stranger, { ...input, requestId: randomUUID(), sources: [reference] }),
      AccessDenied,
    );
    await assert.rejects(
      tasks.start(w.id, w.userId, { ...input, requestId: randomUUID(), sources: [reference] }),
      AccessDenied,
    );
    await assert.rejects(
      tasks.start(w.id, user, { ...input, requestId: randomUUID(), sources: [{ ...reference, throughSequence: 99 }] }),
      AccessDenied,
    );
    await db.platform.query(`DELETE FROM ${table('tf_grants')} WHERE asset_id=$1`, [tableId]);
    await assert.rejects(tasks.history(w.id, user, linked.id), AccessDenied);
    const listed = (await tasks.list(w.id, user, { limit: 100 })).tasks;
    assert.equal(listed.find(task => task.id === linked.id).historyAvailable, false);
    assert.equal(listed.find(task => task.id === first.id).historyAvailable, true);
    await assert.rejects(
      tasks.start(w.id, user, { ...input, requestId: randomUUID(), sources: [reference] }),
      AccessDenied,
    );
    assert.equal((await tasks.read(w.id, user, linked.id)).id, linked.id);
    assert.equal((await tasks.history(w.id, user, first.id)).messages[0].text, input.text);
  });
  await t.test('a task reference is admitted only within the runtime message limit', async () => {
    const source = await tasks.start(w.id, user, { ...input, requestId: randomUUID() });
    await db.platform.query(
      `INSERT INTO ${table('tf_agent_task_messages')} (task_id,sequence,generation,role,text,sources) SELECT $1,s,0,'owner','m'||s,'[]'::jsonb FROM generate_series(1,100) s`,
      [source.id],
    );
    await assert.rejects(
      tasks.start(w.id, user, {
        ...input,
        requestId: randomUUID(),
        sources: [{ kind: 'task', taskId: source.id, throughSequence: 100 }],
      }),
      { code: 'context-limit' },
    );
    assert.equal(
      (
        await tasks.start(w.id, user, {
          ...input,
          requestId: randomUUID(),
          sources: [{ kind: 'task', taskId: source.id, throughSequence: 99 }],
        })
      ).status,
      'pending',
    );
    await db.platform.query(`UPDATE ${table('tf_agent_tasks')} SET status='completed' WHERE id=$1`, [source.id]);
    assert.equal(
      (await tasks.reopen(w.id, user, source.id, { requestId: randomUUID(), expectedGeneration: 0, text: 'Again' }))
        .status,
      'pending',
      'a long task can still be reopened',
    );
  });
  await t.test(
    'revocation blocks continuation without hiding safe receipts and never transfers private ownership on rejoin',
    async () => {
      await db.platform.query(`UPDATE ${table('tf_agent_tasks')} SET status='completed' WHERE id=$1`, [first.id]);
      const reopen = { requestId: randomUUID(), expectedGeneration: 1, text: 'Again' };
      await skills.setEnabled(w.id, user, skillId, { requestId: randomUUID(), expectedVersion: 4, enabled: false });
      await assert.rejects(tasks.reopen(w.id, user, first.id, reopen), AccessDenied);
      assert.equal((await tasks.read(w.id, user, first.id)).status, 'completed');
      await skills.setEnabled(w.id, user, skillId, { requestId: randomUUID(), expectedVersion: 5, enabled: true });
      await db.platform.query(`DELETE FROM ${table('tf_member_teams')} WHERE membership_id=$1 AND team_id=$2`, [
        member,
        agent.teamId,
      ]);
      await assert.rejects(tasks.reopen(w.id, user, first.id, reopen), AccessDenied);
      await db.platform.query(`INSERT INTO ${table('tf_member_teams')} (membership_id,team_id) VALUES ($1,$2)`, [
        member,
        agent.teamId,
      ]);
      await db.platform.query(`UPDATE ${table('tf_agent_activations')} SET revoked_at=now() WHERE id=$1`, [
        agent.activationId,
      ]);
      await assert.rejects(tasks.reopen(w.id, user, first.id, reopen), AccessDenied);
      await db.platform.query(`UPDATE ${table('tf_agent_activations')} SET revoked_at=NULL WHERE id=$1`, [
        agent.activationId,
      ]);
      await db.platform.query(`DELETE FROM ${table('tf_agent_grants')} WHERE agent_id=$1 AND permission='invoke'`, [
        agent.agentId,
      ]);
      await assert.rejects(tasks.reopen(w.id, user, first.id, reopen), AccessDenied);
      const login = await connect(db.login(w));
      try {
        for (const sql of [
          `UPDATE ${table('tf_agent_tasks')} SET owner_user_id='stolen'`,
          `UPDATE ${table('tf_agent_tasks')} SET activation_id=gen_random_uuid()`,
          `UPDATE ${table('tf_agent_task_messages')} SET text='forged'`,
          `DELETE FROM ${table('tf_agent_task_commands')}`,
          `SELECT * FROM "${other.names.schema}".tf_agent_tasks`,
        ])
          await denied(login, sql);
      } finally {
        await login.end();
      }
      await db.platform.query(`UPDATE ${table('tf_memberships')} SET removed_at=now() WHERE id=$1`, [member]);
      await assert.rejects(tasks.read(w.id, user, first.id), AccessDenied);
      await db.platform.query(`INSERT INTO ${table('tf_memberships')} (id,user_id,role) VALUES ($1,$2,'admin')`, [
        randomUUID(),
        user,
      ]);
      await assert.rejects(tasks.read(w.id, user, first.id), AccessDenied);
      assert.deepEqual((await tasks.list(w.id, user)).tasks, []);
    },
  );
});
