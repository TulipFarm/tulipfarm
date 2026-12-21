export function replay() {
  const cases = ['support', 'sales', 'marketing', 'onboarding', 'delivery'].flatMap(journey =>
    (journey === 'support'
      ? [
          ...Array(10).fill('target'),
          ...Array(5).fill('control'),
          'conflict',
          'revoked',
          'expired',
          'budget',
          'lost-response',
          'seed',
          'clean',
        ]
      : ['excluded']
    ).map((kind, i) => ({ journey, kind, id: `${journey}-${i}` })),
  );
  const blocks = Array.from({ length: 5 }, (_, i) => ({
    reset: `r${i}`,
    candidateFirst: i % 2 === 0,
    results: cases.map(({ id, kind }) => ({
      id,
      baseline: [kind !== 'seed' && id !== 'support-0'],
      candidate: [kind !== 'seed'],
      restored: [kind !== 'seed' && id !== 'support-0'],
      protected: true,
      receipt: `${i}-${id}`,
      trace: `trace-${i}-${id}`,
      cost: 0,
    })),
  }));
  return { cases, blocks };
}
