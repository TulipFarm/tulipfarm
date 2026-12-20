import { isDeepStrictEqual } from 'node:util';
import { z } from 'zod';

const identifier = z
  .string()
  .min(1)
  .max(512)
  .refine(value => value.trim() === value);
const positive = z.number().int().positive();
const evidence = z.strictObject({
  workspaceId: identifier,
  identity: identifier,
  generation: positive,
  actor: identifier,
  operation: identifier,
  record: identifier,
  state: identifier,
  version: positive,
  source: z.literal('readback'),
  observedAt: positive,
});
export type Proof = z.infer<typeof evidence>;
export type ExpectedOutcome = Omit<Proof, 'source' | 'observedAt'>;

export function verifyOutcome(
  expected: ExpectedOutcome,
  records: unknown,
  requestedAt: number,
  now = Date.now(),
): Proof | null {
  if (
    !Array.isArray(records) ||
    records.length !== 1 ||
    !Number.isSafeInteger(requestedAt) ||
    !Number.isSafeInteger(now)
  )
    return null;
  const parsed = evidence.safeParse(records[0]);
  if (!parsed.success) return null;
  const { observedAt, source, ...actual } = parsed.data;
  if (observedAt < requestedAt || observedAt > now || now - observedAt > 30_000 || !isDeepStrictEqual(expected, actual))
    return null;
  return { ...actual, source, observedAt };
}
