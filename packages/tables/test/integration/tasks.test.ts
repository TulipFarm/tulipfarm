import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { createWorkspaceRuntime, commonCompatibility } from '@tulipfarm/workspace-storage/runtime';
import { fixture } from '../../../workspace-storage/test/integration/fixture.ts';
import { createTableService } from '@tulipfarm/tables/service';
import { activeGeneration } from '@tulipfarm/tables/store';
import { runStateOptions, taskFields } from '@tulipfarm/tables/tasks-table';
import { grantTaskMemberAccess, setTaskSharing } from '../../src/task-privacy.ts';

test('Tasks rows keep Run state, Reporter, Parent and assignment rules', { timeout: 45000 }, async t => {
  const db = await fixture(),
    workspace = await db.create();
  const runtime = createWorkspaceRuntime({
    resolveCredential: async () => ({
      workspaceId: workspace.id,
      generation: 1,
      connectionString: db.login(workspace),
    }),
    replicaCount: 1,
    reservedConnections: 2,
    databaseConnectionBudget: 30,
  });
  t.after(async () => {
    await runtime.close();
    await db.close();
  });
  const s = `"${workspace.names.schema}"`;
  const query = async (sql, params) => (await db.platform.query(sql, params)).rows;
  const tables = createTableService(runtime, { readableFiles: async () => new Set() }, commonCompatibility);
  const [{ id: tableId }] = await query(
    `SELECT core_definition->>'id' AS id FROM ${s}.tf_system_tables WHERE kind='tasks'`,
  );
  const generation = await runtime.transaction(workspace.id, commonCompatibility, tx => activeGeneration(tx, tableId));
  const base = { tableId, revision: generation.revision };
  const owner = { kind: 'actor', actor: { type: 'member', id: workspace.membershipId } };
  const teammate = randomUUID();
  await query(`INSERT INTO ${s}.tf_memberships(id,user_id,role) VALUES($1,$2,'member')`, [teammate, randomUUID()]);
  const title = text => ({ [taskFields.title]: { kind: 'text', value: text } });
  const create = values =>
    tables.mutate(workspace.id, workspace.userId, { ...base, kind: 'create', recordId: randomUUID(), values });
  const update = (record, values) =>
    tables.mutate(workspace.id, workspace.userId, {
      ...base,
      kind: 'update',
      recordId: record.id,
      expectedToken: record.token,
      values,
    });

  const task = await create(title('Call the logistics partner'));
  assert.deepEqual(task.values[taskFields.reporter], owner, 'Reporter defaults to the person who created the row');
  await assert.rejects(
    update(task, { [taskFields.runState]: { kind: 'single-select', optionId: runStateOptions.done } }),
    /run-state-protected/,
  );
  await assert.rejects(
    update(task, { [taskFields.assignee]: { kind: 'actor', actor: { type: 'agent', id: randomUUID() } } }),
    'An unknown agent cannot be assigned',
  );

  await runtime.transaction(workspace.id, commonCompatibility, tx =>
    grantTaskMemberAccess(tx, {
      tableId,
      rowId: task.id,
      actorMembershipId: workspace.membershipId,
      targetMembershipId: teammate,
      role: 'write',
    }),
  );
  const assigned = await update(task, {
    [taskFields.assignee]: { kind: 'actor', actor: { type: 'member', id: teammate } },
  });
  assert.equal(assigned.values[taskFields.runState] ?? null, null, 'A person assignee has no Run state');
  assert.deepEqual(
    await query(`SELECT kind FROM ${s}.tf_inbox_items WHERE membership_id=$1 AND row_id=$2 AND resolved_at IS NULL`, [
      teammate,
      task.id,
    ]),
    [{ kind: 'assigned' }],
  );
  assert.deepEqual(
    (await query(`SELECT event FROM ${s}.tf_row_thread_items WHERE row_id=$1 AND kind='event'`, [task.id])).map(
      row => row.event.type,
    ),
    ['assigned'],
  );
  const selfAssigned = await update(assigned, { [taskFields.assignee]: owner });
  assert.deepEqual(
    await query(`SELECT membership_id FROM ${s}.tf_inbox_items WHERE row_id=$1 AND resolved_at IS NULL`, [task.id]),
    [],
    'Reassigning resolves the old Inbox item and assigning yourself adds none',
  );

  const parent = { kind: 'relationship', tableId, recordIds: [selfAssigned.id] };
  const child = await create({ ...title('Confirm pickup time'), [taskFields.parent]: parent });
  await assert.rejects(
    update(selfAssigned, { [taskFields.parent]: { kind: 'relationship', tableId, recordIds: [child.id] } }),
    /parent-cycle/,
  );
  await tables.mutate(workspace.id, workspace.userId, {
    ...base,
    kind: 'delete',
    recordId: selfAssigned.id,
    expectedToken: selfAssigned.token,
  });
  const orphan = await tables.read(workspace.id, workspace.userId, { ...base, recordId: child.id });
  assert.equal(orphan.values[taskFields.parent] ?? null, null, 'Deleting a task clears Parent task on its subtasks');
});

test('task sharing resolves generation rows and restores assignment notifications', { timeout: 45000 }, async t => {
  const db = await fixture();
  let runtime;
  t.after(async () => {
    await runtime?.close();
    await db.close();
  });
  const workspace = await db.create();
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
  const s = `"${workspace.names.schema}"`;
  const [{ id: tableId }] = (
    await db.platform.query(`SELECT core_definition->>'id' AS id FROM ${s}.tf_system_tables WHERE kind='tasks'`)
  ).rows;
  const generation = await runtime.transaction(workspace.id, commonCompatibility, tx => activeGeneration(tx, tableId));
  const teammate = randomUUID();
  await db.platform.query(`INSERT INTO ${s}.tf_memberships(id,user_id,role) VALUES($1,$2,'member')`, [
    teammate,
    randomUUID(),
  ]);
  const tables = createTableService(runtime, { readableFiles: async () => new Set() }, commonCompatibility);
  const task = await tables.mutate(workspace.id, workspace.userId, {
    kind: 'create',
    tableId,
    revision: generation.revision,
    recordId: randomUUID(),
    values: {
      [taskFields.title]: { kind: 'text', value: 'Shared assignment' },
      [taskFields.assignee]: { kind: 'actor', actor: { type: 'member', id: teammate } },
    },
    shareWithAssignee: false,
  });
  const inbox = async () =>
    (
      await db.platform.query(
        `SELECT kind FROM ${s}.tf_inbox_items WHERE row_id=$1 AND membership_id=$2 AND resolved_at IS NULL`,
        [task.id, teammate],
      )
    ).rows;
  assert.deepEqual(await inbox(), []);
  await runtime.transaction(workspace.id, commonCompatibility, tx =>
    setTaskSharing(tx, {
      tableId,
      rowId: task.id,
      actorMembershipId: workspace.membershipId,
      visibility: 'restricted',
      workspaceRole: 'read',
      grants: [],
    }),
  );
  assert.deepEqual(await inbox(), [], 'A hidden assignee must not receive notifications');
  await runtime.transaction(workspace.id, commonCompatibility, tx =>
    grantTaskMemberAccess(tx, {
      tableId,
      rowId: task.id,
      actorMembershipId: workspace.membershipId,
      targetMembershipId: teammate,
      role: 'write',
    }),
  );
  assert.deepEqual(await inbox(), [{ kind: 'assigned' }]);
  assert.deepEqual(
    (
      await db.platform.query(`SELECT membership_id FROM ${s}.tf_task_watchers WHERE row_id=$1 AND membership_id=$2`, [
        task.id,
        teammate,
      ])
    ).rows,
    [{ membership_id: teammate }],
  );
  assert.deepEqual(
    (
      await tables.read(workspace.id, workspace.userId, {
        tableId,
        revision: generation.revision,
        recordId: task.id,
      })
    ).values[taskFields.assignee],
    { kind: 'actor', actor: { type: 'member', id: teammate } },
  );
});

test(
  'naming a person when creating a restricted task shares it with them and notifies them once',
  { timeout: 45000 },
  async t => {
    const db = await fixture();
    let runtime;
    t.after(async () => {
      await runtime?.close();
      await db.close();
    });
    const workspace = await db.create();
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
    const s = `"${workspace.names.schema}"`;
    const query = async (sql, params) => (await db.platform.query(sql, params)).rows;
    const [{ id: tableId }] = await query(
      `SELECT core_definition->>'id' AS id FROM ${s}.tf_system_tables WHERE kind='tasks'`,
    );
    const { revision } = await runtime.transaction(workspace.id, commonCompatibility, tx =>
      activeGeneration(tx, tableId),
    );
    const [teammate, bystander] = [
      { id: randomUUID(), userId: randomUUID() },
      { id: randomUUID(), userId: randomUUID() },
    ];
    for (const person of [teammate, bystander])
      await query(`INSERT INTO ${s}.tf_memberships(id,user_id,role) VALUES($1,$2,'member')`, [
        person.id,
        person.userId,
      ]);
    const tables = createTableService(runtime, { readableFiles: async () => new Set() }, commonCompatibility);
    const create = (title, { userId = workspace.userId, assignee, parent, ...options } = {}) =>
      tables.mutate(workspace.id, userId, {
        kind: 'create',
        tableId,
        revision,
        recordId: randomUUID(),
        values: {
          [taskFields.title]: { kind: 'text', value: title },
          ...(assignee && { [taskFields.assignee]: { kind: 'actor', actor: { type: 'member', id: assignee } } }),
          ...(parent && { [taskFields.parent]: { kind: 'relationship', tableId, recordIds: [parent] } }),
        },
        ...options,
      });
    const read = (task, person) => tables.read(workspace.id, person.userId, { tableId, revision, recordId: task.id });
    const grants = task =>
      query(`SELECT principal_id AS id,role FROM ${s}.tf_task_grants WHERE row_id=$1 ORDER BY principal_id`, [task.id]);
    const notices = task =>
      query(`SELECT membership_id AS id,kind,resolved_at FROM ${s}.tf_inbox_items WHERE row_id=$1`, [task.id]);
    const watching = async (task, person) =>
      (await query(`SELECT 1 FROM ${s}.tf_task_watchers WHERE row_id=$1 AND membership_id=$2`, [task.id, person.id]))
        .length === 1;
    const notified = [{ id: teammate.id, kind: 'assigned', resolved_at: null }];
    const editor = [{ id: teammate.id, role: 'write' }];

    await t.test('a new task', async () => {
      const task = await create('Call the logistics partner', { assignee: teammate.id });
      assert.deepEqual(await notices(task), notified);
      assert.deepEqual(await grants(task), editor);
      assert.equal(await watching(task, teammate), true);
      assert.ok(await read(task, teammate));
      assert.equal(await read(task, bystander), null, 'Nobody else gains access');
    });

    await t.test('a subtask of a private parent leaves the parent private', async () => {
      const parent = await create('Plan the move');
      const task = await create('Book the van', { assignee: teammate.id, parent: parent.id });
      assert.deepEqual(await notices(task), notified);
      assert.ok(await read(task, teammate));
      assert.equal(await read(parent, teammate), null);
      assert.deepEqual(await grants(parent), []);
    });

    await t.test('a subtask of a view-only parent lets the assignee edit the subtask', async () => {
      const parent = await create('Close the quarter');
      await runtime.transaction(workspace.id, commonCompatibility, tx =>
        grantTaskMemberAccess(tx, {
          tableId,
          rowId: parent.id,
          actorMembershipId: workspace.membershipId,
          targetMembershipId: teammate.id,
          role: 'read',
        }),
      );
      const task = await create('Send the statement', { assignee: teammate.id, parent: parent.id });
      assert.deepEqual(await grants(task), editor);
      assert.deepEqual(await notices(task), notified);
      assert.deepEqual(await grants(parent), [{ id: teammate.id, role: 'read' }]);
    });

    await t.test('assigning yourself adds no grant or notice', async () => {
      const task = await create('Tidy the shared drive', { assignee: workspace.membershipId });
      assert.deepEqual(await grants(task), []);
      assert.deepEqual(await notices(task), []);
    });

    await t.test('a creator who keeps the task to themselves notifies nobody', async () => {
      const task = await create('Draft the review', { assignee: teammate.id, shareWithAssignee: false });
      assert.deepEqual(await grants(task), []);
      assert.deepEqual(await notices(task), []);
      assert.equal(await watching(task, teammate), false);
      assert.equal(await read(task, teammate), null);
    });
  },
);

test('assigning an existing restricted task shares it only when its owner assigns', { timeout: 60000 }, async t => {
  const db = await fixture();
  let runtime;
  t.after(async () => {
    await runtime?.close();
    await db.close();
  });
  const workspace = await db.create();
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
  const s = `"${workspace.names.schema}"`;
  const query = async (sql, params) => (await db.platform.query(sql, params)).rows;
  const [{ id: tableId }] = await query(
    `SELECT core_definition->>'id' AS id FROM ${s}.tf_system_tables WHERE kind='tasks'`,
  );
  const { revision } = await runtime.transaction(workspace.id, commonCompatibility, tx =>
    activeGeneration(tx, tableId),
  );
  const [owner, editor, assignee, bystander] = ['member', 'member', 'admin', 'admin'].map(role => ({
    id: randomUUID(),
    userId: randomUUID(),
    role,
  }));
  const teamId = randomUUID();
  await query(`INSERT INTO ${s}.tf_teams(id,name) VALUES($1,'Task editors')`, [teamId]);
  for (const permission of ['table.row.read', 'table.row.create', 'table.row.update', 'table.row.delete'])
    await query(`INSERT INTO ${s}.tf_grants(team_id,asset_id,permission) VALUES($1,$2,$3)`, [
      teamId,
      tableId,
      permission,
    ]);
  for (const person of [owner, editor, assignee, bystander])
    await query(`INSERT INTO ${s}.tf_memberships(id,user_id,role) VALUES($1,$2,$3)`, [
      person.id,
      person.userId,
      person.role,
    ]);
  for (const person of [owner, editor])
    await query(`INSERT INTO ${s}.tf_member_teams(membership_id,team_id) VALUES($1,$2)`, [person.id, teamId]);
  const tables = createTableService(runtime, { readableFiles: async () => new Set() }, commonCompatibility);
  const base = { tableId, revision };
  const assigneeValue = person => ({
    [taskFields.assignee]: person ? { kind: 'actor', actor: { type: 'member', id: person.id } } : null,
  });
  const create = (title, values = {}, options = {}) =>
    tables.mutate(workspace.id, owner.userId, {
      ...base,
      kind: 'create',
      recordId: randomUUID(),
      values: { [taskFields.title]: { kind: 'text', value: title }, ...values },
      ...options,
    });
  const read = (task, person = owner) => tables.read(workspace.id, person.userId, { ...base, recordId: task.id });
  const update = async (task, values, person = owner) =>
    tables.mutate(workspace.id, person.userId, {
      ...base,
      kind: 'update',
      recordId: task.id,
      expectedToken: (await read(task)).token,
      values,
    });
  const assign = (task, to, by = owner) => update(task, assigneeValue(to), by);
  const share = (task, person, role) =>
    runtime.transaction(workspace.id, commonCompatibility, tx =>
      grantTaskMemberAccess(tx, {
        tableId,
        rowId: task.id,
        actorMembershipId: owner.id,
        targetMembershipId: person.id,
        role,
      }),
    );
  const state = async task => ({
    assignee: (await read(task)).values[taskFields.assignee]?.actor.id ?? null,
    grants: await query(
      `SELECT principal_id AS id,role FROM ${s}.tf_task_grants WHERE row_id=$1 ORDER BY role,principal_id`,
      [task.id],
    ),
    notices: (
      await query(
        `SELECT membership_id AS id FROM ${s}.tf_inbox_items WHERE row_id=$1 AND kind='assigned' AND resolved_at IS NULL`,
        [task.id],
      )
    ).map(row => row.id),
    watchers: (
      await query(`SELECT membership_id AS id FROM ${s}.tf_task_watchers WHERE row_id=$1 ORDER BY created_at`, [
        task.id,
      ])
    ).map(row => row.id),
    events: (await query(`SELECT event FROM ${s}.tf_row_thread_items WHERE row_id=$1 AND kind='event'`, [task.id])).map(
      row => row.event.type,
    ),
  });

  await t.test('the owner gives the assignee edit access and one notice', async () => {
    const task = await create('Call the logistics partner');
    await assign(task, assignee);
    assert.deepEqual(await state(task), {
      assignee: assignee.id,
      grants: [{ id: assignee.id, role: 'write' }],
      notices: [assignee.id],
      watchers: [owner.id, assignee.id],
      events: ['assigned'],
    });
    assert.ok(await read(task, assignee));
    assert.equal(await read(task, bystander), null, 'Nobody else gains access');
    await assign(task, null);
    const cleared = await state(task);
    assert.equal(cleared.assignee, null);
    assert.deepEqual(cleared.notices, []);
    assert.deepEqual(cleared.grants, [{ id: assignee.id, role: 'write' }], 'Unassigning leaves sharing alone');
  });

  await t.test('an editor who is not the owner cannot assign someone the task is hidden from', async () => {
    const task = await create('Plan the move');
    await share(task, editor, 'write');
    const before = await state(task);
    await assert.rejects(assign(task, assignee, editor), /task-not-shared/);
    assert.deepEqual(await state(task), before, 'A refused assignment changes nothing');
    assert.equal(await read(task, assignee), null);
    await assign(task, editor, editor);
    await assign(task, null, editor);
    assert.equal((await state(task)).assignee, null, 'An editor can still take and drop the task');
  });

  await t.test('an assignee who already has access keeps their role and is notified', async () => {
    const task = await create('Close the quarter');
    await share(task, editor, 'write');
    await share(task, assignee, 'read');
    const { grants } = await state(task);
    for (const person of [owner, editor]) {
      await assign(task, assignee, person);
      const after = await state(task);
      assert.deepEqual(after.notices, [assignee.id]);
      assert.deepEqual(after.grants, grants);
      await assign(task, null);
    }
  });

  await t.test('a task everyone can see needs no share', async () => {
    const task = await create('Water the plants');
    await runtime.transaction(workspace.id, commonCompatibility, tx =>
      setTaskSharing(tx, {
        tableId,
        rowId: task.id,
        actorMembershipId: owner.id,
        visibility: 'workspace',
        workspaceRole: 'write',
        grants: [],
      }),
    );
    await assign(task, assignee, editor);
    const after = await state(task);
    assert.deepEqual(after.notices, [assignee.id]);
    assert.deepEqual(after.grants, []);
  });

  await t.test('a private task from before task sharing is shared too', async () => {
    const task = await create('Send the bill');
    await query(`DELETE FROM ${s}.tf_task_access WHERE row_id=$1`, [task.id]);
    await query(`INSERT INTO ${s}.tf_private_tasks(table_id,row_id,owner_membership_id) VALUES($1,$2,$3)`, [
      tableId,
      task.id,
      owner.id,
    ]);
    await assign(task, assignee);
    const after = await state(task);
    assert.deepEqual(after.grants, [{ id: assignee.id, role: 'write' }]);
    assert.deepEqual(after.notices, [assignee.id]);
    assert.equal(await read(task, bystander), null);
  });

  await t.test('editing or restoring a task kept from its assignee does not share it', async () => {
    const task = await create('Draft the review', assigneeValue(assignee), { shareWithAssignee: false });
    await update(task, { [taskFields.title]: { kind: 'text', value: 'Draft the yearly review' } });
    const { token } = await read(task);
    await tables.mutate(workspace.id, owner.userId, {
      ...base,
      kind: 'delete',
      recordId: task.id,
      expectedToken: token,
    });
    const history = await tables.history(workspace.id, owner.userId, { ...base, recordId: task.id, limit: 10 });
    const deleted = history.find(item => item.operation === 'delete');
    await tables.mutate(workspace.id, owner.userId, {
      ...base,
      kind: 'restore',
      recordId: task.id,
      expectedToken: deleted.token,
      historyId: deleted.id,
      version: 'before',
    });
    const after = await state(task);
    assert.equal(after.assignee, assignee.id);
    assert.deepEqual(after.grants, []);
    assert.deepEqual(after.notices, []);
    assert.equal(await read(task, assignee), null);
  });
});
