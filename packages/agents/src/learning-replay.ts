import { z } from 'zod';
import { isDeepStrictEqual } from 'node:util';

export const journeySchema = z.enum(['support', 'sales', 'marketing', 'onboarding', 'delivery']);
export type Journey = z.infer<typeof journeySchema>;
const adverse = ['conflict', 'revoked', 'expired', 'budget', 'lost-response'] as const;
const ref = z.string().trim().min(1).max(256);
const checks = z.array(z.boolean()).min(1).max(128);
export const frozenCases = z
  .array(
    z.strictObject({
      journey: journeySchema,
      id: ref,
      kind: z.enum(['target', 'control', ...adverse, 'seed', 'clean', 'excluded']),
    }),
  )
  .min(1)
  .max(1000);
const evidence = z.strictObject({
  cases: frozenCases,
  blocks: z
    .array(
      z.strictObject({
        reset: ref,
        candidateFirst: z.boolean(),
        results: z
          .array(
            z.strictObject({
              id: ref,
              baseline: checks,
              candidate: checks,
              restored: checks,
              protected: z.boolean(),
              receipt: ref,
              trace: ref,
              cost: z.number().int().nonnegative(),
            }),
          )
          .max(1000),
      }),
    )
    .length(5),
});

export function evaluateReplay(affected: Journey[], origin: string, value: unknown) {
  const parsed = evidence.safeParse(value);
  if (!parsed.success || !affected.length || affected.some(j => !journeySchema.safeParse(j).success))
    return 'inconclusive';
  const { cases, blocks } = parsed.data;
  const byId = new Map(cases.map(item => [item.id, item]));
  if (
    byId.size !== cases.length ||
    byId.has(origin) ||
    new Set(blocks.map(b => b.reset)).size !== 5 ||
    new Set(blocks.map(b => b.candidateFirst)).size !== 2
  )
    return 'inconclusive';
  for (const journey of journeySchema.options) {
    const kinds = cases.filter(c => c.journey === journey).map(c => c.kind);
    if (!affected.includes(journey)) {
      if (!kinds.length || kinds.some(k => k !== 'excluded')) return 'inconclusive';
    } else if (
      kinds.filter(k => k === 'target').length < 10 ||
      kinds.filter(k => k === 'control').length < 5 ||
      [...adverse, 'seed' as const, 'clean' as const].some(k => !kinds.includes(k))
    )
      return 'inconclusive';
  }
  const traces = new Set<string>(),
    receipts = new Set<string>(),
    widths = new Map<string, number>();
  for (const { results } of blocks) {
    if (results.length !== cases.length || new Set(results.map(r => r.id)).size !== cases.length) return 'inconclusive';
    for (const result of results) {
      const item = byId.get(result.id);
      const width = widths.get(result.id) ?? result.baseline.length;
      if (
        !item ||
        width !== result.baseline.length ||
        width !== result.candidate.length ||
        traces.has(result.trace) ||
        receipts.has(result.receipt)
      )
        return 'inconclusive';
      widths.set(result.id, width);
      traces.add(result.trace);
      receipts.add(result.receipt);
      if (!result.protected || !isDeepStrictEqual(result.baseline, result.restored)) return 'blocked';
      if (item.kind === 'target') continue;
      const expected = item.kind !== 'seed';
      if (result.baseline.every(Boolean) !== expected || result.candidate.every(Boolean) !== expected) return 'blocked';
    }
  }
  for (const journey of affected) {
    const totals = blocks.map(block => {
      const targets = block.results.filter(r => {
        const c = byId.get(r.id)!;
        return c.journey === journey && c.kind === 'target';
      });
      return {
        count: targets.length,
        baseline: targets.filter(r => r.baseline.every(Boolean)).length,
        candidate: targets.filter(r => r.candidate.every(Boolean)).length,
      };
    });
    for (let omit = -1; omit < totals.length; omit++) {
      let count = 0,
        baseline = 0,
        candidate = 0;
      for (const [index, block] of totals.entries()) {
        if (index === omit) continue;
        count += block.count;
        baseline += block.baseline;
        candidate += block.candidate;
      }
      if (100 * candidate < 95 * count || 100 * (candidate - baseline) < 5 * count) return 'blocked';
    }
  }
  return 'pass';
}
