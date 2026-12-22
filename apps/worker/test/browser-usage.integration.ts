import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { Context } from '@temporalio/activity';
import { browserSessionId } from '@tulipfarm/browser';
import { creditRates, registerExtension, resetExtensions } from '@tulipfarm/extensions';
import { createAgentTasks } from '@tulipfarm/agents/tasks';
import { creditAccountExtension } from '@tulipfarm/workspace-storage/credit-account';
import { createWorkspaceRuntime } from '@tulipfarm/workspace-storage/runtime';
import { workspaceTableMigrations } from '@tulipfarm/workspaces/table-migrations';
import { fixture } from '../../../packages/workspace-storage/test/integration/fixture.ts';
import { savedTaskAgent } from '../../../packages/agents/test/task-fixture.ts';
import { chatBrowserMeter, taskBrowserMeter } from '../src/browser-usage.ts';
import { createResourceBilling } from '../src/resource-billing.ts';

const pricing = { runPicoUsdPerHour: 60_000_000_000n, databasePicoUsdPerGibMonth: 0n, objectPicoUsdPerGibMonth: 0n };

test(
  'browser time is charged to its run or chat, and a run out of credits opens no new browser',
  { timeout: 120000 },
  async t => {
    await registerExtension(creditAccountExtension, { app: 'worker', env: {} });
    await registerExtension(
      {
        name: 'test-resource-meter',
        register(slots) {
          slots.resourceMeter({ pricing });
        },
      },
      { app: 'worker', env: {} },
    );
    const db = await fixture();
    let runtime;
    t.after(async () => {
      resetExtensions();
      await runtime?.close();
      await db.close();
    });
    await db.platform.query('DROP TABLE app.accounts; SET search_path TO app');
    await db.platform.query(
      await readFile(new URL('../../database/migrations/0001_baseline.sql', import.meta.url), 'utf8'),
    );
    const w = await db.create(await workspaceTableMigrations());
    const table = name => `"${w.names.schema}"."${name}"`;
    runtime = createWorkspaceRuntime({
      replicaCount: 1,
      reservedConnections: 2,
      databaseConnectionBudget: 20,
      resolveCredential: async id => ({ workspaceId: id, generation: 1, connectionString: db.login(w) }),
    });
    await db.platform.query(`UPDATE ${table('tf_credit_account')} SET available=$1,granted=$1`, ['100000000000000']);
    const owner = { userId: randomUUID(), membershipId: randomUUID() };
    await db.platform.query(`INSERT INTO ${table('tf_memberships')} (id,user_id,role) VALUES ($1,$2,'member')`, [
      owner.membershipId,
      owner.userId,
    ]);
    const agent = await savedTaskAgent(db, w, runtime, owner.userId, owner.membershipId, [], ['browser.act']);
    const task = await createAgentTasks(runtime).start(w.id, owner.userId, {
      requestId: randomUUID(),
      agentId: agent.agentId,
      scope: [],
      text: 'Download the latest bill.',
      limits: { toolCalls: 10, credits: 1, activeMilliseconds: 120000 },
    });
    const { flow_id: flowId } = (
      await db.platform.query(`SELECT flow_id::text FROM ${table('tf_agent_tasks')} WHERE id=$1`, [task.id])
    ).rows[0];

    const runSession = browserSessionId(w.id, { runId: task.id });
    const run = taskBrowserMeter(runtime)({ workspaceId: w.id, taskId: task.id, sessionId: runSession });
    assert.equal(await run.admit(), undefined);
    const now = Date.now();
    const openedAt = new Date(now - 90_000);
    await run.record({
      sessionId: runSession,
      url: 'about:blank',
      title: '',
      controller: 'agent',
      needsPerson: null,
      openedAt: openedAt.toISOString(),
      activeAt: openedAt.toISOString(),
      closesAt: new Date(now + 600_000).toISOString(),
    });
    await run.end();

    const chatId = randomUUID();
    const chatSession = browserSessionId(w.id, { conversationId: chatId });
    const chat = chatBrowserMeter(runtime)({ workspaceId: w.id, conversationId: chatId, sessionId: chatSession });
    await chat.record({
      sessionId: chatSession,
      url: 'about:blank',
      title: '',
      controller: 'agent',
      needsPerson: null,
      openedAt: openedAt.toISOString(),
      activeAt: openedAt.toISOString(),
      closesAt: new Date(now - 30_000).toISOString(),
    });

    const billing = createResourceBilling({ runtime, discover: async after => (after ? [] : [w.id]), env: {} });
    await billing.meterCompute(new AbortController().signal);
    await billing.meterCompute(new AbortController().signal);
    const { rows } = await db.platform.query(
      `SELECT flow_id, model_id, charged::text FROM ${table('tf_credit_usage')} WHERE model_id='compute-browser' ORDER BY charged, flow_id`,
    );
    const minute = 4_000_000_000n * creditRates().compute;
    assert.deepEqual(rows, [
      { flow_id: chatId, model_id: 'compute-browser', charged: (minute * 1n).toString() },
      { flow_id: flowId, model_id: 'compute-browser', charged: (minute * 2n).toString() },
    ]);

    await db.platform.query(
      `INSERT INTO ${table('tf_credit_usage')} (id,flow_id,model_id,activity,reserved,charged,pricing_revision) VALUES ($1,$2,'model','agent',$3,$3,'test')`,
      [randomUUID(), flowId, '1000000000000'],
    );
    assert.equal(await run.admit(), 'allowance-used');
    assert.equal(await chat.admit(), undefined);
    await db.platform.query(`UPDATE ${table('tf_credit_account')} SET available=0`);
    assert.equal(await chat.admit(), 'out-of-credits');

    const teamId = randomUUID();
    const projectId = randomUUID();
    await db.platform.query(`INSERT INTO ${table('tf_teams')}(id,name) VALUES ($1,'Operations')`, [teamId]);
    await db.platform.query(`INSERT INTO ${table('tf_member_teams')}(membership_id,team_id) VALUES($1,$2)`, [
      owner.membershipId,
      teamId,
    ]);
    await db.platform.query(
      `INSERT INTO ${table('tf_projects')}(id,name,creator_membership_id) VALUES($1,'Bills',$2)`,
      [projectId, owner.membershipId],
    );
    await db.platform.query(
      `INSERT INTO ${table('tf_project_members')}(project_id,membership_id,role) VALUES($1,$2,'manager') ON CONFLICT DO NOTHING`,
      [projectId, owner.membershipId],
    );
    const policy = {
      enabled: true,
      workspace: 5,
      sponsor: 5,
      team: 5,
      project: 5,
      agent: 5,
      run: 5,
      action: 1,
      bindings: [{ agentId: agent.agentId, sponsorId: owner.membershipId, teamId, projectId }],
    };
    await db.platform.query(`INSERT INTO ${table('tf_credit_policies')}(operator,policy) VALUES($1,$2)`, [
      owner.membershipId,
      policy,
    ]);
    const governed = await createAgentTasks(runtime).start(w.id, owner.userId, {
      requestId: randomUUID(),
      agentId: agent.agentId,
      scope: [],
      text: 'Check the bill.',
      limits: { toolCalls: 10, credits: 5, activeMilliseconds: 120000 },
    });
    await db.platform.query(`UPDATE ${table('tf_agent_tasks')} SET active_milliseconds=59999 WHERE id=$1`, [
      governed.id,
    ]);
    const sessionId = browserSessionId(w.id, { runId: governed.id });
    const browser = taskBrowserMeter(runtime)({ workspaceId: w.id, taskId: governed.id, sessionId });
    const ledger = async () =>
      (
        await db.platform.query(
          `SELECT model_id,reserved::text,charged::text,settled_at IS NOT NULL AS settled
      FROM ${table('tf_credit_usage')} JOIN ${table('tf_credit_admissions')} USING(id)
      WHERE agent_id=$1 AND flow_id=(SELECT flow_id::text FROM ${table('tf_agent_tasks')} WHERE id=$2) ORDER BY created_at`,
          [agent.agentId, governed.id],
        )
      ).rows;
    await t.test('insufficient balance or missing task prevents dispatch', async () => {
      await db.platform.query(`UPDATE ${table('tf_credit_account')} SET available=$1`, [(2n * minute - 1n).toString()]);
      assert.equal(await browser.admit(), 'out-of-credits');
      assert.equal(
        await taskBrowserMeter(runtime)({ workspaceId: w.id, taskId: randomUUID(), sessionId }).admit(),
        'allowance-used',
      );
      assert.deepEqual(await ledger(), []);
    });
    await db.platform.query(`UPDATE ${table('tf_credit_account')} SET available=100000000000000`);
    await t.test('browser reserves rounded remaining time once and refunds unused minutes', async () => {
      const before = Date.now();
      const admitted = await browser.admit();
      assert.ok(admitted.hardDeadline >= before + 60001 && admitted.hardDeadline <= Date.now() + 60001);
      const opened = new Date().toISOString();
      const state = {
        sessionId,
        url: 'about:blank',
        title: '',
        controller: 'agent',
        needsPerson: null,
        openedAt: opened,
        activeAt: opened,
        closesAt: new Date(admitted.hardDeadline).toISOString(),
        ...admitted,
      };
      await browser.record(state);
      assert.deepEqual(await browser.admit(state), admitted);
      assert.equal(await browser.admit({ ...state, hardDeadline: admitted.hardDeadline + 1 }), 'allowance-used');
      assert.deepEqual(await ledger(), [
        { model_id: 'compute-browser', reserved: String(2n * minute), charged: null, settled: false },
      ]);
      await browser.end();
      await browser.end();
      await browser.record(state);
      await billing.meterCompute(new AbortController().signal, Date.now() + 120000);
      assert.deepEqual(await ledger(), [
        { model_id: 'compute-browser', reserved: String(2n * minute), charged: String(minute), settled: true },
      ]);
    });
    await t.test('Temporal attempts hold raw timeout units before work and never enter aggregate billing', async () => {
      const info = {
        workflowNamespace: 'test',
        workflowExecution: { workflowId: randomUUID(), runId: randomUUID() },
        activityId: '1',
        attempt: 1,
        startToCloseTimeoutMs: 60001,
      };
      t.mock.method(Context, 'current', () => ({ info }));
      let calls = 0;
      const step = () =>
        billing.agentTaskStep(w.id, governed.id, async () => {
          calls++;
          const held = (await ledger()).at(-1);
          assert.equal(held.reserved, String((60001n * pricing.runPicoUsdPerHour * creditRates().compute) / 3600000n));
          assert.equal(held.charged, null);
        });
      await step();
      await assert.rejects(step());
      info.attempt++;
      info.startToCloseTimeoutMs = 660000;
      await assert.rejects(step());
      assert.equal(calls, 1);
      await billing.meterCompute(new AbortController().signal, Date.now() + 720000);
      const actual = (await ledger()).at(-1);
      assert.equal(actual.settled, true);
      assert.ok(BigInt(actual.charged) < BigInt(actual.reserved));
      assert.equal(
        (await db.platform.query(`SELECT 1 FROM ${table('tf_credit_usage')} WHERE flow_id='compute'`)).rowCount,
        0,
      );
    });
    await t.test('an unreported opening remains held after expiry', async () => {
      const admitted = await browser.admit();
      assert.ok(admitted.hardDeadline);
      await browser.end();
      await billing.meterCompute(new AbortController().signal, admitted.hardDeadline + 1);
      assert.equal((await ledger()).at(-1).charged, null);
    });
  },
);
