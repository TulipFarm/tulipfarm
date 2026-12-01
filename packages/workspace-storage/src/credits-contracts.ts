import { z } from 'zod';

export const creditActivitySchema = z.enum([
  'chat',
  'agent',
  'other',
  'table-search',
  'knowledge-ingestion',
  'knowledge-query',
  'knowledge-reindex',
  'app-build',
  'app-hosting',
  'storage',
  'compute',
  'image-generation',
  'image-recognition',
]);

export const creditUsageScopeSchema = z.enum(['workspace', 'personal']);

export const creditSummarySchema = z.object({
  scope: creditUsageScopeSchema.optional(),
  available: z.number().nullable(),
  granted: z.number().nonnegative().nullable(),
  grace: z.number().nonnegative().nullable().optional(),
  used: z.number().nonnegative(),
  held: z.number().nonnegative(),
  unfunded: z.number().nonnegative().optional(),
  days: z.array(z.object({ date: z.string(), credits: z.number().nonnegative() })),
  breakdown: z.array(
    z.object({
      modelId: z.string(),
      agentId: z.string().nullable(),
      agentName: z.string().nullable().optional(),
      activity: creditActivitySchema,
      credits: z.number().nonnegative(),
      calls: z.number().int().nonnegative(),
    }),
  ),
  series: z.array(
    z.object({
      date: z.string(),
      modelId: z.string(),
      agentId: z.string().nullable(),
      agentName: z.string().nullable().optional(),
      activity: creditActivitySchema,
      credits: z.number().nonnegative(),
      calls: z.number().int().nonnegative(),
    }),
  ),
});
export type CreditSummary = z.infer<typeof creditSummarySchema>;
