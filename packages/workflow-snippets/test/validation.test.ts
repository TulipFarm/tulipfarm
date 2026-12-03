import assert from 'node:assert/strict';
import { test } from 'node:test';
import { executionSchema, resultSchema, snippetPayloadSchema } from '../src/protocol.ts';

test('accepts bounded JSON snippets and refuses unbounded or unsupported input', () => {
  assert.deepEqual(executionSchema.parse({ language: 'python', source: 'return input["n"] + 1', input: { n: 2 } }), {
    language: 'python',
    source: 'return input["n"] + 1',
    input: { n: 2 },
  });
  assert.equal(executionSchema.safeParse({ language: 'shell', source: 'id', input: null }).success, false);
  assert.equal(
    executionSchema.safeParse({ language: 'javascript', source: 'return input', input: 'a'.repeat(131072) }).success,
    false,
  );
});

test('refuses JSON text that PostgreSQL JSONB cannot persist', () => {
  assert.equal(snippetPayloadSchema.safeParse({ nested: ['ok', { value: 'fine' }] }).success, true);
  assert.equal(snippetPayloadSchema.safeParse({ nested: ['bad\u0000value'] }).success, false);
  assert.equal(snippetPayloadSchema.safeParse({ nested: { ['bad\u0000key']: 'value' } }).success, false);
  assert.equal(snippetPayloadSchema.safeParse({ nested: ['bad\ud83c'] }).success, false);
  assert.equal(snippetPayloadSchema.safeParse({ nested: { ['bad\ud83ckey']: 'value' } }).success, false);
  assert.equal(resultSchema.safeParse({ kind: 'completed', output: { value: String.fromCharCode(0) } }).success, false);
  assert.equal(resultSchema.safeParse({ kind: 'completed', output: { value: '\ud83c' } }).success, false);
});
