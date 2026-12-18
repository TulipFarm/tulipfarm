import assert from 'node:assert/strict';
import { test } from 'node:test';
import { executionDatabaseAttributes } from '../src/execution-diagnostics.ts';

test('execution diagnostics retain PostgreSQL identity separately from safe receipt codes', () => {
  const error = Object.assign(new Error('column missing from relation'), {
    code: '42703',
    schema: 'workspace',
    table: 'records',
    column: 'missing',
    detail: 'not exported',
  });

  assert.deepEqual(executionDatabaseAttributes(error), {
    'db.sqlstate': '42703',
    'db.message': 'column missing from relation',
    'db.schema': 'workspace',
    'db.table': 'records',
    'db.column': 'missing',
  });
  assert.deepEqual(executionDatabaseAttributes(Object.assign(new Error('permission denied'), { code: '42501' })), {
    'db.sqlstate': '42501',
    'db.message': 'permission denied',
  });
  assert.deepEqual(
    executionDatabaseAttributes(
      Object.assign(new Error('invalid input syntax for type numeric: "secret-cell"'), {
        code: '22P02',
        schema: 'workspace',
        table: 'records',
        column: 'amount',
      }),
    ),
    {
      'db.sqlstate': '22P02',
      'db.schema': 'workspace',
      'db.table': 'records',
      'db.column': 'amount',
    },
  );
  for (const error of [null, '42P01', new Error('schema-pending'), { code: 'storage-fault' }, { code: 42703 }])
    assert.deepEqual(executionDatabaseAttributes(error), {});
});

test('execution database messages fit internal log limits without control characters', () => {
  const attributes = executionDatabaseAttributes(
    Object.assign(new Error(`missing\ncolumn\t${String.fromCharCode(0)}${'x'.repeat(1100)}`), { code: '42703' }),
  );
  assert.equal(attributes['db.sqlstate'], '42703');
  assert.equal(attributes['db.message'], `missing column  ${'x'.repeat(1100)}`.slice(0, 1024));
});

test('execution diagnostics retain wrapped SQLSTATE and stop on cause cycles', () => {
  const postgres = Object.assign(new Error('function is missing'), { code: '42883', schema: 'workspace' });
  const updating = Object.assign(new Error('workspace updating', { cause: postgres }), { code: 'updating' });
  assert.deepEqual(executionDatabaseAttributes(new Error('execution failed', { cause: updating })), {
    'db.sqlstate': '42883',
    'db.message': 'function is missing',
    'db.schema': 'workspace',
  });
  const cycle = new Error('wrapper');
  cycle.cause = cycle;
  assert.deepEqual(executionDatabaseAttributes(cycle), {});
});
