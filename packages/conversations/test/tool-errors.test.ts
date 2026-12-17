import assert from 'node:assert/strict';
import { test } from 'node:test';
import { z } from 'zod';
import { AccessDenied, ToolExecutionError, SourceAuthorizationUnavailable, parseToolInput } from '@tulipfarm/access';
import { StorageUnavailableError } from '@tulipfarm/workspace-storage/runtime';
import { repairableToolFailure, retryToolRead } from '../src/tool-errors.ts';

test('repairable failures expose safe guidance, never validation messages or unknown diagnostics', () => {
  let validation;
  assert.throws(
    () =>
      parseToolInput(z.object({ fields: z.array(z.string().refine(() => false, 'private-value')) }), {
        fields: ['value'],
      }),
    error => {
      validation = repairableToolFailure(error);
      return true;
    },
  );
  assert.equal(validation.category, 'Validation');
  assert.deepEqual(validation.issues, [{ path: ['fields', 0], code: 'custom' }]);
  assert.doesNotMatch(JSON.stringify(validation), /private-value/);
  for (const error of [
    new Error('private-value'),
    Object.assign(new Error('private-value'), { code: '42P01' }),
    Object.assign(new Error('private-value'), { code: '42703' }),
    Object.assign(new Error('private-value'), { code: '42883' }),
    new AccessDenied(),
    new SourceAuthorizationUnavailable(),
    new z.ZodError([{ code: 'custom', path: ['stored_field'], message: 'private-value' }]),
  ])
    assert.equal(repairableToolFailure(error), undefined);
  const denied = repairableToolFailure(new ToolExecutionError('Denied', 'scope-denied', 'private-value'));
  assert.equal(denied.repairable, false);
  assert.equal(denied.retryable, false);
  assert.match(denied.instruction, /Do not retry/);
  assert.doesNotMatch(JSON.stringify(denied), /private-value/);
});

test('only explicit request validation is repairable, while preserving Zod error compatibility', () => {
  const schema = z.object({ limit: z.number().int().positive() });
  assert.deepEqual(parseToolInput(schema, { limit: 3 }), { limit: 3 });
  assert.throws(
    () => parseToolInput(schema, { limit: -1 }),
    error => {
      assert.ok(error instanceof z.ZodError);
      assert.equal(repairableToolFailure(error).category, 'Validation');
      return true;
    },
  );
  assert.equal(repairableToolFailure(schema.safeParse({ limit: -1 }).error), undefined);
});

test('known reads retry temporary failures with a bound; writes, denials, and defects never retry', async () => {
  for (const name of ['tables.definitions', 'rows.list', 'workflows.read', 'files.read']) {
    let attempts = 0;
    assert.equal(
      await retryToolRead(name, async () => {
        if (++attempts < 3) throw new StorageUnavailableError('wait_timeout');
        return 'read';
      }),
      'read',
    );
    assert.equal(attempts, 3);
  }
  for (const [name, error, expected] of [
    ['files.read', new ToolExecutionError('Retryable', 'file-busy'), 3],
    ['files.create', new StorageUnavailableError('wait_timeout'), 1],
    ['tables.propose', new ToolExecutionError('Retryable', 'proposal-storage-unavailable'), 1],
    ['workflows.start', new StorageUnavailableError('wait_timeout'), 1],
    ['files.read', new AccessDenied(), 1],
    ['files.read', new SourceAuthorizationUnavailable(), 1],
    ['files.read', Object.assign(new Error('private-value'), { code: '42P01' }), 1],
    ['rows.list', new ToolExecutionError('Conflict', 'table-stale-record'), 1],
    ['rows.list', Object.assign(new Error('private-value'), { code: '40001' }), 1],
    ['rows.list', new Error('conflict', { cause: { code: '40P01' } }), 1],
  ]) {
    let attempts = 0;
    await assert.rejects(
      retryToolRead(name, async () => {
        attempts++;
        throw error;
      }),
      thrown => thrown === error,
    );
    assert.equal(attempts, expected);
  }
});
