type Ordered = { sequence: number; turnSequence?: number | null | undefined };

export function transcriptOrder<T extends Ordered>(messages: readonly T[]): T[] {
  return [...messages].sort(
    (a, b) => (a.turnSequence ?? a.sequence) - (b.turnSequence ?? b.sequence) || a.sequence - b.sequence,
  );
}
