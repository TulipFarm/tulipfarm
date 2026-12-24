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
    values: { [taskFields.title]: { kind: 'text', value: 'Shared assignment' } },
  });
  await tables.mutate(workspace.id, workspace.userId, {
    kind: 'update',
    tableId,
    revision: generation.revision,
    recordId: task.id,
    expectedToken: task.token,
    values: { [taskFields.assignee]: { kind: 'actor', actor: { type: 'member', id: teammate } } },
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
