import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { executionSchema, jobSchema, maxJobBytes } from '../src/protocol.ts';

const job = source => ({
  workspaceId: randomUUID(),
  runId: randomUUID(),
  revision: randomUUID(),
  stepId: 'a'.repeat(48),
  language: 'javascript',
  source,
  input: 'x'.repeat(32766),
});
test('serialized source and input budgets cover Unicode, escaping and the complete job envelope', () => {
  const oversized = job(`/*${'界'.repeat(32740)}*/return input`);
  assert.equal(jobSchema.safeParse(oversized).success, false);
  assert.equal(
    executionSchema.safeParse({ language: oversized.language, source: oversized.source, input: oversized.input })
      .success,
    false,
  );
  for (const source of [
    'a'.repeat(32766),
    '界'.repeat(10922),
    '\n'.repeat(5461),
    '\\'.repeat(16383),
    '😀'.repeat(8191),
  ]) {
    const request = jobSchema.parse(job(source));
    assert.ok(Buffer.byteLength(JSON.stringify(request)) <= maxJobBytes);
    assert.equal(executionSchema.parse({ language: request.language, source, input: request.input }).source, source);
  }
});
