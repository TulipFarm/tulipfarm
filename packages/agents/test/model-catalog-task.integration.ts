import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { AccessDenied } from '@tulipfarm/access';

process.env.MODEL_CATALOG_FILE = fileURLToPath(
  new URL('../../config/test/fixtures/model-catalog-acme.json', import.meta.url),
);
delete process.env.MODEL_CATALOG;

const { createWorkspaceRuntime, commonCompatibility } = await import('@tulipfarm/workspace-storage/runtime');
const { reserveCredits, settleCredits, saveCreditPolicy, governanceSummary } =
  await import('@tulipfarm/workspace-storage/credits');
const { workspaceTableMigrations } = await import('@tulipfarm/workspaces/table-migrations');
const { fixture } = await import('../../workspace-storage/test/integration/fixture.ts');
const { savedTaskAgent } = await import('./task-fixture.ts');
const { createAgentTasks } = await import('../src/tasks.ts');
const { createTaskRuntime } = await import('../src/task-runtime.ts');
const { createModelRouteHealth } = await import('../src/model-health.ts');
const { createAgentExecutor } = await import('../src/executor.ts');
const { modelEnvironment } = await import('../src/model-environment.ts');

test('a task runs on a model family added by MODEL_CATALOG_FILE', async t => {
  const db = await fixture();
  let runtime;
  t.after(async () => {
    await runtime?.close();
    await db.close();
  });
  await db.platform.query(`SET search_path TO app; DROP TABLE IF EXISTS app.accounts;
${await readFile(new URL('../../../apps/database/migrations/0001_baseline.sql', import.meta.url), 'utf8')}`);
  const w = await db.create(await workspaceTableMigrations()),
    table = name => `"${w.names.schema}".${name}`;
  runtime = createWorkspaceRuntime({
    replicaCount: 1,
    reservedConnections: 2,
    databaseConnectionBudget: 20,
    resolveCredential: async id => ({ workspaceId: id, generation: 1, connectionString: db.login(w) }),
  });
  const user = randomUUID(),
    member = randomUUID();
  await db.platform.query(`INSERT INTO ${table('tf_memberships')} (id,user_id,role) VALUES ($1,$2,'member')`, [
    member,
    user,
  ]);
  const agent = await savedTaskAgent(db, w, runtime, user, member, [], []);
  await createAgentExecutor({ runtime }).configure(
    w.id,
    { kind: 'human', userId: w.userId, membershipId: w.membershipId },
    { agentId: agent.agentId, version: 0, enabled: true, teamIds: [agent.teamId], limits: [] },
  );

  const environment = modelEnvironment({
    MODEL_CATALOG_FILE: process.env.MODEL_CATALOG_FILE,
    AZURE_FOUNDRY_ENDPOINT: 'https://synthetic.services.ai.azure.com/',
    AZURE_FOUNDRY_API_KEY: 'synthetic-private-credential',
  });
  const resolutions = [];
  const model = {
    ...environment.continuity(key => createModelRouteHealth(db.platform, key)),
    infer: async resolution => {
      resolutions.push(resolution);
      return {
        kind: 'success',
        decision: { kind: 'answer', text: 'Answered by Acme.' },
        actualModel: 'Acme-Chat-1',
        requestId: randomUUID(),
        usage: {
          kind: 'known',
          input: 1000,
          output: 1000,
          cacheRead: 0,
          cacheWrite: 0,
          cacheWrite5m: 0,
          cacheWrite1h: 0,
        },
      };
    },
  };
  const tasks = createAgentTasks(runtime);
  const task = await tasks.start(w.id, user, {
    requestId: randomUUID(),
    agentId: agent.agentId,
    scope: [],
    text: 'Say hello.',
    limits: { toolCalls: 10, credits: 1000, activeMilliseconds: 600000 },
  });
  const engine = createTaskRuntime(runtime, model);
  for (let n = 0; n < 5 && (await tasks.read(w.id, user, task.id)).status !== 'completed'; n++)
    await engine.process(w.id, task.id);

  const completed = await tasks.read(w.id, user, task.id);
  assert.equal(completed.status, 'completed');
  assert.equal(resolutions.length, 1);
  assert.equal(resolutions[0].familyId, 'acme-chat');
  assert.equal(resolutions[0].route.deployment, 'Acme-Chat-1');
  assert.match(resolutions[0].pricingRevision, /^prices-[0-9a-f]{32}$/);
  assert.equal(
    completed.cost.chargedCreditUnits,
    '200000000000',
    'two tenths of a cent at the file rates of 0.5 and 1.5 USD per million tokens',
  );
  const history = await tasks.history(w.id, user, task.id);
  assert.equal(history.messages.at(-1).text, 'Answered by Acme.');

  await t.test('queued tasks retain their execution clock and admission order across worker replacement', async () => {
    const projectId = randomUUID();
    await db.platform.query(
      `INSERT INTO ${table('tf_projects')}(id,name,creator_membership_id) VALUES($1,'Operations',$2)`,
      [projectId, member],
    );
    await db.platform.query(
      `INSERT INTO ${table('tf_project_members')}(project_id,membership_id,role) VALUES($1,$2,'manager') ON CONFLICT DO NOTHING`,
      [projectId, member],
    );
    const transact = operation => runtime.transaction(w.id, commonCompatibility, operation);
    const start = () =>
      tasks.start(w.id, user, {
        requestId: randomUUID(),
        agentId: agent.agentId,
        scope: [],
        text: 'Await credits.',
        limits: { toolCalls: 10, credits: 1000, activeMilliseconds: 600000 },
      });
    const holder = await start(),
      first = await start(),
      second = await start();
    const id = randomUUID();
    await transact(async tx => {
      assert.equal(
        await saveCreditPolicy(tx, w.membershipId, {
          enabled: true,
          workspace: 1000,
          sponsor: 2000,
          team: 2000,
          project: 2000,
          agent: 2000,
          run: 2000,
          action: 2000,
          bindings: [{ agentId: agent.agentId, teamId: agent.teamId, projectId, sponsorId: member }],
        }),
        true,
      );
      await reserveCredits(tx, {
        id,
        taskId: holder.id,
        flowId: holder.id,
        agentId: agent.agentId,
        activity: 'agent',
        modelId: 'local-hold',
        providerPicoUsd: '10000000000000',
        pricingRevision: 'fixture',
      });
    });
    for (const item of [first, second]) await engine.process(w.id, item.id);
    assert.equal(resolutions.length, 1);
    const pending = await transact(governanceSummary);
    assert.deepEqual(
      pending.queue.map(entry => [entry.task_id, entry.scope]),
      [
        [first.id, 'workspace'],
        [second.id, 'workspace'],
      ],
    );
    assert.equal(pending.usage.length, 1);
    await db.platform.query(
      `UPDATE ${table('tf_model_generations')} SET deadline=deadline-interval '4 minutes' WHERE run_id IN (SELECT run_id FROM ${table('tf_credit_waits')})`,
    );
    await db.platform.query(`UPDATE ${table('tf_credit_waits')} SET paused_at=paused_at-interval '4 minutes'`);
    await transact(tx => settleCredits(tx, id, '0'));
    const replacement = createTaskRuntime(runtime, model);
    await replacement.process(w.id, second.id);
    assert.equal(resolutions.length, 1);
    for (const item of [first, second]) {
      for (let i = 0; i < 5 && (await tasks.read(w.id, user, item.id)).status !== 'completed'; i++)
        await replacement.process(w.id, item.id);
      assert.equal((await tasks.read(w.id, user, item.id)).status, 'completed');
    }
    assert.equal(resolutions.length, 3);
    assert.deepEqual((await transact(governanceSummary)).queue, []);
    const other = randomUUID();
    await db.platform.query(
      `INSERT INTO ${table('tf_projects')}(id,name,creator_membership_id) VALUES($1,'Finance',$2)`,
      [other, member],
    );
    await db.platform.query(
      `INSERT INTO ${table('tf_project_members')}(project_id,membership_id,role) VALUES($1,$2,'manager') ON CONFLICT DO NOTHING`,
      [other, member],
    );
    const current = (await transact(governanceSummary)).policy;
    await transact(tx =>
      saveCreditPolicy(tx, w.membershipId, {
        ...current,
        bindings: [...current.bindings, { ...current.bindings[0], projectId: other }],
      }),
    );
    await assert.rejects(start(), AccessDenied);
    const selected = await tasks.start(w.id, user, {
      requestId: randomUUID(),
      agentId: agent.agentId,
      scope: [],
      text: 'Use Finance.',
      creditAssignment: { teamId: agent.teamId, projectId: other },
    });
    const pins = await db.platform.query(`SELECT target FROM ${table('tf_credit_assignments')} WHERE root_id=$1`, [
      selected.id,
    ]);
    assert.deepEqual(pins.rows, [{ target: other }]);
  });
});
