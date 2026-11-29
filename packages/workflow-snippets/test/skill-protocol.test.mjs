import assert from 'node:assert/strict';
import { test } from 'node:test';
import { skillResultSchema, skillRuntimeEnabled, skillRuntimePathSchema } from '../dist/skill-protocol.js';

test('skill paths reject host paths, traversal, hidden dependency trees, and platform ambiguity', () => {
  for (const path of [
    '/tmp/x',
    '../x',
    'a/../x',
    'a\\b',
    'a//b',
    'file:',
    'a. ',
    '.git/config',
    'node_modules/a',
    'a\0',
  ]) {
    assert.equal(skillRuntimePathSchema.safeParse(path).success, false, path);
  }
  assert.equal(skillRuntimePathSchema.safeParse('scripts/process.py').success, true);
});

test('skill outputs enforce the aggregate decoded byte budget and unique paths', () => {
  const base = { kind: 'completed', exitCode: 0, stdout: '', stderr: '' };
  assert.equal(
    skillResultSchema.safeParse({
      ...base,
      files: [
        { path: 'a', content: '' },
        { path: 'A', content: '' },
      ],
    }).success,
    false,
  );
  const content = Buffer.alloc(6 * 1024 * 1024).toString('base64');
  assert.equal(
    skillResultSchema.safeParse({
      ...base,
      files: [
        { path: 'a', content },
        { path: 'b', content },
      ],
    }).success,
    false,
  );
  assert.equal(skillResultSchema.safeParse({ ...base, files: [{ path: 'a', content: 'AQI=' }] }).success, true);
});

test('skillRuntimeEnabled follows TULIPFARM_EXECUTION_BACKEND', () => {
  assert.equal(skillRuntimeEnabled({}), false);
  assert.equal(skillRuntimeEnabled({ TULIPFARM_EXECUTION_BACKEND: 'off' }), false);
  assert.equal(skillRuntimeEnabled({ TULIPFARM_EXECUTION_BACKEND: 'extension' }), true);
  assert.equal(skillRuntimeEnabled({ TULIPFARM_EXECUTION_BACKEND: 'docker' }), true);
});
