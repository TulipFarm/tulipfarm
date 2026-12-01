interface Gaps {
  count: number;
  items: { kind: string }[];
}

export function knowledgeGapSummary(gaps: Gaps | null | undefined) {
  if (!gaps?.count) return null;
  const images = gaps.items.every(item => item.kind === 'image');
  const noun = images ? (gaps.count === 1 ? 'image' : 'images') : gaps.count === 1 ? 'part' : 'parts';
  return `${gaps.count} ${noun} couldn’t be read.`;
}

export function knowledgePlaceLabel(location: string | undefined) {
  return location ? `${location.charAt(0).toUpperCase()}${location.slice(1)}` : '';
}
