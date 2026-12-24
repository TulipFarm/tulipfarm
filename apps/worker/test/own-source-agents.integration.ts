import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { Client } from 'pg';
import { AccessDenied, deferRemoteSourceChecks } from '@tulipfarm/access';
import { commonCompatibility } from '@tulipfarm/workspace-storage/runtime';
import { chatSkills, ownerSentTurn } from '@tulipfarm/agents/chat-skills';
import { createAgentStore } from '../../../packages/agents/src/store.ts';
import { createAgentTasks } from '@tulipfarm/agents/tasks';
import { createWorkspaceSkills, resolveRunProcedures } from '../../../packages/agents/src/workspace-skills.ts';
import { requireTaskDefinitionSources, requireTaskResultSources } from '../../../packages/agents/src/draft-sources.ts';
import { grantAgentManager, savedTaskAgent } from '../../../packages/agents/test/task-fixture.ts';
import { createRowAssignments } from '../../../packages/agents/src/row-assignments.ts';
import { activeGeneration } from '@tulipfarm/tables/store';
import { taskFields } from '@tulipfarm/tables/tasks-table';
import { setTaskSharing } from '@tulipfarm/tables/task-privacy';
import { createRecordRequests } from '../../api/src/table-record-requests.ts';
import { githubChatFixture } from './github-read-fixture.ts';

const timeout = 300_000;
const limits = { toolCalls: 5, activeMilliseconds: 60_000 };

async function authored(t) {
  const f = await githubChatFixture();
  t.after(() => f.close());
  const owner = { kind: 'human', ...f.member };
  const admin = { kind: 'human', userId: f.one.userId, membershipId: f.one.membershipId };
  await f.db.platform.query(`UPDATE ${f.table('tf_memberships')} SET role='admin' WHERE id=$1`, [owner.membershipId]);
  const accountId = await f.connect();
  const chatId = await f.chat();
  await f.reads.select(f.one.id, owner.userId, chatId, { accountId, expectedVersion: 0 });
  f.setProvider(async () => Response.json({ name: 'restricted' }));
  f.decide([
    { tool: 'github.personal.read', operation: { kind: 'repository.read', owner: 'private-org', repo: 'restricted' } },
  ]);
  const turn = await f.send(chatId);
  assert.equal(turn.status, 'completed');
  const github = (
    await f.db.platform.query(
      `SELECT source FROM ${f.table('tf_conversation_execution_steps')} s,jsonb_array_elements(s.output->'sources') source WHERE s.turn_id=$1 AND source->>'kind'='github-personal'`,
      [turn.turnId],
    )
  ).rows[0].source;
  const memory = { kind: 'personal-memory', membershipId: owner.membershipId };
  const skills = createWorkspaceSkills(f.runtime);
  const store = createAgentStore(f.runtime);

  async function skill(sources) {
    const id = randomUUID();
    const saved = await skills.save(
      f.one.id,
      owner.userId,
      id,
      {
        requestId: randomUUID(),
        expectedVersion: 0,
        definition: {
          name: 'Report an issue',
          description: 'Report an issue with a screenshot.',
          instructions: 'Report the issue in the chosen repository.',
        },
      },
      sources,
    );
    const review = () =>
      skills.review(f.one.id, owner.userId, id, {
        requestId: randomUUID(),
        expectedVersion: 1,
        revision: saved.savedRevision,
      });
    return { id, revision: saved.savedRevision, review };
  }

  async function agent(sources = [memory, github], selected = []) {
    const saved = await savedTaskAgent(f.db, f.one, f.runtime, owner.userId, owner.membershipId, [], []);
    await grantAgentManager(f.db, f.one, saved.agentId, owner.membershipId);
    await f.db.platform.query(`INSERT INTO ${f.table('tf_agent_limits')} (agent_id,scope) VALUES ($1,'[]')`, [
      saved.agentId,
    ]);
    await store.revokeActivation(f.one.id, admin, { agentId: saved.agentId, activationId: saved.activationId });
    if (selected.length) await assert.rejects(saved.activate(selected), AccessDenied);
    const current = (
      await f.db.platform.query(
        `SELECT s.definition_revision AS revision,c.id AS command FROM ${f.table('tf_agents')} a JOIN ${f.table('tf_agent_saved_revisions')} s ON s.agent_id=a.id AND s.soul_revision=a.saved_revision JOIN ${f.table('tf_soul_revisions')} r ON r.revision=s.soul_revision JOIN ${f.table('tf_agent_commands')} c ON c.id=r.agent_command_id WHERE a.id=$1`,
        [saved.agentId],
      )
    ).rows[0];
    await f.db.platform.query(
      `UPDATE ${f.table('tf_agent_commands')} SET accepted_revision=(SELECT saved_revision FROM ${f.table('tf_agents')} WHERE id=$2) WHERE id=$1`,
      [current.command, saved.agentId],
    );
    const draftId = randomUUID();
    await unchecked(async client => {
      await client.query(
        `INSERT INTO ${f.table('tf_chat_authoring_drafts')} (id,conversation_id,turn_id,membership_id,user_id,proposal,sources,digest) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [
          draftId,
          chatId,
          turn.turnId,
          owner.membershipId,
          owner.userId,
          { kind: 'agent', targetId: saved.agentId },
          JSON.stringify(sources),
          'a'.repeat(64),
        ],
      );
      await client.query(
        `INSERT INTO ${f.table('tf_chat_authoring_decisions')} (draft_id,command_id,membership_id,input,outcome) VALUES ($1,$2,$3,'{"decision":"save"}',$4)`,
        [draftId, randomUUID(), owner.membershipId, { kind: 'agent', receipt: { commandId: current.command } }],
      );
    });
    const activate = actor =>
      store.activate(f.one.id, actor, { agentId: saved.agentId, revision: current.revision, scope: [] });
    return { ...saved, ...current, activate };
  }

  async function unchecked(operation) {
    const url = new URL(process.env.TEST_ADMIN_DATABASE_URL);
    url.pathname = `/${(await f.db.platform.query('SELECT current_database() AS name')).rows[0].name}`;
    const client = new Client({ connectionString: url.href });
    await client.connect();
    try {
      await client.query('BEGIN');
      await client.query("SET LOCAL session_replication_role='replica'");
      await operation(client);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally {
      await client.end();
    }
  }

  const start = (agentId, options = {}) =>
    createAgentTasks(f.runtime, undefined, options).start(f.one.id, owner.userId, {
      requestId: randomUUID(),
      agentId,
      text: 'Report this bug.',
      limits,
    });

  async function run(task, activationId, actor = owner) {
    const { runId } = await store.startTaskRun(
      f.one.id,
      actor,
      { activationId, scope: [] },
      { id: task.id, generation: task.generation },
    );
    await recheck(runId, task.id);
    return runId;
  }

  const recheck = (runId, taskId) =>
    deferRemoteSourceChecks(() =>
      f.runtime.transaction(f.one.id, commonCompatibility, async tx => {
        await resolveRunProcedures(tx, runId);
        if (taskId) await requireTaskDefinitionSources(tx, owner, taskId, runId);
      }),
    );

  const root = (taskId, turnId) =>
    f.db.platform.query(`UPDATE ${f.table('tf_agent_tasks')} SET knowledge_root=$2 WHERE id=$1`, [
      taskId,
      turnId ? { kind: 'chat', id: turnId } : null,
    ]);

  return {
    ...f,
    owner,
    admin,
    accountId,
    chatId,
    turnId: turn.turnId,
    github,
    memory,
    skills,
    agentStore: store,
    skill,
    agent,
    unchecked,
    start,
    run,
    recheck,
    root,
  };
}

test(
  'a skill built from its author’s memory and GitHub passes review and works only for its author',
  { timeout },
  async t => {
    const f = await authored(t);
    const own = await f.skill([f.memory, f.github]);
    assert.equal((await own.review()).enabled, true);
    assert.equal((await f.skills.read(f.one.id, f.owner.userId, own.id)).definition.name, 'Report an issue');
    const use = (actor, privateChat) =>
      f.runtime.transaction(f.one.id, commonCompatibility, tx =>
        chatSkills.resolve(tx, actor, { skillId: own.id, revision: own.revision }, privateChat),
      );
    assert.equal((await use(f.owner, true))?.name, 'Report an issue');
    assert.equal(await use(f.owner, false), null, 'a Slack chat never loads the memory');
    assert.equal(await use(f.admin, true), null, 'another admin never loads it');
    await assert.rejects(f.skills.read(f.one.id, f.admin.userId, own.id), AccessDenied);
    await assert.rejects(
      f.skill([{ kind: 'personal-memory', membershipId: f.admin.membershipId }, f.github]),
      AccessDenied,
      'a skill cannot be built from someone else’s memory',
    );
  },
);

test('the owner turns on and runs an agent built from their GitHub content; nobody else can', { timeout }, async t => {
  const f = await authored(t);
  const skill = await f.skill([f.memory, f.github]);
  await skill.review();
  const agent = await f.agent(undefined, [{ id: skill.id, revision: skill.revision }]);
  await assert.rejects(agent.activate(f.admin), AccessDenied);
  const { activationId } = await agent.activate(f.owner);

  await f.run(await f.start(agent.agentId, { ownerTyped: true }), activationId);
  const direct = await f.agentStore.startDelegated(f.one.id, f.owner, { activationId, scope: [] });
  await f.recheck(direct.runId);
  await assert.rejects(
    f.agentStore.startDelegated(f.one.id, f.admin, { activationId, scope: [] }),
    AccessDenied,
    'an admin who did not write it cannot run it',
  );

  const fromChat = await f.start(agent.agentId);
  await f.root(fromChat.id, f.turnId);
  const chatRun = await f.run(fromChat, activationId);
  await f.db.platform.query(`UPDATE ${f.table('tf_agent_tasks')} SET status='waiting-clarification' WHERE id=$1`, [
    fromChat.id,
  ]);
  await createAgentTasks(f.runtime, undefined, { ownerTyped: true }).continueTask(
    f.one.id,
    f.owner.userId,
    fromChat.id,
    {
      requestId: randomUUID(),
      expectedGeneration: fromChat.generation,
      expectedSequence: 0,
      text: 'Use the main repository.',
    },
  );
  await f.recheck(chatRun, fromChat.id);

  const typed = await f.start(agent.agentId, { ownerTyped: true });
  const typedRun = await f.run(typed, activationId);
  await f.service.disconnect(f.one.id, f.owner.userId, f.accountId);
  await assert.rejects(f.recheck(typedRun, typed.id), AccessDenied, 'a running task stops when GitHub is disconnected');
  await assert.rejects(f.run(typed, activationId), AccessDenied);
  await assert.rejects(agent.activate(f.owner), AccessDenied);
});

test(
  'a chat that has seen the agent can hand it a task, without passing on other GitHub content',
  { timeout },
  async t => {
    const f = await authored(t);
    const agent = await f.agent();
    const { activationId } = await agent.activate(f.owner);
    const seen = [{ kind: 'agent-definition', agentId: agent.agentId, revision: agent.revision }, f.github];
    const tasks = createAgentTasks(f.runtime);
    const handOver = async (turnId, sources) => {
      const task = await tasks.start(
        f.one.id,
        f.owner.userId,
        { requestId: randomUUID(), agentId: agent.agentId, text: 'Report this bug.', limits },
        false,
        sources,
      );
      await f.root(task.id, turnId);
      return task;
    };
    const allowed = (runId, sources) =>
      deferRemoteSourceChecks(() => tasks.checkSources(f.one.id, f.owner.userId, sources, runId)).then(
        () => true,
        error => {
          assert.ok(error instanceof AccessDenied);
          return false;
        },
      );

    const task = await handOver(f.turnId, seen);
    const runId = await f.run(task, activationId);
    assert.equal(await allowed(runId, seen), true);
    assert.equal(
      await allowed(runId, [{ ...f.github, proof: { ...f.github.proof, digest: 'b'.repeat(64) } }]),
      false,
      'GitHub content the agent was not built from stays in the chat',
    );
    assert.equal(await allowed(runId, [f.memory]), false, 'memory is never handed over directly');
    assert.equal(await allowed(runId, [...seen, f.memory]), false, 'not even alongside the agent built from it');
    const other = { ...f.github, proof: { ...f.github.proof, digest: 'b'.repeat(64) } };
    const saved = sources =>
      deferRemoteSourceChecks(() =>
        f.runtime.transaction(f.one.id, commonCompatibility, tx =>
          requireTaskResultSources(tx, f.owner, sources, runId, { execute: true }),
        ),
      );
    await saved([...seen, f.memory]);
    await assert.rejects(saved([...seen, other]), AccessDenied, 'a GitHub result cannot carry other GitHub content');
    const runRoot = async turnId => {
      await f.root(task.id, turnId);
      await f.db.platform.query(`UPDATE ${f.table('tf_agent_task_runs')} SET knowledge_root=$2 WHERE run_id=$1`, [
        runId,
        turnId ? { kind: 'chat', id: turnId } : null,
      ]);
    };
    await runRoot(null);
    await assert.rejects(saved(seen), AccessDenied, 'an unattended task cannot save them either');
    assert.equal(await allowed(runId, seen), false, 'an unattended task cannot use the author’s content');
    await runRoot(f.turnId);
    assert.equal(await allowed(runId, seen), true);
    await f.service.disconnect(f.one.id, f.owner.userId, f.accountId);
    assert.equal(await allowed(runId, seen), false);
  },
);

test(
  'a table name the chat only listed does not stop a task; a table Bud looked up still needs agent access',
  { timeout },
  async t => {
    const f = await authored(t);
    const agent = await f.agent();
    const { activationId } = await agent.activate(f.owner);
    const table = async () => {
      const source = { kind: 'table-schema', tableId: randomUUID(), revision: 'a'.repeat(40) };
      await f.db.platform.query(
        `INSERT INTO ${f.table('tf_table_catalog')} (id,owning_team_id,display_name,target_revision,physical_table) SELECT $1::uuid,owning_team_id,'Listed table',$2,$3 FROM ${f.table('tf_agents')} WHERE id=$4`,
        [source.tableId, source.revision, `r_${source.tableId.replaceAll('-', '')}`, agent.agentId],
      );
      await f.db.platform.query(
        `INSERT INTO ${f.table('tf_grants')} (team_id,asset_id,permission) SELECT owning_team_id,$1::uuid,'table.row.read' FROM ${f.table('tf_agents')} WHERE id=$2`,
        [source.tableId, agent.agentId],
      );
      return source;
    };
    const listed = await table();
    const lookedUp = await table();
    const unlisted = await table();
    const repaired = await table();
    await f.db.platform.query(
      `INSERT INTO ${f.table('tf_conversation_model_sources')} (turn_id,epoch,step,sources) VALUES ($1,99,0,$2)`,
      [f.turnId, JSON.stringify([listed, lookedUp, repaired])],
    );
    const step = change =>
      f.unchecked(client =>
        client.query(`UPDATE ${f.table('tf_conversation_execution_steps')} SET output=${change} WHERE turn_id=$1`, [
          f.turnId,
        ]),
      );
    await step(
      `jsonb_set(output,'{sources}',output->'sources'||'[{"kind":"table-rows","tableId":"${lookedUp.tableId}","revision":"r"}]')`,
    );
    await step(
      `jsonb_set(output,'{result}','{"error":"invalid-arguments","importPlan":{"tableId":"${repaired.tableId}"},"fields":[{"label":"Salary"}]}')`,
    );
    const tasks = createAgentTasks(f.runtime);
    const task = await f.start(agent.agentId);
    await f.root(task.id, f.turnId);
    const runId = await f.run(task, activationId);
    const check = source =>
      deferRemoteSourceChecks(() => tasks.checkSources(f.one.id, f.owner.userId, [source], runId));

    await f.db.platform.query(`UPDATE ${f.table('tf_memberships')} SET role='member' WHERE id=$1`, [
      f.owner.membershipId,
    ]);
    await check(listed);
    await assert.rejects(check(lookedUp), AccessDenied, 'a table Bud read in the chat');
    await assert.rejects(check(repaired), AccessDenied, 'a table described in a tool result without a source');
    await assert.rejects(check(unlisted), AccessDenied, 'a table the chat never listed');
    await assert.rejects(check({ ...listed, kind: 'table-rows' }), AccessDenied, 'rows always need agent access');

    const typed = await f.start(agent.agentId, { ownerTyped: true });
    const typedRun = await f.run(typed, activationId);
    await assert.rejects(
      deferRemoteSourceChecks(() => tasks.checkSources(f.one.id, f.owner.userId, [listed], typedRun)),
      AccessDenied,
      'a task from another place has no starting list',
    );

    await f.unchecked(client =>
      client.query(
        `INSERT INTO ${f.table('tf_slack_dm_roots')} (conversation_id,identity_id,installation_id,generation,channel,root_ts) VALUES ($1,$2,$3,1,'D1','1.000001')`,
        [f.chatId, randomUUID(), randomUUID()],
      ),
    );
    await assert.rejects(check(listed), AccessDenied, 'Slack chats keep the agent check');
    await f.unchecked(client => client.query(`DELETE FROM ${f.table('tf_slack_dm_roots')}`));
    await check(listed);

    await f.db.platform.query(`DELETE FROM ${f.table('tf_grants')} WHERE asset_id=$1`, [listed.tableId]);
    await assert.rejects(check(listed), AccessDenied, 'the owner must still be able to see the table');
    await f.db.platform.query(
      `INSERT INTO ${f.table('tf_grants')} (team_id,asset_id,permission) SELECT owning_team_id,$1::uuid,'table.row.read' FROM ${f.table('tf_agents')} WHERE id=$2`,
      [listed.tableId, agent.agentId],
    );
    await check(listed);
    await step('NULL');
    await assert.rejects(check(listed), AccessDenied, 'an unknown tool result keeps the agent check');
  },
);

test('runs the owner did not start stay refused even when they act as the owner', { timeout }, async t => {
  const f = await authored(t);
  const agent = await f.agent();
  const { activationId } = await agent.activate(f.owner);
  const refused = (task, reason) => assert.rejects(f.run(task, activationId), AccessDenied, reason);

  const api = await f.start(agent.agentId);
  await refused(api, 'API, workflow and row starts are not typed by the owner');

  await f.db.platform.query(
    `INSERT INTO ${f.table('tf_agent_task_messages')} (task_id,sequence,generation,role,text,sources,typed) VALUES ($1,1,$2,'owner','Answered by someone else','[]',true)`,
    [api.id, api.generation],
  );
  await refused(api, 'a later typed answer does not make it the owner’s run');

  const reopened = await f.start(agent.agentId, { ownerTyped: true });
  await f.db.platform.query(`UPDATE ${f.table('tf_agent_tasks')} SET status='completed' WHERE id=$1`, [reopened.id]);
  await refused(
    await createAgentTasks(f.runtime).reopen(f.one.id, f.owner.userId, reopened.id, {
      requestId: randomUUID(),
      expectedGeneration: reopened.generation,
      text: 'Run again.',
    }),
    'an unattended reopen does not inherit the first start',
  );

  const child = await f.start(agent.agentId);
  await f.db.platform.query(
    `UPDATE ${f.table('tf_agent_tasks')} SET parent_task_id=$2,delegation_depth=1 WHERE id=$1`,
    [child.id, api.id],
  );
  await refused(child, 'a helper of an unattended task is unattended');
  const typedParent = await f.start(agent.agentId, { ownerTyped: true });
  await f.db.platform.query(`UPDATE ${f.table('tf_agent_tasks')} SET parent_task_id=$2 WHERE id=$1`, [
    child.id,
    typedParent.id,
  ]);
  await f.run(child, activationId);

  const slackChat = await f.start(agent.agentId);
  await f.root(slackChat.id, f.turnId);
  await f.unchecked(client =>
    client.query(
      `INSERT INTO ${f.table('tf_slack_dm_roots')} (conversation_id,identity_id,installation_id,generation,channel,root_ts) VALUES ($1,$2,$3,1,'D1','1.000001')`,
      [f.chatId, randomUUID(), randomUUID()],
    ),
  );
  const sent = () => f.runtime.transaction(f.one.id, commonCompatibility, tx => ownerSentTurn(tx, f.owner, f.turnId));
  assert.equal(await sent(), false, 'a Slack direct message never loads the memory');
  await refused(slackChat, 'a Slack chat is not the owner’s private chat');
  await f.unchecked(client => client.query(`DELETE FROM ${f.table('tf_slack_dm_roots')}`));
  assert.equal(await sent(), true);

  const followUp = await f.start(agent.agentId);
  await f.root(followUp.id, f.turnId);
  await f.db.platform.query(
    `INSERT INTO ${f.table('tf_follow_ups')} (id,membership_id,user_id,surface,origin,conversation_id,instruction,due_at,status,chain_root_id,chain_depth,chain_started_at,fired_message_id) VALUES ($1,$2,$3,'chat','chat',$4,'Check again',now(),'fired',$1,1,now(),(SELECT source_message_id FROM ${f.table('tf_conversation_turns')} WHERE id=$5))`,
    [randomUUID(), f.owner.membershipId, f.owner.userId, f.chatId, f.turnId],
  );
  await refused(followUp, 'a scheduled follow-up runs without the owner');
  await f.db.platform.query(
    `UPDATE ${f.table('tf_follow_ups')} SET id=fired_message_id,fired_message_id=NULL,status='claimed'`,
  );
  await refused(followUp, 'a follow-up is still scheduled before its message is recorded as sent');
  await f.db.platform.query(`DELETE FROM ${f.table('tf_follow_ups')}`);
  await f.run(followUp, activationId);

  const slackRun = await f.agentStore.startDelegated(f.one.id, f.owner, { activationId, scope: [] });
  await f.unchecked(client =>
    client.query(
      `INSERT INTO ${f.table('tf_slack_agent_turns')} (event_id,branch_id,run_id,thread_snapshot,request_snapshot) VALUES ($1,$2,$1,'[]','{}')`,
      [slackRun.runId, randomUUID()],
    ),
  );
  await assert.rejects(f.recheck(slackRun.runId), AccessDenied, 'a Slack mention is not an owner run');
});

test('a task the owner assigns on their own board counts as started by the owner', { timeout }, async t => {
  const f = await authored(t);
  const agent = await f.agent();
  const { activationId } = await agent.activate(f.owner);
  const tasks = createAgentTasks(f.runtime);
  const query = async (sql, values) => (await f.db.platform.query(sql, values)).rows;
  const [{ id: tableId }] = await query(
    `SELECT core_definition->>'id' AS id FROM ${f.table('tf_system_tables')} WHERE kind='tasks'`,
  );
  const transaction = work => f.runtime.transaction(f.one.id, commonCompatibility, work);
  const { revision } = await transaction(tx => activeGeneration(tx, tableId));
  const board = createRecordRequests(f.runtime, { direct: true });
  const woken = [];
  const assignments = createRowAssignments({
    runtime: f.runtime,
    start: (...input) => tasks.startForAssignment(...input),
    pause: async () => {},
    wake: async (_workspaceId, taskId) => woken.push(taskId),
  });
  const write = (requests, user, mutation) =>
    requests.mutate(f.one.id, user, { requestId: randomUUID(), mutation: { tableId, revision, ...mutation } });
  const assigned = (requests = board, user = f.owner.userId) =>
    write(requests, user, {
      kind: 'create',
      recordId: randomUUID(),
      values: {
        [taskFields.title]: { kind: 'text', value: 'Report this bug' },
        [taskFields.assignee]: { kind: 'actor', actor: { type: 'agent', id: agent.agentId } },
      },
    });
  const started = async row => {
    woken.length = 0;
    await assignments.step(f.one.id);
    assert.equal(woken.length, 1);
    const [task] = await query(`SELECT id,generation FROM ${f.table('tf_agent_tasks')} WHERE id=$1`, [woken[0]]);
    await query(`UPDATE ${f.table('tf_row_assignments')} SET run_state='stopped' WHERE row_id=$1`, [row.id]);
    return task;
  };
  const share = (row, visibility) =>
    transaction(tx =>
      setTaskSharing(tx, {
        tableId,
        rowId: row.id,
        actorMembershipId: f.owner.membershipId,
        visibility,
        workspaceRole: 'write',
        grants: [],
      }),
    );
  const item = (row, author, event) =>
    query(
      `INSERT INTO ${f.table('tf_row_thread_items')} (id,table_id,row_id,kind,author_membership_id,author_agent_id,body,event) VALUES ($1,$2,$3,$4,$5,$6,'Look at this',$7)`,
      [
        randomUUID(),
        tableId,
        row.id,
        event ? 'event' : 'comment',
        author.membershipId ?? null,
        author.agentId ?? null,
        event ?? null,
      ],
    );

  const mine = await assigned();
  await item(mine, f.owner);
  const task = await started(mine);
  await f.run(task, activationId);
  await share(mine, 'workspace');
  assert.equal((await tasks.read(f.one.id, f.owner.userId, task.id)).id, task.id);
  assert.ok((await tasks.history(f.one.id, f.owner.userId, task.id)).messages.length);
  await assert.rejects(tasks.read(f.one.id, f.admin.userId, task.id), AccessDenied);

  const cases = {
    'the external API': [createRecordRequests(f.runtime), async () => {}],
    'a shared task': [board, row => share(row, 'workspace')],
    'another member’s comment': [board, row => item(row, f.admin)],
    'outside content that woke the agent': [
      board,
      row => item(row, agent, { kind: 'wait_condition_matched', untrusted: true }),
    ],
    'a change by someone else after it was assigned': [
      board,
      row =>
        write(createRecordRequests(f.runtime), f.admin.userId, {
          kind: 'update',
          recordId: row.id,
          expectedToken: row.token,
          values: { [taskFields.title]: { kind: 'text', value: 'Do something else' } },
        }).then(
          () => assert.fail('a restricted task is closed to other members'),
          () =>
            query(
              `INSERT INTO ${f.table('tf_table_row_history_data')} (id,table_id,row_id,generation_id,token,actor,operation,field_ids,values)
               SELECT gen_random_uuid(),table_id,row_id,generation_id,token,$2,'update','{}',values FROM ${f.table('tf_table_row_history_data')} WHERE row_id=$1 LIMIT 1`,
              [row.id, { kind: 'human', ...f.admin }],
            ),
        ),
    ],
    'a Slack task': [
      board,
      row =>
        f.unchecked(client =>
          client.query(
            `INSERT INTO ${f.table('tf_task_origin_channels')} (table_id,row_id,conversation_id,channel_kind,slack_installation_id,slack_generation,slack_channel,slack_thread_ts,creator_membership_id) VALUES ($1,$2,$3,'slack',$4,1,'C1','1.000001',$5)`,
            [tableId, row.id, f.chatId, randomUUID(), f.owner.membershipId],
          ),
        ),
    ],
  };
  for (const [name, [requests, change]] of Object.entries(cases)) {
    const row = await assigned(requests);
    await change(row);
    await assert.rejects(f.run(await started(row), activationId), AccessDenied, name);
  }
});
