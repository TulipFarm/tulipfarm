import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  brandTone,
  chartPaletteColor,
  fallbackTone,
  formatShare,
  layoutSegments,
  seriesBrandColor,
  USAGE_BAR_SVG_WIDTH,
} from '../src/features/usage/usage-chart-theme.ts';

test('brandTone maps known model brands and returns null for unbranded values', () => {
  assert.equal(brandTone('claude'), 'claude');
  assert.equal(brandTone('google'), 'google');
  assert.equal(brandTone('gemini'), 'gemini');
  assert.equal(brandTone('openai'), 'openai');
  assert.equal(brandTone('grok'), 'grok');
  assert.equal(brandTone('deepseek'), 'deepseek');
  assert.equal(brandTone('kimi'), 'kimi');
  assert.equal(brandTone('github'), 'github');
  assert.equal(brandTone(null), null);
  assert.equal(brandTone(undefined), null);
  assert.equal(brandTone('slack'), null);
});

test('fallbackTone cycles through five chart tones before muting', () => {
  assert.deepEqual(
    [0, 1, 2, 3, 4, 5, 6].map(index => fallbackTone(index)),
    ['chart-1', 'chart-2', 'chart-3', 'chart-4', 'chart-5', 'muted', 'muted'],
  );
});

test('seriesBrandColor uses brand CSS variables, lightens repeated vendors, and falls back for unknown brands', () => {
  assert.equal(seriesBrandColor('claude', 0, 0), 'var(--usage-brand-claude)');
  assert.equal(
    seriesBrandColor('claude', 1, 1),
    'color-mix(in oklch, var(--usage-brand-claude) 76%, var(--background))',
  );
  assert.equal(
    seriesBrandColor('claude', 2, 2),
    'color-mix(in oklch, var(--usage-brand-claude) 60%, var(--background))',
  );
  assert.equal(
    seriesBrandColor('claude', 5, 3),
    'color-mix(in oklch, var(--usage-brand-claude) 42%, var(--background))',
  );
  assert.equal(seriesBrandColor(null, 0, 2), chartPaletteColor(2));
  assert.equal(seriesBrandColor(undefined, 0, 6), 'var(--muted-foreground)');
});

test('formatShare handles zero, sub-percent, and rounded percentages', () => {
  assert.equal(formatShare(0, 100), '0%');
  assert.equal(formatShare(10, 0), '0%');
  assert.equal(formatShare(1, 500), '<1%');
  assert.equal(formatShare(52, 100), '52%');
  assert.equal(formatShare(2, 3), '67%');
});

test('layoutSegments stays within the SVG viewBox even with tiny clamped tail segments', () => {
  assert.deepEqual(layoutSegments([], 100), []);
  assert.deepEqual(layoutSegments([{ value: 50 }], 0), []);
  assert.deepEqual(layoutSegments([{ value: 0 }], 100), []);

  const half = layoutSegments([{ value: 50 }], 100);
  assert.equal(half.length, 1);
  assert.equal(half[0]!.x, 0);
  assert.equal(half[0]!.width, USAGE_BAR_SVG_WIDTH / 2);

  const extreme = layoutSegments([{ value: 9990 }, { value: 5 }, { value: 5 }], 10000);
  assert.equal(extreme.length, 3);
  const last = extreme[extreme.length - 1]!;
  assert.ok(last.x + last.width <= USAGE_BAR_SVG_WIDTH + 0.001, 'segments must not overflow viewBox');
  for (const rect of extreme) assert.ok(rect.width > 0, 'every segment has positive width');
});
