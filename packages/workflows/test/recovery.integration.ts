import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { after, before, test } from 'node:test';
import { SnippetBusy, SnippetRefused } from '@tulipfarm/workflow-snippets/protocol';
import { createWorkspaceRuntime } from '@tulipfarm/workspace-storage/runtime';
import { fixture } from '../../workspace-storage/test/integration/fixture.ts';
import { workspaceTableMigrations } from '../../workspaces/src/table-migrations.ts';
import { createWorkflows } from '../src/service.ts';
import { activate } from './commands.fixture.ts';

let db, w, runtime, service, sql;
let sandbox: 'ok' | 'busy' | 'refuse' | 'unreachable' | 'pending' | 'broken' | 'crash' | 'lost' = 'ok';
let beforeStart: (runId: string) => Promise<void> = async () => {};
const ran: unknown[] = [];
const attempts: boolean[] = [];
const released: string[] = [];

before(async () => {
  db = await fixture();
  await db.platform.query(`SET search_path TO app; DROP TABLE IF EXISTS app.accounts;
${await readFile(new URL('../../../apps/database/migrations/0001_baseline.sql', import.meta.url), 'utf8')}`);
  w = await db.create(await workspaceTableMigrations());
  runtime = createWorkspaceRuntime({
    replicaCount: 1,
    reservedConnections: 2,
    databaseConnectionBudget: 20,
    resolveCredential: async id => ({ workspaceId: id, generation: 1, connectionString: db.login(w) }),
  });
  sql = async (text: string, values: unknown[] = []) =>
    (await db.platform.query(text.replaceAll('@', `"${w.names.schema}".`), values)).rows;
  service = createWorkflows(runtime, {
    snippets: {
      release: async job => void released.push(`${job.runId}/${job.revision}/${job.stepId}`),
      submit: async (job, attempt) => {
        attempts.push(attempt.started);
        if (sandbox === 'lost') return { kind: 'failed', error: 'interrupted' };
        if (sandbox === 'crash') {
          await beforeStart(job.runId);
          await attempt.starting();
          ran.push(job.input);
          throw new Error('worker lost');
        }
        if (sandbox === 'refuse') throw new SnippetRefused('sandbox-400');
        if (sandbox === 'busy') throw new SnippetBusy();
        if (sandbox === 'unreachable') throw new Error('offline');
        if (sandbox === 'pending') return { kind: 'pending' };
        if (sandbox === 'broken') return { kind: 'failed', error: 'execution-failed' };
        ran.push(job.input);
        return { kind: 'completed', output: { ok: true } };
      },
    },
    slackActions: {
      workflow: async () => {
        throw new Error('unused');
      },
    },
  });
});
after(async () => {
  await runtime?.close();
  await db?.close();
});

const code = {
  id: 'code',
  kind: 'code',
  language: 'javascript',
  source: 'return input',
  input: { kind: 'input', path: [] },
};
const eventTrigger = { id: 'signal', kind: 'event', name: 'signal' };
const hourly = { id: 'hourly', kind: 'interval', minutes: 60 };

async function create(triggers: unknown[] = [eventTrigger], steps: unknown[] = [code]) {
  const id = randomUUID(),
    revision = randomUUID();
  await service.save(w.id, w.userId, id, {
    revision,
    expectedRevision: null,
    definition: { version: 1, name: 'Recovery', triggers, steps },
  });
  await activate(service, w.id, w.userId, id, revision, true);
  return { id, revision };
}
const signal = (id: string, input: unknown = {}) =>
  service.event(w.id, w.userId, id, 'signal', { requestId: randomUUID(), input }).then(result => result.runId);
async function finish(runId: string) {
  for (let index = 0; index < 20; index++) {
    const progress = await service.advance({ workspaceId: w.id, runId });
    if (progress.kind !== 'continue') return progress.kind;
  }
  throw new Error('run did not settle');
}
async function sweep() {
  const work = await service.due(w.id);
  for (const item of work) await finish(item.runId);
  return work.map(item => item.runId);
}
const run = async (id: string) => (await sql('SELECT * FROM @tf_workflow_runs WHERE id=$1', [id]))[0];
const recovery = async (id: string) =>
  (
    await sql(
      'SELECT *,EXTRACT(EPOCH FROM next_attempt_at-clock_timestamp())/60 AS minutes FROM @tf_workflow_recoveries WHERE workflow_id=$1',
      [id],
    )
  )[0];
const dueNow = (id: string) =>
  sql(`UPDATE @tf_workflow_recoveries SET next_attempt_at=clock_timestamp()-interval '1 second' WHERE workflow_id=$1`, [
    id,
  ]);
const current = async (id: string) => (await service.list(w.id, w.userId)).find(item => item.id === id);
const inbox = async (id: string) => (await service.inboxItems(w.id, w.userId)).filter(item => item.workflowId === id);
const off = async (id: string) => {
  const workflow = await current(id);
  if (workflow.enabled) await activate(service, w.id, w.userId, id, workflow.revision, false);
};

test('a refused step recovers from the first failure, backs off and never switches the workflow off', async () => {
  sandbox = 'refuse';
  const { id } = await create();
  const first = await signal(id, { n: 1 });
  assert.equal(await finish(first), 'done');
  assert.equal((await run(first)).error, 'snippet-runner-unavailable');
  assert.equal((await run(first)).recovery_state, 'failed');
  assert.ok(Math.abs((await recovery(id)).minutes - 1) < 0.2);
  assert.equal((await current(id)).enabled, true);
  assert.equal((await current(id)).recovery.status, 'recovering');
  assert.deepEqual(await inbox(id), []);
  assert.deepEqual(await sweep(), []);
  for (const minutes of [5, 15, 30, 60, 60]) {
    await dueNow(id);
    assert.equal((await sweep()).length, 1);
    assert.ok(Math.abs((await recovery(id)).minutes - minutes) < 0.2);
  }
  assert.equal((await current(id)).enabled, true);
  sandbox = 'ok';
  await dueNow(id);
  await sweep();
  assert.equal((await recovery(id)).outcome, 'succeeded');
  assert.equal(ran.length, 1);
  assert.deepEqual(ran.pop(), { n: 1 });
  assert.equal((await current(id)).recovery.status, 'recovered');
  await off(id);
});

test('events during an outage are held, then run once each in order with the original input', async () => {
  sandbox = 'refuse';
  const { id } = await create();
  await finish(await signal(id, { n: 0 }));
  const held = [];
  for (const n of [1, 2, 3, 4, 5, 6]) held.push(await signal(id, { n }));
  for (const runId of held) {
    assert.equal(await finish(runId), 'done');
    assert.equal((await run(runId)).status, 'queued');
  }
  assert.deepEqual(await sweep(), []);
  assert.equal((await current(id)).recovery.waiting, 7);
  sandbox = 'ok';
  ran.length = 0;
  await dueNow(id);
  await sweep();
  assert.equal((await current(id)).recovery.status, 'catching-up');
  await sweep();
  await sweep();
  assert.deepEqual(
    ran,
    [0, 1, 2, 3, 4, 5, 6].map(n => ({ n })),
  );
  await sweep();
  assert.equal(ran.length, 7);
  assert.equal((await run(await signal(id))).recovery_state, null);
  await off(id);
});

test('held events stop at 1,000 and at 7 days with a recorded skip', async () => {
  sandbox = 'refuse';
  const { id } = await create();
  await finish(await signal(id));
  const old = await signal(id);
  await sql(`UPDATE @tf_workflow_runs SET created_at=clock_timestamp()-interval '8 days' WHERE id=$1`, [old]);
  await sweep();
  assert.equal((await run(old)).status, 'skipped');
  assert.equal((await run(old)).error, 'recovery-limit');
  const sample = await signal(id);
  await sql(
    `INSERT INTO @tf_workflow_runs (id,workflow_id,revision,request_key,membership_id,input,sponsorship_id,recovery_state) SELECT gen_random_uuid(),workflow_id,revision,'event:fill:'||n,membership_id,input,sponsorship_id,'held' FROM @tf_workflow_runs,generate_series(1,999) n WHERE id=$1`,
    [sample],
  );
  assert.equal((await run(await signal(id))).error, 'recovery-limit');
  await off(id);
  assert.equal(
    (await sql(`SELECT 1 FROM @tf_workflow_runs WHERE workflow_id=$1 AND recovery_state IS NOT NULL`, [id])).length,
    0,
  );
  assert.equal((await run(sample)).error, 'workflow-disabled');
  assert.equal((await recovery(id)).outcome, 'stopped');
});

test('a code step waits up to 30 minutes for a free sandbox, then fails as unavailable', async () => {
  const { id } = await create();
  const step = async (runId: string) =>
    (
      await sql(
        'SELECT status,output,EXTRACT(EPOCH FROM (due_at-clock_timestamp()))::float8 AS remaining FROM @tf_workflow_steps WHERE run_id=$1',
        [runId],
      )
    )[0];
  const left = (runId: string, seconds: number) =>
    sql(`UPDATE @tf_workflow_steps SET due_at=clock_timestamp()+make_interval(secs=>$2) WHERE run_id=$1`, [
      runId,
      seconds,
    ]);
  sandbox = 'busy';
  const queued = await signal(id);
  assert.equal(await finish(queued), 'wait');
  assert.deepEqual((await step(queued)).output, { waitingForSandbox: true });
  assert.ok((await step(queued)).remaining > 1700);
  await left(queued, 30);
  assert.equal(await finish(queued), 'wait');
  assert.ok((await step(queued)).remaining <= 30);
  sandbox = 'ok';
  assert.equal(await finish(queued), 'done');
  assert.equal((await run(queued)).status, 'completed');
  assert.deepEqual((await step(queued)).output, { ok: true });
  sandbox = 'busy';
  const starved = await signal(id);
  assert.equal(await finish(starved), 'wait');
  await left(starved, -1);
  assert.equal(await finish(starved), 'done');
  assert.equal((await run(starved)).error, 'snippet-runner-unavailable');
  await off(id);
});

test('an unreachable sandbox is retried while a new machine can start; accepted code that never finishes is the step fault', async () => {
  const { id } = await create();
  sandbox = 'unreachable';
  const lost = await signal(id);
  assert.equal(await finish(lost), 'wait');
  await sql(`UPDATE @tf_workflow_steps SET due_at=clock_timestamp()+interval '180 seconds' WHERE run_id=$1`, [lost]);
  assert.equal(await finish(lost), 'wait');
  await sql(`UPDATE @tf_workflow_steps SET due_at=clock_timestamp()+interval '59 seconds' WHERE run_id=$1`, [lost]);
  assert.equal(await finish(lost), 'done');
  assert.equal((await run(lost)).error, 'snippet-runner-unavailable');
  assert.equal((await recovery(id)).ended_at, null);
  const late = await create();
  const started = await signal(late.id);
  assert.equal(await finish(started), 'wait');
  await sql(`UPDATE @tf_workflow_steps SET due_at=clock_timestamp()+interval '100 seconds' WHERE run_id=$1`, [started]);
  sandbox = 'ok';
  assert.equal(await finish(started), 'done');
  assert.equal((await run(started)).status, 'completed');
  assert.equal(await recovery(late.id), undefined);
  await off(late.id);
  await off(id);
  const slow = await create();
  sandbox = 'pending';
  const accepted = await signal(slow.id);
  assert.equal(await finish(accepted), 'wait');
  sandbox = 'unreachable';
  await sql(`UPDATE @tf_workflow_steps SET due_at=clock_timestamp()+interval '100 seconds' WHERE run_id=$1`, [
    accepted,
  ]);
  assert.equal(await finish(accepted), 'wait');
  await sql(`UPDATE @tf_workflow_steps SET due_at=clock_timestamp()-interval '1 second' WHERE run_id=$1`, [accepted]);
  await finish(accepted);
  assert.equal((await run(accepted)).error, 'snippet-runner-deadline');
  assert.equal(await recovery(slow.id), undefined);
  await off(slow.id);
});

test('a broken step still switches off after 3 failures and an outage does not count toward them', async () => {
  const { id } = await create();
  sandbox = 'broken';
  await finish(await signal(id));
  await finish(await signal(id));
  sandbox = 'refuse';
  await finish(await signal(id));
  assert.equal((await current(id)).enabled, true);
  sandbox = 'broken';
  await dueNow(id);
  await sweep();
  assert.equal((await current(id)).enabled, false);
  assert.equal((await current(id)).disabledReason, 'consecutive-failures');
  assert.equal((await recovery(id)).ended_at !== null, true);
  assert.deepEqual(await sweep(), []);
});

test('a missed schedule fires once after recovery', async () => {
  sandbox = 'refuse';
  const { id } = await create([hourly]);
  const makeDue = () =>
    sql(`UPDATE @tf_workflow_triggers SET next_run_at=clock_timestamp()-interval '5 hours' WHERE workflow_id=$1`, [id]);
  await makeDue();
  await sweep();
  assert.equal((await current(id)).recovery.status, 'recovering');
  await makeDue();
  for (let index = 0; index < 3; index++) assert.deepEqual(await sweep(), []);
  sandbox = 'ok';
  ran.length = 0;
  await dueNow(id);
  for (let index = 0; index < 4; index++) await sweep();
  assert.equal(ran.length, 2);
  assert.equal((await recovery(id)).outcome, 'succeeded');
  await off(id);
});

test('a run with an unconfirmed Slack send is never repeated and is listed to check', async () => {
  sandbox = 'ok';
  const { id } = await create([eventTrigger], [code]);
  const risky = await signal(id);
  sandbox = 'pending';
  await finish(risky);
  await sql(
    `UPDATE @tf_workflow_revisions SET definition=jsonb_set(definition,'{steps}',$2::jsonb) WHERE workflow_id=$1`,
    [
      id,
      JSON.stringify([
        { id: 'code', kind: 'slack-message', destinationId: randomUUID(), text: { kind: 'literal', value: 'hello' } },
      ]),
    ],
  );
  const uncertain = createWorkflows(runtime, {
    slackActions: {
      workflow: async (_workspace, _run, _step, actionId) => ({
        id: actionId,
        status: 'unknown',
        expiresAt: new Date(Date.now() + 60000).toISOString(),
        nextAttemptAt: new Date(Date.now() + 60000).toISOString(),
      }),
    },
  });
  await uncertain.advance({ workspaceId: w.id, runId: risky });
  assert.equal((await run(risky)).error, 'slack-action-unknown');
  assert.equal((await run(risky)).recovery_state, 'unsafe');
  await dueNow(id);
  assert.deepEqual(await sweep(), []);
  assert.deepEqual(
    (await current(id)).recovery.check.map(item => item.runId),
    [risky],
  );
  assert.equal((await recovery(id)).outcome, 'released');
  await off(id);
});

test('code that started is never repeated, whatever became of its machine', async () => {
  const { id } = await create();
  sandbox = 'crash';
  ran.length = attempts.length = released.length = 0;
  const risky = await signal(id, { n: 1 });
  assert.equal(await finish(risky), 'wait');
  const [step] = await sql('SELECT output FROM @tf_workflow_steps WHERE run_id=$1', [risky]);
  assert.deepEqual(step.output, { accepted: true });
  assert.deepEqual(released, []);
  sandbox = 'lost';
  assert.equal(await finish(risky), 'done');
  assert.deepEqual(attempts, [false, true]);
  assert.equal((await run(risky)).error, 'snippet-interrupted');
  assert.equal((await run(risky)).recovery_state, 'unsafe');
  sandbox = 'ok';
  await dueNow(id);
  assert.deepEqual(await sweep(), []);
  assert.deepEqual(ran, [{ n: 1 }]);
  assert.deepEqual(
    (await current(id)).recovery.check.map(item => item.runId),
    [risky],
  );
  await off(id);
});

test('code starts for one worker only, and not after the run was cancelled', async () => {
  const { id, revision } = await create();
  sandbox = 'crash';
  ran.length = released.length = 0;
  const twice = await signal(id, { n: 1 });
  beforeStart = async runId => {
    beforeStart = async () => {};
    await service.advance({ workspaceId: w.id, runId });
  };
  assert.equal(await finish(twice), 'wait');
  assert.deepEqual(ran, [{ n: 1 }]);
  await service.cancel(w.id, w.userId, id, twice);
  assert.equal(await finish(twice), 'done');
  assert.deepEqual(released, [`${twice}/${revision}/code`]);
  ran.length = released.length = 0;
  const cancelled = await signal(id, { n: 2 });
  beforeStart = async runId => service.cancel(w.id, w.userId, id, runId);
  assert.equal(await finish(cancelled), 'done');
  beforeStart = async () => {};
  assert.deepEqual(ran, []);
  assert.deepEqual([...new Set(released)], [`${cancelled}/${revision}/code`]);
  await off(id);
});

test('a start after a wait for a sandbox gets the normal time limit', async () => {
  const { id } = await create();
  const due = async (runId: string) =>
    (
      await sql(
        'SELECT EXTRACT(EPOCH FROM due_at-clock_timestamp())/60 AS minutes FROM @tf_workflow_steps WHERE run_id=$1',
        [runId],
      )
    )[0].minutes;
  sandbox = 'busy';
  const waited = await signal(id);
  assert.equal(await finish(waited), 'wait');
  assert.ok((await due(waited)) > 29);
  sandbox = 'crash';
  assert.equal(await finish(waited), 'wait');
  const minutes = await due(waited);
  assert.ok(minutes > 4 && minutes <= 5);
  await service.cancel(w.id, w.userId, id, waited);
  await off(id);
});

test('one Inbox item appears after an hour and closes itself', async () => {
  sandbox = 'refuse';
  const { id } = await create();
  const first = await signal(id);
  await finish(first);
  await sql(`UPDATE @tf_workflow_recoveries SET started_at=started_at-interval '61 minutes' WHERE workflow_id=$1`, [
    id,
  ]);
  await sweep();
  let items = await inbox(id);
  assert.deepEqual(
    items.map(item => item.runId),
    [first],
  );
  assert.match(items[0].summary, /You do not need to do anything/);
  await dueNow(id);
  await sweep();
  items = await inbox(id);
  assert.deepEqual(
    items.map(item => item.runId),
    [first],
  );
  sandbox = 'ok';
  await dueNow(id);
  await sweep();
  assert.deepEqual(await inbox(id), []);
  await off(id);
});

test('editing and activating during an outage keeps the waiting events', async () => {
  sandbox = 'refuse';
  const { id, revision } = await create([eventTrigger, hourly]);
  await finish(await signal(id, { n: 0 }));
  await signal(id, { n: 1 });
  const next = randomUUID();
  await service.save(w.id, w.userId, id, {
    revision: next,
    expectedRevision: revision,
    definition: { version: 1, name: 'Edited', triggers: [eventTrigger, hourly], steps: [code] },
  });
  sandbox = 'ok';
  ran.length = 0;
  await activate(service, w.id, w.userId, id, next, true);
  for (let index = 0; index < 3; index++) await sweep();
  assert.deepEqual(ran, [{ n: 0 }, { n: 1 }]);
  await off(id);
});

test('the one-time trial turns an outage-disabled workflow on, and off again if it still fails', async () => {
  for (const state of ['ok', 'broken'] as const) {
    sandbox = 'ok';
    const { id } = await create([hourly]);
    const [{ membership_id, sponsorship_id, revision }] = await sql(
      'SELECT sponsor_membership_id AS membership_id,sponsorship_id,active_revision AS revision FROM @tf_workflows WHERE id=$1',
      [id],
    );
    const runId = randomUUID();
    await sql(
      `INSERT INTO @tf_workflow_runs (id,workflow_id,revision,request_key,membership_id,input,sponsorship_id,status,error,recovery_state) VALUES ($1,$2,$3,'schedule:old',$4,'{}',$5,'failed','snippet-runner-deadline','failed')`,
      [runId, id, revision, membership_id, sponsorship_id],
    );
    await sql('UPDATE @tf_workflows SET enabled=false WHERE id=$1', [id]);
    await sql(
      `INSERT INTO @tf_workflow_recoveries (workflow_id,error_code,first_run_id,trial,next_attempt_at) VALUES ($1,'snippet-runner-deadline',$2,true,clock_timestamp())`,
      [id, runId],
    );
    sandbox = state;
    await sweep();
    assert.equal((await current(id)).enabled, state === 'ok');
    assert.equal((await recovery(id)).outcome, state === 'ok' ? 'succeeded' : 'stopped');
    await off(id);
  }
});
