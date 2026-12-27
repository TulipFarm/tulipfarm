import assert from 'node:assert/strict';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { followExecutionJob, type ExecutionBackend, type ExecutionOutput } from '@tulipfarm/execution-contract';

const job = { areaId: 'a', allocationId: 'b', generation: 1, jobId: 'c' };
const running = { state: 'running' } as const;
const completed = { state: 'completed', exitCode: 0 } as const;
type Read = Parameters<ExecutionBackend['readOutput']>[0];

function backend(options: {
  finishedAt: () => boolean;
  read: (input: Read, signal: AbortSignal) => Promise<ExecutionOutput[]>;
}) {
  const calls = { inspect: 0, read: 0, waits: [] as (number | undefined)[], inspectedAt: [] as number[] };
  const value = {
    async inspectJob() {
      calls.inspect++;
      calls.inspectedAt.push(Date.now());
      return options.finishedAt() ? completed : running;
    },
    async *readOutput(input: Read, { signal }: { signal: AbortSignal }) {
      calls.read++;
      calls.waits.push(input.waitMs);
      yield* await options.read(input, signal);
    },
  } as unknown as ExecutionBackend;
  return { calls, value };
}

const chunk = (sequence: number, text: string): ExecutionOutput => ({
  kind: 'chunk',
  sequence,
  stream: 'stdout',
  data: Buffer.from(text).toString('base64'),
});

test('output arrives as soon as the backend has it, while the job is still inspected', async () => {
  const started = Date.now();
  const lines = 30;
  const seenAt: number[] = [];
  const { calls, value } = backend({
    finishedAt: () => Date.now() - started >= lines * 100,
    async read(input) {
      const due = started + (input.after + 1) * 100;
      if (input.after >= lines) return [{ kind: 'end', sequence: lines + 1 }];
      if (due > Date.now()) {
        if (!input.waitMs) return [];
        await delay(due - Date.now());
      }
      return [chunk(input.after + 1, `${input.after + 1}\n`)];
    },
  });
  const result = await followExecutionJob(value, job, running, 1024, AbortSignal.timeout(20_000), async data => {
    seenAt[Number(data.toString()) - 1] = Date.now();
  });
  assert.equal(result.stdout, Array.from({ length: lines }, (_, index) => `${index + 1}\n`).join(''));
  assert.ok(seenAt.every((at, index) => at - (started + (index + 1) * 100) < 400));
  const gaps = calls.inspectedAt.map((at, index) => at - (calls.inspectedAt[index - 1] ?? started));
  assert.ok(
    gaps.every(gap => gap < 2_600),
    String(gaps),
  );
});

test('a backend that ignores the wait is not asked in a tight loop', async () => {
  const started = Date.now();
  const { calls, value } = backend({
    finishedAt: () => Date.now() - started >= 3_000,
    read: async () => (Date.now() - started >= 3_000 ? [{ kind: 'end', sequence: 1 }] : []),
  });
  await followExecutionJob(value, job, running, 1024, AbortSignal.timeout(20_000), async () => {});
  assert.ok(calls.read <= 8, String(calls.read));
});

test('a failing output read slows down and does not fail the job', async () => {
  const started = Date.now();
  const { calls, value } = backend({
    finishedAt: () => Date.now() - started >= 1_500,
    async read() {
      if (Date.now() - started < 1_500) throw new Error('unreachable');
      return [chunk(1, 'late'), { kind: 'end', sequence: 2 }];
    },
  });
  const result = await followExecutionJob(value, job, running, 1024, AbortSignal.timeout(20_000), async () => {});
  assert.equal(result.stdout, 'late');
  assert.ok(calls.read <= 8, String(calls.read));
});

test('the end of the output is followed by the exit code without another wait', async () => {
  const started = Date.now();
  let ended = false;
  const { value } = backend({
    finishedAt: () => ended,
    async read(input) {
      if (input.after) return [];
      await delay(300);
      ended = true;
      return [chunk(1, 'done'), { kind: 'end', sequence: 2 }];
    },
  });
  const result = await followExecutionJob(value, job, running, 1024, AbortSignal.timeout(20_000), async () => {});
  assert.equal(result.exitCode, 0);
  assert.ok(Date.now() - started < 1_000);
});

test('stopping a run ends a waiting read', async () => {
  const stop = new AbortController();
  const { value } = backend({
    finishedAt: () => false,
    async read(_input, signal) {
      await delay(5_000, undefined, { signal });
      return [];
    },
  });
  const started = Date.now();
  setTimeout(() => stop.abort(), 200);
  await assert.rejects(followExecutionJob(value, job, running, 1024, stop.signal, async () => {}));
  assert.ok(Date.now() - started < 1_000);
});

test('a job without a live reader is not asked to wait', async () => {
  const started = Date.now();
  const { calls, value } = backend({
    finishedAt: () => Date.now() - started >= 300,
    read: async () => [chunk(1, 'all'), { kind: 'end', sequence: 2 }],
  });
  const result = await followExecutionJob(value, job, running, 1024, AbortSignal.timeout(20_000));
  assert.equal(result.stdout, 'all');
  assert.deepEqual(calls.waits, [undefined]);
});
