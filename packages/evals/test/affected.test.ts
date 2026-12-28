import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { nextBaseline } from '../src/report.ts';
import { affectedSuites, evalSource, fullSuites } from '../suites/affected.ts';
import { regressionSuites } from '../suites/regression/index.ts';

test('every suite the process can ask for exists, and the holdout is never one of them', () => {
  const asked = new Set([
    ...fullSuites,
    ...affectedSuites([
      'packages/agents/src/inference-claims.ts',
      'packages/agents/src/slack-render.ts',
      'packages/agents/src/task-runtime.ts',
      'packages/agents/src/other-table-matches.ts',
      'packages/agents/src/tool-capabilities.ts',
      'packages/conversations/src/compaction.ts',
    ]),
  ]);
  const known = new Set(regressionSuites.map(suite => suite.name));
  assert.deepEqual(
    [...asked].filter(name => !known.has(name)),
    [],
  );
  assert.equal(asked.size, 12);
  assert.equal(asked.has('regression-holdout'), false);
});

test('the source mark changes with the prompt files and nothing else', t => {
  const root = mkdtempSync(join(tmpdir(), 'eval-source-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const write = (file, text) => {
    mkdirSync(dirname(join(root, file)), { recursive: true });
    writeFileSync(join(root, file), text);
  };
  write('packages/agents/src/prompts.ts', 'one');
  write('packages/config/catalog/models.json', '{}');
  write('packages/conversations/src/compaction.ts', 'x');
  const first = evalSource(root);
  write('packages/agents/src/prompts.test.ts', 'a test');
  write('packages/agents/src/billing.ts', 'unrelated');
  write('packages/evals/baselines/a/b.json', '{}');
  assert.equal(evalSource(root), first);
  write('packages/config/catalog/models.json', '{"models":[]}');
  const second = evalSource(root);
  assert.notEqual(second, first);
  write('packages/agents/src/inference-new.ts', 'new');
  assert.notEqual(evalSource(root), second);
});

const run = (cases, extra = {}) => {
  const recorded = Object.fromEntries(Object.entries(cases).map(([id, passed]) => [id, { passed, total: 3 }]));
  const passed = Object.values(cases).reduce((sum, count) => sum + count, 0);
  const runs = 3 * Object.keys(cases).length;
  return {
    suite: 's',
    model: 'm',
    score: Math.round((10000 * passed) / runs) / 100,
    runs,
    recordedAt: '2026-12-28',
    cases: recorded,
    ...extra,
  };
};
const save = (before, after, options = {}) =>
  nextBaseline(before, after, { tolerance: 20, source: 'now', accepted: [], ...options });

test('a broken case is not saved until its drop is accepted, and the drop is recorded', () => {
  const before = run({ a: 3, b: 3 }, { source: 'old' });
  const after = run({ a: 3, b: 0 });
  assert.deepEqual(save(before, after), { baseline: null, dropped: ['b'] });
  assert.deepEqual(save(before, after, { accepted: ['a'] }).dropped, ['b']);
  assert.deepEqual(save(before, after, { accepted: ['b'] }), {
    baseline: { ...after, source: 'now', acceptedDrops: ['b'] },
    dropped: [],
  });
});

test('a score below the allowed drop is not saved even when no single case broke', () => {
  const before = run({ a: 3, b: 3, c: 3 });
  assert.deepEqual(save(before, run({ a: 2, b: 2, c: 3 })).dropped, ['a', 'b']);
  assert.deepEqual(save(before, run({ a: 2, b: 3, c: 3 }), { tolerance: 0 }).dropped, ['a']);
});

test('small dips do not lower the bar, so many of them cannot add up', () => {
  const before = run({ a: 3, b: 3, c: 3 }, { source: 'old', acceptedDrops: ['z'] });
  const kept = save(before, run({ a: 2, b: 3, c: 3 })).baseline;
  assert.deepEqual(kept.cases, before.cases);
  assert.equal(kept.score, 100);
  assert.equal(kept.source, 'now');
  assert.equal(kept.acceptedDrops, undefined);
});

test('a better run raises the bar, and new cases join without hiding a dip', () => {
  assert.equal(save(run({ a: 2, b: 3 }), run({ a: 3, b: 3 })).baseline.score, 100);
  const joined = save(run({ a: 3, b: 3, gone: 3 }), run({ a: 2, b: 3, fresh: 3 })).baseline;
  assert.deepEqual(joined.cases, run({ a: 3, b: 3, fresh: 3 }).cases);
  assert.equal(joined.score, 100);
  assert.equal(joined.runs, 9);
  assert.equal(save(null, run({ a: 1 })).baseline.score, 33.33);
});
