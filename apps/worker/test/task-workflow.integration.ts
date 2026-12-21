import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
import { Worker, NativeConnection } from '@temporalio/worker';
import { Client, Connection } from '@temporalio/client';
import { createTaskComposition } from '../dist/task-composition.js';

const workflowsPath = fileURLToPath(new URL('../dist/workflows.js', import.meta.url));
test(
  'saved-task repair uses a fresh phase and reconciles the pushed revision before finishing',
  { timeout: 30000 },
  async t => {
    const address = process.env.TASK_TEST_TEMPORAL_ADDRESS;
    assert.ok(address);
    const connection = await NativeConnection.connect({ address });
    const clientConnection = await Connection.connect({ address });
    t.after(async () => {
      await clientConnection.close();
      await connection.close();
    });
    const client = new Client({ connection: clientConnection });
    const taskQueue = randomUUID(),
      seen = [];
    const worker = await Worker.create({
      connection,
      taskQueue,
      workflowsPath,
      activities: {
        runTaskCodingRun: async () => ({ pullRequest: { headSha: 'a'.repeat(40) } }),
        reconcileTaskCodingRun: async (_, saved) => {
          seen.push(saved.pullRequest.headSha);
          return seen.length === 1 ? { waiting: true, effect: 'repair' } : { waiting: false };
        },
        performTaskShipping: async (_, saved, effect) => {
          assert.equal(effect, 'repair');
          return { ...saved, pullRequest: { headSha: 'b'.repeat(40) }, repairs: 1 };
        },
      },
    });
    await worker.runUntil(async () => {
      await client.workflow.execute('taskCodingRun', {
        workflowId: randomUUID(),
        taskQueue,
        args: [{ call: { completion: 'merge' } }],
        workflowExecutionTimeout: '6 seconds',
      });
      assert.deepEqual(seen, ['a'.repeat(40), 'b'.repeat(40)]);
    });
  },
);
test(
  'a saved task retains the PR target across a wake without repeating the coding phase',
  { timeout: 30000 },
  async t => {
    const address = process.env.TASK_TEST_TEMPORAL_ADDRESS;
    assert.ok(address);
    const connection = await NativeConnection.connect({ address });
    const clientConnection = await Connection.connect({ address });
    t.after(async () => {
      await clientConnection.close();
      await connection.close();
    });
    const client = new Client({ connection: clientConnection });
    const taskQueue = randomUUID(),
      input = {
        workspaceId: randomUUID(),
        taskId: randomUUID(),
        callId: randomUUID(),
        runId: randomUUID(),
        call: { completion: 'merge' },
      };
    const checkpoint = { branch: 'feature', pullRequest: { number: 7, headSha: 'a'.repeat(40) } };
    const calls = [];
    const worker = await Worker.create({
      connection,
      taskQueue,
      workflowsPath,
      activities: {
        runTaskCodingRun: async () => {
          calls.push('sandbox');
          return checkpoint;
        },
        reconcileTaskCodingRun: async (ids, saved) => {
          assert.deepEqual(ids, input);
          assert.deepEqual(saved, checkpoint);
          calls.push('read');
          return { waiting: calls.length === 2 };
        },
        interruptTaskCodingRun: async () => calls.push('interrupted'),
      },
    });
    await worker.runUntil(async () => {
      const handle = await client.workflow.start('taskCodingRun', {
        workflowId: randomUUID(),
        taskQueue,
        args: [input],
        workflowExecutionTimeout: '15 seconds',
      });
      for (let i = 0; i < 100; i++) {
        const { events } = await handle.fetchHistory();
        if (events.some(event => event.timerStartedEventAttributes)) break;
        if (events.some(event => event.workflowExecutionCompletedEventAttributes))
          assert.fail('saved task lost the PR wait');
        await delay(50);
      }
      await handle.signal('wakeCodingRun');
      await handle.result();
      assert.deepEqual(calls, ['sandbox', 'read', 'read']);
    });
  },
);
test(
  'a coding objective resumes on duplicate signals after worker replacement without reopening the sandbox',
  { timeout: 45000 },
  async t => {
    const address = process.env.TASK_TEST_TEMPORAL_ADDRESS;
    assert.ok(address);
    const connection = await NativeConnection.connect({ address });
    const clientConnection = await Connection.connect({ address });
    t.after(async () => {
      await clientConnection.close();
      await connection.close();
    });
    const client = new Client({ connection: clientConnection });
    const taskQueue = randomUUID(),
      args = [randomUUID(), randomUUID()];
    const calls = [];
    const worker = () =>
      Worker.create({
        connection,
        taskQueue,
        workflowsPath,
        activities: {
          runCodingRun: async () => {
            calls.push('sandbox');
            return { waiting: true };
          },
          reconcileCodingRun: async (...ids) => {
            assert.deepEqual(ids, args);
            calls.push('read');
            return calls.length === 2 ? { waiting: true } : { waiting: false };
          },
          interruptCodingRun: async () => calls.push('interrupted'),
        },
      });
    const first = await worker();
    const handle = await first.runUntil(async () => {
      const execution = await client.workflow.start('codingRun', {
        workflowId: randomUUID(),
        taskQueue,
        args,
        workflowExecutionTimeout: '30 seconds',
      });
      for (let i = 0; i < 100; i++) {
        const { events } = await execution.fetchHistory();
        if (events.some(event => event.timerStartedEventAttributes)) return execution;
        if (events.some(event => event.workflowExecutionCompletedEventAttributes)) break;
        await delay(50);
      }
      assert.fail('no durable wait after opening the pull request');
    });
    assert.deepEqual(calls, ['sandbox', 'read']);
    await handle.signal('wakeCodingRun');
    await handle.signal('wakeCodingRun');
    const replacement = await worker();
    await replacement.runUntil(() => handle.result());
    assert.deepEqual(calls, ['sandbox', 'read', 'read']);
  },
);
test('a bounded wait rechecks once at its deadline without an external signal', { timeout: 30000 }, async t => {
  const address = process.env.TASK_TEST_TEMPORAL_ADDRESS;
  assert.ok(address);
  const connection = await NativeConnection.connect({ address });
  const clientConnection = await Connection.connect({ address });
  t.after(async () => {
    await clientConnection.close();
    await connection.close();
  });
  const client = new Client({ connection: clientConnection });
  const taskQueue = randomUUID();
  let steps = 0;
  const worker = await Worker.create({
    connection,
    taskQueue,
    workflowsPath,
    activities: {
      processAgentTaskStep: async () =>
        ++steps === 1 ? { kind: 'waiting', wakeAt: Date.now() + 500 } : { kind: 'terminal' },
    },
  });
  await worker.runUntil(async () => {
    const handle = await client.workflow.start('agentTaskStep', {
      workflowId: randomUUID(),
      taskQueue,
      args: [randomUUID(), randomUUID()],
      workflowExecutionTimeout: '10 seconds',
    });
    await handle.result();
    const history = await handle.fetchHistory();
    assert.equal(history.events.filter(event => event.timerFiredEventAttributes).length, 1);
    assert.equal(steps, 2);
  });
});

test('a waiting task resumes once after duplicate signals arrive between workers', { timeout: 60000 }, async t => {
  const address = process.env.TASK_TEST_TEMPORAL_ADDRESS;
  assert.ok(address, 'Owned Temporal is required');
  const connection = await NativeConnection.connect({ address });
  const clientConnection = await Connection.connect({ address });
  t.after(async () => {
    await clientConnection.close();
    await connection.close();
  });
  const client = new Client({ connection: clientConnection });
  const taskQueue = randomUUID();
  const args = [randomUUID(), randomUUID()];
  const calls = [];
  const worker = () =>
    Worker.create({
      connection,
      taskQueue,
      workflowsPath,
      activities: {
        processAgentTaskStep: async (...ids) => {
          calls.push(ids);
          return { kind: calls.length === 1 ? 'waiting' : 'terminal' };
        },
      },
    });
  const first = await worker();
  const handle = await first.runUntil(async () => {
    const execution = await client.workflow.start('agentTaskStep', { workflowId: randomUUID(), taskQueue, args });
    for (;;) {
      const { events } = await execution.fetchHistory();
      if (events.filter(event => event.workflowTaskCompletedEventAttributes).length >= 2) {
        assert.equal(
          events.some(event => event.timerStartedEventAttributes),
          false,
        );
        return execution;
      }
      await delay(50);
    }
  });
  assert.deepEqual(calls, [args]);
  await handle.signal('wakeAgentTask');
  await handle.signal('wakeAgentTask');
  const replacement = await worker();
  await replacement.runUntil(() => handle.result());
  assert.deepEqual(calls, [args, args]);
});

test(
  'task workflows replay legacy histories, redact errors, back off and continue as new',
  { timeout: 300000 },
  async t => {
    const address = process.env.TASK_TEST_TEMPORAL_ADDRESS;
    assert.ok(address, 'Owned Temporal is required');
    const connection = await NativeConnection.connect({ address }),
      clientConnection = await Connection.connect({ address });
    const client = new Client({ connection: clientConnection });
    t.after(async () => {
      await clientConnection.close();
      await connection.close();
    });
    await t.test('completed and outstanding legacy activity histories replay on new code', async () => {
      const queue = randomUUID();
      const worker = await Worker.create({
        connection,
        taskQueue: queue,
        workflowsPath: fileURLToPath(new URL('./fixtures/task-legacy-workflows.ts', import.meta.url)),
        activities: { processAgentTask: async () => {} },
      });
      await worker.runUntil(async () => {
        const handle = await client.workflow.start('agentTaskStep', {
          workflowId: randomUUID(),
          taskQueue: queue,
          args: [randomUUID(), randomUUID()],
        });
        await handle.result();
        const history = await handle.fetchHistory();
        assert.equal(history.events.filter(event => event.activityTaskScheduledEventAttributes).length, 1);
        assert.equal(history.events.at(-1).workflowExecutionCompletedEventAttributes !== null, true);
        await Worker.runReplayHistory({ workflowsPath }, history);
        const scheduled = history.events.findIndex(event => event.activityTaskScheduledEventAttributes);
        await Worker.runReplayHistory({ workflowsPath }, { events: history.events.slice(0, scheduled + 1) });
      });
    });
    await t.test('replacement worker completes a genuinely outstanding legacy activity exactly once', async () => {
      const queue = randomUUID();
      const oldWorker = await Worker.create({
        connection,
        taskQueue: queue,
        workflowsPath: fileURLToPath(new URL('./fixtures/task-legacy-workflows.ts', import.meta.url)),
      });
      const oldRun = oldWorker.run();
      let handle;
      try {
        handle = await client.workflow.start('agentTaskStep', {
          workflowId: randomUUID(),
          taskQueue: queue,
          args: [randomUUID(), randomUUID()],
        });
        for (let n = 0; ; n++) {
          if ((await handle.fetchHistory()).events.some(event => event.activityTaskScheduledEventAttributes)) break;
          assert.ok(n < 100, 'Legacy activity is scheduled before replacement');
          await delay(100);
        }
      } finally {
        oldWorker.shutdown();
        await oldRun;
      }
      let calls = 0;
      const replacement = await Worker.create({
        connection,
        taskQueue: queue,
        workflowsPath,
        activities: {
          processAgentTask: async () => {
            calls++;
          },
          processAgentTaskStep: async () => assert.fail('Legacy history must retain the void activity'),
        },
      });
      await replacement.runUntil(() => handle.result());
      assert.equal(calls, 1);
      const history = await handle.fetchHistory();
      assert.deepEqual(
        history.events
          .filter(event => event.activityTaskScheduledEventAttributes)
          .map(event => event.activityTaskScheduledEventAttributes.activityType.name),
        ['processAgentTask'],
      );
      assert.ok(history.events.at(-1).workflowExecutionCompletedEventAttributes);
      await Worker.runReplayHistory({ workflowsPath }, history);
    });
    await t.test('100 durable waits roll history over, same ID has one chain and no hot polling', async () => {
      const queue = randomUUID(),
        timestamps = [],
        results = [];
      const worker = await Worker.create({
        connection,
        taskQueue: queue,
        workflowsPath,
        activities: {
          processAgentTaskStep: async () => {
            timestamps.push(Date.now());
            const result = { kind: timestamps.length <= 100 ? 'runnable' : 'terminal' };
            results.push(result);
            return result;
          },
        },
      });
      await worker.runUntil(async () => {
        const options = {
          workflowId: randomUUID(),
          taskQueue: queue,
          args: [randomUUID(), randomUUID()],
          workflowIdConflictPolicy: 'USE_EXISTING',
          workflowIdReusePolicy: 'ALLOW_DUPLICATE',
        };
        const [handle, duplicate] = await Promise.all([
          client.workflow.start('agentTaskStep', options),
          client.workflow.start('agentTaskStep', options),
        ]);
        assert.equal(handle.firstExecutionRunId, duplicate.firstExecutionRunId);
        await handle.result();
        assert.equal(timestamps.length, 101);
        assert.deepEqual(results.at(-1), { kind: 'terminal' });
        for (let index = 1; index < timestamps.length; index++)
          assert.ok(timestamps[index] - timestamps[index - 1] >= 1900);
        const first = await client.workflow.getHandle(options.workflowId, handle.firstExecutionRunId).fetchHistory();
        assert.equal(first.events.filter(event => event.activityTaskScheduledEventAttributes).length, 100);
        assert.equal(first.events.filter(event => event.timerStartedEventAttributes).length, 100);
        const rollover = first.events.at(-1).workflowExecutionContinuedAsNewEventAttributes;
        assert.ok(rollover.newExecutionRunId);
        const next = await client.workflow.getHandle(options.workflowId, rollover.newExecutionRunId).fetchHistory();
        assert.equal(next.events.filter(event => event.activityTaskScheduledEventAttributes).length, 1);
        await Worker.runReplayHistory({ workflowsPath }, first);
        await Worker.runReplayHistory({ workflowsPath }, next);
      });
    });
    await t.test('composition strips private exception details before Temporal failure storage', async () => {
      const before = process.env;
      let composition;
      try {
        process.env = {
          PATH: before.PATH,
          ANTHROPIC_API_KEY: 'test-placeholder',
          INTEGRATION_CREDENTIAL_KEY_ID: 'test-integration',
          INTEGRATION_CREDENTIAL_KEY: randomBytes(32).toString('hex'),
        };
        composition = createTaskComposition({
          transaction: async () => {
            throw new Error('PRIVATE_DATABASE_ERROR_CANARY');
          },
        });
      } finally {
        process.env = before;
      }
      const queue = randomUUID();
      const worker = await Worker.create({
        connection,
        taskQueue: queue,
        workflowsPath,
        activities: composition.activities,
      });
      try {
        await worker.runUntil(async () => {
          const handle = await client.workflow.start('agentTaskStep', {
            workflowId: randomUUID(),
            taskQueue: queue,
            args: [randomUUID(), randomUUID()],
          });
          await new Promise(resolve => setTimeout(resolve, 1500));
          const pending = await handle.describe();
          assert.equal(pending.status.name, 'RUNNING');
          await handle.terminate('Test cleanup');
          const history = JSON.stringify(await handle.fetchHistory(), (_key, value) =>
            value instanceof Uint8Array
              ? Buffer.from(value).toString('utf8')
              : value?.type === 'Buffer' && Array.isArray(value.data)
                ? Buffer.from(value.data).toString('utf8')
                : value,
          );
          assert.equal(history.includes('PRIVATE_DATABASE_ERROR_CANARY'), false);
          assert.equal(JSON.stringify(pending.raw.pendingActivities).includes('task-step-unavailable'), true);
          assert.equal(JSON.stringify(pending.raw.pendingActivities).includes('PRIVATE_DATABASE_ERROR_CANARY'), false);
        });
      } finally {
        await composition.close();
      }
    });
  },
);
