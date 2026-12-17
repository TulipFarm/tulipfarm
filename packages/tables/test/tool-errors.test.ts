import assert from 'node:assert/strict';
import { test } from 'node:test';
import { TableError } from '@tulipfarm/tables/service-contracts';
import { TableValidationError } from '@tulipfarm/tables/definition';
import { TableQueryError } from '@tulipfarm/tables/query';
import { GenerationError } from '@tulipfarm/tables/store';
import { TableProposalError } from '@tulipfarm/tables/proposal-contracts';
import { TableImportError } from '@tulipfarm/tables/imports';

test('table execution failures retain domain codes and expose safe recovery categories', () => {
  for (const [error, category] of [
    [new TableError('private-value', 404), 'NotFound'],
    [new TableError('private-value', 503), 'Retryable'],
    [new TableValidationError('private-value'), 'Validation'],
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
