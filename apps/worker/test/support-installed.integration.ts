import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { createAgentAuthoring } from '@tulipfarm/agents/authoring';
import { installedResultReadable } from '@tulipfarm/agents/row-work';
import { serializeAgentDocument } from '@tulipfarm/workspaces/agent-document';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { DatabaseSync } from 'node:sqlite';
import { createSystemPackages } from '@tulipfarm/agents/system-packages';
import { requireTableSources, requireTableImportReference } from '@tulipfarm/agents/table-sources';
import { createTableExecution, createTablePublication } from '@tulipfarm/tables/execution';
import { createTableService } from '@tulipfarm/tables/service';
import { createWorkflows } from '@tulipfarm/workflows';
import { commonCompatibility, createWorkspaceRuntime, workspaceIdSchema } from '@tulipfarm/workspace-storage/runtime';
import { workspaceNames } from '@tulipfarm/workspace-storage/provisioning';
import { workspaceTableMigrations } from '@tulipfarm/workspaces/table-migrations';
import { packageCompiler } from '../../../packages/agents/src/system-package-compiler.ts';
import { memorySkillBytes } from '../../../packages/agents/test/skill-draft-fixture.ts';
import { activate } from '../../../packages/workflows/test/commands.fixture.ts';
import { fixture } from '../../../packages/workspace-storage/test/integration/fixture.ts';
import { sandbox } from '../scripts/support-local.ts';
import { installedSupport } from '../src/installed-support.ts';
import { employeeSandbox } from '../scripts/employee-local.ts';
import { installedEmployee } from '../src/installed-employee.ts';
import { installedSales } from '../src/installed-sales.ts';
import { salesSandbox } from '../scripts/sales-local.ts';
import { installedJourney } from '../src/installed-journey.ts';
import { localJourney } from '../scripts/journey-local.ts';
import { journeys } from '../src/business-journey.ts';
import { campaignSpend } from '../src/shared-spend.ts';
import { beginExecution, runtimeExecutor } from '../src/runtime-executor.ts';
import { schedule } from '../src/runtime-scheduler.ts';

function installedCases(name, matrix, run) {
  test(name, t => run(t, {}));
  if (!matrix) return;
  for (const kind of ['native', 'external']) {
    for (const successor of [null, kind, kind === 'native' ? 'external' : 'native']) {
      test(`continuity: ${name} ${kind} -> ${successor ?? 'baseline'}`, async t => {
        const initial = { kind, id: randomUUID() };
        const replacement = successor && {
          kind: successor,
          id: randomUUID(),
          replaces: initial.id,
          reason: kind === successor ? 'restart' : 'interrupted',
        };
        await run(t, {
          initial,
          baseline: !replacement,
          replacement,
          async verify(db, schema, runId) {
            const { rows } = await db.platform.query(
              `SELECT executor,kind,epoch,profile,process_id FROM ${schema}.tf_runtime_epochs WHERE run_id=$1 ORDER BY epoch`,
              [runId],
            );
            const expected = replacement ? [initial, replacement] : [initial];
            assert.equal(rows.length, expected.length);
            for (const [index, entry] of rows.entries()) {
              assert.equal(entry.executor, expected[index].id);
              assert.equal(entry.kind, expected[index].kind);
              assert.equal(entry.epoch, index + 1);
              assert.equal(entry.process_id === process.pid, entry.kind === 'native');
              assert.deepEqual(entry.profile, {
                model: null,
                provider: null,
                configuration: 'offline-v1',
                tools: ['schedule'],
                destinations: [],
              });
            }
          },
        });
      });
    }
  }
}

test('runtime: missing, cyclic and failed prerequisites do not release a child', () => {
  const child = { id: 'deliver', requires: ['review'], state: 'ready' };
  assert.equal(schedule([child]), null);
  assert.equal(schedule([child, { id: 'review', requires: ['deliver'], state: 'ready' }]), null);
  assert.equal(schedule([child, { id: 'review', requires: [], state: 'blocked' }]), null);
  assert.equal(schedule([child, { id: 'review', requires: [], state: 'verified' }]), 'deliver');
  assert.equal(
    schedule([
      child,
      { id: 'review', requires: [], state: 'blocked' },
      { id: 'sibling', requires: [], state: 'ready' },
    ]),
    'sibling',
  );
});

test('runtime: default local restart resumes an old run without replacing an explicit executor', async t => {
  const { runtime, w, db, schema } = await install(t, 'sales-execution-1.0.0');
  const scope = { workspaceId: w.id, runId: randomUUID(), stepId: 'execute' };
  const old = await beginExecution(runtime, scope);
  await db.databaseAdmin.query(
    `UPDATE ${schema}.tf_runtime_epochs SET executor=$2,worker_pid=2147483647,acknowledged_at=clock_timestamp()-interval '31 minutes' WHERE run_id=$1`,
    [scope.runId, randomUUID()],
  );
  const resumed = await beginExecution(runtime, scope);
  assert.equal(resumed.epoch, 2);
  await assert.rejects(old.check('report'), /superseded/);
  await resumed.check('report');
  const other = { ...scope, runId: randomUUID() };
  await beginExecution(runtime, other, { kind: 'native', id: randomUUID() });
  await assert.rejects(beginExecution(runtime, other), /superseded/);
});

test('runtime: dispatch excludes takeover and configuration omission cannot bypass ownership', async t => {
  const { runtime, w } = await install(t, 'sales-execution-1.0.0');
  const scope = { workspaceId: w.id, runId: randomUUID(), stepId: 'execute' };
  const first = await beginExecution(runtime, scope, { id: randomUUID(), kind: 'external' });
  const next = { id: randomUUID(), kind: 'native', replaces: first.id, reason: 'interrupted' };
  await assert.rejects(beginExecution(runtime, scope), /superseded/);
  await first.dispatch(async () => {
    await assert.rejects(beginExecution(runtime, scope, next), /in progress/);
    await assert.rejects(
      first.dispatch(() => assert.fail()),
      /in progress/,
    );
  });
  await beginExecution(runtime, scope, next);
  await assert.rejects(
    first.dispatch(() => assert.fail()),
    /superseded/,
  );
});

for (const step of ['triage', 'readiness', 'execute', 'publish', 'deliver']) {
  test(`runtime: ${step} fences replaced executors and resumes in both directions`, async t => {
    const { runtime, w, db, schema } = await install(t, 'sales-execution-1.0.0');
    for (const kind of ['native', 'external']) {
      for (const replacement of [null, kind, kind === 'native' ? 'external' : 'native']) {
        const scope = { workspaceId: w.id, runId: randomUUID(), stepId: step };
        const before = runtimeExecutor(runtime, { kind, id: randomUUID() });
        const initial = await before.acquire(scope);
        assert.equal(initial.epoch, 1);
        assert.equal(initial.kind, kind);
        assert.equal(initial.pid === process.pid, kind === 'native');
        await initial.check('reconcile');
        if (!replacement) {
          await initial.check('report');
          continue;
        }
        const options = { kind: replacement, id: randomUUID(), replaces: initial.id, reason: 'interrupted' };
        const after = runtimeExecutor(runtime, options);
        const contenders = await Promise.allSettled([
          after.acquire(scope),
          runtimeExecutor(runtime, { ...options, id: randomUUID() }).acquire(scope),
        ]);
        const winner = contenders.filter(r => r.status === 'fulfilled');
        assert.equal(winner.length, 1);
        const next = winner[0].value;
        assert.equal(next.epoch, 2);
        assert.equal(next.pid === process.pid, replacement === 'native');
        assert.equal(next.kind, replacement);
        await assert.rejects(initial.check('dispatch'), /superseded/);
        await assert.rejects(initial.check('report'), /superseded/);
        await assert.rejects(before.acquire(scope), /superseded/);
        await next.check('reconcile');
        await next.check('report');
        const history = await db.platform.query(
          `SELECT epoch,reason,executor FROM ${schema}.tf_runtime_epochs WHERE run_id=$1 ORDER BY epoch`,
          [scope.runId],
        );
        assert.deepEqual(
          history.rows.map(r => r.executor),
          [initial.id, next.id],
        );
        assert.equal(history.rows[1].reason, 'interrupted');
      }
    }
  });
}

for (const mode of ['verified', 'unknown'] as const)
  test(`campaign provider carries only unresolved exposure across UTC midnight: ${mode}`, t => {
    const db = new DatabaseSync(':memory:');
    t.after(() => db.close());
    let provider = localJourney(db, 'publish', mode);
    const midnight = Math.floor(Date.now() / 86400000) * 86400000;
    const first = journeys.publish.operation;
    const second = `publish:${randomUUID()}`;
    const send = (operation: string, action: string, now: number) =>
      provider.dispatch({ operation, action, attempt: 1, deadline: now + 300000 }, provider.read(operation), now);
    assert.ok(provider.observe(first, 'approved', [], midnight - 1));
    assert.equal(send(first, 'reserved', midnight - 1), 'sent');
    assert.equal(send(first, 'published', midnight - 1), 'sent');
    if (mode === 'verified') assert.equal(send(first, 'spend-settled', midnight - 1), 'sent');
    db.prepare('INSERT INTO publications VALUES(?,?)').run(randomUUID(), second);
    db.prepare(
      `INSERT INTO decisions SELECT ?,action,actor,payload,expires FROM decisions WHERE operation=? AND action='approved'`,
    ).run(second, first);
    provider = localJourney(db, 'publish', 'verified');
    assert.ok(provider.observe(second, 'approved', [], midnight - 1));
    assert.equal(send(second, 'reserved', midnight - 1), 'refused');
    assert.equal(send(second, 'reserved', midnight), mode === 'verified' ? 'sent' : 'refused');
    if (mode === 'verified') {
      assert.equal(send(second, 'published', midnight), 'sent');
      assert.equal(send(second, 'spend-settled', midnight), 'sent');
    }
    assert.equal(
      db
        .prepare('SELECT count(*) AS n FROM budgets WHERE remaining=1000 AND held=?')
        .get(mode === 'verified' ? 0 : 4000).n,
      4,
    );
  });

async function install(t, name) {
  const pkg = JSON.parse(await readFile(new URL(`./fixtures/${name}.json`, import.meta.url), 'utf8'));
  const db = await fixture();
  const w = await db.create(await workspaceTableMigrations());
  const runtime = createWorkspaceRuntime({
    replicaCount: 1,
    reservedConnections: 2,
    databaseConnectionBudget: 20,
    resolveCredential: async workspaceId => ({
      workspaceId: workspaceIdSchema.parse(workspaceId),
      generation: 1,
      connectionString: db.login(w),
    }),
  });
  t.after(async () => {
    await runtime.close();
    await db.close();
  });
  const schema = `"${workspaceNames(w.id).schema}"`;
  const team = randomUUID();
  await db.platform.query(`INSERT INTO ${schema}.tf_teams(id,name) VALUES($1,'Support')`, [team]);
  await db.platform.query(`INSERT INTO ${schema}.tf_member_teams(team_id,membership_id,role) VALUES($1,$2,'manager')`, [
    team,
    w.membershipId,
  ]);
  await db.platform.query(`UPDATE ${schema}.tf_soul_head SET revision=$1`, ['a'.repeat(40)]);
  const bindings = {
    'owning-team': { kind: 'team', id: team },
    'package-manager': { kind: 'member', id: w.membershipId },
  } as const;
  const packages = createSystemPackages({
    runtime,
    identity: db.platform,
    objects: memorySkillBytes(),
    workflows: { agentSteps: true },
    resolveConfirmationCredential: async () => db.login(w, 'confirmation'),
  });
  const access = { requireSources: requireTableSources, requireImportReference: requireTableImportReference };
  const advance = createTableExecution({
    ...access,
    resolveMigrationCredential: async () => db.login(w, 'migration'),
  });
  let revision = 0;
  const publish = createTablePublication({
    runtime,
    ...access,
    prepareRevision: async input => ({
      commit: (++revision).toString(16).padStart(40, '0'),
      parentCommit: input.expectedParentCommit,
      bundle: { key: `test/${input.commandId}`, sha256: 'b'.repeat(64) },
      projection: { definition: input.definition },
    }),
  });
  const publisher = createAgentAuthoring(runtime).withWriter(async input => {
    const commit = (++revision).toString(16).padStart(40, '0');
    return {
      commit,
      parentCommit: input.expectedParentCommit,
      bundle: { key: `test/${input.commandId}`, sha256: 'b'.repeat(64) },
      projection: {
        workspaceId: w.id,
        commit,
        kind: 'agent',
        id: input.definition.id,
        path: `agents/${input.definition.id}.json`,
        bucket: 'synthetic',
        key: `projection-${commit}`,
        sha256: createHash('sha256').update(serializeAgentDocument(input.definition)).digest('hex'),
      },
    };
  });
  let view = await packages.create(w.id, w.userId, { requestId: randomUUID(), package: pkg, bindings });
  for (let i = 0; i < 80 && view.status !== 'completed'; i++) {
    const node = view.nodes.find(item => item.state === 'waiting-review');
    if (node) {
      assert.ok(node.review);
      view = await packages.review(w.id, w.userId, view.id, {
        requestId: randomUUID(),
        expectedVersion: view.version,
        key: node.key,
        digest: node.review.digest,
        decision: 'approve',
      });
    }
    view = await packages.resume(w.id, w.userId, view.id, { expectedVersion: view.version });
    const running = view.nodes.find(item => item.state === 'running');
    if (running?.kind === 'agent') {
      const { rows } = await db.platform.query(
        `SELECT s.definition_command_id FROM ${schema}.tf_agent_setup_commands s JOIN ${schema}.tf_agent_commands c ON c.id=s.definition_command_id WHERE c.status='preparing' AND s.membership_id=$1`,
        [w.membershipId],
      );
      for (const command of rows)
        assert.equal((await publisher.prepare(w.id, command.definition_command_id)).status, 'accepted');
    }
    if (running && ['table', 'seed-row'].includes(running.kind)) {
      const {
        rows: [proposal],
      } = await db.platform.query(
        `SELECT receipt->>'id' AS id FROM ${schema}.tf_system_package_operations
         WHERE installation_id=$1 AND resource_key=$2 AND attempt=$3 AND operation='prepare'`,
        [view.id, running.key, running.attempt],
      );
      for (let step = 0; step < 50; step++) {
        const state = await advance(w.id, proposal.id);
        if (state === 'completed') break;
        assert.notEqual(state, 'blocked');
        if (state === 'publish') await publish(w.id, proposal.id);
      }
    }
  }
  assert.equal(view.status, 'completed', JSON.stringify(view.nodes.map(n => [n.key, n.state, n.error])));
  const compiler = packageCompiler(pkg, bindings, view.id);
  return { compiler, view, pkg, runtime, db, schema, w, team };
}

test('sibling campaign workers cannot allocate the same cents or release unknown exposure at midnight', async t => {
  const { runtime, w, db, schema, view } = await install(t, 'marketing-campaign-1.0.0');
  const parent = randomUUID();
  const scopes = ['one', 'two'].map(operation => ({
    parent,
    operation,
    child: randomUUID(),
    campaign: view.id,
    sponsor: w.membershipId,
  }));
  const spend = (scope, event) => runtime.transaction(w.id, commonCompatibility, tx => campaignSpend(tx, scope, event));
  const reserve = { kind: 'reserve', cents: 4000 };
  const results = await Promise.all(scopes.map(scope => spend(scope, reserve)));
  assert.equal(results.filter(Boolean).length, 1);
  const winner = scopes[results.indexOf(true)],
    other = scopes[results.indexOf(false)];
  assert.equal(await spend(winner, reserve), true);
  assert.equal(await spend({ ...winner, child: randomUUID() }, reserve), false);
  assert.equal(await spend(other, { kind: 'reserve', cents: 4001 }), false);
  assert.equal(await spend(winner, { kind: 'unknown', reference: 'post-1' }), true);
  await db.platform.query(`UPDATE ${schema}.tf_shared_spend SET occurred_at=occurred_at-interval '1 day'`);
  assert.equal(await spend(other, reserve), false);
  const partial = { kind: 'partial', cents: 1200, reference: 'charge-1' };
  assert.equal(await spend(winner, partial), true);
  assert.equal(await spend(winner, partial), true);
  assert.equal(await spend(winner, { kind: 'absent', reference: 'contradiction' }), false);
  const latest = async () =>
    (
      await db.platform.query(
        `SELECT held,settled FROM ${schema}.tf_shared_spend WHERE operation=$1 ORDER BY id DESC LIMIT 1`,
        [winner.operation],
      )
    ).rows[0];
  assert.deepEqual(await latest(), { held: 2800, settled: 1200 });
  assert.equal(await spend(other, reserve), false);
  const final = { kind: 'settled', cents: 2200, reference: 'charge-2' };
  assert.equal(await spend(winner, final), true);
  assert.equal(await spend(winner, final), true);
  assert.deepEqual(await latest(), { held: 0, settled: 2200 });
  assert.equal(await spend(other, reserve), false);
  await db.platform.query(`UPDATE ${schema}.tf_shared_spend SET occurred_at=occurred_at-interval '1 day'`);
  assert.equal(await spend(other, reserve), true);
});

for (const [step, scenario, expected] of [
  ['publish', 'lost', 'verified'],
  ['deliver', 'lost', 'verified'],
  ['publish', 'retry', 'verified'],
  ['publish', 'siblings', 'verified'],
  ['publish', 'exhausted', 'blocked'],
  ['publish', 'unknown', 'escalated'],
  ['publish', 'no-approval', 'waiting'],
  ['deliver', 'no-merge', 'waiting'],
  ['deliver', 'no-deploy', 'waiting'],
  ['deliver', 'revoked', 'blocked'],
  ['deliver', 'unknown', 'escalated'],
  ['publish', 'no-acceptance', 'waiting'],
  ['publish', 'overspend', 'waiting'],
  ['deliver', 'failed-ci', 'waiting'],
  ['deliver', 'production', 'blocked'],
  ['deliver', 'stale-review', 'blocked'],
  ['publish', 'missing-post', 'blocked'],
] as const)
  installedCases(`installed journey: ${step} ${scenario}`, scenario === 'lost', async (t, execution) => {
    const spec = journeys[step];
    const { compiler, view, runtime, w, db, schema } = await install(t, `${spec.name}-1.0.0`);
    const workflow = view.nodes.find(n => n.key === `${spec.name}-${step}`);
    assert.ok(workflow?.resourceId && workflow.revision);
    const workflowId = workflow.resourceId;
    const store = new DatabaseSync(':memory:');
    t.after(() => store.close());
    const mode = execution.baseline
      ? 'verified'
      : scenario === 'missing-post'
        ? 'lost'
        : scenario === 'production' || scenario === 'overspend' || scenario === 'siblings'
          ? 'verified'
          : scenario;
    let now = Date.now();
    const binding = {
      workspaceId: w.id,
      installationId: view.id,
      userId: w.userId,
      step,
      executor: execution.initial,
      provider: localJourney(store, step, mode),
      now: () => now,
    };
    let replaced = false;
    const service = createWorkflows(runtime, {
      installedResultReadable,
      agentTasks: {
        async start() {
          assert.fail();
        },
        async result() {
          assert.fail();
        },
      },
      async installedAgent(input) {
        assert.deepEqual(await installedJourney(runtime)(input), { status: 'failed' });
        return installedJourney(runtime, binding)(input);
      },
    });
    await service.sponsorship(w.id, w.userId, workflowId, {
      sponsorMembershipId: w.membershipId,
      historyAudience: [w.membershipId],
    });
    await activate(service, w.id, w.userId, workflowId, workflow.revision, true);
    const tables = createTableService(runtime, { readableFiles: async () => new Set() }, commonCompatibility);
    const tableId = compiler.id(spec.table);
    const fields = {
      ...spec.input,
      ...(scenario === 'production'
        ? { environment: 'production' }
        : scenario === 'overspend'
          ? { cents: '6000' }
          : {}),
    };
    const createBrief = async (recordId: string) =>
      tables.mutate(w.id, w.userId, {
        kind: 'create',
        tableId,
        recordId,
        values: Object.fromEntries(
          Object.entries(fields).map(([key, value]) => [compiler.fieldId(spec.table, key), { kind: 'text', value }]),
        ),
        revision: (await tables.describe(w.id, w.userId, { tableId })).revision,
      });
    await createBrief(randomUUID());
    await db.databaseAdmin.query(
      `UPDATE ${schema}.tf_workflow_triggers SET next_run_at=clock_timestamp() WHERE workflow_id=$1`,
      [workflowId],
    );
    await service.due(w.id);
    const run = async () => (await service.history(w.id, w.userId, workflowId)).runs[0];
    const work = { workspaceId: w.id, runId: (await run()).id };
    const latest = async () =>
      (
        await db.platform.query(
          `SELECT outcome FROM ${schema}.tf_journey_outcomes WHERE run_id=$1 ORDER BY id DESC LIMIT 1`,
          [work.runId],
        )
      ).rows[0]?.outcome;
    for (let i = 0; i < 15; i++) {
      await service.advance(work);
      const checkpoint = await latest();
      if (mode === 'lost' && !replaced && checkpoint?.pending) {
        const old = binding.provider;
        binding.provider = localJourney(store, step, mode);
        binding.executor = execution.replacement;
        assert.equal(old.current(), false);
        if (scenario === 'missing-post') store.exec("DELETE FROM receipts WHERE action='published'");
        replaced = true;
      }
      if (checkpoint?.status === expected && (expected !== 'verified' || (await run()).status === 'completed')) break;
    }
    const result = await latest();
    assert.equal(result.status, expected);
    if (step === 'publish' && (expected === 'verified' || scenario === 'unknown' || scenario === 'exhausted')) {
      const ledger = await db.platform.query(
        `SELECT held,settled,state FROM ${schema}.tf_shared_spend WHERE operation=$1 ORDER BY id DESC`,
        [spec.operation],
      );
      assert.equal(
        ledger.rows.filter(row => row.state === 'reserve').length,
        ['retry', 'exhausted'].includes(mode) ? 2 : 1,
      );
      const audit = await db.platform.query(
        `SELECT balances FROM ${schema}.tf_shared_spend WHERE operation=$1 ORDER BY id LIMIT 1`,
        [spec.operation],
      );
      assert.deepEqual(audit.rows[0].balances.workspace, { before: 5000, after: 1000 });
      assert.deepEqual(audit.rows[0].balances.action, { before: 4000, after: 0 });
      assert.deepEqual(
        ledger.rows[0],
        scenario === 'unknown'
          ? { held: 4000, settled: 0, state: 'unknown' }
          : scenario === 'exhausted'
            ? { held: 0, settled: 0, state: 'absent' }
            : { held: 0, settled: 4000, state: 'settled' },
      );
    }
    await execution.verify?.(db, schema, work.runId);
    assert.equal(
      store
        .prepare(
          "SELECT count(*) AS n FROM dispatches WHERE action IN ('approved','reviewed','accepted','merge-authorized','deploy-authorized','lead-accepted')",
        )
        .get().n,
      0,
    );
    if (step === 'publish' && (scenario === 'exhausted' || scenario === 'unknown')) {
      const held = scenario === 'unknown' ? 4000 : 0;
      assert.equal(
        store.prepare('SELECT count(*) AS n FROM budgets WHERE held=? AND remaining=?').get(held, 5000 - held).n,
        4,
      );
    }
    if (scenario === 'failed-ci') assert.equal(result.recipient, 'ci-01');
    if (scenario === 'overspend') assert.equal(result.recipient, 'finance-01');
    const records = store
      .prepare('SELECT action FROM receipts ORDER BY id')
      .all()
      .map(row => row.action);
    if (expected === 'verified') {
      if (mode === 'lost') assert.ok(replaced);
      assert.equal((await run()).status, 'completed');
      assert.deepEqual(JSON.parse((await run()).steps.find(s => s.stepId === step).output.result), result);
      assert.equal(records.filter(a => a === spec.effect).length, 1);
      assert.equal(records.at(-1), spec.evidence.at(-1).action);
      if (mode === 'retry') assert.equal(result.attempts[spec.effect], 2);
      if (scenario === 'siblings') {
        const second = randomUUID();
        const publication = `publish:${randomUUID()}`;
        store.prepare('INSERT INTO publications(record,operation) VALUES(?,?)').run(second, publication);
        store
          .prepare(
            "INSERT INTO decisions SELECT ?,action,actor,payload,expires FROM decisions WHERE operation=? AND action='approved'",
          )
          .run(publication, spec.operation);
        binding.provider = localJourney(store, step, mode);
        for (const record of [second, randomUUID()]) {
          const before = (await service.history(w.id, w.userId, workflowId)).runs.map(r => r.id);
          await createBrief(record);
          await db.databaseAdmin.query(
            `UPDATE ${schema}.tf_workflow_triggers SET next_run_at=clock_timestamp() WHERE workflow_id=$1`,
            [workflowId],
          );
          await service.due(w.id);
          const sibling = (await service.history(w.id, w.userId, workflowId)).runs.find(r => !before.includes(r.id));
          assert.ok(sibling);
          for (let i = 0; i < 5; i++) await service.advance({ workspaceId: w.id, runId: sibling.id });
          const checkpoint = await db.platform.query(
            `SELECT outcome FROM ${schema}.tf_journey_outcomes WHERE run_id=$1 ORDER BY id DESC LIMIT 1`,
            [sibling.id],
          );
          if (record === second) {
            assert.equal(checkpoint.rows[0].outcome.operation, publication);
            assert.match(checkpoint.rows[0].outcome.nextAction, /campaign spending limit/);
            const denied = (await service.history(w.id, w.userId, workflowId)).runs.find(r => r.id === sibling.id);
            assert.equal(denied?.status, 'blocked');
            assert.equal(denied.error, 'campaign-spending-limit');
            assert.doesNotMatch(JSON.stringify(denied.steps), /marketing-approver-01|guided-demo/);
          } else assert.equal(checkpoint.rowCount, 0);
        }
        assert.equal(store.prepare("SELECT count(*) AS n FROM dispatches WHERE action='published'").get().n, 1);
        assert.equal(store.prepare('SELECT count(*) AS n FROM dispatches WHERE operation=?').get(publication).n, 0);
      }
    } else {
      assert.notEqual((await run()).status, 'completed');
      assert.ok(result.owner && result.nextAction);
      if (expected === 'waiting') {
        now += 300001;
        await service.advance(work);
        assert.equal((await latest()).status, 'escalated');
        assert.equal((await latest()).recipient, spec.owner);
        now += 300000;
        await service.advance(work);
        assert.equal((await latest()).recipient, spec.backup);
        assert.equal((await latest()).status, 'escalated');
        assert.ok((await latest()).deadline > now);
      }
      if (scenario !== 'no-acceptance' && scenario !== 'no-deploy') assert.ok(!records.includes(spec.effect));
      assert.ok(!records.includes('staging-deployed'));
    }
  });

for (const [scenario, expected, attempts] of [
  ['verified', 'verified', 1],
  ['combined', 'verified', 1],
  ['lost', 'verified', 1],
  ['retry', 'verified', 2],
  ['exhausted', 'blocked', 2],
  ['unknown', 'escalated', 1],
  ['unqualified', 'escalated', 0],
  ['pending-legal', 'waiting', 0],
  ['wrong-buyer', 'escalated', 0],
  ['wrong-terms', 'escalated', 0],
  ['duplicate', 'escalated', 1],
  ['revoked', 'escalated', 1],
  ['missing-finance', 'waiting', 1],
  ['stale', 'escalated', 1],
  ['wrong-order', 'escalated', 1],
  ['unsigned', 'waiting', 0],
  ['missing-order', 'escalated', 1],
  ['missing-signature', 'escalated', 1],
  ['late-recovery', 'escalated', 1],
] as const)
  installedCases(`installed sales: ${scenario}`, scenario === 'lost', async (t, execution) => {
    const { compiler, view, runtime, db, schema, w } = await install(t, 'sales-execution-1.0.0');
    const workflow = view.nodes.find(n => n.key === 'sales-execution-order');
    assert.ok(workflow?.resourceId && workflow.revision);
    const workflowId = workflow.resourceId;
    let now = Date.now();
    const provider = new DatabaseSync(':memory:');
    t.after(() => provider.close());
    const recovering = scenario === 'missing-order' || scenario === 'missing-signature' || scenario === 'late-recovery';
    const local = salesSandbox(execution.baseline ? 'verified' : recovering ? 'lost' : scenario, provider);
    const binding = {
      workspaceId: w.id,
      installationId: view.id,
      userId: w.userId,
      simulator: local.simulator,
      executor: execution.initial,
      now: () => now,
    };
    let restarted = false;
    const service = createWorkflows(runtime, {
      installedResultReadable,
      agentTasks: {
        async start() {
          assert.fail();
        },
        async result() {
          assert.fail();
        },
      },
      async installedAgent(input) {
        assert.deepEqual(await installedSales(runtime)(input), { status: 'failed' });
        assert.deepEqual(await installedSales(runtime, { ...binding, userId: randomUUID() })(input), {
          status: 'failed',
        });
        const result = await installedSales(runtime, binding)(input);
        if (!execution.baseline && !restarted && result?.status === 'completed') {
          restarted = true;
          throw new Error('lost workflow acknowledgment');
        }
        return result;
      },
    });
    await service.sponsorship(w.id, w.userId, workflowId, {
      sponsorMembershipId: w.membershipId,
      historyAudience: [w.membershipId],
    });
    await activate(service, w.id, w.userId, workflowId, workflow.revision, true);
    const tables = createTableService(runtime, { readableFiles: async () => new Set() }, commonCompatibility);
    const tableId = compiler.id('opportunities');
    const recordId = randomUUID();
    await tables.mutate(w.id, w.userId, {
      kind: 'create',
      tableId,
      recordId,
      values: Object.fromEntries(
        Object.entries(local.offer).map(([key, value]) => [
          compiler.fieldId('opportunities', key),
          { kind: 'text', value },
        ]),
      ),
      revision: (await tables.describe(w.id, w.userId, { tableId })).revision,
    });
    await db.databaseAdmin.query(
      `UPDATE ${schema}.tf_workflow_triggers SET next_run_at=clock_timestamp() WHERE workflow_id=$1`,
      [workflowId],
    );
    await service.due(w.id);
    const run = async () => (await service.history(w.id, w.userId, workflowId)).runs[0];
    const work = { workspaceId: w.id, runId: (await run()).id };
    const latest = async () =>
      (
        await db.platform.query(
          `SELECT outcome FROM ${schema}.tf_sales_outcomes WHERE run_id=$1 ORDER BY id DESC LIMIT 1`,
          [work.runId],
        )
      ).rows[0]?.outcome;
    for (let i = 0; i < 20; i++) {
      await service.advance(work);
      if ((recovering || scenario === 'lost') && (await latest())?.status === 'pending') {
        assert.equal((await latest()).events.at(-1).kind, 'attempt');
        binding.simulator = salesSandbox('lost', provider).simulator;
        binding.executor = execution.replacement;
        assert.equal(binding.simulator.read('sales:lead-1').filter(r => r.event.kind === 'order').length, 1);
        if (scenario === 'missing-order' || scenario === 'missing-signature')
          provider
            .prepare("DELETE FROM records WHERE json_extract(payload,'$.kind')=?")
            .run(scenario === 'missing-order' ? 'order' : 'acceptance');
        if (scenario === 'late-recovery') now += 300_001;
      }
      if (expected === 'verified' ? (await run()).status === 'completed' : (await latest())?.status === expected) break;
    }
    const outcome = await latest();
    assert.equal(outcome.status, expected);
    await execution.verify?.(db, schema, work.runId);
    if (expected === 'verified') {
      assert.equal(restarted, !execution.baseline);
      const output = async () => (await run()).steps.find(step => step.stepId === 'execute').output;
      assert.deepEqual(JSON.parse((await output()).result), outcome);
      assert.deepEqual(
        outcome.acknowledgments.map(a => a.actor),
        ['delivery-01', 'finance-01'],
      );
      if (scenario === 'combined')
        assert.deepEqual(
          outcome.approvals.map(a => a.actor),
          ['pricing-01', 'legal-01', 'finance-01'],
        );
      if (scenario === 'retry') assert.equal(outcome.approvals.filter(a => a.attempt === 2).length, 3);
      assert.equal(outcome.handoffs.length, 2);
      await db.databaseAdmin.query(
        `UPDATE ${schema}.tf_workflow_runs SET input=jsonb_set(input,'{recordId}',to_jsonb($2::text)) WHERE id=$1`,
        [work.runId, randomUUID()],
      );
      assert.deepEqual(await output(), { withheld: 'source-access' });
    } else {
      assert.notEqual((await run()).status, 'completed');
      assert.ok(outcome.nextAction);
      if (scenario === 'missing-finance') {
        now += 300_000;
        await service.advance(work);
        assert.equal((await latest()).recipient, 'sales-01');
        now += 300_000;
        await service.advance(work);
        assert.equal((await latest()).recipient, 'sales-backup-01');
      }
      if (scenario === 'unknown') await service.advance(work);
      if (scenario === 'pending-legal') {
        binding.simulator = salesSandbox('combined', provider).simulator;
        for (let i = 0; i < 6 && (await run()).status !== 'completed'; i++) await service.advance(work);
        assert.equal((await run()).status, 'completed');
      }
    }
    const events = (await db.platform.query(`SELECT event FROM ${schema}.tf_sales_events ORDER BY id`)).rows.map(
      row => row.event,
    );
    const writes = events.filter(event => event.kind === 'attempt');
    assert.equal(writes.length, scenario === 'pending-legal' ? 1 : attempts);
    assert.equal(new Set(writes.map(event => event.operation)).size, writes.length ? 1 : 0);
    if (scenario === 'pending-legal') assert.ok(!outcome.events.some(event => event.kind === 'proposal'));
    if (scenario === 'revoked') assert.ok(!events.some(event => event.kind === 'acknowledgment'));
    if (expected === 'verified') assert.equal(events.filter(event => event.kind === 'order').length, 1);
  });

for (const [scenario, recipient] of [
  ['verified', null],
  ['editor', null],
  ['pending-editor', 'approver-01'],
  ['scheduled', 'manager-01'],
  ['withdrawn', 'people-01'],
  ['inactive', 'people-01'],
  ['unauthorized', 'access-01'],
  ['invited', 'access-01'],
  ['ordered', 'equipment-01'],
  ['duplicate', 'finance-01'],
  ['missing', 'manager-01'],
  ['stale', 'people-01'],
])
  installedCases(`installed employee: ${scenario}`, scenario === 'verified', async (t, execution) => {
    const { compiler, view, runtime, db, schema, w } = await install(t, 'employee-onboarding-1.0.0');
    const workflow = view.nodes.find(n => n.key === 'employee-onboarding-readiness');
    assert.ok(workflow?.resourceId && workflow.revision);
    const workflowId = workflow.resourceId;
    const local = employeeSandbox(w.id, scenario === 'missing' ? 'verified' : scenario);
    const binding = {
      workspaceId: w.id,
      installationId: view.id,
      userId: w.userId,
      providers: local.providers,
      executor: execution.initial,
    };
    let lost = false;
    let starts = 0;
    const service = handler =>
      createWorkflows(runtime, {
        installedAgent: handler,
        installedResultReadable,
        agentTasks: {
          async start() {
            starts++;
            assert.fail();
          },
          async result() {
            assert.fail();
          },
        },
      });
    const first = service(async input => {
      assert.deepEqual(await installedEmployee(runtime)(input), { status: 'failed' });
      assert.deepEqual(await installedEmployee(runtime, { ...binding, userId: randomUUID() })(input), {
        status: 'failed',
      });
      const result = await installedEmployee(runtime, binding)(input);
      if (!execution.baseline && (scenario === 'verified' || scenario === 'missing')) {
        lost = true;
        throw new Error('lost workflow acknowledgement');
      }
      return result;
    });
    const saved = (await first.list(w.id, w.userId)).find(item => item.id === workflowId);
    assert.equal(saved.enabled, false);
    assert.ok(!saved.sponsorMembershipId);
    await first.sponsorship(w.id, w.userId, workflowId, {
      sponsorMembershipId: w.membershipId,
      historyAudience: [w.membershipId],
    });
    await activate(first, w.id, w.userId, workflowId, workflow.revision, true);
    const tables = createTableService(runtime, { readableFiles: async () => new Set() }, commonCompatibility);
    const tableId = compiler.id('hires');
    const recordId = randomUUID();
    const values = Object.fromEntries(
      Object.entries(local.hire).map(([key, value]) => [compiler.fieldId('hires', key), { kind: 'text', value }]),
    );
    await tables.mutate(w.id, w.userId, {
      kind: 'create',
      tableId,
      recordId,
      values,
      revision: (await tables.describe(w.id, w.userId, { tableId })).revision,
    });
    await db.databaseAdmin.query(
      `UPDATE ${schema}.tf_workflow_triggers SET next_run_at=clock_timestamp() WHERE workflow_id=$1`,
      [workflowId],
    );
    await first.due(w.id);
    const run = async () => (await first.history(w.id, w.userId, workflowId)).runs[0];
    const work = { workspaceId: w.id, runId: (await run()).id };
    const terminal = recipient ? 'blocked' : 'completed';
    for (let i = 0; i < 30 && !lost && (await run()).status !== terminal; i++) await first.advance(work);
    if (lost) {
      if (scenario === 'missing') local.records.orientation.length = 0;
      const restarted = service(installedEmployee(runtime, { ...binding, executor: execution.replacement }));
      for (let i = 0; i < 10 && (await run()).status !== terminal; i++) await restarted.advance(work);
    }
    assert.equal(starts, 0);
    assert.equal((await run()).status, terminal);
    await execution.verify?.(db, schema, work.runId);
    const { rows } = await db.platform.query(
      `SELECT outcome FROM ${schema}.tf_employee_outcomes WHERE run_id=$1 AND record_id=$2 ORDER BY id`,
      [work.runId, recordId],
    );
    assert.equal(rows.length, lost ? 2 : 1);
    const outcome = rows.at(-1).outcome;
    if (lost) {
      assert.equal(rows[0].outcome.status, 'verified');
      assert.deepEqual(
        local.effects,
        execution.initial?.kind === 'external'
          ? ['hris', 'access', 'finance', 'equipment', 'orientation']
          : ['hris', 'access', 'equipment', 'finance', 'orientation'],
      );
      assert.equal(
        (await db.platform.query(`SELECT operation FROM ${schema}.tf_employee_claims WHERE run_id=$1`, [work.runId]))
          .rowCount,
        5,
      );
    }
    if (recipient) {
      assert.equal(outcome.status, 'blocked');
      assert.equal(outcome.recipient, recipient);
      assert.ok(outcome.backup && outcome.nextAction);
      if (scenario === 'scheduled') assert.ok(outcome.proofs.some(proof => proof.state === 'configured'));
      if (scenario === 'pending-editor') assert.ok(!local.effects.includes('access'));
      assert.ok(outcome.deadlineSeconds > 0);
      if (['withdrawn', 'stale'].includes(scenario)) assert.deepEqual(local.effects, []);
      if (scenario === 'unauthorized') assert.ok(!local.effects.includes('access'));
    } else {
      assert.equal(outcome.proofs.length, 6);
      if (scenario === 'editor') assert.equal(outcome.authority.actor, 'approver-01');
      const output = async () => (await run()).steps.find(step => step.stepId === 'readiness').output;
      assert.deepEqual(JSON.parse((await output()).result), outcome);
      await db.databaseAdmin.query(
        `UPDATE ${schema}.tf_workflow_runs SET input=jsonb_set(input,'{recordId}',to_jsonb($2::text)) WHERE id=$1`,
        [work.runId, randomUUID()],
      );
      assert.deepEqual(await output(), { withheld: 'source-access' });
    }
    t.diagnostic(JSON.stringify({ scenario, effects: local.effects, evidence: rows }));
  });

for (const scenario of [
  'missing',
  'verified',
  'permission',
  'approval',
  'payment',
  'campaign-held',
  'campaign-paid',
  'refund-unknown',
])
  installedCases(`installed support: ${scenario}`, scenario === 'verified', async (t, execution) => {
    const missing = scenario === 'missing';
    const { compiler, view, pkg, runtime, db, schema, w, team } = await install(t, 'support-desk-1.2.0');
    const workflow = view.nodes.find(n => n.key === 'support-desk-triage');
    assert.ok(workflow?.resourceId && workflow.revision);
    const workflowId = workflow.resourceId;
    const local = sandbox('refund', w.id);
    if (scenario.startsWith('campaign-')) {
      const scope = {
        parent: randomUUID(),
        child: randomUUID(),
        operation: 'publish:brief-1',
        campaign: view.id,
        sponsor: w.membershipId,
      };
      await runtime.transaction(w.id, commonCompatibility, async tx => {
        assert.ok(await campaignSpend(tx, scope, { kind: 'reserve', cents: 4000 }));
        if (scenario === 'campaign-paid')
          assert.ok(await campaignSpend(tx, scope, { kind: 'settled', cents: 4000, reference: 'ledger:post-1' }));
      });
    }
    local.enabled = true;
    if (scenario !== 'approval') local.approve('finance-01');
    if (scenario === 'permission') local.canResolve = false;
    if (scenario === 'payment') local.payment = 'failed';
    const binding = {
      workspaceId: w.id,
      installationId: view.id,
      userId: w.userId,
      providers:
        scenario === 'refund-unknown'
          ? {
              ...local.providers,
              async postRefund() {
                throw new Error('lost payment response');
              },
            }
          : local.providers,
      executor: execution.initial,
    };
    let starts = 0;
    const service = handler =>
      createWorkflows(runtime, {
        installedAgent: handler,
        installedResultReadable,
        agentTasks: {
          async start() {
            starts++;
            assert.fail('unexpected model');
          },
          async result() {
            assert.fail();
          },
        },
      });
    let lost = false;
    const first = service(async input => {
      assert.deepEqual(await installedSupport(runtime)(input), { status: 'failed' });
      assert.deepEqual(await installedSupport(runtime, { ...binding, userId: randomUUID() })(input), {
        status: 'failed',
      });
      const result = await installedSupport(runtime, binding)(input);
      if (!execution.baseline && !lost && (missing || scenario === 'verified')) {
        lost = true;
        throw new Error('lost workflow acknowledgement');
      }
      return result;
    });
    await first.sponsorship(w.id, w.userId, workflow.resourceId, {
      sponsorMembershipId: w.membershipId,
      historyAudience: [w.membershipId],
    });
    await activate(first, w.id, w.userId, workflow.resourceId, workflow.revision, true);
    const tables = createTableService(runtime, { readableFiles: async () => new Set() }, commonCompatibility);
    const tableId = compiler.id('tickets');
    const values = compiler.rows(pkg.resources.find(r => r.key === 'receipt-ticket'));
    for (const [key, value] of Object.entries(local.ticket)) {
      const field = compiler.table('tickets').fields.find(f => f.key === key);
      assert.ok(field);
      values[compiler.fieldId('tickets', key)] =
        field.kind === 'single-select'
          ? { kind: field.kind, optionId: compiler.optionId('tickets', key, String(value)) }
          : { kind: field.kind, value: field.kind === 'numeric' ? String(value) : value };
    }
    const recordId = randomUUID();
    await tables.mutate(w.id, w.userId, {
      kind: 'create',
      tableId,
      recordId,
      values,
      revision: (await tables.describe(w.id, w.userId, { tableId })).revision,
    });
    await db.databaseAdmin.query(
      `UPDATE ${schema}.tf_workflow_triggers SET next_run_at=clock_timestamp() WHERE workflow_id=$1`,
      [workflow.resourceId],
    );
    await first.due(w.id);
    const runs = async () => (await first.history(w.id, w.userId, workflowId)).runs;
    const work = { workspaceId: w.id, runId: (await runs())[0].id };
    for (let i = 0; i < 30 && !lost; i++) {
      await first.advance(work);
      if (['blocked', 'completed'].includes((await runs())[0].status)) break;
    }
    const spending = await db.platform.query(
      `SELECT state,held,settled FROM ${schema}.tf_shared_spend WHERE parent=$1 ORDER BY id`,
      [work.runId],
    );
    if (scenario === 'refund-unknown') {
      assert.equal((await runs())[0].status, 'blocked');
      assert.deepEqual(local.effects, []);
      assert.deepEqual(spending.rows.at(-1), { state: 'unknown', held: 2500, settled: 0 });
      return;
    }
    if (!missing && scenario !== 'verified') {
      assert.equal(spending.rowCount, 0);
      if (scenario.startsWith('campaign-')) assert.equal((await runs())[0].error, 'refund-spending-limit');
      if (scenario.startsWith('campaign-'))
        assert.equal(
          (await db.platform.query(`SELECT 1 FROM ${schema}.tf_support_claims WHERE run_id=$1`, [work.runId])).rowCount,
          0,
        );
      assert.equal((await runs())[0].status, 'blocked');
      assert.deepEqual(local.effects, []);
      const { rows } = await db.platform.query(`SELECT outcome FROM ${schema}.tf_support_outcomes WHERE run_id=$1`, [
        work.runId,
      ]);
      assert.equal(rows[0].outcome.status, scenario === 'approval' ? 'waiting' : 'blocked');
      assert.equal(rows[0].outcome.recipient, scenario === 'permission' ? 'access-01' : 'finance-01');
      return;
    }
    assert.deepEqual(spending.rows, [
      { state: 'reserve', held: 2500, settled: 0 },
      { state: 'settled', held: 0, settled: 2500 },
    ]);
    assert.deepEqual(local.effects, ['refund', 'resolve', 'send']);
    assert.equal(lost, !execution.baseline);
    const sent = missing ? local.outbox.pop() : local.outbox[0];
    assert.ok(sent);
    const restarted = service(installedSupport(runtime, { ...binding, executor: execution.replacement }));
    const terminal = missing ? 'blocked' : 'completed';
    for (let i = 0; i < 10 && (await runs())[0].status !== terminal; i++) await restarted.advance(work);
    assert.equal(starts, 0);
    assert.equal((await runs())[0].status, terminal);
    await execution.verify?.(db, schema, work.runId);
    assert.deepEqual(local.effects, ['refund', 'resolve', 'send']);
    const evidence = await db.platform.query(
      `SELECT outcome FROM ${schema}.tf_support_outcomes WHERE run_id=$1 AND record_id=$2 ORDER BY id`,
      [work.runId, recordId],
    );
    assert.deepEqual(evidence.rows[0].outcome, {
      status: 'verified',
      sentRecord: sent.id,
      caseRecord: local.case.id,
      refundRecord: local.ledger[0].id,
    });
    if (missing) {
      assert.equal(evidence.rows[1].outcome.status, 'blocked');
      assert.equal(evidence.rows[1].outcome.recipient, 'support-01');
      assert.ok(evidence.rows[1].outcome.deadlineSeconds > 0);
    } else {
      assert.equal(evidence.rows.length, execution.baseline ? 1 : 2);
      assert.deepEqual(evidence.rows.at(-1).outcome, evidence.rows[0].outcome);
      const output = async () => (await runs())[0].steps.find(step => step.stepId === 'triage').output;
      assert.deepEqual(JSON.parse((await output()).result), evidence.rows.at(-1).outcome);
      const detail = await first.runDetail(w.id, w.userId, workflowId, work.runId);
      assert.deepEqual(detail.run.steps, (await runs())[0].steps);
      const receipt = await output();
      const readable = membershipId =>
        runtime.transaction(w.id, commonCompatibility, tx =>
          installedResultReadable(tx, { kind: 'human', membershipId, userId: w.userId }, work.runId, 'triage', receipt),
        );
      assert.equal(await readable(w.membershipId), true);
      assert.equal(await readable(randomUUID()), false);
      await db.databaseAdmin.query(
        `UPDATE ${schema}.tf_workflow_runs SET input=jsonb_set(input,'{recordId}',to_jsonb($2::text)) WHERE id=$1`,
        [work.runId, randomUUID()],
      );
      assert.deepEqual(await output(), { withheld: 'source-access' });
      await db.databaseAdmin.query(
        `UPDATE ${schema}.tf_workflow_runs SET input=jsonb_set(input,'{recordId}',to_jsonb($2::text)) WHERE id=$1`,
        [work.runId, recordId],
      );
      assert.equal(await readable(w.membershipId), true);
      await db.databaseAdmin.query(`UPDATE ${schema}.tf_memberships SET role='member' WHERE id=$1`, [w.membershipId]);
      await db.databaseAdmin.query(
        `INSERT INTO ${schema}.tf_table_person_grants(membership_id,asset_id,permission) VALUES($1,$2,'table.row.read') ON CONFLICT DO NOTHING`,
        [w.membershipId, tableId],
      );
      assert.equal(await readable(w.membershipId), true);
      for (const grants of ['tf_grants', 'tf_table_person_grants'])
        await db.databaseAdmin.query(
          `DELETE FROM ${schema}.${grants} WHERE asset_id IN ($1,$2) AND permission LIKE 'table.%'`,
          [tableId, team],
        );
      assert.equal(await readable(w.membershipId), false);
    }
    t.diagnostic(JSON.stringify({ effects: local.effects, evidence: evidence.rows }));
  });
