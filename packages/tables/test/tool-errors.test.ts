import assert from 'node:assert/strict';
import { test } from 'node:test';
import { TableError } from '@tulipfarm/tables/service-contracts';
import { TableQueryError } from '@tulipfarm/tables/query';
import { GenerationError } from '@tulipfarm/tables/store';
import { TableProposalError } from '@tulipfarm/tables/proposal-contracts';
import { TableImportError } from '@tulipfarm/tables/imports';
import { ToolExecutionError } from '@tulipfarm/access';
import { tableDatabaseError } from '../src/service-store.ts';

test('table execution failures retain domain codes and expose safe recovery categories', () => {
  for (const [error, category] of [
    [new TableError('private-value', 404), 'NotFound'],
    [new TableError('private-value', 503), 'Retryable'],
    [new TableQueryError([{ message: 'private-value' }]), 'Validation'],
    [new GenerationError('stale-record'), 'Conflict'],
    [new GenerationError('not-found'), 'NotFound'],
    [new GenerationError('duplicate-key'), 'Conflict'],
    [new TableProposalError('proposal-not-approved'), 'Denied'],
    [new TableProposalError('proposal-stale'), 'Conflict'],
    [new TableProposalError('proposal-storage-unavailable'), 'Retryable'],
    [new TableProposalError('invalid-transform'), 'Validation'],
    [new TableImportError('attachment-unknown'), 'NotFound'],
    [new TableImportError('snapshot-unavailable'), 'Retryable'],
    [new TableImportError('invalid-value', { row: 1, value: 'private-value' }), 'Validation'],
  ]) {
    assert.equal(error.failure.category, category);
    assert.equal(error.failure.retryable, category === 'Retryable');
    assert.doesNotMatch(JSON.stringify(error.failure), /private-value/);
    assert.ok(error.failure.message);
    assert.ok(error.failure.instruction);
  }
});

test('database mutation failures have safe repairable categories and HTTP statuses', () => {
  for (const [sqlstate, code, category, status] of [
    ['23505', 'table-unique-conflict', 'Conflict', 409],
    ['23503', 'table-reference-conflict', 'Conflict', 409],
    ['23502', 'table-input-invalid', 'Validation', 400],
    ['23514', 'table-input-invalid', 'Validation', 400],
    ['22P02', 'table-input-invalid', 'Validation', 400],
    ['22003', 'table-input-invalid', 'Validation', 400],
    ['42501', 'table-schema-unavailable', 'Retryable', 503],
    ['42P01', 'table-schema-unavailable', 'Retryable', 503],
    ['42703', 'table-schema-unavailable', 'Retryable', 503],
    ['42883', 'table-schema-unavailable', 'Retryable', 503],
  ]) {
    const mapped = tableDatabaseError(Object.assign(new Error('private-user-value'), { code: sqlstate }));
    assert.ok(mapped instanceof ToolExecutionError);
    assert.equal(mapped.failure.error, code);
    assert.equal(mapped.failure.category, category);
    assert.equal(mapped.status, status);
    assert.doesNotMatch(JSON.stringify(mapped), /private-user-value/);
  }
  for (const error of [
    new Error('unknown'),
    new TableProposalError('proposal-stale'),
    ...['08006', '40001', '40P01', '55P03'].map(code => ({ code })),
  ])
    assert.equal(tableDatabaseError(error), error);
});
