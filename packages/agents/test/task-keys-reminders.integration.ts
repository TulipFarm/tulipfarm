import assert from 'node:assert/strict';
import { addTasksField } from './tasks-field-fixture.ts';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { AccessDenied } from '@tulipfarm/access';
import { createWorkspaceRuntime, commonCompatibility } from '@tulipfarm/workspace-storage/runtime';
import { workspaceTableMigrations } from '@tulipfarm/workspaces/table-migrations';
import { createTableService } from '@tulipfarm/tables/service';
import { activeGeneration } from '@tulipfarm/tables/store';
import { runStateOptions, taskFields } from '@tulipfarm/tables/tasks-table';
import { createConversations } from '../../conversations/src/index.ts';
import { fixture } from '../../workspace-storage/test/integration/fixture.ts';
import { createAgentExecutor } from '../src/executor.ts';
import { createRowWork } from '../src/row-work.ts';
import { createTaskApprovalDecision, createTaskApprovals } from '../src/task-approvals.ts';
import { createTaskUpkeep } from '../src/task-reminders.ts';
import { taskToolNames } from '../src/task-tools.ts';
import { createAgentTasks } from '../src/tasks.ts';
import { createChatTools } from '../src/tools.ts';
import { savedTaskAgent } from './task-fixture.ts';

async function harness(t) {
  const db = await fixture();
  let runtime;
  t.after(async () => {
    await runtime?.close();
    await db.close();
  });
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
  const tables = createTableService(runtime, { readableFiles: async () => new Set() }, commonCompatibility);
  const [{ id: tableId }] = await query(
    `SELECT core_definition->>'id' AS id FROM ${s}.tf_system_tables WHERE kind='tasks'`,
  );
  const { revision } = await runtime.transaction(workspace.id, commonCompatibility, tx =>
    activeGeneration(tx, tableId),
  );
  const base = { tableId, revision };
  const teammate = randomUUID();
  await query(`INSERT INTO ${s}.tf_memberships(id,user_id,role) VALUES($1,$2,'member')`, [teammate, randomUUID()]);
  const member = id => ({ kind: 'actor', actor: { type: 'member', id } });
  const create = (title, values = {}) =>
    tables.mutate(workspace.id, workspace.userId, {
      ...base,
      kind: 'create',
      recordId: randomUUID(),
      values: { [taskFields.title]: { kind: 'text', value: title }, ...values },
    });
  const update = (record, values) =>
    tables.mutate(workspace.id, workspace.userId, {
      ...base,
      kind: 'update',
      recordId: record.id,
      expectedToken: record.token,
      values,
    });
  const remove = record =>
    tables.mutate(workspace.id, workspace.userId, {
      ...base,
      kind: 'delete',
      recordId: record.id,
      expectedToken: record.token,
    });
  const work = createRowWork(runtime, commonCompatibility);
  const upkeep = createTaskUpkeep(runtime);
  const reminder = (row, schedule, membershipId = workspace.membershipId, timeZone = 'UTC') =>
    work.createReminder(workspace.id, workspace.userId, tableId, row.id, { membershipId, schedule, timeZone });
  const stops = async row =>
    (
      await query(
        `SELECT schedule,status,stop_reason FROM ${s}.tf_task_reminders WHERE row_id=$1 ORDER BY created_at`,
        [row.id],
      )
    ).map(item => `${item.schedule}:${item.status}:${item.stop_reason ?? ''}`);
  return {
    db,
    workspace,
    s,
    query,
    runtime,
    tables,
    tableId,
    teammate,
    member,
    create,
    update,
    remove,
    work,
    upkeep,
    reminder,
    stops,
  };
}

const rowPermissions = ['table.row.read', 'table.row.create', 'table.row.update'];
async function grantTasks({ query, s, tableId }, teamId) {
  for (const permission of rowPermissions)
    await query(`INSERT INTO ${s}.tf_grants(team_id,asset_id,permission) VALUES($1,$2,$3)`, [
      teamId,
      tableId,
      permission,
    ]);
}

const inAnHour = () => new Date(Date.now() + 3600_000).toISOString();

test('tasks get sequential TUL keys, a welcome task once, and lookup by key', { timeout: 60000 }, async t => {
  const { workspace: ws, tableId, create, remove, work, upkeep } = await harness(t);
  const first = await create('Call the logistics partner');
  const second = await create('Confirm pickup time');
  await upkeep.step(ws.id);
  await upkeep.step(ws.id);
  const keys = await work.taskKeys(ws.id, ws.userId);
  assert.equal(keys.tableId, tableId);
  const byNumber = new Map(keys.keys.map(item => [item.number, item]));
  assert.deepEqual(
    keys.keys.map(item => item.key).sort(),
    ['TUL-000', 'TUL-001', 'TUL-002'],
    'The welcome task is TUL-000 and is created once',
  );
  assert.equal(byNumber.get(1).rowId, first.id);
  assert.equal(byNumber.get(2).rowId, second.id);

  const found = await work.taskByKey(ws.id, ws.userId, 'tul-1');
  assert.equal(found.key, 'TUL-001');
  assert.equal(found.rowId, first.id);
  assert.equal(found.tableId, tableId);
  assert.equal((await work.taskByKey(ws.id, ws.userId, 'TUL-002')).rowId, second.id);
  await assert.rejects(work.taskByKey(ws.id, ws.userId, 'TUL-999'), AccessDenied);
  await assert.rejects(work.taskByKey(ws.id, ws.userId, 'nope'), AccessDenied);

  await remove((await work.taskByKey(ws.id, ws.userId, 'TUL-000')).record);
  await remove(second);
  await upkeep.step(ws.id);
  await assert.rejects(work.taskByKey(ws.id, ws.userId, 'TUL-002'), AccessDenied, 'A deleted task is not found');
  const third = await create('Book the van');
  const after = await work.taskKeys(ws.id, ws.userId);
  assert.equal(after.keys.find(item => item.key === 'TUL-003').rowId, third.id, 'Numbers are not reused');
  assert.equal(after.keys.filter(item => item.number === 0).length, 1);
  await assert.rejects(
    work.taskByKey(ws.id, ws.userId, 'TUL-000'),
    AccessDenied,
    'A deleted welcome task does not come back',
  );
});

test('reminders repeat on their schedule, cap at five and check their target', { timeout: 60000 }, async t => {
  const { workspace: ws, tableId, teammate, member, create, work, reminder } = await harness(t);
  const task = await create('Send the bill', { [taskFields.assignee]: member(ws.membershipId) });

  const once = await reminder(task, { kind: 'once', at: inAnHour() });
  assert.equal(once.reminders[0].schedule.kind, 'once');
  await reminder(task, { kind: 'daily', time: '09:00' });
  const weekdays = await reminder(task, { kind: 'weekdays', time: '09:00' });
  const weekdayFire = new Date(weekdays.reminders.find(item => item.schedule.kind === 'weekdays').nextFireAt);
  assert.ok(![0, 6].includes(weekdayFire.getUTCDay()), 'Weekday reminders skip the weekend');
  const weekly = await reminder(task, { kind: 'weekly', time: '17:30', weekday: 3 });
  const weeklyFire = new Date(weekly.reminders.find(item => item.schedule.kind === 'weekly').nextFireAt);
  assert.equal(weeklyFire.getUTCDay(), 3);
  assert.equal(weeklyFire.getUTCHours(), 17);
  assert.equal(weeklyFire.getUTCMinutes(), 30);
  assert.ok(weeklyFire.getTime() > Date.now());

  const listed = await work.reminders(ws.id, ws.userId, tableId, task.id);
  assert.deepEqual(listed.targets, [ws.membershipId]);
  assert.equal(listed.canEdit, true);
  await reminder(task, { kind: 'daily', time: '13:00' });
  await assert.rejects(reminder(task, { kind: 'daily', time: '14:00' }), { code: 'reminder-limit' });

  const other = await create('Renew the lease', { [taskFields.assignee]: member(ws.membershipId) });
  await assert.rejects(reminder(other, { kind: 'once', at: new Date(Date.now() - 60_000).toISOString() }), {
    code: 'reminder-in-past',
  });
  await assert.rejects(reminder(other, { kind: 'daily', time: '09:00' }, ws.membershipId, 'Mars/Olympus'), {
    code: 'unknown-time-zone',
  });
  await assert.rejects(reminder(other, { kind: 'daily', time: '09:00' }, teammate), { code: 'reminder-target' });
  await work.setSharing(ws.id, ws.userId, tableId, other.id, { visibility: 'workspace' });
  await work.comment(ws.id, ws.userId, tableId, other.id, { body: 'Can you check this?', mentions: [teammate] });
  await reminder(other, { kind: 'daily', time: '09:00' }, teammate);
  assert.deepEqual(
    (await work.reminders(ws.id, ws.userId, tableId, other.id)).targets.sort(),
    [ws.membershipId, teammate].sort(),
    'A mentioned member can be reminded',
  );

  const cancelled = await work.cancelReminder(ws.id, ws.userId, tableId, task.id, once.reminders[0].id);
  assert.equal(cancelled.reminders.find(item => item.id === once.reminders[0].id).stopReason, 'cancelled');
});

test('due reminders land in the Inbox and stop on comment, done or reassignment', { timeout: 60000 }, async t => {
  const {
    workspace: ws,
    s,
    query,
    tableId,
    teammate,
    member,
    create,
    update,
    work,
    upkeep,
    reminder,
    stops,
  } = await harness(t);
  const task = await create('Send the bill', { [taskFields.assignee]: member(ws.membershipId) });
  const once = (await reminder(task, { kind: 'once', at: inAnHour() })).reminders[0];
  await reminder(task, { kind: 'daily', time: '09:00' });
  await query(`UPDATE ${s}.tf_task_reminders SET next_fire_at=now()-interval '1 minute' WHERE row_id=$1`, [task.id]);
  await upkeep.step(ws.id);

  const items = (await work.inbox(ws.id, ws.userId)).items.filter(item => item.kind === 'reminder');
  assert.equal(items.length, 2, 'Each due reminder adds an Inbox item');
  assert.ok(items.every(item => item.taskKey === 'TUL-001' && item.rowId === task.id));
  assert.ok(items.some(item => item.reminderId === once.id));
  assert.match(items[0].summary, /^Reminder: TUL-001 Send the bill$/);
  assert.deepEqual(await stops(task), ['once:stopped:finished', 'daily:active:']);
  const [{ next }] = await query(
    `SELECT next_fire_at>now() AS next FROM ${s}.tf_task_reminders WHERE row_id=$1 AND schedule='daily'`,
    [task.id],
  );
  assert.equal(next, true, 'A repeating reminder moves to its next time');

  await work.comment(ws.id, ws.userId, tableId, task.id, { body: 'On it.', mentions: [] });
  assert.deepEqual(await stops(task), ['once:stopped:finished', 'daily:stopped:commented']);

  const done = await create('File the receipts', { [taskFields.assignee]: member(ws.membershipId) });
  await reminder(done, { kind: 'daily', time: '09:00' });
  await work.completeTask(ws.id, ws.userId, tableId, done.id);
  assert.deepEqual(await stops(done), ['daily:stopped:done']);

  const handed = await create('Order labels', { [taskFields.assignee]: member(ws.membershipId) });
  await reminder(handed, { kind: 'weekdays', time: '09:00' });
  await update(handed, { [taskFields.assignee]: member(teammate) });
  assert.deepEqual(await stops(handed), ['weekdays:stopped:reassigned']);
});

test('assigning a task on create notifies the assignee, but not yourself', { timeout: 60000 }, async t => {
  const { workspace: ws, s, query, tableId, teammate, member, create, work } = await harness(t);
  const theirs = await create('Check the stock', { [taskFields.assignee]: member(teammate) });
  await work.setSharing(ws.id, ws.userId, tableId, theirs.id, { visibility: 'workspace' });
  const mine = await create('Check the float', { [taskFields.assignee]: member(ws.membershipId) });
  const open = async row =>
    query(`SELECT membership_id,kind FROM ${s}.tf_inbox_items WHERE row_id=$1 AND resolved_at IS NULL`, [row.id]);
  assert.deepEqual(await open(theirs), [{ membership_id: teammate, kind: 'assigned' }]);
  assert.deepEqual(await open(mine), []);
});

test('table lists can leave out the Tasks table', { timeout: 60000 }, async t => {
  const { workspace: ws, tables, tableId } = await harness(t);
  const ids = async input => (await tables.definitions(ws.id, ws.userId, input)).tables.map(table => table.id);
  assert.ok((await ids({})).includes(tableId), 'Other callers still see the Tasks table');
  assert.ok(!(await ids({ excludeTasks: true })).includes(tableId));
  assert.ok(!(await ids({ excludeTasks: true, sort: 'name' })).includes(tableId));
});

test('chat works with tasks through tasks.* tools and never as table rows', { timeout: 60000 }, async t => {
  const { workspace: ws, runtime, tableId, teammate, member, create } = await harness(t);
  const chatId = randomUUID();
  const chats = createConversations(runtime);
  await chats.create(ws.id, ws.userId, { chatId, commandId: randomUUID() });
  const { turnId } = await chats.send(ws.id, ws.userId, chatId, {
    messageId: randomUUID(),
    commandId: randomUUID(),
    parts: [{ kind: 'text', text: 'Add a task to send the bill.' }],
  });
  const actor = { kind: 'human', userId: ws.userId, membershipId: ws.membershipId };
  const tools = createChatTools(runtime);
  const call = async input =>
    (
      await tools.invokeWithSources(
        {
          workspaceId: ws.id,
          actor,
          callId: randomUUID(),
          origin: { conversationId: chatId, turnId, sources: [] },
        },
        input,
      )
    ).result;
  const existing = await create('Call the logistics partner', { [taskFields.assignee]: member(teammate) });

  const created = await call({
    tool: 'tasks.create',
    title: 'Send the bill',
    description: 'Before Friday.',
    assignee: `member:${ws.membershipId}`,
    reminder: { schedule: { kind: 'daily', time: '09:00' }, timeZone: 'UTC' },
  });
  assert.equal(created.key, 'TUL-002');
  assert.equal(created.reminder.set, true);

  const listed = await call({ tool: 'tasks.list', assignedToMe: true, limit: 20 });
  assert.deepEqual(
    listed.tasks.map(task => task.key),
    ['TUL-002'],
  );
  const read = await call({ tool: 'tasks.get', key: 'tul-2' });
  assert.equal(read.title, 'Send the bill');
  assert.equal(read.description, 'Before Friday.');
  assert.equal(read.reporter, `member:${ws.membershipId}`);
  assert.equal(read.reminders.length, 1);
  assert.equal((await call({ tool: 'tasks.get', key: 'TUL-404' })).error, 'task-not-found');

  await call({ tool: 'tasks.assign', key: 'TUL-002', assignee: `member:${teammate}` });
  assert.equal((await call({ tool: 'tasks.get', key: 'TUL-002' })).assignee, `member:${teammate}`);
  assert.equal((await call({ tool: 'tasks.comment', key: 'TUL-002', body: 'Sent.' })).posted, true);
  const remind = await call({
    tool: 'tasks.remind',
    key: 'TUL-002',
    action: 'set',
    schedule: { kind: 'once', at: new Date(Date.now() - 60_000).toISOString() },
  });
  assert.equal(remind.error, 'reminder-in-past');

  const { revision } = await runtime.transaction(ws.id, commonCompatibility, tx => activeGeneration(tx, tableId));
  const refused = await call({ tool: 'rows.get', tableId, expectedAppliedRevision: revision, recordId: existing.id });
  assert.equal(refused.error, 'tasks-table');
  const defined = await call({ tool: 'tables.definitions', limit: 50 });
  assert.ok(!JSON.stringify(defined).includes(tableId), 'tables.definitions leaves out the Tasks table');
  const listedTables = await call({ tool: 'tables.list', limit: 50 });
  assert.ok(!JSON.stringify(listedTables).includes(tableId), 'tables.list leaves out the Tasks table');
  assert.equal(listedTables.total, listedTables.tables.length);
  for (const tool of ['tables.definitions', 'tables.list']) {
    assert.match((await call({ tool, limit: 50 })).note, /tasks\.list/, `${tool} says where the Tasks table is`);
    assert.match((await call({ tool, name: 'Tasks' })).note, /tasks\.list/);
    assert.equal((await call({ tool, name: 'Suppliers' })).note, undefined);
  }
  for (let after; ;) {
    const page = await call({ tool: 'tables.list', limit: 1, ...(after ? { after } : {}) });
    assert.ok(!JSON.stringify(page).includes(tableId), 'no page of tables.list names the Tasks table');
    assert.equal(page.total, listedTables.total, 'every page counts only the tables it can show');
    if (!page.nextCursor) break;
    after = page.nextCursor;
  }
});

test(
  'a task Bud creates for a person from a private chat is shared with and notifies only that person',
  { timeout: 60000 },
  async t => {
    const { workspace: ws, s, query, runtime, tables, tableId, teammate, create, work } = await harness(t);
    await query(`UPDATE ${s}.tf_action_review SET mode='auto' WHERE id=1`);
    const [{ user_id: teammateUser }] = await query(`SELECT user_id FROM ${s}.tf_memberships WHERE id=$1`, [teammate]);
    const [viewer, viewerUser] = [randomUUID(), randomUUID()];
    await query(`INSERT INTO ${s}.tf_memberships(id,user_id,role) VALUES($1,$2,'member')`, [viewer, viewerUser]);
    const chatId = randomUUID();
    const chats = createConversations(runtime);
    await chats.create(ws.id, ws.userId, { chatId, commandId: randomUUID() });
    const { turnId } = await chats.send(ws.id, ws.userId, chatId, {
      messageId: randomUUID(),
      commandId: randomUUID(),
      parts: [{ kind: 'text', text: 'Ask the team to send the bill.' }],
    });
    const tools = createChatTools(runtime);
    const createFromChat = async input => {
      const { result } = await tools.invokeWithSources(
        {
          workspaceId: ws.id,
          actor: { kind: 'human', userId: ws.userId, membershipId: ws.membershipId },
          callId: randomUUID(),
          origin: { conversationId: chatId, turnId, sources: [] },
        },
        { tool: 'tasks.create', assignee: `member:${teammate}`, ...input },
      );
      return { result, rowId: (await work.taskByKey(ws.id, ws.userId, result.key)).rowId };
    };
    const notices = rowId =>
      query(`SELECT membership_id AS id,kind,resolved_at FROM ${s}.tf_inbox_items WHERE row_id=$1`, [rowId]);
    const notified = [{ id: teammate, kind: 'assigned', resolved_at: null }];
    const grants = rowId => query(`SELECT principal_id AS id,role FROM ${s}.tf_task_grants WHERE row_id=$1`, [rowId]);
    const editor = [{ id: teammate, role: 'write' }];

    const { result, rowId } = await createFromChat({
      title: 'Send the bill',
      reminder: { schedule: { kind: 'daily', time: '09:00' }, timeZone: 'UTC' },
    });
    assert.deepEqual(await notices(rowId), notified);
    assert.deepEqual(await grants(rowId), editor);
    assert.equal(result.reminder.set, true);
    const detail = await work.taskByKey(ws.id, teammateUser, result.key);
    assert.equal(detail.key, result.key);
    assert.ok(!JSON.stringify(detail).includes(chatId), 'The task does not name the private chat');
    await assert.rejects(chats.read(ws.id, teammateUser, chatId), 'The private chat stays private');

    const parent = await create('Close the quarter');
    await work.setSharing(ws.id, ws.userId, tableId, parent.id, {
      visibility: 'restricted',
      grants: [
        { principalType: 'member', principalId: teammate, role: 'read' },
        { principalType: 'member', principalId: viewer, role: 'read' },
      ],
    });
    const { key: parentKey } = (await work.taskKeys(ws.id, ws.userId)).keys.find(item => item.rowId === parent.id);
    const child = await createFromChat({ title: 'Send the statement', parentKey });
    assert.deepEqual(await notices(child.rowId), notified);
    assert.deepEqual(
      await grants(child.rowId),
      editor,
      'Other people on the parent do not see a task from a private chat',
    );
    const { revision } = await runtime.transaction(ws.id, commonCompatibility, tx => activeGeneration(tx, tableId));
    assert.equal(await tables.read(ws.id, viewerUser, { tableId, revision, recordId: child.rowId }), null);
  },
);

test('Bud shares a private task its owner assigns and refuses for anyone else', { timeout: 60000 }, async t => {
  const h = await harness(t);
  const { workspace: ws, s, query, runtime, tableId, teammate, create, work } = h;
  const [editor, editorUser, teamId] = [randomUUID(), randomUUID(), randomUUID()];
  await query(`INSERT INTO ${s}.tf_memberships(id,user_id,role) VALUES($1,$2,'member')`, [editor, editorUser]);
  await query(`INSERT INTO ${s}.tf_teams(id,name) VALUES($1,'Task editors')`, [teamId]);
  await query(`INSERT INTO ${s}.tf_member_teams(membership_id,team_id) VALUES($1,$2)`, [editor, teamId]);
  await grantTasks(h, teamId);
  const [{ user_id: teammateUser }] = await query(`SELECT user_id FROM ${s}.tf_memberships WHERE id=$1`, [teammate]);
  const chats = createConversations(runtime);
  const tools = createChatTools(runtime);
  const assignAs = async (userId, membershipId, key, assignee = `member:${teammate}`) => {
    const chatId = randomUUID();
    await chats.create(ws.id, userId, { chatId, commandId: randomUUID() });
    const { turnId } = await chats.send(ws.id, userId, chatId, {
      messageId: randomUUID(),
      commandId: randomUUID(),
      parts: [{ kind: 'text', text: 'Give this task to my teammate.' }],
    });
    const { result } = await tools.invokeWithSources(
      {
        workspaceId: ws.id,
        actor: { kind: 'human', userId, membershipId },
        callId: randomUUID(),
        origin: { conversationId: chatId, turnId, sources: [] },
      },
      { tool: 'tasks.assign', key, assignee },
    );
    return result;
  };
  const task = await create('Send the bill');
  const { key } = (await work.taskKeys(ws.id, ws.userId)).keys.find(item => item.rowId === task.id);
  await work.setSharing(ws.id, ws.userId, tableId, task.id, {
    visibility: 'restricted',
    grants: [{ principalType: 'member', principalId: editor, role: 'write' }],
  });
  const notices = () => query(`SELECT membership_id AS id,kind FROM ${s}.tf_inbox_items WHERE row_id=$1`, [task.id]);
  const grants = () => query(`SELECT principal_id AS id,role FROM ${s}.tf_task_grants WHERE row_id=$1`, [task.id]);

  const refused = await assignAs(editorUser, editor, key);
  assert.equal(refused.error, 'task-not-shared');
  assert.match(refused.instruction, /owner must share/);
  assert.deepEqual(await notices(), []);
  assert.deepEqual(await grants(), [{ id: editor, role: 'write' }]);
  assert.equal((await work.taskByKey(ws.id, ws.userId, key)).record.values[taskFields.assignee] ?? null, null);

  assert.equal((await assignAs(ws.userId, ws.membershipId, key)).key, key);
  assert.deepEqual(await notices(), [{ id: teammate, kind: 'assigned' }]);
  assert.ok((await grants()).some(grant => grant.id === teammate && grant.role === 'write'));
  assert.equal((await work.taskByKey(ws.id, teammateUser, key)).key, key);

  assert.equal((await assignAs(editorUser, editor, key, null)).key, key, 'An editor can still remove the assignee');
  assert.equal((await work.taskByKey(ws.id, ws.userId, key)).record.values[taskFields.assignee] ?? null, null);
});

async function agentRuns(h, tools) {
  const { db, workspace: ws, s, query, runtime, tableId } = h;
  const runner = { kind: 'human', userId: randomUUID(), membershipId: randomUUID() };
  await query(`INSERT INTO ${s}.tf_memberships(id,user_id,role) VALUES($1,$2,'member')`, [
    runner.membershipId,
    runner.userId,
  ]);
  const agent = await savedTaskAgent(db, ws, runtime, runner.userId, runner.membershipId, [], tools);
  await grantTasks(h, agent.teamId);
  const scope = [{ assetId: tableId, permissions: rowPermissions }];
  await query(`UPDATE ${s}.tf_agent_activations SET scope=$2 WHERE id=$1`, [agent.activationId, JSON.stringify(scope)]);
  const executor = createAgentExecutor({ runtime });
  await executor.configure(
    ws.id,
    { kind: 'human', userId: ws.userId, membershipId: ws.membershipId },
    { agentId: agent.agentId, version: 0, enabled: true, teamIds: [agent.teamId], limits: scope },
  );
  const { revision } = await runtime.transaction(ws.id, commonCompatibility, tx => activeGeneration(tx, tableId));
  const base = { tableId, expectedAppliedRevision: revision };
  const callIn = async ({ runId }, sequence, call) => {
    const ids = { workspaceId: ws.id, runId, callId: randomUUID() };
    await executor.queueCall(ws.id, runner, { runId, callId: ids.callId, sequence, call });
    const status = await executor.execute(ids);
    return { status, result: (await executor.readResult(ids, runner)).result };
  };
  const start = () => executor.startDelegated(ws.id, runner, { activationId: agent.activationId, scope });
  return { runner, agent, scope, executor, base, callIn, start };
}

async function approvedChange(h, { runner, agent, scope, executor }, calls) {
  const { db, workspace: ws, s, query, runtime } = h;
  const started = await createAgentTasks(runtime).start(ws.id, runner.userId, {
    requestId: randomUUID(),
    agentId: agent.agentId,
    text: 'Change the task',
    scope,
  });
  const proposal = await createTaskApprovals(runtime).propose(ws.id, runner.userId, started.id, {
    requestId: randomUUID(),
    generation: 0,
    calls,
  });
  await createTaskApprovalDecision({
    runtime,
    resolveConfirmationCredential: async () => db.login(ws, 'confirmation'),
  })(ws.id, runner.userId, started.id, proposal.id, { digest: proposal.digest, decision: 'approve' });
  const ids = { workspaceId: ws.id, runId: proposal.runId, callId: proposal.actions[0].id };
  return {
    execute: async () => {
      const status = await executor.execute(ids);
      const [{ result }] = await query(`SELECT result FROM ${s}.tf_agent_tool_calls WHERE id=$1`, [ids.callId]);
      return { status, result };
    },
  };
}

test('an agent run cannot share a private task by assigning it', { timeout: 90000 }, async t => {
  const h = await harness(t);
  const { workspace: ws, s, query, tables, tableId, teammate, member, work } = h;
  const { runner, agent, scope, executor, base, callIn, start } = await agentRuns(h, [
    'rows.get',
    'rows.update',
    'rows.update.batch',
    'tasks.assign',
  ]);
  const revision = base.expectedAppliedRevision;
  const assigned = { [taskFields.assignee]: member(teammate) };
  const change = (row, values) => ({ recordId: row.id, expectedToken: row.token, values });
  const createAs = async (userId, title) => {
    const row = await tables.mutate(ws.id, userId, {
      tableId,
      revision,
      kind: 'create',
      recordId: randomUUID(),
      values: { [taskFields.title]: { kind: 'text', value: title } },
    });
    if (userId !== runner.userId)
      await work.setSharing(ws.id, userId, tableId, row.id, {
        visibility: 'restricted',
        grants: [{ principalType: 'member', principalId: runner.membershipId, role: 'write' }],
      });
    return row;
  };
  const state = async rows => ({
    rows: await Promise.all(
      rows.map(row => tables.read(ws.id, runner.userId, { tableId, revision, recordId: row.id })),
    ),
    grants: await query(
      `SELECT row_id,principal_id FROM ${s}.tf_task_grants WHERE row_id=ANY($1::uuid[]) ORDER BY row_id`,
      [rows.map(row => row.id)],
    ),
    notices: await query(`SELECT membership_id FROM ${s}.tf_inbox_items WHERE row_id=ANY($1::uuid[])`, [
      rows.map(row => row.id),
    ]),
  });
  const calls = {
    'tasks.assign': async (_other, task) => ({
      tool: 'tasks.assign',
      key: (await work.taskKeys(ws.id, runner.userId)).keys.find(item => item.rowId === task.id).key,
      assignee: `member:${teammate}`,
    }),
    'rows.update': (_other, task) => ({ tool: 'rows.update', ...base, ...change(task, assigned) }),
    'rows.update.batch': (other, task) => ({
      tool: 'rows.update.batch',
      ...base,
      rows: [change(other, { [taskFields.title]: { kind: 'text', value: 'Book two vans' } }), change(task, assigned)],
    }),
  };
  for (const [who, userId] of [
    ['the task owner', runner.userId],
    ['an editor', ws.userId],
  ])
    for (const [tool, build] of Object.entries(calls))
      await t.test(`${tool} run for ${who}`, async () => {
        const rows = [await createAs(userId, 'Book the van'), await createAs(userId, 'Send the bill')];
        const before = await state(rows);
        const run = await start();
        const { status, result } = await callIn(run, 0, await build(...rows));
        assert.deepEqual(await state(rows), before, 'A refused assignment changes nothing');
        assert.equal(status, 'completed');
        assert.equal(result.error, 'task-not-shared');
        assert.match(result.instruction, /owner must share/);
        const next = await callIn(run, 1, { tool: 'rows.get', ...base, recordId: rows[1].id });
        assert.equal(next.status, 'completed', 'The run continues after a refusal');
      });
  await t.test('a change the owner approved for the run', async () => {
    const task = await createAs(runner.userId, 'Send the bill');
    const before = await state([task]);
    const { execute } = await approvedChange(h, { runner, agent, scope, executor }, [
      { tool: 'rows.update', ...base, ...change(task, assigned) },
    ]);
    const { status, result } = await execute();
    assert.deepEqual(await state([task]), before);
    assert.equal(status, 'failed');
    assert.equal(result.error, 'task-not-shared');
  });
});

test('an agent run records why a task with a reminder was not created', { timeout: 60000 }, async t => {
  const h = await harness(t);
  const { runner, callIn, start } = await agentRuns(h, ['tasks.create']);
  const fieldId = await addTasksField(h.db.platform, h.workspace.names.schema, h.tableId, true);
  const { status, result } = await callIn(await start(), 0, {
    tool: 'tasks.create',
    title: 'Pay the bill',
    assignee: `member:${runner.membershipId}`,
    reminder: { schedule: { kind: 'daily', time: '09:00' }, timeZone: 'UTC' },
  });
  assert.equal(status, 'completed');
  assert.equal(result.error, 'invalid-values');
  assert.equal(result.fieldId, fieldId);
  assert.equal(result.reminder.error, 'reminder-not-set');
});

test('an agent run records what every tasks tool returns', { timeout: 90000 }, async t => {
  const h = await harness(t);
  const { teammate, tables, workspace: ws, tableId } = h;
  const { runner, base, callIn, start } = await agentRuns(h, [...taskToolNames, 'rows.update']);
  const run = await start();
  let sequence = 0;
  const call = async (tool, input) => {
    const { status, result } = await callIn(run, sequence++, { tool, ...input });
    assert.equal(status, 'completed', `${tool} ${JSON.stringify(result)}`);
    return result;
  };
  const daily = { schedule: { kind: 'daily', time: '09:00' }, timeZone: 'UTC' };
  const parent = await call('tasks.create', { title: 'Plan the move', assignee: `member:${runner.membershipId}` });
  const created = await call('tasks.create', {
    title: 'Book the van',
    description: 'Before Friday.',
    assignee: `member:${teammate}`,
    parentKey: parent.key,
    reminder: daily,
  });
  const { key } = created;
  assert.match(key, /^TUL-\d+$/);
  assert.equal(created.values[taskFields.title].value, 'Book the van');
  assert.equal(created.reminder.set, true);
  assert.equal(created.reminder.reminders.length, 1);
  const refusedReminder = await call('tasks.create', {
    title: 'Send the bill',
    assignee: `member:${teammate}`,
    reminder: { schedule: { kind: 'once', at: new Date(Date.now() - 60_000).toISOString() } },
  });
  assert.equal(refusedReminder.reminder.error, 'reminder-in-past');

  const updated = await call('tasks.update', { key, title: 'Book two vans' });
  assert.equal(updated.key, key);
  assert.equal(updated.values[taskFields.title].value, 'Book two vans');
  assert.deepEqual(await call('tasks.comment', { key, body: 'Booked.' }), { key, posted: true });
  const set = await call('tasks.remind', { key, action: 'set', ...daily });
  assert.equal(set.key, key);
  assert.equal(set.set, true);
  const read = await call('tasks.get', { key });
  assert.equal(read.parentKey, parent.key);
  assert.equal(read.comments.at(-1).body, 'Booked.');
  assert.equal(read.reminders.length, 2);
  const reminderId = read.reminders[0].id;
  assert.deepEqual(await call('tasks.remind', { key, action: 'cancel', reminderId }), { key, cancelled: reminderId });
  const assigned = await call('tasks.assign', { key, assignee: `member:${runner.membershipId}` });
  assert.equal(assigned.key, key);
  const listed = await call('tasks.list', { assignedToMe: true, limit: 20 });
  assert.deepEqual(
    listed.tasks.map(task => task.key),
    [key, parent.key],
  );
  assert.equal(listed.total, 2);
  const invalid = await call('tasks.update', { key, fields: { [randomUUID()]: { kind: 'text', value: 'Blue' } } });
  assert.equal(invalid.error, 'invalid-values');
  const saved = await tables.read(ws.id, runner.userId, {
    tableId,
    revision: base.expectedAppliedRevision,
    recordId: assigned.id,
  });
  assert.equal(saved.values[taskFields.assignee].actor.id, runner.membershipId);
  const invalidRow = await call('rows.update', {
    ...base,
    recordId: saved.id,
    expectedToken: saved.token,
    values: { [randomUUID()]: { kind: 'text', value: 'Blue' } },
  });
  assert.equal(invalidRow.error, 'invalid-values');
});

test('an agent run gets the same refusal as chat for a change a task does not allow', { timeout: 90000 }, async t => {
  const h = await harness(t);
  const { workspace: ws, s, query, runtime, tables, tableId, work } = h;
  const { runner, agent, scope, executor, base, callIn, start } = await agentRuns(h, [
    'rows.get',
    'rows.update',
    'rows.update.batch',
    'tasks.update',
    'tasks.assign',
  ]);
  const revision = base.expectedAppliedRevision;
  const title = value => ({ [taskFields.title]: { kind: 'text', value } });
  const childOf = id => ({ [taskFields.parent]: { kind: 'relationship', tableId, recordIds: [id] } });
  const done = { [taskFields.runState]: { kind: 'single-select', optionId: runStateOptions.done } };
  const createAsRunner = (name, values = {}) =>
    tables.mutate(ws.id, runner.userId, {
      tableId,
      revision,
      kind: 'create',
      recordId: randomUUID(),
      values: { ...title(name), ...values },
    });
  const read = rows =>
    Promise.all(rows.map(row => tables.read(ws.id, runner.userId, { tableId, revision, recordId: row.id })));
  const change = (row, values) => ({ recordId: row.id, expectedToken: row.token, values });
  const keyOf = async row => (await work.taskKeys(ws.id, runner.userId)).keys.find(item => item.rowId === row.id).key;
  const cases = [
    [
      'tasks.update',
      'parent-cycle',
      async (parent, child) => ({ key: await keyOf(parent), parentKey: await keyOf(child) }),
    ],
    ['rows.update', 'parent-cycle', (parent, child) => ({ ...base, ...change(parent, childOf(child.id)) })],
    [
      'rows.update.batch',
      'parent-cycle',
      (parent, child) => ({
        ...base,
        rows: [change(child, title('Book two vans')), change(parent, childOf(child.id))],
      }),
    ],
    ['rows.update', 'run-state-protected', parent => ({ ...base, ...change(parent, done) })],
    [
      'rows.update.batch',
      'run-state-protected',
      (parent, child) => ({ ...base, rows: [change(child, title('Book two vans')), change(parent, done)] }),
    ],
  ];
  for (const [tool, code, build] of cases)
    await t.test(`${tool} ${code}`, async () => {
      const parent = await createAsRunner('Plan the move');
      const rows = [parent, await createAsRunner('Book the van', childOf(parent.id))];
      const before = await read(rows);
      const input = { tool, ...(await build(...rows)) };
      const run = await start();
      const { status, result } = await callIn(run, 0, input);
      assert.deepEqual(await read(rows), before, 'A refused change saves nothing');
      assert.equal(status, 'completed');
      assert.equal(result.error, code);
      assert.match(result.instruction, /Nothing was changed/);
      const chat = await createChatTools(runtime).invokeWithSources(
        { workspaceId: ws.id, actor: runner, callId: randomUUID() },
        input,
      );
      assert.deepEqual(chat.result, result, 'Chat gives the same refusal');
      const next = await callIn(run, 1, { tool: 'rows.get', ...base, recordId: parent.id });
      assert.equal(next.status, 'completed', 'The run continues after a refusal');
    });
  await t.test('a change the owner approved for the run', async () => {
    const parent = await createAsRunner('Plan the move');
    const child = await createAsRunner('Book the van');
    const { execute } = await approvedChange(h, { runner, agent, scope, executor }, [
      { tool: 'rows.update', ...base, ...change(parent, childOf(child.id)) },
    ]);
    await tables.mutate(ws.id, runner.userId, {
      tableId,
      revision,
      kind: 'update',
      ...change(child, childOf(parent.id)),
    });
    const before = await read([parent, child]);
    const { status, result } = await execute();
    assert.deepEqual(await read([parent, child]), before);
    assert.equal(status, 'failed');
    assert.equal(result.error, 'parent-cycle');
  });
  await t.test('an unexpected failure stays unavailable', async () => {
    const task = await createAsRunner('Send the bill', {
      [taskFields.assignee]: h.member(runner.membershipId),
    });
    await query(`CREATE FUNCTION ${s}.fail_notice() RETURNS trigger LANGUAGE plpgsql AS
      $$ BEGIN RAISE EXCEPTION 'broken notice'; END $$`);
    await query(`CREATE TRIGGER fail_notice BEFORE INSERT ON ${s}.tf_row_thread_items
      FOR EACH ROW EXECUTE FUNCTION ${s}.fail_notice()`);
    await query(`GRANT EXECUTE ON FUNCTION ${s}.fail_notice() TO PUBLIC`);
    const before = await read([task]);
    await assert.rejects(
      callIn(await start(), 0, { tool: 'tasks.assign', key: await keyOf(task), assignee: null }).then(result => {
        assert.fail(JSON.stringify(result));
      }),
      { message: 'Agent tool execution unavailable' },
    );
    assert.deepEqual(await read([task]), before);
  });
});

test('comments mention only people who can see the task and notify each person once', { timeout: 60000 }, async t => {
  const { workspace: ws, s, query, tableId, teammate, create, work } = await harness(t);
  const former = randomUUID();
  await query(`INSERT INTO ${s}.tf_memberships(id,user_id,role,removed_at) VALUES($1,$2,'member',clock_timestamp())`, [
    former,
    randomUUID(),
  ]);
  const inbox = async membershipId =>
    (
      await query(
        `SELECT source_id,resolved_at IS NOT NULL AS resolved FROM ${s}.tf_inbox_items WHERE kind='mention' AND membership_id=$1 ORDER BY created_at`,
        [membershipId],
      )
    ).map(item => [item.source_id, item.resolved]);
  const mentionable = async task => (await work.mentionable(ws.id, ws.userId, tableId, task.id)).membershipIds.sort();
  const comment = async (task, mentions) =>
    (await work.comment(ws.id, ws.userId, tableId, task.id, { body: 'Please look', mentions })).items.findLast(
      item => item.kind === 'comment',
    );
  const edit = async (task, item, mentions) =>
    (
      await work.editComment(ws.id, ws.userId, tableId, task.id, item.id, { body: 'Please look again', mentions })
    ).items.find(entry => entry.id === item.id).mentions;

  const hidden = await create('Plan the surprise party');
  await work.setSharing(ws.id, ws.userId, tableId, hidden.id, { visibility: 'restricted' });
  const secret = await comment(hidden, [teammate, former]);
  assert.deepEqual(secret.mentions, [], 'People who cannot see the task are not saved as mentions');
  assert.deepEqual(await edit(hidden, secret, [teammate]), [], 'An edit cannot add them either');
  assert.deepEqual(await inbox(teammate), []);
  assert.deepEqual(await mentionable(hidden), [ws.membershipId]);
  await assert.rejects(work.mentionable(ws.id, ws.userId, tableId, randomUUID()), AccessDenied);

  await work.setSharing(ws.id, ws.userId, tableId, hidden.id, {
    visibility: 'restricted',
    grants: [{ principalType: 'member', principalId: teammate, role: 'read' }],
  });
  assert.deepEqual(await mentionable(hidden), [ws.membershipId, teammate].sort(), 'Sharing makes a person mentionable');

  const open = await create('Order new labels');
  await work.setSharing(ws.id, ws.userId, tableId, open.id, { visibility: 'workspace' });
  assert.deepEqual(await mentionable(open), [ws.membershipId, teammate].sort());
  const item = await comment(open, [teammate, former]);
  assert.deepEqual(item.mentions, [teammate]);
  assert.deepEqual(await inbox(teammate), [[item.id, false]]);
  assert.deepEqual(await edit(open, item, [teammate]), [teammate]);
  assert.deepEqual(await inbox(teammate), [[item.id, false]], 'Keeping a mention does not notify again');
  assert.deepEqual(await edit(open, item, []), []);
  assert.deepEqual(await inbox(teammate), [[item.id, true]], 'Removing a mention clears its notification');
  assert.deepEqual(await edit(open, item, [teammate]), [teammate]);
  assert.deepEqual(await inbox(teammate), [[item.id, false]], 'Mentioning them again brings it back');
});
