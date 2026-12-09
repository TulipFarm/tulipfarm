import assert from 'node:assert/strict';
import test from 'node:test';
import { isCatalogContentionError, retryCatalogContention } from '../src/setup.ts';

function pgError(code: string, message = 'postgres error') {
  return Object.assign(new Error(message), { code });
}

test('isCatalogContentionError matches deadlock, serialization failure, and tuple concurrently updated', () => {
  assert.equal(isCatalogContentionError(pgError('40P01', 'deadlock detected')), true);
  assert.equal(isCatalogContentionError(pgError('40001', 'could not serialize access')), true);
  assert.equal(isCatalogContentionError(pgError('XX000', 'tuple concurrently updated')), true);
  assert.equal(
    isCatalogContentionError(new Error('wrapped', { cause: pgError('XX000', 'tuple concurrently updated') })),
    true,
  );
  assert.equal(isCatalogContentionError(pgError('XX000', 'unexpected internal error')), false);
  assert.equal(isCatalogContentionError(pgError('42501', 'permission denied')), false);
  assert.equal(isCatalogContentionError(new Error('plain error')), false);
});

test('retryCatalogContention retries transient catalog errors and resolves on success', async () => {
  const delays: number[] = [];
  const failures = [
    pgError('XX000', 'tuple concurrently updated'),
    pgError('40P01', 'deadlock detected'),
    pgError('40001', 'serialization failure'),
  ];
  let calls = 0;

  const result = await retryCatalogContention(
    async () => {
      calls++;
      const failure = failures.shift();
      if (failure) throw failure;
      return 'ready';
    },
    {
      attempts: 5,
      baseDelayMs: 10,
      sleep: async ms => {
        delays.push(ms);
      },
    },
  );

  assert.equal(result, 'ready');
  assert.equal(calls, 4);
  assert.deepEqual(delays, [10, 20, 40]);
});

test('retryCatalogContention stops immediately on non-contention errors and throws after exhausting attempts', async () => {
  let nonContentionCalls = 0;
  await assert.rejects(
    retryCatalogContention(
      async () => {
        nonContentionCalls++;
        throw pgError('42501', 'permission denied');
      },
      { attempts: 5, baseDelayMs: 1, sleep: async () => {} },
    ),
    { code: '42501' },
  );
  assert.equal(nonContentionCalls, 1);

  let contentionCalls = 0;
  await assert.rejects(
    retryCatalogContention(
      async () => {
        contentionCalls++;
        throw pgError('40P01', 'deadlock detected');
      },
      { attempts: 3, baseDelayMs: 1, sleep: async () => {} },
    ),
    { code: '40P01' },
  );
  assert.equal(contentionCalls, 3);
});
