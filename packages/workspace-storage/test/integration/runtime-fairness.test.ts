import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { test, type TestContext } from 'node:test';
import { commonCompatibility, createWorkspaceRuntime, StorageUnavailableError } from '../../src/runtime.ts';
import { fixture } from './fixture.ts';

async function setup(t: TestContext, settings: Partial<Parameters<typeof createWorkspaceRuntime>[0]> = {}) {
  const db = await fixture();
  t.after(() => db.close());
  const busy = await db.create();
  const quiet = await db.create();
  let background = false;
  const runtime = createWorkspaceRuntime({
    maxPools: 2,
    connectionsPerPool: 2,
    maxConcurrentTransactions: 4,
    maxQueue: 20,
    waitTimeoutMs: 400,
    connectionTimeoutMs: 400,
    replicaCount: 1,
    reservedConnections: 0,
    databaseConnectionBudget: 10,
    background: () => background,
    resolveCredential: async id => ({
      workspaceId: id,
      generation: 1,
      connectionString: db.login(id === busy.id ? busy : quiet),
    }),
    ...settings,
  });
  const releases: (() => void)[] = [];
  t.after(async () => {
    for (const release of releases) release();
    await runtime.close();
  });
  const run = <T>(id: string, operation: () => Promise<T>, job = false) => {
    background = job;
    try {
      return runtime.transaction(id, commonCompatibility, operation);
    } finally {
      background = false;
    }
  };
  const hold = async (id: string, job = false) => {
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    releases.push(release.resolve);
    const done = run(
      id,
      async () => {
        entered.resolve();
        await release.promise;
      },
      job,
    );
    await entered.promise;
    return { release: release.resolve, done };
  };
  const checkMember = (id: string, job = false) => {
    background = job;
    try {
      return runtime.hasCurrentMember(id, randomUUID());
    } finally {
      background = false;
    }
  };
  return { runtime, busy, quiet, run, hold, checkMember };
}

const timedOut = (error: unknown) => error instanceof StorageUnavailableError && error.code === 'wait_timeout';

test('a workspace waiting for its own connections leaves room for other workspaces', { timeout: 20000 }, async t => {
  const { runtime, busy, quiet, run, hold } = await setup(t, { connectionTimeoutMs: 1500 });
  const held = [await hold(busy.id), await hold(busy.id)];
  const waiting = Array.from({ length: 6 }, () =>
    assert.rejects(
      run(busy.id, async () => 'late'),
      timedOut,
    ),
  );
  await delay(50);
  assert.equal(await run(quiet.id, async () => 'answered'), 'answered');
  assert.equal(runtime.stats().activeTransactions, 2);
  await Promise.all(waiting);
  for (const item of held) item.release();
  await Promise.all(held.map(item => item.done));
  assert.equal(await run(busy.id, async () => 'recovered'), 'recovered');
  assert.deepEqual(
    { active: runtime.stats().activeTransactions, queued: runtime.stats().queuedTransactions },
    { active: 0, queued: 0 },
  );
});

test('jobs waiting for a job slot do not hold connections a request needs', { timeout: 20000 }, async t => {
  const { busy, quiet, run, hold } = await setup(t, { maxBackgroundTransactions: 1 });
  const job = await hold(quiet.id, true);
  const jobs = [run(busy.id, async () => 'job', true), run(busy.id, async () => 'job', true)];
  await delay(50);
  assert.equal(await run(busy.id, async () => 'request'), 'request');
  job.release();
  assert.deepEqual(await Promise.all(jobs), ['job', 'job']);
});

test('requests of a busy workspace keep their order once it has a free connection', { timeout: 20000 }, async t => {
  const { busy, quiet, run, hold } = await setup(t, {
    maxConcurrentTransactions: 2,
    waitTimeoutMs: 3000,
    connectionTimeoutMs: 3000,
  });
  const first = await hold(busy.id);
  const second = await hold(busy.id);
  const order: string[] = [];
  const note = (name: string) => async () => {
    order.push(name);
    await delay(20);
  };
  const waiting = [run(busy.id, note('busy')), run(quiet.id, note('quiet'))];
  first.release();
  await waiting[0];
  second.release();
  await Promise.all(waiting);
  assert.deepEqual(order, ['busy', 'quiet']);
});

test('a job checks membership while a request of its workspace waits for a slot', { timeout: 20000 }, async t => {
  const { busy, quiet, run, hold, checkMember } = await setup(t, {
    maxConcurrentTransactions: 2,
    reservedBackgroundTransactions: 0,
    waitTimeoutMs: 3000,
  });
  const held = [await hold(busy.id), await hold(quiet.id)];
  const request = run(busy.id, async () => 'request');
  assert.equal(await Promise.race([checkMember(busy.id, true), delay(1500, 'still waiting')]), false);
  for (const item of held) item.release();
  assert.equal(await request, 'request');
});

test('membership checks do not use up the request queue', { timeout: 20000 }, async t => {
  const { runtime, busy, run, hold, checkMember } = await setup(t, {
    maxQueue: 1,
    waitTimeoutMs: 5000,
    connectionTimeoutMs: 5000,
  });
  const held = [await hold(busy.id), await hold(busy.id)];
  const checks = [checkMember(busy.id), checkMember(busy.id)];
  await delay(200);
  assert.equal(runtime.stats().queuedTransactions, 0);
  const request = run(busy.id, async () => 'request');
  await delay(50);
  for (const item of held) item.release();
  assert.equal(await request, 'request');
  assert.deepEqual(await Promise.all(checks), [false, false]);
});
