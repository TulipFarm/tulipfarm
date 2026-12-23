import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test, type TestContext } from 'node:test';
import { setTimeout as sleep } from 'node:timers/promises';
import Fastify from 'fastify';
import { SystemPackageError } from '@tulipfarm/agents/system-packages';
import { authConfig } from '../src/auth.ts';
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

async function approved(t: TestContext, subject: ReturnType<typeof installation>) {
  const app = Fastify();
  t.after(() => app.close());
  registerSystemPackages(app, {
    auth: { api: { getSession: async () => ({ user: { id: 'ada' }, session: { id: 'session' } }) } } as never,
    service: subject.service as never,
  });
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

test('the sweep finishes an interrupted install in one pass and leaves a waiting one for the next', async t => {
  const sweep = async (subject: ReturnType<typeof installation>) => {
    const app = Fastify();
    t.after(() => app.close());
    registerSystemPackageSweep(
      app,
      { query: async () => ({ rows: [{ workspace_id: workspaceId }] }) } as never,
      subject.service as never,
    );
    await app.ready();
  };
  const interrupted = installation(5);
  await sweep(interrupted);
  assert.equal(await until(() => interrupted.status() === 'completed', 1500), true, 'one sweep did not finish it');
  const waiting = installation(1, () => 'saved');
  await sweep(waiting);
  await until(() => waiting.state.resumes.length === 2, 1500);
  await sleep(800);
  assert.equal(waiting.state.resumes.length, 2);
});
