import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test, type TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import Fastify from 'fastify';
import { SystemPackageError } from '@tulipfarm/agents/system-packages';
import { authConfig } from '../src/auth.ts';
import { createInstallationRunner } from '../src/system-package-runner.ts';
import { registerSystemPackageSweep } from '../src/system-package-sweep.ts';
import { registerSystemPackages } from '../src/system-packages.ts';

const workspaceId = randomUUID();
const installationId = randomUUID();
const digest = 'a'.repeat(64);
type State = 'pending' | 'running' | 'saved' | 'completed' | 'blocked';

function installation(steps: number, onStep: (step: number, tries: number) => State | Error = () => 'completed') {
  const nodes = Array.from({ length: steps }, (_, index) => ({
    key: `step-${index}`,
    kind: 'agent',
    attempt: 0,
    title: `Step ${index}`,
    dependsOn: [],
    state: 'pending' as State,
    resourceId: null,
    revision: null,
    error: null,
    review: null,
    definition: null,
  }));
  const state = { version: 0, resumes: [] as number[], overlapping: false, tries: 0, active: false };
  const status = () =>
    nodes.every(node => node.state === 'completed')
      ? 'completed'
      : nodes.some(node => node.state === 'blocked')
        ? 'blocked'
        : 'running';
  const view = () => ({
    id: installationId,
    workspaceId,
    chatId: null,
    package: { name: 'planner', version: '1.0.0', title: 'Planner', description: 'Plans', license: 'MIT' },
    packageDigest: digest,
    inputDigest: digest,
    bindings: {},
    packageApproved: true,
    assets: [],
    version: state.version,
    status: status(),
    nodes: structuredClone(nodes),
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
  });
  const service = {
    read: async () => view(),
    approve: async () => {
      state.version++;
      return view();
    },
    pending: async () =>
      status() === 'running' ? [{ id: installationId, user_id: 'ada', version: state.version }] : [],
    resume: async (_workspace: string, user: string, id: string, input: { expectedVersion: number }) => {
      assert.equal(user, 'ada');
      assert.equal(id, installationId);
      if (state.active) state.overlapping = true;
      state.active = true;
      state.resumes.push(Date.now());
      await sleep(1);
      state.active = false;
      if (input.expectedVersion !== state.version) throw new SystemPackageError('installation-version-conflict');
      const index = nodes.findIndex(node => node.state !== 'completed');
      if (index < 0) return view();
      const next = onStep(index, ++state.tries);
      if (next instanceof Error) throw next;
      if (next === 'completed') state.tries = 0;
      nodes[index]!.state = next;
      state.version++;
      return view();
    },
  };
  return { service, state, status };
}

const until = async (done: () => boolean, ms: number) => {
  const end = Date.now() + ms;
  while (!done()) {
    if (Date.now() > end) return false;
    await sleep(10);
  }
  return true;
};

const workspacePool = (ids: string[]) =>
  ({
    query: async (sql: string, [after]: [string | null]) => ({
      rows: ids
        .toSorted()
        .filter(id => after === null || id > after)
        .slice(0, Number(/LIMIT (\d+)/.exec(sql)![1]))
        .map(id => ({ workspace_id: id })),
    }),
  }) as never;

async function approved(t: TestContext, subject: ReturnType<typeof installation>, swept = false) {
  const app = Fastify();
  t.after(() => app.close());
  const service = subject.service as never;
  const run = createInstallationRunner(app, service);
  registerSystemPackages(app, {
    auth: { api: { getSession: async () => ({ user: { id: 'ada' }, session: { id: 'session' } }) } } as never,
    service,
    run,
  });
  if (swept) registerSystemPackageSweep(app, workspacePool([workspaceId]), service, run);
  const approve = () =>
    app.inject({
      method: 'POST',
      url: `/workspaces/${workspaceId}/system-package-installations/${installationId}/approve`,
      headers: { origin: authConfig().webOrigin },
      payload: { packageDigest: digest, inputDigest: digest },
    });
  const response = await approve();
  assert.equal(response.statusCode, 200, response.body);
  return { app, approve };
}

test('an approved install runs its steps one straight after another', async t => {
  const subject = installation(8);
  await approved(t, subject);
  assert.equal(await until(() => subject.status() === 'completed', 1500), true, 'still unfinished after 1.5 seconds');
  assert.equal(subject.state.resumes.length, 8);
  assert.equal(subject.state.overlapping, false);
});

test('a step that waits for other work is checked again soon, less and less often', async t => {
  const subject = installation(2, (step, tries) => (step === 0 && tries < 4 ? 'saved' : 'completed'));
  await approved(t, subject);
  assert.equal(await until(() => subject.status() === 'completed', 6000), true, 'still unfinished after 6 seconds');
  const gaps = subject.state.resumes.slice(1).map((at, index) => at - subject.state.resumes[index]!);
  assert.equal(subject.state.resumes.length, 5);
  assert.ok(gaps[1]! >= 450 && gaps[2]! >= gaps[1]! * 1.5, `gaps were ${gaps.join(', ')} ms`);
});

test('a blocked or failing step stops the run instead of repeating it', async t => {
  const blocked = installation(3, step => (step === 1 ? 'blocked' : 'completed'));
  await approved(t, blocked);
  assert.equal(await until(() => blocked.status() === 'blocked', 1500), true);
  const failing = installation(3, step => (step === 1 ? new Error('database unavailable') : 'completed'));
  await approved(t, failing);
  await until(() => failing.state.resumes.length === 2, 1500);
  await sleep(800);
  assert.equal(blocked.state.resumes.length, 2);
  assert.equal(failing.state.resumes.length, 2);
});

test('approving again while an install runs never runs a step twice at once', async t => {
  const subject = installation(6);
  const { approve } = await approved(t, subject);
  await Promise.all([approve(), approve(), approve()]);
  assert.equal(await until(() => subject.status() === 'completed', 4000), true, 'still unfinished after 4 seconds');
  assert.equal(subject.state.overlapping, false);
});

test('closing the API stops an install that is waiting', async t => {
  const subject = installation(1, () => 'saved');
  const { app } = await approved(t, subject);
  assert.equal(await until(() => subject.state.resumes.length === 2, 1500), true);
  const started = Date.now();
  await app.close();
  assert.ok(Date.now() - started < 300);
  const resumed = subject.state.resumes.length;
  await sleep(1200);
  assert.equal(subject.state.resumes.length, resumed);
});

test('approving again while an install waits checks it once more, not over and over', async t => {
  const subject = installation(1, () => 'saved');
  const { approve } = await approved(t, subject);
  assert.equal(await until(() => subject.state.resumes.length === 3, 2500), true);
  await approve();
  await sleep(300);
  assert.equal(subject.state.resumes.length, 4);
});

test('approving during a step that then fails starts the install again', async t => {
  const subject = installation(2, (step, tries) => (step === 0 && tries < 3 ? 'saved' : 'completed'));
  const entered = Promise.withResolvers<void>();
  const held = Promise.withResolvers<void>();
  const { resume } = subject.service;
  let calls = 0;
  subject.service.resume = async (...input) => {
    if (++calls !== 3) return resume(...input);
    entered.resolve();
    await held.promise;
    throw new Error('database unavailable');
  };
  const { approve } = await approved(t, subject);
  await entered.promise;
  await approve();
  held.resolve();
  assert.equal(await until(() => subject.status() === 'completed', 1500), true, 'the approval was lost');
});

test('one sweep reaches every workspace, however many there are and however slow another install is', async t => {
  const ids = Array.from({ length: 250 }, () => randomUUID()).sort();
  const slow = Promise.withResolvers<void>();
  const last = installation(5);
  const first = installation(1);
  const subjectOf = (id: string) => (id === ids[0] ? first : id === ids.at(-1) ? last : null);
  const app = Fastify();
  t.after(() => {
    slow.resolve();
    return app.close();
  });
  const service = {
    pending: async (id: string) => (await subjectOf(id)?.service.pending()) ?? [],
    read: async (id: string) => subjectOf(id)!.service.read(),
    resume: async (id: string, ...rest: [string, string, { expectedVersion: number }]) => {
      if (id === ids[0]) await slow.promise;
      return subjectOf(id)!.service.resume(id, ...rest);
    },
  } as never;
  registerSystemPackageSweep(app, workspacePool(ids), service, createInstallationRunner(app, service));
  await app.ready();
  assert.equal(await until(() => last.status() === 'completed', 1500), true, 'the last workspace was not reached');
  assert.equal(first.status(), 'running');
});

test('the sweep keeps checking an install that waits for other work', async t => {
  const subject = installation(2, (step, tries) => (step === 0 && tries < 3 ? 'saved' : 'completed'));
  const app = Fastify();
  t.after(() => app.close());
  const service = subject.service as never;
  registerSystemPackageSweep(app, workspacePool([workspaceId]), service, createInstallationRunner(app, service));
  await app.ready();
  assert.equal(await until(() => subject.status() === 'completed', 4000), true, 'it waited for the next sweep');
});

test('a sweep and an approval never run the same step at once', async t => {
  const subject = installation(6);
  await approved(t, subject, true);
  assert.equal(await until(() => subject.status() === 'completed', 4000), true, 'still unfinished after 4 seconds');
  assert.equal(subject.state.overlapping, false);
});
