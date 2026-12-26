import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { AccessDenied } from '@tulipfarm/access';
import { createWorkspaceRuntime, commonCompatibility } from '@tulipfarm/workspace-storage/runtime';
import { workspaceTableMigrations } from '@tulipfarm/workspaces/table-migrations';
import { createTableService } from '@tulipfarm/tables/service';
import { activeGeneration } from '@tulipfarm/tables/store';
import { runStateOf, taskFields } from '@tulipfarm/tables/tasks-table';
import { fixture, loadPlatformBaseline } from '../../workspace-storage/test/integration/fixture.ts';
import { createInboxSlackNotifier } from '../src/inbox-slack.ts';
import { invokeAgentChatTool } from '../src/agent-chat-tools.ts';
import { heldReasons } from '../src/assignment-evidence.ts';
import { createRowAssignments, deliverComment, deliverRowFiles } from '../src/row-assignments.ts';
import { createRowWork } from '../src/row-work.ts';
import { changeRowAttachments } from '../src/row-attachments.ts';
import { readTaskRowFile } from '../src/task-files.ts';

async function harness(t) {
  const db = await fixture();
  let runtime;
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
  const query = async (sql, params) => (await db.platform.query(sql, params)).rows;
  const agentId = randomUUID();
  const revision = 'a'.repeat(40);
  const definitionRevision = 'b'.repeat(64);
  await query(`INSERT INTO ${s}.tf_agents(id,enabled,display_name) VALUES($1,true,'Ops Helper')`, [agentId]);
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
  const activationId = randomUUID();
  await query(`INSERT INTO ${s}.tf_agent_activations(id,agent_id,definition_revision,scope) VALUES($1,$2,$3,'[]')`, [
    activationId,
    agentId,
    definitionRevision,
  ]);
  await query(`INSERT INTO ${s}.tf_agent_assignment_limits(agent_id,concurrent) VALUES($1,1)`, [agentId]);
  await query(`INSERT INTO ${s}.tf_agent_person_grants(agent_id,membership_id,permission) VALUES($1,$2,'invoke')`, [
    agentId,
    workspace.membershipId,
  ]);

  const tables = createTableService(runtime, { readableFiles: async () => new Set() }, commonCompatibility);
  const [{ id: tableId }] = await query(
    `SELECT core_definition->>'id' AS id FROM ${s}.tf_system_tables WHERE kind='tasks'`,
  );
  const { revision: tableRevision } = await runtime.transaction(workspace.id, commonCompatibility, tx =>
    activeGeneration(tx, tableId),
  );
  const base = { tableId, revision: tableRevision };
  const agent = { kind: 'actor', actor: { type: 'agent', id: agentId } };
  const create = text =>
    tables.mutate(workspace.id, workspace.userId, {
      ...base,
      kind: 'create',
      recordId: randomUUID(),
      values: { [taskFields.title]: { kind: 'text', value: text }, [taskFields.assignee]: agent },
    });
  const runState = async id =>
    runStateOf(
      (await tables.read(workspace.id, workspace.userId, { ...base, recordId: id })).values[taskFields.runState]
        ?.optionId,
    );
  const assignment = async id =>
    (await query(`SELECT run_state,reason,current_task_id FROM ${s}.tf_row_assignments WHERE row_id=$1`, [id]))[0];

  const started = [];
  const paused = [];
  const woken = [];
  let refuse = false;
  const engine = createRowAssignments({
    runtime,
    start: async (_workspace, userId, input) => {
      if (refuse) throw new AccessDenied('agent');
      started.push({ userId, ...input });
      const id = randomUUID();
      const targetAgentId = input.agentId ?? agentId;
      const activation =
        targetAgentId === agentId
          ? { id: activationId, definition_revision: definitionRevision }
          : (
              await query(
                `SELECT id, definition_revision FROM ${s}.tf_agent_activations WHERE agent_id=$1 ORDER BY id LIMIT 1`,
                [targetAgentId],
              )
            )[0];
      await query(
        `INSERT INTO ${s}.tf_agent_tasks(id,owner_user_id,owner_membership_id,agent_id,activation_id,definition_revision,skills,scope,limits,flow_id)
          VALUES($1,$2,$3,$4,$5,$6,'[]','[]',$7,gen_random_uuid())`,
        [
          id,
          userId,
          workspace.membershipId,
          targetAgentId,
          activation.id,
          activation.definition_revision,
          JSON.stringify(input.limits ?? {}),
        ],
      );
      return { id };
    },
    pause: async (_workspace, _user, taskId) => paused.push(taskId),
    wake: async (_workspace, taskId) => woken.push(taskId),
  });

  const transaction = work => runtime.transaction(workspace.id, commonCompatibility, work);
  return {
    workspace,
    runtime,
    s,
    query,
    agentId,
    tableId,
    tables,
    base,
    create,
    runState,
    assignment,
    started,
    woken,
    paused,
    engine,
    activationId,
    definitionRevision,
    transaction,
    refuse: on => (refuse = on),
  };
}

async function checkpointFixture(t) {
  const h = await harness(t);
  const { workspace: ws, query, s, tableId } = h;
  const backup = randomUUID();
  const user = randomUUID();
  await query(`INSERT INTO ${s}.tf_memberships(id,user_id,role) VALUES($1,$2,'admin')`, [backup, user]);
  const row = await h.create('Verify delivery');
  await query(`UPDATE ${s}.tf_task_access SET visibility='workspace',workspace_role='write' WHERE row_id=$1`, [row.id]);
  const work = createRowWork(h.runtime, commonCompatibility);
  const read = () => work.checkpoint(ws.id, ws.userId, tableId, row.id);
  const { generation } = await read();
  const input = {
    generation,
    previousId: null,
    deadline: new Date(Date.now() + 3600000).toISOString(),
    backupMembershipId: backup,
  };
  const save = (actor, value) => work.setCheckpoint(ws.id, actor, tableId, row.id, value);
  const expire = () =>
    query(`UPDATE ${s}.tf_assignment_checkpoints SET deadline=clock_timestamp()-interval '1 minute' WHERE row_id=$1`, [
      row.id,
    ]);
  const inbox = async actor => (await work.inbox(ws.id, actor)).items.filter(i => i.rowId === row.id && i.checkpointId);
  return { ...h, ws, backup, user, row, read, input, save, expire, inbox };
}

async function coordinationFixture(t) {
  const h = await checkpointFixture(t);
  const work = createRowWork(h.runtime, commonCompatibility);
  const { ws, tableId, row, input } = h;
  const link = (from, to, actor = ws.userId) =>
    work.changePrerequisite(ws.id, actor, tableId, from.id, {
      generation: input.generation,
      requiredRowId: to.id,
      action: 'require',
    });
  const readEdges = (actor = ws.userId) => work.prerequisites(ws.id, actor, tableId, row.id);
  return { ...h, work, link, readEdges };
}

test('coordination rejects self, indirect and concurrent opposing dependencies', async t => {
  const { create, row, link, user, readEdges } = await coordinationFixture(t);
  const b = await create('B');
  const c = await create('C');
  await assert.rejects(link(row, row), AccessDenied);
  await assert.rejects(link(row, b, user), AccessDenied);
  const race = await Promise.allSettled([link(row, b), link(b, row)]);
  assert.equal(race.filter(result => result.status === 'fulfilled').length, 1);
  assert.ok(race.find(result => result.status === 'rejected').reason instanceof AccessDenied);
  const [first, last] = race[0].status === 'fulfilled' ? [row, b] : [b, row];
  await link(last, c);
  await assert.rejects(link(c, first), AccessDenied);
  assert.equal((await readEdges()).items.length, 1);
});

test('coordination preserves human waits when editing prerequisites', async t => {
  const { create, row, link, query, s, assignment } = await coordinationFixture(t);
  const child = await create('Pending shipment');
  await query(`UPDATE ${s}.tf_row_assignments SET run_state='waiting',reason='Asked a question' WHERE row_id=$1`, [
    row.id,
  ]);
  await link(row, child);
  assert.equal((await assignment(row.id)).reason, 'Asked a question');
});

test('coordination holds through bare closure and wakes once on proof without completing the parent', async t => {
  const h = await coordinationFixture(t);
  const { create, row, link, work, ws, tableId, engine, started, assignment } = h;
  const child = await create('Check the shipment');
  await link(row, child);
  await engine.step(ws.id);
  assert.equal((await assignment(row.id)).run_state, 'waiting');
  await finishRun(h, (await assignment(child.id)).current_task_id, 'STATUS: done', []);
  await engine.step(ws.id);
  assert.equal(started.length, 1);
  await assert.rejects(work.completeTask(ws.id, ws.userId, tableId, row.id));
  const proof = await work.addRequirement(ws.id, ws.userId, tableId, child.id, {
    description: 'Shipment received',
    verifier: 'person',
  });
  await work.attestRequirement(ws.id, ws.userId, tableId, child.id, proof.id, {
    summary: 'Warehouse confirmed receipt',
    recordId: 'R-12',
  });
  await engine.step(ws.id);
  await engine.step(ws.id);
  assert.equal(started.length, 2);
  assert.equal((await assignment(row.id)).run_state, 'working');
  assert.equal((await h.readEdges()).items[0].state, 'verified');
});

test('coordination escalates a superseded prerequisite to the checkpoint backup without exposing private work', async t => {
  const { create, row, link, ws, query, s, user, save, input, engine, inbox, readEdges } = await coordinationFixture(t);
  const child = await create('Restricted shipment');
  await save(ws.userId, input);
  await link(row, child);
  await query(`UPDATE ${s}.tf_task_access SET visibility='restricted' WHERE row_id=$1`, [child.id]);
  await query(`UPDATE ${s}.tf_row_assignments SET generation=generation+1,run_state='done' WHERE row_id=$1`, [
    child.id,
  ]);
  await engine.step(ws.id);
  assert.equal((await readEdges()).items[0].state, 'blocked');
  assert.doesNotMatch(JSON.stringify(await readEdges(user)), new RegExp(child.id));
  assert.match((await inbox(user))[0].summary, /Prerequisite/);
});

test('checkpoint sweep blocks dispatch, delivers once and requires explicit acceptance with a new deadline', async t => {
  const { ws, backup, user, read, save, input, expire, inbox, engine, started } = await checkpointFixture(t);
  await assert.rejects(save(user, input), AccessDenied);
  const saved = await save(ws.userId, input);
  const accept = { ...input, previousId: saved.id, accept: true, backupMembershipId: ws.membershipId };
  await assert.rejects(save(user, accept), AccessDenied);
  assert.deepEqual(await inbox(user), []);
  await expire();
  await engine.step(ws.id);
  await engine.step(ws.id);
  assert.equal(started.length, 0);
  assert.equal((await inbox(user)).length, 1);
  assert.match((await inbox(user))[0].summary, /Missed checkpoint/);
  assert.equal((await inbox(ws.userId)).length, 1);
  assert.equal((await read()).ownerMembershipId, ws.membershipId);
  await save(user, accept);
  assert.equal((await read()).ownerMembershipId, backup);
  assert.deepEqual(await inbox(ws.userId), []);
  await assert.rejects(save(user, accept), AccessDenied);
});

test('checkpoint sweep rechecks membership and ignores superseded generations', async t => {
  const { ws, backup, save, input, expire, engine, query, s, row, read, inbox } = await checkpointFixture(t);
  await assert.rejects(save(ws.userId, { ...input, backupMembershipId: randomUUID() }), AccessDenied);
  await save(ws.userId, input);
  await query(`UPDATE ${s}.tf_memberships SET removed_at=now() WHERE id=$1`, [backup]);
  await expire();
  await engine.step(ws.id);
  assert.deepEqual(await query(`SELECT id FROM ${s}.tf_inbox_items WHERE membership_id=$1`, [backup]), []);
  assert.equal((await inbox(ws.userId)).length, 1);
  await query(`UPDATE ${s}.tf_row_assignments SET generation=generation+1 WHERE row_id=$1`, [row.id]);
  assert.equal((await read()).id, null);
  assert.deepEqual(await inbox(ws.userId), []);
  await assert.rejects(save(ws.userId, input), AccessDenied);
});

test(
  'assigning a row to an agent queues it, starts one run within limits and stops it on reassignment',
  { timeout: 60000 },
  async t => {
    const { workspace, s, query, agentId, tables, base, create, runState, assignment, started, woken, engine, refuse } =
      await harness(t);
    const first = await create('Call the logistics partner');
    const second = await create('Book the warehouse slot');
    assert.equal(await runState(first.id), 'queued');
    assert.deepEqual(await assignment(first.id), { run_state: 'queued', reason: null, current_task_id: null });

    await engine.step(workspace.id);
    assert.equal(started.length, 1, 'The agent limit of 1 admits one row');
    assert.equal(started[0].agentId, agentId);
    assert.equal(started[0].userId, workspace.userId, 'The run acts for the person who assigned it');
    assert.equal(started[0].limits.credits, undefined, 'Without a daily cap, a run has no credit ceiling');
    assert.match(started[0].text, /Call the logistics partner/);
    assert.equal(woken.length, 1);
    assert.equal(await runState(first.id), 'working');
    assert.equal((await assignment(second.id)).reason, 'Waiting: this assignee is already working on 1 row');

    await engine.step(workspace.id);
    assert.equal(started.length, 1, 'A step never starts a second run for a working row');

    const current = await tables.read(workspace.id, workspace.userId, { ...base, recordId: first.id });
    await tables.mutate(workspace.id, workspace.userId, {
      ...base,
      kind: 'update',
      recordId: first.id,
      expectedToken: current.token,
      values: { [taskFields.assignee]: { kind: 'actor', actor: { type: 'member', id: workspace.membershipId } } },
    });
    refuse(true);
    await engine.step(workspace.id);
    assert.equal((await assignment(first.id)).current_task_id, null, 'Reassigning stops the run');
    assert.equal(await runState(first.id), null);
    assert.deepEqual(
      (
        await query(`SELECT event->>'type' AS type FROM ${s}.tf_row_thread_items WHERE row_id=$1 ORDER BY created_at`, [
          first.id,
        ])
      ).map(row => row.type),
      ['assigned', 'reassigned', 'run-stopped'],
    );
    assert.deepEqual(await assignment(second.id), {
      run_state: 'waiting',
      reason: "The sponsor can't use this agent",
      current_task_id: null,
    });
    assert.equal(await runState(second.id), 'waiting');
    assert.deepEqual(
      await query(`SELECT kind FROM ${s}.tf_inbox_items WHERE row_id=$1 AND membership_id=$2 AND resolved_at IS NULL`, [
        second.id,
        workspace.membershipId,
      ]),
      [{ kind: 'waiting' }],
    );
  },
);

const credit = 1_000_000_000_000n;

test(
  'daily credit caps count today in the workspace time zone and limit what each run may spend',
  { timeout: 60000 },
  async t => {
    const { workspace: ws, s, query, agentId, create, assignment, started, engine } = await harness(t);
    await query(`UPDATE ${s}.tf_agent_assignment_limits SET concurrent=5 WHERE agent_id=$1`, [agentId]);
    const budget = 200;
    const unit = budget / 10;
    assert.ok(Number.isInteger(unit), 'The fixture scales with the capped run budget');
    const cap = 15 * unit;
    await query(
      `INSERT INTO ${s}.tf_workspace_assignment_limits(concurrent,time_zone,daily_credits) VALUES(10,'Pacific/Kiritimati',$1)`,
      [cap],
    );
    const spend = (flow, credits, at) =>
      query(
        `INSERT INTO ${s}.tf_credit_usage(id,flow_id,model_id,activity,reserved,charged,pricing_revision,created_at)
      VALUES($1,$2,'m','agent',$3,$3,'p',COALESCE($4::timestamptz,clock_timestamp()))`,
        [randomUUID(), flow, String(BigInt(credits) * credit), at ?? null],
      );

    const earlier = await create('Earlier row');
    await engine.step(ws.id);
    assert.equal(started[0].limits.credits, budget, 'With the cap not reached, a run gets the whole capped run budget');
    const { current_task_id: earlierTask } = await assignment(earlier.id);
    const [{ flow }] = await query(`SELECT flow_id::text AS flow FROM ${s}.tf_agent_tasks WHERE id=$1`, [earlierTask]);
    await query(`UPDATE ${s}.tf_agent_tasks SET status='completed' WHERE id=$1`, [earlierTask]);
    await spend(flow, 4 * unit);
    const [{ utc, local }] = await query(
      `SELECT date_trunc('day',clock_timestamp() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC' AS utc,
      date_trunc('day',clock_timestamp() AT TIME ZONE 'Pacific/Kiritimati') AT TIME ZONE 'Pacific/Kiritimati' AS local`,
    );
    const localLater = local > utc;
    await spend(flow, 3 * unit, new Date(Math.max(utc.getTime(), local.getTime()) - 60_000));
    const spentToday = 4 * unit + (localLater ? 0 : 3 * unit);

    const first = await create('First capped row');
    await engine.step(ws.id);
    const firstCredits = Math.min(budget, cap - spentToday);
    assert.equal(started[1].limits.credits, firstCredits);
    const second = await create('Second capped row');
    const third = await create('Third capped row');
    await engine.step(ws.id);
    const left = cap - spentToday - firstCredits;
    const held = left >= 1 ? third : second;
    if (left >= 1) assert.equal(started[2].limits.credits, left, 'A working run counts its whole budget');
    assert.equal(
      (await assignment(held.id)).reason,
      'Waiting: the workspace reached its daily credit limit for assigned work',
    );
    assert.equal((await assignment(first.id)).run_state, 'working');

    await query(`UPDATE ${s}.tf_agent_assignment_limits SET daily_credits=1 WHERE agent_id=$1`, [agentId]);
    await query(`UPDATE ${s}.tf_workspace_assignment_limits SET daily_credits=NULL`);
    await engine.step(ws.id);
    assert.equal((await assignment(held.id)).reason, 'Waiting: this assignee reached its daily credit limit');
  },
);

test(
  'a comment reaches the working run, and a comment it never saw starts one more run',
  { timeout: 60000 },
  async t => {
    const { workspace: ws, s, query, tableId, create, assignment, started, engine, transaction } = await harness(t);
    const row = await create('Ship the samples');
    await engine.step(ws.id);
    const { current_task_id: taskId } = await assignment(row.id);
    await query(
      `INSERT INTO ${s}.tf_agent_task_messages(task_id,sequence,generation,role,text,sources) VALUES($1,0,0,'owner','brief','[]')`,
      [taskId],
    );
    assert.equal(
      await transaction(tx =>
        deliverComment(
          tx,
          tableId,
          row.id,
          { membershipId: ws.membershipId, agentId: null, typed: true },
          'Use the blue pallets',
        ),
      ),
      true,
    );
    const [message] = await query(
      `SELECT sequence,text FROM ${s}.tf_agent_task_messages WHERE task_id=$1 AND sequence>0`,
      [taskId],
    );
    assert.equal(message.sequence, 1);
    assert.match(message.text, /Use the blue pallets/);

    await query(`UPDATE ${s}.tf_agent_tasks SET status='completed' WHERE id=$1`, [taskId]);
    await engine.step(ws.id);
    assert.equal(started.length, 1);
    assert.equal((await assignment(row.id)).run_state, 'done');
    await engine.step(ws.id);
    assert.equal(started.length, 2, 'The comment arrived after the last model call, so the agent runs again');

    const { current_task_id: secondTask } = await assignment(row.id);
    const [{ flow }] = await query(`SELECT flow_id::text AS flow FROM ${s}.tf_agent_tasks WHERE id=$1`, [secondTask]);
    await query(
      `INSERT INTO ${s}.tf_credit_usage(id,flow_id,model_id,activity,reserved,charged,pricing_revision) VALUES($1,$2,'m','agent',1,1,'p')`,
      [randomUUID(), flow],
    );
    await query(`UPDATE ${s}.tf_agent_tasks SET status='completed' WHERE id=$1`, [secondTask]);
    await engine.step(ws.id);
    await engine.step(ws.id);
    assert.equal(started.length, 2, 'Without an unseen comment the row stays done');
  },
);

test('Inbox items go to Slack once, only for kinds the member keeps on', { timeout: 60000 }, async t => {
  const { workspace: ws, s, query, transaction, tableId, create, runtime } = await harness(t);
  const installation = randomUUID();
  await query(
    `INSERT INTO ${s}.tf_slack_installations(id,app_id,team_id,bot_user_id,generation,state,scopes,bot_credential,accepts_events_after)
    VALUES($1,'A0APP','T0TEAM','U0BOT',1,'active','{}','{}',0)`,
    [installation],
  );
  await query(
    `INSERT INTO ${s}.tf_slack_identities(id,installation_id,generation,slack_user_id,user_id,membership_id,state)
    VALUES($1,$2,1,'U0MEMBER',$3,$4,'consent-required')`,
    [randomUUID(), installation, ws.userId, ws.membershipId],
  );
  const row = await create('Call the logistics partner');
  const item = (kind, age = '0 minutes') =>
    query(
      `INSERT INTO ${s}.tf_inbox_items(id,membership_id,kind,table_id,row_id,source_id,summary,created_at)
      VALUES(gen_random_uuid(),$1,$2,$3,$4,gen_random_uuid(),'Asked a question',clock_timestamp()-$5::interval)`,
      [ws.membershipId, kind, tableId, row.id, age],
    );
  await item('waiting');
  await item('mention');
  await item('finished', '2 hours');
  await query(`INSERT INTO ${s}.tf_inbox_slack_muted(membership_id,kind) VALUES($1,'mention')`, [ws.membershipId]);
  const workflowId = randomUUID();
  const revisionId = randomUUID();
  const runId = randomUUID();
  await transaction(async tx => {
    await tx.client.query(`INSERT INTO ${s}.tf_workflows(id,revision,enabled) VALUES($1,$2,true)`, [
      workflowId,
      revisionId,
    ]);
    await tx.client.query(
      `INSERT INTO ${s}.tf_workflow_revisions(workflow_id,id,definition,author_membership_id) VALUES($1,$2,$3::jsonb,$4)`,
      [workflowId, revisionId, JSON.stringify({ name: 'Daily digest' }), ws.membershipId],
    );
    await tx.client.query(
      `INSERT INTO ${s}.tf_workflow_runs(id,workflow_id,revision,request_key,input,status) VALUES($1,$2,$3,'req-1','{}'::jsonb,'failed')`,
      [runId, workflowId, revisionId],
    );
    await tx.client.query(
      `INSERT INTO ${s}.tf_workflow_failure_notifications(workflow_id,error_signature,error_code,step_id,summary,latest_run_id)
      VALUES($1,'step:timeout','timeout','notify','Step timed out',$2)`,
      [workflowId, runId],
    );
  });

  const posts = [];
  const fetcher = async (url, init) => {
    if (String(url).endsWith('conversations.open'))
      return Response.json({ ok: true, channel: { id: 'D0MEMBER', is_im: true, user: 'U0MEMBER' } });
    posts.push(JSON.parse(init.body));
    return Response.json({ ok: true, channel: 'D0MEMBER', ts: '1700000000.000100' });
  };
  const notifier = createInboxSlackNotifier({
    runtime,
    appId: 'A0APP',
    cipher: { decrypt: () => 'xoxb-test' },
    rowLink: async () => 'https://app.example/acme/tables/t?row=r',
    fetcher,
  });
  assert.equal(await notifier.notify(ws.id), 2);
  assert.equal(posts.length, 2);
  assert.equal(posts[0].channel, 'D0MEMBER');
  assert.match(posts[0].text, /Waiting for you/);
  assert.match(posts[0].text, /Call the logistics partner/);
  assert.equal(posts[1].channel, 'D0MEMBER');
  assert.match(posts[1].text, /Workflow failing.*Daily digest/);
  assert.match(posts[1].text, /Step timed out/);
  assert.equal(await notifier.notify(ws.id), 0, 'Each item is sent at most once');
  assert.deepEqual(await query(`SELECT count(*)::int AS n FROM ${s}.tf_inbox_items WHERE notified_at IS NULL`), [
    { n: 0 },
  ]);
});

test('a working run stops when its agent is turned off or its sponsor leaves', { timeout: 60000 }, async t => {
  const { workspace: ws, s, query, agentId, create, assignment, paused, started, engine } = await harness(t);
  const row = await create('Reconcile the bills');
  await engine.step(ws.id);
  const { current_task_id: taskId } = await assignment(row.id);
  await query(`UPDATE ${s}.tf_agents SET enabled=false WHERE id=$1`, [agentId]);
  await engine.step(ws.id);
  assert.deepEqual(paused, [taskId]);
  assert.deepEqual(await assignment(row.id), {
    run_state: 'waiting',
    reason: 'Agent unavailable',
    current_task_id: null,
  });
  await engine.step(ws.id);
  assert.equal(started.length, 1, 'No new run starts by itself');

  await query(`UPDATE ${s}.tf_agents SET enabled=true WHERE id=$1`, [agentId]);
  const other = await create('Chase the late payment');
  await engine.step(ws.id);
  assert.equal((await assignment(other.id)).run_state, 'working');
  await query(`UPDATE ${s}.tf_memberships SET removed_at=clock_timestamp() WHERE id=$1`, [ws.membershipId]);
  await engine.step(ws.id);
  assert.deepEqual(await assignment(other.id), {
    run_state: 'waiting',
    reason: 'Needs reassignment',
    current_task_id: null,
  });
});

test('the Tasks page reads live activity and marks tasks done or reopens them', { timeout: 60000 }, async t => {
  const {
    workspace: ws,
    s,
    query,
    tableId,
    tables,
    base,
    create,
    runState,
    assignment,
    engine,
    runtime,
  } = await harness(t);
  const work = createRowWork(runtime, commonCompatibility);
  assert.deepEqual(await work.tasksTable(ws.id, ws.userId), { tableId });

  const running = await create('Reconcile the bills');
  const waiting = await create('Chase the late payment');
  await engine.step(ws.id);
  const activity = await work.taskActivity(ws.id, ws.userId);
  assert.equal(activity.tableId, tableId);
  assert.equal(activity.me, ws.membershipId);
  const byRow = new Map(activity.tasks.map(task => [task.rowId, task]));
  assert.equal(byRow.get(running.id).runState, 'working');
  assert.equal(byRow.get(running.id).run.steps, 0);
  assert.equal(byRow.get(waiting.id).runState, 'queued');
  assert.match(byRow.get(waiting.id).reason, /working on 1 row$/);

  await assert.rejects(work.completeTask(ws.id, ws.userId, tableId, running.id), { code: 'run-state-protected' });
  await assert.rejects(work.reopenTask(ws.id, ws.userId, tableId, waiting.id), { code: 'run-state-protected' });

  await work.completeTask(ws.id, ws.userId, tableId, waiting.id);
  assert.equal((await assignment(waiting.id)).run_state, 'done');
  assert.equal(await runState(waiting.id), 'done');
  assert.deepEqual(
    await query(`SELECT count(*)::int AS n FROM ${s}.tf_inbox_items WHERE row_id=$1 AND resolved_at IS NULL`, [
      waiting.id,
    ]),
    [{ n: 0 }],
    'A done task leaves nothing open in the Inbox',
  );

  const plain = await tables.mutate(ws.id, ws.userId, {
    ...base,
    kind: 'create',
    recordId: randomUUID(),
    values: { [taskFields.title]: { kind: 'text', value: 'Order new labels' } },
  });
  await work.completeTask(ws.id, ws.userId, tableId, plain.id);
  assert.equal(await runState(plain.id), 'done');
  await work.reopenTask(ws.id, ws.userId, tableId, plain.id);
  assert.equal(await runState(plain.id), null);
  assert.deepEqual(
    (
      await query(
        `SELECT event->>'type' AS type FROM ${s}.tf_row_thread_items WHERE row_id=$1 AND kind='event' ORDER BY created_at`,
        [plain.id],
      )
    ).map(row => row.type),
    ['marked-done', 'reopened'],
  );
});

test(
  'a run that hands its browser to a person puts a browser item in the owner’s Inbox',
  { timeout: 60000 },
  async t => {
    const { workspace, runtime, s, query, agentId, activationId, definitionRevision, create, assignment, engine } =
      await harness(t);
    const row = await create('Download the latest bill');
    await engine.step(workspace.id);
    const taskId = (await assignment(row.id)).current_task_id;
    const runId = randomUUID();
    await query(
      `INSERT INTO ${s}.tf_agent_runs(id,agent_id,activation_id,definition_revision,kind,user_id,membership_id,scope,task_id,task_generation)
      VALUES($1,$2,$3,$4,'delegated',$5,$6,'[]',$7,0)`,
      [runId, agentId, activationId, definitionRevision, workspace.userId, workspace.membershipId, taskId],
    );
    await query(
      `INSERT INTO ${s}.tf_agent_tool_calls(id,run_id,sequence,call,status,result) VALUES($1,$2,0,$3,'waiting',$4)`,
      [
        randomUUID(),
        runId,
        JSON.stringify({ tool: 'browser.handoff', reason: 'Solve the captcha' }),
        JSON.stringify({ browser: { status: 'waiting-for-person' }, waitingUntil: new Date(Date.now() + 3600000) }),
      ],
    );
    await query(`UPDATE ${s}.tf_agent_tasks SET status='waiting-approval' WHERE id=$1`, [taskId]);
    await engine.step(workspace.id);
    assert.deepEqual(
      await query(`SELECT kind,source_id,summary FROM ${s}.tf_inbox_items WHERE row_id=$1 AND resolved_at IS NULL`, [
        row.id,
      ]),
      [{ kind: 'waiting', source_id: taskId, summary: 'An agent needs you in its browser' }],
    );
    const { items } = await createRowWork(runtime, commonCompatibility).inbox(workspace.id, workspace.userId);
    assert.equal(items.find(item => item.rowId === row.id)?.taskId, taskId, 'the item opens the run and its browser');
  },
);

test(
  'an assigned run has one open Inbox item each time it waits for approval, and none while it works',
  { timeout: 60000 },
  async t => {
    const { workspace, s, query, create, assignment, engine } = await harness(t);
    const row = await create('Tidy the customer list');
    await engine.step(workspace.id);
    const taskId = (await assignment(row.id)).current_task_id;
    const items = () =>
      query(
        `SELECT source_id,resolved_at IS NULL AND done_at IS NULL AS open FROM ${s}.tf_inbox_items WHERE row_id=$1`,
        [row.id],
      );
    const move = async status => {
      await query(`UPDATE ${s}.tf_agent_tasks SET status=$2 WHERE id=$1`, [taskId, status]);
      await engine.step(workspace.id);
      await engine.step(workspace.id);
    };
    await move('waiting-approval');
    assert.deepEqual(await items(), [{ source_id: taskId, open: true }]);
    await move('pending');
    assert.deepEqual(await items(), [{ source_id: taskId, open: false }]);
    await query(`UPDATE ${s}.tf_inbox_items SET notified_at=clock_timestamp(),done_at=clock_timestamp()`);
    await move('waiting-approval');
    assert.deepEqual(await items(), [{ source_id: taskId, open: true }]);
    assert.deepEqual(await query(`SELECT notified_at FROM ${s}.tf_inbox_items`), [{ notified_at: null }]);
  },
);

test(
  'the open Inbox item follows the latest reason a run waits, and closes when the run ends',
  { timeout: 60000 },
  async t => {
    const { workspace, s, query, create, assignment, engine } = await harness(t);
    for (const [status, reason, open] of [
      ['waiting-clarification', null, [{ summary: 'Asked a question' }]],
      ['failed', 'internal', []],
    ]) {
      const row = await create('Tidy the customer list');
      await engine.step(workspace.id);
      const taskId = (await assignment(row.id)).current_task_id;
      const items = () =>
        query(
          `SELECT summary FROM ${s}.tf_inbox_items WHERE row_id=$1 AND kind='waiting' AND resolved_at IS NULL AND done_at IS NULL`,
          [row.id],
        );
      await query(`UPDATE ${s}.tf_agent_tasks SET status='waiting-approval' WHERE id=$1`, [taskId]);
      await engine.step(workspace.id);
      assert.deepEqual(await items(), [{ summary: 'An agent run is waiting for your approval' }]);
      await query(`UPDATE ${s}.tf_agent_tasks SET status=$2,failure_reason=$3 WHERE id=$1`, [taskId, status, reason]);
      await engine.step(workspace.id);
      assert.deepEqual(await items(), open);
    }
  },
);

test("an assigned agent is handed the row's description and comment files", { timeout: 60000 }, async t => {
  const { workspace: ws, s, query, tableId, create, assignment, started, engine, transaction } = await harness(t);
  const row = await create('Fix the login error');
  const comment = randomUUID();
  await query(
    `INSERT INTO ${s}.tf_row_thread_items(id,table_id,row_id,kind,author_membership_id,body) VALUES($1,$2,$3,'comment',$4,'Still broken')`,
    [comment, tableId, row.id, ws.membershipId],
  );
  const file = async (name, itemId) => {
    const id = randomUUID();
    await query(
      `INSERT INTO ${s}.tf_row_attachments(id,table_id,row_id,thread_item_id,object_key,filename,media_type,size,sha256,creator_membership_id)
        VALUES($1,$2,$3,$4,gen_random_uuid(),$5,'image/png',10,$6,$7)`,
      [id, tableId, row.id, itemId, name, 'a'.repeat(64), ws.membershipId],
    );
    return id;
  };
  const shot = await file('login-error.png', null);
  const after = await file('after.png', comment);

  await engine.step(ws.id);
  assert.deepEqual(started[0].sources, [
    { kind: 'row-attachment', tableId, attachmentId: shot },
    { kind: 'row-attachment', tableId, attachmentId: after },
  ]);
  assert.match(
    started[0].text,
    new RegExp(`Files on the description: \\[files: login-error\\.png \\(image/png, ${shot}\\)\\]`),
  );
  assert.match(started[0].text, new RegExp(`Still broken \\[files: after\\.png \\(image/png, ${after}\\)\\]`));

  const { current_task_id: taskId } = await assignment(row.id);
  await query(
    `INSERT INTO ${s}.tf_agent_task_messages(task_id,sequence,generation,role,text,sources) VALUES($1,0,0,'owner','brief','[]')`,
    [taskId],
  );
  await transaction(tx =>
    deliverComment(tx, tableId, row.id, { membershipId: ws.membershipId, agentId: null, typed: true }, 'See this', [
      after,
    ]),
  );
  const [message] = await query(`SELECT sources FROM ${s}.tf_agent_task_messages WHERE task_id=$1 AND sequence=1`, [
    taskId,
  ]);
  assert.deepEqual(message.sources, [{ kind: 'row-attachment', tableId, attachmentId: after }]);

  const notes = Buffer.from('steps to reproduce');
  const upload = randomUUID();
  await query(
    `INSERT INTO ${s}.tf_row_attachments(id,table_id,object_key,filename,media_type,size,sha256,creator_membership_id)
      VALUES($1,$2,gen_random_uuid(),'notes.txt','text/plain',$3,$4,$5)`,
    [upload, tableId, notes.length, createHash('sha256').update(notes).digest('hex'), ws.membershipId],
  );
  const change = await transaction(tx =>
    changeRowAttachments(
      tx,
      ws.membershipId,
      { tableId, rowId: row.id, itemId: null },
      { add: [upload], remove: [shot] },
    ),
  );
  assert.deepEqual(change.added, [upload]);
  const description = await query(
    `SELECT id FROM ${s}.tf_row_attachments WHERE row_id=$1 AND thread_item_id IS NULL ORDER BY id`,
    [row.id],
  );
  assert.deepEqual(
    description.map(file => file.id),
    [upload],
  );

  await transaction(tx =>
    deliverRowFiles(tx, tableId, row.id, { membershipId: ws.membershipId, typed: true }, change.added),
  );
  const [added] = await query(`SELECT sources FROM ${s}.tf_agent_task_messages WHERE task_id=$1 AND sequence=2`, [
    taskId,
  ]);
  assert.deepEqual(added.sources, [{ kind: 'row-attachment', tableId, attachmentId: upload }]);

  const owner = { kind: 'human', userId: ws.userId, membershipId: ws.membershipId };
  const objects = { read: async () => notes };
  const read = await transaction(tx => readTaskRowFile(tx, owner, objects, ws.id, { source: upload }, 20000));
  assert.match(read.file, /steps to reproduce/);
  const outsider = { kind: 'human', userId: randomUUID(), membershipId: randomUUID() };
  assert.equal(await transaction(tx => readTaskRowFile(tx, outsider, objects, ws.id, { source: upload }, 20000)), null);
});

test(
  'delegated subtask wakes parent agent on waiting and done, and parent agent replies via tasks.comment',
  { timeout: 60000 },
  async t => {
    const {
      workspace: ws,
      s,
      runtime,
      query,
      tableId,
      agentId: chiefId,
      create,
      assignment,
      started,
      engine,
    } = await harness(t);
    const finish = async (taskId: string, text: string) => {
      await query(
        `INSERT INTO ${s}.tf_agent_task_messages(task_id,sequence,generation,role,text,sources) VALUES($1,1,0,'agent',$2,'[]')`,
        [taskId, text],
      );
      await query(`UPDATE ${s}.tf_agent_tasks SET status='completed' WHERE id=$1`, [taskId]);
    };
    await query(`UPDATE ${s}.tf_agents SET display_name='Chief of Staff' WHERE id=$1`, [chiefId]);

    const coderId = randomUUID();
    const coderRevision = 'c'.repeat(40);
    const coderDefRevision = 'd'.repeat(64);
    await query(`INSERT INTO ${s}.tf_agents(id,enabled,display_name) VALUES($1,true,'Coding Agent')`, [coderId]);
    await query(`INSERT INTO ${s}.tf_agent_definitions(agent_id,revision,definition) VALUES($1,$2,'{}')`, [
      coderId,
      coderDefRevision,
    ]);
    const coderCommand = randomUUID();
    await query(
      `INSERT INTO ${s}.tf_agent_commands(id,agent_id,membership_id,user_id,request_id,input) VALUES($1,$2,$3,$4,$5,'{}')`,
      [coderCommand, coderId, ws.membershipId, ws.userId, randomUUID()],
    );
    await query(
      `INSERT INTO ${s}.tf_soul_revisions(revision,agent_command_id,bundle_key,bundle_sha256) VALUES($1,$2,'k2','s2')`,
      [coderRevision, coderCommand],
    );
    await query(
      `INSERT INTO ${s}.tf_agent_saved_revisions(agent_id,soul_revision,definition_revision,projection) VALUES($1,$2,$3,'{}')`,
      [coderId, coderRevision, coderDefRevision],
    );
    await query(`UPDATE ${s}.tf_agents SET saved_revision=$2 WHERE id=$1`, [coderId, coderRevision]);
    await query(`INSERT INTO ${s}.tf_agent_activations(id,agent_id,definition_revision,scope) VALUES($1,$2,$3,'[]')`, [
      randomUUID(),
      coderId,
      coderDefRevision,
    ]);
    await query(`INSERT INTO ${s}.tf_agent_assignment_limits(agent_id,concurrent) VALUES($1,1)`, [coderId]);
    await query(`INSERT INTO ${s}.tf_agent_person_grants(agent_id,membership_id,permission) VALUES($1,$2,'invoke')`, [
      coderId,
      ws.membershipId,
    ]);

    const parent = await create('Ship OAuth2 feature');
    await engine.step(ws.id);
    const parentRun1 = (await assignment(parent.id)).current_task_id;
    assert.ok(parentRun1);
    assert.match(started[0].text, /task TUL-001/);

    const actor = { kind: 'human' as const, userId: ws.userId, membershipId: ws.membershipId };
    const created = (await invokeAgentChatTool({
      runtime,
      telemetryRuntime: 'task',
      workspaceId: ws.id,
      actor,
      callId: randomUUID(),
      agentId: chiefId,
      taskId: parentRun1,
      call: {
        tool: 'tasks.create',
        title: 'Implement OAuth2 callback',
        parentKey: 'TUL-001',
        assignee: `agent:${coderId}`,
      },
    })) as { key?: string; record?: { id: string } };
    assert.equal(created.key, 'TUL-002');
    const childRowId = (
      await query(`SELECT row_id FROM ${s}.tf_task_keys WHERE table_id=$1 AND number=2`, [tableId])
    )[0].row_id;
    assert.ok(childRowId);

    await finish(parentRun1, 'Delegated callback implementation to Coding Agent.\nSTATUS: waiting Waiting on TUL-002');
    await engine.step(ws.id);
    assert.equal((await assignment(parent.id)).run_state, 'waiting');
    const childRun1 = (await assignment(childRowId)).current_task_id;
    assert.ok(childRun1);

    await finish(childRun1, 'Which OAuth2 grant type should I implement?\nSTATUS: waiting Need grant type');
    await engine.step(ws.id);
    assert.equal((await assignment(childRowId)).run_state, 'waiting');

    assert.deepEqual(
      await query(`SELECT kind FROM ${s}.tf_inbox_items WHERE row_id=$1 AND resolved_at IS NULL`, [childRowId]),
      [],
      'human inbox is not notified while parent agent is woken to answer',
    );
    const parentThreadAfterWait = await query(
      `SELECT author_agent_id, body FROM ${s}.tf_row_thread_items WHERE row_id=$1 AND author_agent_id=$2 ORDER BY created_at DESC LIMIT 1`,
      [parent.id, coderId],
    );
    assert.equal(parentThreadAfterWait.length, 1);
    assert.match(parentThreadAfterWait[0].body, /^Subtask TUL-002 \("[^"]+"\) needs input: Which OAuth2 grant type/);

    const parentRun2 = (await assignment(parent.id)).current_task_id;
    assert.ok(parentRun2, 'parent agent was automatically woken and claimed');
    assert.notEqual(parentRun2, parentRun1);
    assert.match(started.at(-1).text, /Subtask TUL-002.*needs input.*Which OAuth2 grant type/s);

    const commented = (await invokeAgentChatTool({
      runtime,
      telemetryRuntime: 'task',
      workspaceId: ws.id,
      actor,
      callId: randomUUID(),
      agentId: chiefId,
      taskId: parentRun2,
      call: {
        tool: 'tasks.comment',
        key: 'TUL-002',
        body: 'Use Authorization Code with PKCE.',
      },
    })) as { posted?: boolean };
    assert.equal(commented.posted, true);

    const childComments = await query(
      `SELECT author_membership_id, author_agent_id, body FROM ${s}.tf_row_thread_items WHERE row_id=$1 AND kind='comment'`,
      [childRowId],
    );
    assert.equal(childComments.length, 1);
    assert.equal(childComments[0].author_membership_id, null);
    assert.equal(childComments[0].author_agent_id, chiefId);
    assert.equal(childComments[0].body, 'Use Authorization Code with PKCE.');
    assert.equal((await assignment(childRowId)).run_state, 'queued');

    await finish(parentRun2, 'Answered Coding Agent on TUL-002.\nSTATUS: waiting Waiting on TUL-002');
    await engine.step(ws.id);
    const childRun2 = (await assignment(childRowId)).current_task_id;
    assert.ok(childRun2, 'coding agent woke up after Chief of Staff replied');
    assert.notEqual(childRun2, childRun1);
    assert.match(started.at(-1).text, /Use Authorization Code with PKCE\./);

    await finish(childRun2, 'Implemented OAuth2 PKCE callback.\nSTATUS: done');
    await engine.step(ws.id);
    assert.equal((await assignment(childRowId)).run_state, 'done');
    assert.deepEqual(
      await query(`SELECT kind FROM ${s}.tf_inbox_items WHERE row_id=$1 AND resolved_at IS NULL`, [childRowId]),
      [],
      'human inbox is not spammed for subtask completion when parent agent is woken',
    );
    const parentRun3 = (await assignment(parent.id)).current_task_id;
    assert.ok(parentRun3, 'parent agent woke up when delegated subtask finished');
    assert.notEqual(parentRun3, parentRun2);
    assert.match(started.at(-1).text, /Subtask TUL-002 \("[^"]+"\) finished: Implemented OAuth2 PKCE callback\./);

    await query(`UPDATE ${s}.tf_agents SET enabled=false WHERE id=$1`, [chiefId]);
    const fallbackChild = (await invokeAgentChatTool({
      runtime,
      telemetryRuntime: 'task',
      workspaceId: ws.id,
      actor,
      callId: randomUUID(),
      agentId: chiefId,
      taskId: parentRun3,
      call: {
        tool: 'tasks.create',
        title: 'Write OAuth2 tests',
        parentKey: 'TUL-001',
        assignee: `agent:${coderId}`,
      },
    })) as { key?: string };
    assert.equal(fallbackChild.key, 'TUL-003');
    const fallbackRowId = (
      await query(`SELECT row_id FROM ${s}.tf_task_keys WHERE table_id=$1 AND number=3`, [tableId])
    )[0].row_id;
    await engine.step(ws.id);
    const fallbackRun = (await assignment(fallbackRowId)).current_task_id;
    assert.ok(fallbackRun);
    await finish(fallbackRun, 'Need staging credentials\nSTATUS: waiting Need staging credentials');
    await engine.step(ws.id);
    assert.deepEqual(
      await query(`SELECT kind FROM ${s}.tf_inbox_items WHERE row_id=$1 AND resolved_at IS NULL`, [fallbackRowId]),
      [{ kind: 'waiting' }],
      'falls back to human inbox when parent agent is disabled',
    );
  },
);

test(
  'requirements and their evidence belong to one assignment generation and do not carry into a reassignment',
  { timeout: 60000 },
  async t => {
    const h = await harness(t);
    const work = createRowWork(h.runtime, commonCompatibility);
    const row = await h.create('Close out the supplier contract');
    await h.engine.step(h.workspace.id);
    const { current_task_id: firstTask } = await h.assignment(row.id);
    const { id: staleId } = await work.addRequirement(h.workspace.id, h.workspace.userId, h.tableId, row.id, {
      description: 'The contract record reads closed',
      target: { tableId: h.tableId, recordId: row.id, fieldId: taskFields.title, expected: 'closed' },
      verifier: 'readback',
    });

    for (const assignee of [
      { kind: 'actor', actor: { type: 'member', id: h.workspace.membershipId } },
      { kind: 'actor', actor: { type: 'agent', id: h.agentId } },
    ]) {
      const current = await h.tables.read(h.workspace.id, h.workspace.userId, { ...h.base, recordId: row.id });
      await h.tables.mutate(h.workspace.id, h.workspace.userId, {
        ...h.base,
        kind: 'update',
        recordId: row.id,
        expectedToken: current.token,
        values: { [taskFields.assignee]: assignee },
      });
    }
    let nextTask = null;
    for (let step = 0; step < 3 && !nextTask; step++) {
      await h.engine.step(h.workspace.id);
      const { current_task_id } = await h.assignment(row.id);
      if (current_task_id && current_task_id !== firstTask) nextTask = current_task_id;
    }
    assert.ok(nextTask, 'The reassigned row starts a fresh run');
    const reassigned = briefSections(h.started.at(-1).text);
    assert.doesNotMatch(
      reassigned.active,
      /Verification requirements/,
      'The new generation has no pending requirement',
    );
    assert.doesNotMatch(reassigned.active, new RegExp(staleId), 'The new run brief omits the old requirement');
    assert.match(
      reassigned.history,
      new RegExp(
        `"type":"requirement-added".*"requirementId":"${staleId}"|"requirementId":"${staleId}".*"type":"requirement-added"`,
      ),
      'The thread keeps the earlier requirement as history',
    );
    assert.deepEqual(
      (await work.assignmentEvidence(h.workspace.id, h.workspace.userId, h.tableId, row.id)).requirements,
      [],
    );
    await assert.rejects(
      work.attestRequirement(h.workspace.id, h.workspace.userId, h.tableId, row.id, staleId, {
        summary: 'Checked the old contract',
      }),
      AccessDenied,
    );
    await assert.rejects(
      work.withdrawRequirement(h.workspace.id, h.workspace.userId, h.tableId, row.id, staleId),
      AccessDenied,
    );

    await finishRun(h, nextTask, `Closed.\nEVIDENCE: ${staleId} CT-5 closed\nSTATUS: done`, [
      { call: { tool: 'members.find', query: 'CT-5' }, status: 'completed', result: { id: 'CT-5' } },
    ]);
    await h.engine.step(h.workspace.id);
    assert.equal((await h.assignment(row.id)).run_state, 'done', 'An earlier generation requirement never holds');
    assert.equal(
      (await h.query(`SELECT count(*)::int AS n FROM ${h.s}.tf_row_assignment_evidence`))[0].n,
      0,
      'Evidence is never recorded against another generation requirement',
    );
  },
);

test('a second sweep reaches an eligible assignment behind fifty held rows', { timeout: 60000 }, async t => {
  const h = await harness(t);
  const last = await h.create('Verify release');
  await h.query(
    `INSERT INTO ${h.s}.tf_row_assignments(table_id,row_id,agent_id,sponsor_membership_id,generation,run_state,completion_hold)
 SELECT $1,gen_random_uuid(),$2,$3,1,'waiting','person' FROM generate_series(1,50)`,
    [h.tableId, h.agentId, h.workspace.membershipId],
  );
  await h.query(`INSERT INTO ${h.s}.tf_row_assignment_requirements(id,table_id,row_id,generation,description,verifier,created_by_membership_id)
 SELECT gen_random_uuid(),table_id,row_id,generation,'Confirm','person',sponsor_membership_id FROM ${h.s}.tf_row_assignments WHERE completion_hold='person'`);
  await h.query(
    `UPDATE ${h.s}.tf_row_assignments SET run_state='waiting',pending_wakes=0,completion_hold='person',hold_checked_at=clock_timestamp()-interval '1 day' WHERE row_id=$1`,
    [last.id],
  );
  await h.engine.step(h.workspace.id);
  assert.equal(h.started.length, 0);
  await h.engine.step(h.workspace.id);
  assert.equal(h.started.length, 1);
});

function briefSections(text) {
  const at = text.indexOf('\nRow thread, oldest first:');
  assert.ok(at > 0, 'The brief carries row thread history');
  return { active: text.slice(0, at), history: text.slice(at) };
}

async function finishRun(h, taskId, reply, calls) {
  const runId = randomUUID();
  await h.query(
    `INSERT INTO ${h.s}.tf_agent_runs(id,agent_id,activation_id,definition_revision,kind,user_id,membership_id,scope,task_id,task_generation)
      SELECT $1,agent_id,activation_id,definition_revision,'delegated',owner_user_id,owner_membership_id,scope,id,generation
      FROM ${h.s}.tf_agent_tasks WHERE id=$2`,
    [runId, taskId],
  );
  const ids = [];
  for (const [sequence, call] of calls.entries()) {
    const id = randomUUID();
    ids.push(id);
    await h.query(
      `INSERT INTO ${h.s}.tf_agent_tool_calls(id,run_id,sequence,call,status,result) VALUES($1,$2,$3,$4,$5,$6)`,
      [id, runId, sequence, JSON.stringify(call.call), call.status, call.result ? JSON.stringify(call.result) : null],
    );
  }
  await h.query(
    `INSERT INTO ${h.s}.tf_agent_task_messages(task_id,sequence,generation,role,text,sources) VALUES($1,1,0,'agent',$2,'[]')`,
    [taskId, reply],
  );
  await h.query(`UPDATE ${h.s}.tf_agent_tasks SET status='completed' WHERE id=$1`, [taskId]);
  return ids;
}

const events = async (h, rowId) =>
  (
    await h.query(
      `SELECT event FROM ${h.s}.tf_row_thread_items WHERE row_id=$1 AND kind='event' ORDER BY created_at,id`,
      [rowId],
    )
  ).map(row => row.event);

test('a done reply without requirements or open actions still closes the row', { timeout: 60000 }, async t => {
  const h = await harness(t);
  const row = await h.create('Write the weekly summary');
  await h.engine.step(h.workspace.id);
  const { current_task_id: taskId } = await h.assignment(row.id);
  await finishRun(h, taskId, 'Posted it.\nSTATUS: done', [
    { call: { tool: 'members.find', query: 'ops' }, status: 'completed', result: { members: [] } },
  ]);
  await h.engine.step(h.workspace.id);
  assert.equal((await h.assignment(row.id)).run_state, 'done');
  assert.equal((await events(h, row.id)).filter(event => event.type === 'completion-held').length, 0);
});

test(
  'an action with no recorded outcome holds a done reply until a person reconciles it, and is never listed for repeat',
  { timeout: 60000 },
  async t => {
    const h = await harness(t);
    const work = createRowWork(h.runtime, commonCompatibility);
    const row = await h.create('Refund the duplicate charge');
    await h.engine.step(h.workspace.id);
    const { current_task_id: taskId } = await h.assignment(row.id);
    const [operationId] = await finishRun(h, taskId, 'Refunded it.\nSTATUS: done', [
      { call: { tool: 'rows.update', recordId: randomUUID() }, status: 'pending' },
    ]);
    await h.engine.step(h.workspace.id);
    assert.deepEqual(await h.assignment(row.id), {
      run_state: 'waiting',
      reason: heldReasons.reconcile,
      current_task_id: null,
    });
    const held = (await events(h, row.id)).find(event => event.type === 'completion-held');
    assert.equal(held.retry, false, 'An unconfirmed effect goes to a person, not back to the agent');
    assert.deepEqual(held.held, [
      { kind: 'effect', operationId, tool: 'rows.update', state: 'no-recorded-outcome', next: 'reconcile' },
    ]);
    assert.deepEqual(
      await h.query(`SELECT kind FROM ${h.s}.tf_inbox_items WHERE row_id=$1 AND resolved_at IS NULL`, [row.id]),
      [{ kind: 'waiting' }],
    );
    await h.engine.step(h.workspace.id);
    assert.equal(h.started.length, 1, 'A held row is not re-run on its own');

    await assert.rejects(
      work.reconcileOperation(h.workspace.id, h.workspace.userId, h.tableId, row.id, {
        operationId: randomUUID(),
        observation: 'not-performed',
        notes: 'Not ours',
      }),
      AccessDenied,
    );
    await assert.rejects(
      work.reconcileOperation(h.workspace.id, h.workspace.userId, h.tableId, row.id, {
        operationId,
        observation: 'completed',
        notes: 'No record ID given',
      }),
    );
    const unknown = await work.reconcileOperation(h.workspace.id, h.workspace.userId, h.tableId, row.id, {
      operationId,
      observation: 'still-unknown',
      notes: 'Provider has no answer yet',
    });
    assert.equal(unknown.next, 'reconcile', 'Still unknown never counts as resolved');
    assert.equal((await h.assignment(row.id)).run_state, 'waiting');

    const resolved = await work.reconcileOperation(h.workspace.id, h.workspace.userId, h.tableId, row.id, {
      operationId,
      observation: 'completed',
      providerRecordId: 'RF-1001',
      notes: 'Refund RF-1001 is visible in the provider dashboard',
    });
    assert.deepEqual(resolved.held, []);
    assert.equal((await h.assignment(row.id)).run_state, 'queued', 'Reconciliation resumes the work');
    await h.engine.step(h.workspace.id);
    assert.equal(h.started.length, 2);
    const resumed = briefSections(h.started[1].text);
    assert.doesNotMatch(
      resumed.active,
      /Actions with an unconfirmed outcome/,
      'No action is pending after reconciliation',
    );
    assert.doesNotMatch(resumed.active, new RegExp(operationId), 'A reconciled action is no longer pending');
    assert.match(
      resumed.history,
      new RegExp(
        `"type":"operation-reconciled".*"operationId":"${operationId}"|"operationId":"${operationId}".*"type":"operation-reconciled"`,
      ),
      'The thread keeps the reconciliation as history',
    );

    const conflict = await work.reconcileOperation(h.workspace.id, h.workspace.userId, h.tableId, row.id, {
      operationId,
      observation: 'not-performed',
      notes: 'Second look shows no refund',
    });
    assert.deepEqual(conflict.held, [{ kind: 'conflict', operationId, tool: 'rows.update', next: 'reconcile' }]);
    const observe = (resolveConflict: boolean) =>
      work.reconcileOperation(h.workspace.id, h.workspace.userId, h.tableId, row.id, {
        operationId,
        observation: 'completed',
        providerRecordId: 'refund-1',
        notes: 'Checked the posted ledger entry',
        resolveConflict,
      });
    assert.equal((await observe(false)).held[0]?.kind, 'conflict');
    assert.deepEqual((await observe(true)).held, []);
    const later = await work.reconcileOperation(h.workspace.id, h.workspace.userId, h.tableId, row.id, {
      operationId,
      observation: 'not-performed',
      notes: 'Provider disputes posting',
    });
    assert.equal(later.held[0]?.kind, 'conflict');
    assert.ok(
      (await h.query(`SELECT id FROM ${h.s}.tf_row_assignment_reconciliations WHERE operation_id=$1`, [operationId]))
        .length >= 5,
    );
  },
);

test(
  'a readback requirement closes only on an exact record from a read-only call, with bounded agent retries',
  { timeout: 60000 },
  async t => {
    const h = await harness(t);
    const work = createRowWork(h.runtime, commonCompatibility);
    const row = await h.create('Confirm the replacement order shipped');
    const target = { tableId: h.tableId, recordId: randomUUID(), fieldId: taskFields.title, expected: 'shipped' };
    const call = {
      tool: 'rows.get',
      tableId: h.tableId,
      recordId: target.recordId,
      expectedAppliedRevision: h.base.revision,
    };
    const result = {
      record: { id: target.recordId, values: { [taskFields.title]: { kind: 'text', value: 'shipped' } } },
    };
    await h.engine.step(h.workspace.id);
    const { current_task_id: firstTask } = await h.assignment(row.id);
    const { id: requirementId } = await work.addRequirement(h.workspace.id, h.workspace.userId, h.tableId, row.id, {
      description: 'The order record reads shipped',
      target,
      verifier: 'readback',
    });
    await finishRun(h, firstTask, `Shipped.\nEVIDENCE: ${requirementId} ${target.recordId} claimed\nSTATUS: done`, [
      { call, status: 'completed', result: { related: result.record } },
      { call: { ...call, tableId: randomUUID() }, status: 'completed', result },
      {
        call,
        status: 'completed',
        result: { record: { id: target.recordId, values: { [taskFields.title]: { kind: 'text', value: 'pending' } } } },
      },
      { call: { tool: 'members.find', query: 'ORD-42' }, status: 'completed', result: { id: 'ORD-42' } },
      { call: { tool: 'rows.update', note: 'ORD-99' }, status: 'completed', result: { id: 'ORD-99' } },
    ]);
    await h.engine.step(h.workspace.id);
    assert.deepEqual(await h.assignment(row.id), {
      run_state: 'waiting',
      reason: heldReasons.evidence,
      current_task_id: null,
    });
    assert.equal((await events(h, row.id)).find(event => event.type === 'completion-held').retry, true);
    assert.equal(
      (await h.query(`SELECT count(*)::int AS n FROM ${h.s}.tf_row_assignment_evidence`))[0].n,
      0,
      'A write result or an unseen record is not evidence',
    );

    await h.engine.step(h.workspace.id);
    assert.equal(h.started.length, 2, 'The agent gets another run to read the record back');
    assert.match(h.started[1].text, new RegExp(requirementId));
    assert.match(h.started[1].text, /EVIDENCE: <requirement id> <record id>/);
    const { current_task_id: secondTask } = await h.assignment(row.id);
    await finishRun(
      h,
      secondTask,
      `Read it back.\nEVIDENCE: ${requirementId} ${target.recordId} Status shipped\nSTATUS: done`,
      [{ call, status: 'completed', result }],
    );
    await h.engine.step(h.workspace.id);
    assert.equal((await h.assignment(row.id)).run_state, 'done');
    assert.equal(
      (
        await h.query(`SELECT record_id FROM ${h.s}.tf_row_assignment_evidence WHERE requirement_id=$1`, [
          requirementId,
        ])
      )[0].record_id,
      target.recordId,
    );
  },
);

test(
  'a person-verified requirement waits for the person, and agent retries stop at the bound',
  { timeout: 60000 },
  async t => {
    const h = await harness(t);
    const work = createRowWork(h.runtime, commonCompatibility);
    const row = await h.create('Grant the contractor access');
    await h.engine.step(h.workspace.id);
    const { current_task_id: taskId } = await h.assignment(row.id);
    const { id: requirementId } = await work.addRequirement(h.workspace.id, h.workspace.userId, h.tableId, row.id, {
      description: 'An admin confirms the access level',
      verifier: 'person',
    });
    await finishRun(h, taskId, `Granted.\nEVIDENCE: ${requirementId} USR-7 granted\nSTATUS: done`, [
      { call: { tool: 'members.find', query: 'USR-7' }, status: 'completed', result: { id: 'USR-7' } },
    ]);
    await h.engine.step(h.workspace.id);
    assert.deepEqual(await h.assignment(row.id), {
      run_state: 'waiting',
      reason: heldReasons.person,
      current_task_id: null,
    });
    await h.engine.step(h.workspace.id);
    assert.equal(h.started.length, 1, 'An agent readback cannot satisfy a person check');

    await work.attestRequirement(h.workspace.id, h.workspace.userId, h.tableId, row.id, requirementId, {
      summary: 'Checked the admin console: read-only access',
    });
    assert.equal((await h.assignment(row.id)).run_state, 'queued');
    await h.engine.step(h.workspace.id);
    const { current_task_id: closing } = await h.assignment(row.id);
    await finishRun(h, closing, 'Confirmed.\nSTATUS: done', []);
    await h.engine.step(h.workspace.id);
    assert.equal((await h.assignment(row.id)).run_state, 'done');

    const other = await h.create('Rotate the shared key');
    await h.engine.step(h.workspace.id);
    await work.addRequirement(h.workspace.id, h.workspace.userId, h.tableId, other.id, {
      description: 'The new key is read back',
      target: { tableId: h.tableId, recordId: other.id, fieldId: taskFields.title, expected: 'rotated' },
      verifier: 'readback',
    });
    for (let attempt = 0; attempt <= 2; attempt++) {
      const { current_task_id: attemptTask } = await h.assignment(other.id);
      await finishRun(h, attemptTask, 'Rotated.\nSTATUS: done', []);
      await h.engine.step(h.workspace.id);
      if (attempt < 2) await h.engine.step(h.workspace.id);
    }
    const retries = (await events(h, other.id)).filter(event => event.type === 'completion-held');
    assert.deepEqual(
      retries.map(event => event.retry),
      [true, true, false],
    );
    assert.equal((await h.assignment(other.id)).reason, heldReasons.evidence);
    assert.deepEqual(
      await h.query(`SELECT kind FROM ${h.s}.tf_inbox_items WHERE row_id=$1 AND resolved_at IS NULL`, [other.id]),
      [{ kind: 'waiting' }],
      'After the retry bound the owner is asked to act',
    );
  },
);
