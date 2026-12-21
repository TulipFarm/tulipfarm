import assert from 'node:assert/strict';
import { test } from 'node:test';
import { evaluateReplay } from '../src/learning-replay.ts';
import { replay } from './learning-fixture.ts';

test('replay requires a robust improvement, complete controls and exact restoration', () => {
  const check = data => evaluateReplay(['support'], 'original', data);
  assert.equal(check(replay()), 'pass');
  for (const change of [
    data => data.blocks.pop(),
    data => data.blocks[0].results.pop(),
    data => (data.blocks[0].results[0].restored = [true]),
    data => (data.blocks[0].results[1].protected = false),
    data => (data.blocks[0].results[20].candidate = [true]),
    data => (data.blocks[0].results[15].candidate = [false]),
    data => (data.cases[0].id = 'original'),
    data => data.blocks.forEach(block => (block.candidateFirst = true)),
    data => data.blocks.slice(0, 3).forEach(block => (block.results[0].baseline = block.results[0].restored = [true])),
    data => data.blocks.slice(0, 3).forEach(block => (block.results[1].candidate = [false])),
  ]) {
    const data = replay();
    change(data);
    assert.notEqual(check(data), 'pass');
  }
});
