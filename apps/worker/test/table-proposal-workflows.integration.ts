import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { Client, Connection } from '@temporalio/client';
import { NativeConnection, Worker } from '@temporalio/worker';

const workflowsPath = fileURLToPath(new URL('../dist/table-execution-workflows.js', import.meta.url));
const legacyPath = fileURLToPath(new URL('./fixtures/table-execution-legacy-workflows.ts', import.meta.url));
const interceptors = {
  workflowModules: [fileURLToPath(new URL('./fixtures/short-activity-backoff.ts', import.meta.url))],
};

test('a table change that runs out of attempts still updates its reply', { timeout: 60000 }, async t => {
  const address = process.env.TASK_TEST_TEMPORAL_ADDRESS;
  assert.ok(address, 'Owned Temporal is required');
  const connection = await NativeConnection.connect({ address });
  const clientConnection = await Connection.connect({ address });
  t.after(async () => {
    await clientConnection.close();
    await connection.close();
  });
  const client = new Client({ connection: clientConnection });
  const run = async (path, { failing = false, updateFails = false } = {}) => {
    const queue = randomUUID();
    const calls = [];
    let published = 0;
    const worker = await Worker.create({
      connection,
      taskQueue: queue,
      workflowsPath: path,
      interceptors,
      activities: {
        advanceTableProposal: async () => (published ? 'completed' : 'publish'),
        publishTableProposal: async () => {
          if (failing) throw new Error('publication is unavailable');
          published++;
          return 'ready';
        },
        recordTableProposalCompleted: async (_workspaceId, _proposalId, ...rest) => {
          calls.push(rest);
          if (updateFails) throw new Error('the reply cannot be updated');
        },
      },
    });
    return worker.runUntil(async () => {
      const handle = await client.workflow.start('executeTableProposal', {
        workflowId: randomUUID(),
        taskQueue: queue,
        args: [randomUUID(), randomUUID(), queue],
      });
      const error = await handle.result().then(
        () => undefined,
        reason => reason,
      );
      return { calls, error, history: await handle.fetchHistory() };
    });
  };

  const exhausted = await run(workflowsPath, { failing: true });
  assert.deepEqual(exhausted.calls, [[true]], 'the reply is updated once, marked as interrupted');
  assert.equal(exhausted.error?.cause?.cause?.message, 'publication is unavailable');
  await Worker.runReplayHistory({ workflowsPath }, exhausted.history);

  const unreachable = await run(workflowsPath, { failing: true, updateFails: true });
  assert.equal(unreachable.error?.cause?.cause?.message, 'publication is unavailable', 'the first failure is kept');

  const finished = await run(workflowsPath);
  assert.equal(finished.error, undefined);
  assert.deepEqual(finished.calls, [[]]);

  for (const options of [{}, { failing: true }]) {
    const { history } = await run(legacyPath, options);
    for (let end = 1; end <= history.events.length; end++)
      if (end === history.events.length || history.events[end - 1].workflowTaskStartedEventAttributes)
        await Worker.runReplayHistory({ workflowsPath }, { events: history.events.slice(0, end) });
  }
});
