import assert from 'node:assert/strict';
import test from 'node:test';
import { stripCommentsFromSource } from './strip-comments.ts';

test('stripCommentsFromSource removes TS/JS/JSX comments while preserving strings, directives, and shebangs', () => {
  const input = [
    '#!/usr/bin/env node',
    '// top-level comment',
    '/* block comment */',
    '// oxlint-disable-next-line no-unused-vars',
    'const url = "https://example.com//not-a-comment";',
    'export function add(a: number, b: number) { // trailing',
    '  return/*inline*/a + b;',
    '}',
    '',
  ].join('\n');

  const result = stripCommentsFromSource('example.ts', input);
  assert.equal(result.removedCount, 4);
  assert.equal(result.preservedCount, 1);
  assert.equal(
    result.code,
    [
      '#!/usr/bin/env node',
      '// oxlint-disable-next-line no-unused-vars',
      'const url = "https://example.com//not-a-comment";',
      'export function add(a: number, b: number) {',
      '  return a + b;',
      '}',
      '',
    ].join('\n'),
  );
});

test('stripCommentsFromSource removes empty JSX comment containers cleanly', () => {
  const input = [
    'export function View() {',
    '  return (',
    '    <div>',
    '      {/* remove me */}',
    '      <span>ok</span>',
    '    </div>',
    '  );',
    '}',
    '',
  ].join('\n');

  const result = stripCommentsFromSource('view.tsx', input);
  assert.equal(result.removedCount, 1);
  assert.equal(result.preservedCount, 0);
  assert.equal(
    result.code,
    [
      'export function View() {',
      '  return (',
      '    <div>',
      '      <span>ok</span>',
      '    </div>',
      '  );',
      '}',
      '',
    ].join('\n'),
  );
});

test('stripCommentsFromSource preserves JSX containers holding directive comments', () => {
  const input = 'export const el = <div>{/* @ts-expect-error allowed */}</div>;\n';
  const result = stripCommentsFromSource('directive.tsx', input);
  assert.equal(result.removedCount, 0);
  assert.equal(result.preservedCount, 1);
  assert.equal(result.changed, false);
  assert.equal(result.code, input);
});
