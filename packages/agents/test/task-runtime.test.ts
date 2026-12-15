import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { AccessDenied, SourceAuthorizationUnavailable } from '@tulipfarm/access';
import { announcesFurtherWork, createTaskRuntime } from '../src/task-runtime.ts';

test('a reply that ends by announcing its next step has not finished the work', () => {
  for (const text of [
    'Contacts has 3 rows.\n\nI will now propose adding the row…',
    'I’ll propose the new row next.',
    "Next, I'm going to read the table.",
    'Let me check the second page.',
    'The new row will have these values:',
  ])
    assert.equal(announcesFurtherWork(text), true, text);
});

test('a finished reply does not continue the task', () => {
  for (const text of [
    'Contacts has 3 rows. I proposed adding Alice for your review.',
    'The row was added.\n\nLet me know if you need anything else.',
    'I will propose the row next.\n\nI proposed adding Alice for your review.',
    'The review expired; I will propose again if needed.',
    'Once you approve, I’ll add the row.',
  ])
    assert.equal(announcesFurtherWork(text), false, text);
});

test('process rethrows SourceAuthorizationUnavailable instead of failing the task as authority-revoked', async () => {
  const queries: string[] = [];
  let calls = 0;
  const runtime = {
    transaction: async (
      _workspaceId: string,
      _compatibility: unknown,
      operation: (tx: unknown) => Promise<unknown>,
    ) => {
      calls++;
      if (calls === 1) throw new SourceAuthorizationUnavailable();
      return operation({
        schema: 'w',
        commonVersion: 100,
        client: {
          query: async (sql: string) => {
            queries.push(sql);
            return { rows: [], rowCount: 0 };
          },
        },
      });
    },
  };
  const tasks = createTaskRuntime(runtime as never, null);
  await assert.rejects(tasks.process(randomUUID(), randomUUID()), SourceAuthorizationUnavailable);
  assert.equal(calls, 1);
  assert.equal(queries.length, 0);
});

test('process still marks a task failed with authority-revoked on permanent AccessDenied', async () => {
  const queries: string[] = [];
  let calls = 0;
  const runtime = {
    transaction: async (
      _workspaceId: string,
      _compatibility: unknown,
      operation: (tx: unknown) => Promise<unknown>,
    ) => {
      calls++;
      if (calls === 1) throw new AccessDenied();
      return operation({
        schema: 'w',
        commonVersion: 100,
        client: {
          query: async (sql: string) => {
            queries.push(sql);
            return { rows: [{}], rowCount: 1 };
          },
        },
      });
    },
  };
  const tasks = createTaskRuntime(runtime as never, null);
  await tasks.process(randomUUID(), randomUUID());
  assert.equal(calls, 2);
  assert.ok(queries.some(sql => sql.includes("status='failed'") && sql.includes("failure_reason='authority-revoked'")));
});
