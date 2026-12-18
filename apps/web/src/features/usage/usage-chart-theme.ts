import type { Brand } from '@tulipfarm/sprout/brand-icon';

export type UsageBarTone =
  | 'claude'
  | 'google'
  | 'gemini'
  | 'openai'
  | 'grok'
  | 'deepseek'
  | 'kimi'
  | 'github'
  | 'chart-1'
  | 'chart-2'
  | 'chart-3'
  | 'chart-4'
  | 'chart-5'
  | 'muted';

const brandTones: Partial<Record<Brand, UsageBarTone>> = {
  claude: 'claude',
  google: 'google',
  gemini: 'gemini',
  openai: 'openai',
  grok: 'grok',
  deepseek: 'deepseek',
  kimi: 'kimi',
  github: 'github',
};

const brandCssVars: Record<
  'claude' | 'google' | 'gemini' | 'openai' | 'grok' | 'deepseek' | 'kimi' | 'github',
  string
> = {
  claude: 'var(--usage-brand-claude)',
  google: 'var(--usage-brand-google)',
  gemini: 'var(--usage-brand-gemini)',
  openai: 'var(--usage-brand-openai)',
  grok: 'var(--usage-brand-grok)',
  deepseek: 'var(--usage-brand-deepseek)',
  kimi: 'var(--usage-brand-kimi)',
  github: 'var(--usage-brand-github)',
};

const paletteTones: readonly UsageBarTone[] = ['chart-1', 'chart-2', 'chart-3', 'chart-4', 'chart-5'];

export function brandTone(brand: Brand | null | undefined): UsageBarTone | null {
  if (!brand) return null;
  return brandTones[brand] ?? null;
}

export function fallbackTone(index: number): UsageBarTone {
  return paletteTones[index] ?? 'muted';
}

export function chartPaletteColor(index: number): string {
  return index < 5 ? `var(--chart-${index + 1})` : 'var(--muted-foreground)';
}

export function seriesBrandColor(brand: Brand | null | undefined, repeatIndex: number, fallbackIndex: number): string {
  const tone = brandTone(brand);
  if (!tone || !(tone in brandCssVars)) return chartPaletteColor(fallbackIndex);
  const base = brandCssVars[tone as keyof typeof brandCssVars];
  if (repeatIndex <= 0) return base;
  const strength = Math.max(42, 76 - (repeatIndex - 1) * 16);
  return `color-mix(in oklch, ${base} ${strength}%, var(--background))`;
}

export const USAGE_BAR_SVG_WIDTH = 1000;
const SEGMENT_GAP = 3;
const MIN_BAR_WIDTH = 8;
const MIN_SEGMENT_WIDTH = 3;

export function formatShare(value: number, total: number): string {
  if (total <= 0 || value <= 0) return '0%';
  const pct = (value / total) * 100;
  if (pct < 1) return '<1%';
  return `${Math.round(pct)}%`;
}

export function layoutSegments<T extends { value: number }>(
  segments: readonly T[],
  maxTotal: number,
  svgWidth = USAGE_BAR_SVG_WIDTH,
): Array<{ segment: T; x: number; width: number }> {
  if (maxTotal <= 0 || !segments.length) return [];
  const totalValue = segments.reduce((sum, segment) => sum + Math.max(0, segment.value), 0);
  if (totalValue <= 0) return [];
  const rawTotalWidth = Math.min(svgWidth, Math.max(MIN_BAR_WIDTH, (totalValue / maxTotal) * svgWidth));
  const totalGaps = Math.max(0, segments.length - 1) * SEGMENT_GAP;
  const usableWidth = Math.max(MIN_BAR_WIDTH, Math.min(svgWidth - totalGaps, rawTotalWidth - totalGaps));
  const rawWidths = segments.map(segment =>
    Math.max(MIN_SEGMENT_WIDTH, (Math.max(0, segment.value) / totalValue) * usableWidth),
  );
  const rawSum = rawWidths.reduce((sum, w) => sum + w, 0);
  const scale = rawSum > usableWidth ? usableWidth / rawSum : 1;
  let cursor = 0;
  return segments.map((segment, index) => {
    const width = rawWidths[index]! * scale;
    const x = cursor;
    cursor += width + (index < segments.length - 1 ? SEGMENT_GAP : 0);
    return { segment, x, width };
  });
}
