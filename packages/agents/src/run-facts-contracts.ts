import { z } from 'zod';
import { timeZoneSchema } from '@tulipfarm/conversations/contracts';

export const runFactsSchema = z.strictObject({
  person: z.strictObject({ name: z.string().min(1).max(200).optional(), role: z.string().min(1) }).optional(),
  workspaceName: z.string().min(1).optional(),
  timeZone: timeZoneSchema.optional(),
});
export type RunFacts = z.infer<typeof runFactsSchema>;
