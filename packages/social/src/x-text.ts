export const xTextWeights = {
  scale: 100,
  defaultWeight: 200,
  transformedUrlLength: 23,
  ranges: [
    { start: 0, end: 4351, weight: 100 },
    { start: 8192, end: 8205, weight: 100 },
    { start: 8208, end: 8223, weight: 100 },
    { start: 8242, end: 8247, weight: 100 },
  ],
} as const;

export const xTextLimits = { standard: 280, premium: 25000 } as const;

const link =
  /(?:https?:\/\/|www\.)[^\s]+|(?<![\p{L}\p{N}@._-])(?:[\p{L}\p{N}](?:[\p{L}\p{N}-]*[\p{L}\p{N}])?\.)+[a-z]{2,63}(?:\/[^\s]*)?(?![\p{L}\p{N}@_-])/giu;
const trailing = /[.,;:!?'")\]]+$/u;
const emoji = new RegExp('^\\p{RGI_Emoji}$', 'v');
const graphemes = new Intl.Segmenter('en', { granularity: 'grapheme' });

function codePointWeight(codePoint: number) {
  for (const range of xTextWeights.ranges) if (codePoint >= range.start && codePoint <= range.end) return range.weight;
  return xTextWeights.defaultWeight;
}

function plainWeight(text: string) {
  let weight = 0;
  for (const { segment } of graphemes.segment(text)) {
    if (emoji.test(segment)) {
      weight += xTextWeights.defaultWeight;
      continue;
    }
    for (const character of segment) weight += codePointWeight(character.codePointAt(0)!);
  }
  return weight;
}

export function xWeightedLength(text: string): number {
  const normalized = text.normalize('NFC');
  let weight = 0;
  let index = 0;
  for (const match of normalized.matchAll(link)) {
    const url = match[0].replace(trailing, '');
    weight += plainWeight(normalized.slice(index, match.index));
    weight += xTextWeights.transformedUrlLength * xTextWeights.scale;
    index = match.index + url.length;
  }
  weight += plainWeight(normalized.slice(index));
  return weight / xTextWeights.scale;
}
