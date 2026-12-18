import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { AccessDenied } from '@tulipfarm/access';
import { createWorkspaceRuntime } from '@tulipfarm/workspace-storage/runtime';
import { workspaceTableMigrations } from '@tulipfarm/workspaces/table-migrations';
import { fixture } from '../../workspace-storage/test/integration/fixture.ts';
import { createAgentStore } from '../src/store.ts';
import { createAgentTasks } from '../src/tasks.ts';
import { createTaskApprovals } from '../src/task-approvals.ts';
import { savedTaskAgent, seedExecution } from './task-fixture.ts';

test('activation replacement swaps new admissions without changing running tasks', { timeout: 60000 }, async t => {
  const db = await fixture();
  let runtime;
  t.after(async () => {
    await runtime?.close();
    await db.close();
  });
  const w = await db.create(await workspaceTableMigrations());
  const table = name => `"${w.names.schema}".${name}`;
  runtime = createWorkspaceRuntime({
    replicaCount: 1,
    reservedConnections: 2,
    databaseConnectionBudget: 20,
    resolveCredential: async workspaceId => ({ workspaceId, generation: 1, connectionString: db.login(w) }),
  });
  const member = randomUUID(),
    user = randomUUID();
  await db.platform.query(`INSERT INTO ${table('tf_memberships')}(id,user_id,role) VALUES($1,$2,'member')`, [
    member,
    user,
  ]);
  const manager = { kind: 'human', userId: w.userId, membershipId: w.membershipId };
  const reader = { kind: 'human', userId: user, membershipId: member };
  const agent = await savedTaskAgent(db, w, runtime, user, member, [], ['tables.list']);
  await seedExecution(db, w, agent.agentId, [agent.teamId], []);
  const store = createAgentStore(runtime);
  const tasks = createAgentTasks(runtime);
  const start = activationId =>
    tasks.start(w.id, user, {
      requestId: randomUUID(),
      agentId: agent.agentId,
      text: 'Read my tables.',
      ...(activationId ? { activationId } : {}),
    });
  const running = await start(agent.activationId);
  const continuing = await start(agent.activationId);
  const run = await createTaskApprovals(runtime).bindRun(w.id, user, running.id, { generation: 0 });
  const saved = await agent.activate();
  const before = async () =>
    (
      await db.platform.query(
        `SELECT id,definition_revision,scope,revoked_at,superseded_by_activation_id,superseded_at
    FROM ${table('tf_agent_activations')} WHERE agent_id=$1 ORDER BY activated_at,id`,
        [agent.agentId],
      )
    ).rows;
  const terminal = async id => {
    const rows = new Map((await before()).map(row => [row.id, row]));
    while (rows.get(id).superseded_by_activation_id) id = rows.get(id).superseded_by_activation_id;
    return id;
  };
  const currentIds = async () =>
    (await before()).filter(row => !row.superseded_by_activation_id && !row.revoked_at).map(row => row.id);
  await db.platform.query(
    `UPDATE ${table('tf_agent_activations')} SET activated_at=CASE WHEN id=$2 THEN '2026-01-01T00:00:00.000002Z'::timestamptz ELSE '2026-01-01T00:00:00.000001Z'::timestamptz END WHERE agent_id=$1`,
    [agent.agentId, saved.activationId],
  );
  const defaultActivationId = saved.activationId;
  await t.test('distinct timestamps within one millisecond still select the latest activation', async () => {
    const task = await tasks.read(w.id, user, (await start()).id);
    assert.equal(task.activationId, defaultActivationId);
  });
  assert.equal((await before()).length, 2, 'direct activation still keeps older activations');
  const savedRevision = (
    await db.platform.query(`SELECT saved_revision FROM ${table('tf_agents')} WHERE id=$1`, [agent.agentId])
  ).rows[0].saved_revision;
  const input = {
    agentId: agent.agentId,
    requestId: randomUUID(),
    revision: saved.revision,
    scope: [],
    expectedSavedRevision: savedRevision,
    expectedPolicyVersion: 1,
    expectedActivationIds: [agent.activationId, saved.activationId],
  };
  await t.test('non-managers cannot replace, and stale expectations change nothing', async () => {
    const snapshot = await before();
    await assert.rejects(store.replaceActivation(w.id, reader, input), AccessDenied);
    for (const change of [
      { expectedSavedRevision: '0'.repeat(40) },
      { expectedPolicyVersion: 0 },
      { expectedActivationIds: [agent.activationId] },
      { revision: agent.revision },
      { scope: [{ assetId: randomUUID(), permissions: ['table.row.read'] }] },
    ]) {
      await assert.rejects(
        store.replaceActivation(w.id, manager, { ...input, ...change }),
        error => error.status === 409,
      );
      assert.deepEqual(await before(), snapshot);
    }
  });
  let replacement;
  await t.test('concurrent replacements have one winner and one conflict', async () => {
    const outcomes = await Promise.allSettled([
      store.replaceActivation(w.id, manager, input),
      store.replaceActivation(w.id, manager, { ...input, requestId: randomUUID() }),
    ]);
    assert.equal(outcomes.filter(result => result.status === 'fulfilled').length, 1);
    assert.equal(outcomes.filter(result => result.status === 'rejected' && result.reason.status === 409).length, 1);
    replacement = outcomes.find(result => result.status === 'fulfilled').value.activationId;
    const rows = await before();
    assert.equal(rows.length, 4);
    for (const row of rows.filter(row => input.expectedActivationIds.includes(row.id))) {
      assert.ok(row.superseded_by_activation_id);
      assert.ok(row.superseded_at);
      assert.equal(row.revoked_at, null);
    }
    assert.equal(
      new Set(rows.filter(row => row.superseded_by_activation_id).map(row => row.superseded_by_activation_id)).size,
      2,
    );
    assert.deepEqual(rows.find(row => row.id === replacement).scope, []);
  });
  await t.test('new tasks follow old pins and default to the new definition', async () => {
    for (const pin of [agent.activationId, saved.activationId, undefined]) {
      const task = await tasks.read(w.id, user, (await start(pin)).id);
      assert.equal(task.activationId, await terminal(pin ?? defaultActivationId));
      assert.equal(task.definitionRevision, saved.revision);
    }
  });
  await t.test('running tasks retain their old definition and tool authority', async () => {
    const task = await tasks.read(w.id, user, running.id);
    assert.equal(task.activationId, agent.activationId);
    assert.equal(task.definitionRevision, agent.revision);
    await store.queueCall(w.id, reader, {
      runId: run.runId,
      callId: randomUUID(),
      sequence: 0,
      call: { tool: 'tables.list' },
    });
  });
  await t.test(
    'replacement retries are idempotent and old workflow pins follow more than one replacement',
    async () => {
      const next = { ...input, requestId: randomUUID(), expectedActivationIds: await currentIds() };
      const result = await store.replaceActivation(w.id, manager, next);
      assert.deepEqual(await store.replaceActivation(w.id, manager, next), result);
      await assert.rejects(
        store.replaceActivation(w.id, manager, { ...next, expectedPolicyVersion: 0 }),
        error => error.status === 409,
      );
      await assert.rejects(
        store.replaceActivation(w.id, manager, { ...next, expectedActivationIds: [] }),
        error => error.status === 409,
      );
      replacement = result.activationId;
      const task = await tasks.read(w.id, user, (await start(agent.activationId)).id);
      assert.equal(task.activationId, await terminal(agent.activationId));
      const { runId } = await store.startDelegated(w.id, reader, { activationId: agent.activationId, scope: [] });
      assert.equal(
        (await db.platform.query(`SELECT activation_id FROM ${table('tf_agent_runs')} WHERE id=$1`, [runId])).rows[0]
          .activation_id,
        await terminal(agent.activationId),
      );
    },
  );
  await t.test('repeated replacements inherit the previous default regardless of random IDs', async () => {
    for (let index = 0; index < 10; index++) {
      const request = { ...input, requestId: randomUUID(), expectedActivationIds: await currentIds() };
      replacement = (await store.replaceActivation(w.id, manager, request)).activationId;
      assert.deepEqual(await store.replaceActivation(w.id, manager, request), { activationId: replacement });
      assert.equal(replacement, await terminal(defaultActivationId));
      const task = await tasks.read(w.id, user, (await start()).id);
      assert.equal(task.activationId, replacement);
    }
  });
  await t.test('genuinely equal or unknown timestamps remain ambiguous after replacement', async () => {
    for (const activatedAt of ['2026-01-01T00:00:00Z', null]) {
      await db.platform.query(
        `UPDATE ${table('tf_agent_activations')} SET activated_at=$2 WHERE agent_id=$1 AND superseded_by_activation_id IS NULL`,
        [agent.agentId, activatedAt],
      );
      await assert.rejects(start(), error => error.code === 'activation-selection-required');
      const request = { ...input, requestId: randomUUID(), expectedActivationIds: await currentIds() };
      await store.replaceActivation(w.id, manager, request);
      assert.deepEqual(await store.replaceActivation(w.id, manager, request), { activationId: request.requestId });
      await assert.rejects(start(), error => error.code === 'activation-selection-required');
      for (const pin of request.expectedActivationIds) {
        const task = await tasks.read(w.id, user, (await start(pin)).id);
        assert.equal(task.activationId, await terminal(pin));
      }
    }
  });
  await t.test(
    'replacement fails error-paused tasks on superseded activations while keeping approval pauses and allowing unbounded task messages',
    async () => {
      const modelPaused = await tasks.start(w.id, user, {
        requestId: randomUUID(),
        agentId: agent.agentId,
        activationId: replacement,
        text: 'x'.repeat(40000),
      });
      const approvalPaused = await start(replacement);
      const storedLength = (
        await db.platform.query(
          `SELECT char_length(text) AS len FROM ${table('tf_agent_task_messages')} WHERE task_id=$1`,
          [modelPaused.id],
        )
      ).rows[0].len;
      assert.equal(storedLength, 40000);
      await db.platform.query(
        `UPDATE ${table('tf_agent_tasks')} SET status='paused',pause_reason='model' WHERE id=$1`,
        [modelPaused.id],
      );
      await db.platform.query(
        `UPDATE ${table('tf_agent_tasks')} SET status='paused',pause_reason='approval' WHERE id=$1`,
        [approvalPaused.id],
      );
      const next = { ...input, requestId: randomUUID(), expectedActivationIds: await currentIds() };
      replacement = (await store.replaceActivation(w.id, manager, next)).activationId;
      const afterModel = (
        await db.platform.query(
          `SELECT status,pause_reason,failure_reason FROM ${table('tf_agent_tasks')} WHERE id=$1`,
          [modelPaused.id],
        )
      ).rows[0];
      assert.deepEqual(afterModel, { status: 'failed', pause_reason: null, failure_reason: 'authority-revoked' });
      const afterApproval = (
        await db.platform.query(
          `SELECT status,pause_reason,failure_reason FROM ${table('tf_agent_tasks')} WHERE id=$1`,
          [approvalPaused.id],
        )
      ).rows[0];
      assert.deepEqual(afterApproval, { status: 'paused', pause_reason: 'approval', failure_reason: null });
    },
  );
  await t.test(
    'revocation still stops original running authority and does not fall back to superseded versions',
    async () => {
      for (const activationId of await currentIds())
        await store.revokeActivation(w.id, manager, { agentId: agent.agentId, activationId });
      await assert.rejects(start(), AccessDenied);
      await assert.rejects(start(saved.activationId), AccessDenied);
      await tasks.pause(w.id, user, continuing.id, { expectedGeneration: 0 });
      await tasks.continueTask(w.id, user, continuing.id, {
        requestId: randomUUID(),
        expectedGeneration: 0,
        expectedSequence: 0,
        text: 'Keep using the original instructions.',
      });
      assert.equal((await tasks.read(w.id, user, continuing.id)).activationId, agent.activationId);
      await store.revokeActivation(w.id, manager, { agentId: agent.agentId, activationId: agent.activationId });
      await assert.rejects(
        store.queueCall(w.id, reader, {
          runId: run.runId,
          callId: randomUUID(),
          sequence: 1,
          call: { tool: 'tables.list' },
        }),
        AccessDenied,
      );
    },
  );
});
