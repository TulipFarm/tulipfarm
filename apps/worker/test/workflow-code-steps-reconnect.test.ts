import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import type { ExecutionBackend, RunnableExecutionConfiguration } from '@tulipfarm/execution-contract';
import type { SnippetJob } from '@tulipfarm/workflow-snippets/protocol';
import { createExecutionSnippetClient } from '../src/workflow-code-steps.ts';

const attemptMs = 300;
const profile = {
  id: 'computer',
  resources: { kind: 'limited' as const, cpuMillis: 1000, memoryMiB: 1024, diskBytes: 1024 },
};
const configuration = {
  mode: 'isolated',
  policyRevision: 'a'.repeat(64),
  policy: {
    baseRevision: 'b'.repeat(64),
    defaultProfile: 'computer',
    profiles: [profile],
    limits: { jobTimeoutSeconds: 60 },
  },
} as unknown as RunnableExecutionConfiguration;

function machines(options: { bootMs?: number; codeMs?: number; loseStartReply?: boolean; reconnect?: boolean } = {}) {
  const booted = new Map<string, number>();
  const jobs = new Map<string, { endsAt: number; deadline: string }>();
  const state = { created: 0, runs: 0, destroyed: 0, seconds: 0, lifetimeMs: 0 };
  let loseStartReply = options.loseStartReply ?? false;
  const ready = (id: string) => (booted.get(id)! <= Date.now() ? ('ready' as const) : ('preparing' as const));
  const jobState = (machine: string, id: string) => {
    const job = booted.has(machine) ? jobs.get(id) : undefined;
    if (!job) return { state: 'outcome-unknown' as const };
    return job.endsAt > Date.now() ? { state: 'running' as const } : { state: 'completed' as const, exitCode: 0 };
  };
  const backend = {
    descriptor: { capabilities: { reconnect: options.reconnect ?? true }, profiles: [profile] },
    async prepare(input) {
      if (!booted.has(input.allocationId)) {
        booted.set(input.allocationId, Date.now() + (options.bootMs ?? 0));
        state.created++;
        state.lifetimeMs = Date.parse(input.deadline) - Date.now();
      }
      return { state: ready(input.allocationId) };
    },
    async inspect(input) {
      return { state: booted.has(input.allocationId) ? ready(input.allocationId) : 'absent' };
    },
    async destroy(input) {
      if (booted.delete(input.allocationId)) state.destroyed++;
      return { state: 'stopped' };
    },
    async startJob(input) {
      if (!booted.has(input.allocationId)) throw new Error('execution-allocation-absent');
      const known = jobs.get(input.jobId);
      if (known && known.deadline !== input.deadline) throw new Error('request-conflict');
      if (!known) {
        state.runs++;
        state.seconds = (Date.parse(input.deadline) - Date.now()) / 1000;
        jobs.set(input.jobId, { endsAt: Date.now() + (options.codeMs ?? 0), deadline: input.deadline });
      }
      if (loseStartReply) {
        loseStartReply = false;
        throw new Error('fetch failed');
      }
      return jobState(input.allocationId, input.jobId);
    },
    async inspectJob(input) {
      return jobState(input.allocationId, input.jobId);
    },
    async *readOutput(input) {
      if (jobState(input.allocationId, input.jobId).state === 'running') return;
      const data = Buffer.from('{"ok":true}').toString('base64');
      if (input.after < 1) yield { kind: 'chunk', sequence: 1, stream: 'stdout', data };
      if (input.after < 2) yield { kind: 'end', sequence: 2 };
    },
  } as Partial<ExecutionBackend> as ExecutionBackend;
  const lose = () => {
    booted.clear();
    jobs.clear();
  };
  return { backend, state, lose };
}
const step = (): SnippetJob => ({
  workspaceId: randomUUID(),
  runId: randomUUID(),
  revision: randomUUID(),
  stepId: 'code',
  language: 'javascript',
  source: 'return {ok: true}',
  input: null,
});
const client = (backend: ExecutionBackend) => createExecutionSnippetClient(backend, configuration, { attemptMs });
const completed = { kind: 'completed', output: { ok: true } };

test('A machine that takes longer than one attempt to start runs the code once, with its full time', async () => {
  const { backend, state } = machines({ bootMs: attemptMs * 1.5 });
  const job = step();
  await assert.rejects(client(backend).submit(job));
  assert.equal(state.runs, 0);
  assert.equal(state.destroyed, 0);
  assert.deepEqual(await client(backend).submit(job), completed);
  assert.equal(state.created, 1);
  assert.equal(state.runs, 1);
  assert.ok(state.seconds > 19 && state.seconds <= 20);
  assert.ok(state.lifetimeMs > 5 * 60_000 && state.lifetimeMs <= 6 * 60_000);
});

test('Code that outlives an attempt is still running, and another worker reads its result', async () => {
  const { backend, state } = machines({ codeMs: attemptMs * 1.5 });
  const job = step();
  assert.deepEqual(await client(backend).submit(job), { kind: 'pending' });
  assert.deepEqual(await client(backend).submit(job, { started: true }), completed);
  assert.equal(state.runs, 1);
});

test('A lost reply to the start does not start the code again', async () => {
  const { backend, state } = machines({ loseStartReply: true });
  const job = step();
  await assert.rejects(client(backend).submit(job));
  assert.deepEqual(await client(backend).submit(job, { started: true }), completed);
  assert.equal(state.runs, 1);
});

test('The start is recorded once the machine is ready and before the code runs', async () => {
  const { backend, state } = machines({ bootMs: attemptMs / 3 });
  const seen: number[][] = [];
  const starting = async () => void seen.push([state.created, state.runs]);
  assert.deepEqual(await client(backend).submit(step(), { started: false, starting }), completed);
  assert.deepEqual(seen, [[1, 0]]);
});

test('Code does not run when its start cannot be recorded', async () => {
  const { backend, state } = machines();
  const starting = async () => {
    throw new Error('snippet-start-refused');
  };
  await assert.rejects(client(backend).submit(step(), { started: false, starting }), /snippet-start-refused/);
  assert.equal(state.runs, 0);
});

test('A recorded start that never reached the machine runs the code there, once', async () => {
  const { backend, state } = machines();
  const job = step();
  const startJob = backend.startJob;
  backend.startJob = async () => {
    throw new Error('fetch failed');
  };
  await assert.rejects(client(backend).submit(job, { started: false, starting: async () => {} }));
  backend.startJob = startJob;
  assert.deepEqual(await client(backend).submit(job, { started: true }), completed);
  assert.deepEqual(await client(backend).submit(job, { started: true }), completed);
  assert.equal(state.created, 1);
  assert.equal(state.runs, 1);
});

test('A recorded start waits for a machine that is not ready again yet', async () => {
  const { backend, state } = machines({ bootMs: attemptMs * 1.5 });
  const job = step();
  await assert.rejects(client(backend).submit(job));
  await assert.rejects(client(backend).submit(job, { started: true }), /execution-allocation-preparing/);
  await delay(attemptMs);
  assert.deepEqual(await client(backend).submit(job, { started: true }), completed);
  assert.equal(state.runs, 1);
});

test('A result can be read again until the step releases its machine', async () => {
  const { backend, state } = machines();
  const job = step();
  assert.deepEqual(await client(backend).submit(job), completed);
  assert.deepEqual(await client(backend).submit(job, { started: true }), completed);
  assert.equal(state.runs, 1);
  assert.equal(state.destroyed, 0);
  await client(backend).release?.(job);
  assert.equal(state.destroyed, 1);
});

test('A machine lost after the code started fails the step instead of running it again', async () => {
  const { backend, state, lose } = machines({ codeMs: attemptMs * 1.5 });
  const job = step();
  assert.deepEqual(await client(backend).submit(job), { kind: 'pending' });
  lose();
  assert.deepEqual(await client(backend).submit(job, { started: true }), { kind: 'failed', error: 'interrupted' });
  assert.equal(state.created, 1);
  assert.equal(state.runs, 1);
});

test('Another run, revision or step never reuses a machine', async () => {
  const { backend, state } = machines();
  const job = step();
  for (const other of [
    job,
    { ...job, runId: randomUUID() },
    { ...job, revision: randomUUID() },
    { ...job, stepId: 'next' },
  ])
    assert.deepEqual(await client(backend).submit(other), completed);
  assert.equal(state.created, 4);
  assert.equal(state.runs, 4);
});

test('Releasing never fails the step or holds it up', async () => {
  const { backend } = machines();
  backend.destroy = async () => {
    throw new Error('offline');
  };
  await client(backend).release?.(step());
  backend.destroy = async (_input, { signal }) => {
    await delay(60_000, undefined, { signal });
    return { state: 'stopped' };
  };
  const startedAt = Date.now();
  await client(backend).release?.(step());
  assert.ok(Date.now() - startedAt < 6_000);
});

test('A backend that cannot reconnect still cleans up after every attempt', async () => {
  const { backend, state } = machines({ reconnect: false });
  assert.deepEqual(await client(backend).submit(step()), completed);
  assert.equal(state.destroyed, 1);
});
