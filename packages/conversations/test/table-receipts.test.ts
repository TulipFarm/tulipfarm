import assert from 'node:assert/strict';
import { test } from 'node:test';
import { tableNotProposed } from '../src/table-receipts.ts';

const receiptFor = (result: unknown, tool = 'tables.propose') => tableNotProposed({ tool, output: { result } });

test('a table call that stored nothing to review is marked', () => {
  for (const error of ['table-linked', 'table-not-found', 'invalid-arguments', 'import-values-invalid'])
    assert.deepEqual(receiptFor({ error, instruction: 'No proposal was created.' }), { tableNotProposed: true }, error);
});

test('stored proposals, blocked reports, unknown results and other tools are not marked', () => {
  assert.deepEqual(receiptFor({ id: 'proposal', digest: 'digest', status: 'pending' }), {});
  assert.deepEqual(receiptFor({ status: 'blocked', records: [], total: 1 }), {});
  assert.deepEqual(receiptFor({ error: 'review-unavailable' }), {});
  assert.deepEqual(tableNotProposed({ tool: 'tables.propose' }), {});
  assert.deepEqual(tableNotProposed({ tool: 'tables.propose', output: null }), {});
  assert.deepEqual(receiptFor({ error: 'table-not-found' }, 'schema.status'), {});
});
