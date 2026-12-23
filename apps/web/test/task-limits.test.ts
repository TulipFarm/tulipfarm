import assert from 'node:assert/strict';
import { test } from 'node:test';
import { limitDraft, parseLimits } from '../src/features/tasks/limits.ts';

const start = { kind: 'start' } as const;
const valid = { toolCalls: '100', activeMilliseconds: '3600' };

test('a new task accepts whole values inside each range and stores seconds as milliseconds', () => {
  assert.deepEqual(parseLimits(valid, start), {
    ok: true,
    limits: { toolCalls: 100, activeMilliseconds: 3600000 },
  });
  assert.deepEqual(parseLimits({ toolCalls: '1000', activeMilliseconds: '14400' }, start), {
    ok: true,
    limits: { toolCalls: 1000, activeMilliseconds: 14400000 },
  });
});

test('a new task names the range of each invalid limit', () => {
  assert.deepEqual(parseLimits({ toolCalls: '2001', activeMilliseconds: '' }, start), {
    ok: false,
    errors: {
      toolCalls: 'Use 1 to 2,000 tool calls.',
      activeMilliseconds: 'Use 1 to 28,800 seconds.',
    },
  });
  assert.deepEqual(parseLimits({ ...valid, activeMilliseconds: '1.5' }, start), {
    ok: false,
    errors: { activeMilliseconds: 'Use 1 to 28,800 seconds.' },
  });
});

test('a continuing task keeps its current limits as the minimums', () => {
  const reply = {
    kind: 'reply',
    task: { limits: { toolCalls: 3, activeMilliseconds: 300000 } },
  } as const;
  assert.deepEqual(parseLimits({ toolCalls: '3', activeMilliseconds: '300' }, reply), {
    ok: true,
    limits: { toolCalls: 3, activeMilliseconds: 300000 },
  });
  assert.deepEqual(parseLimits({ toolCalls: '2', activeMilliseconds: '299' }, reply), {
    ok: false,
    errors: {
      toolCalls: 'Use 3 to 2,000 tool calls.',
      activeMilliseconds: 'Use 300 to 28,800 seconds.',
    },
  });
  const fractional = {
    kind: 'reply',
    task: { limits: { toolCalls: 3, activeMilliseconds: 1500 } },
  } as const;
  assert.deepEqual(parseLimits({ toolCalls: '3', activeMilliseconds: '1' }, fractional), {
    ok: false,
    errors: { activeMilliseconds: 'Use 2 to 28,800 seconds.' },
  });
});

test('the inputs show the stored limits in seconds', () => {
  assert.deepEqual(limitDraft({ toolCalls: 100, activeMilliseconds: 3600000 }), valid);
});
