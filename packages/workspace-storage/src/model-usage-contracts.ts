import { z } from 'zod';

export const usageDimensionSchema = z.enum([
  'model',
  'provider',
  'paidBy',
  'connection',
  'usedBy',
  'member',
  'agent',
  'activity',
  'fallback',
  'day',
  'week',
]);
export type UsageDimension = z.infer<typeof usageDimensionSchema>;
export const usageFilterDimensionSchema = usageDimensionSchema.exclude(['day', 'week']);
export type UsageFilterDimension = z.infer<typeof usageFilterDimensionSchema>;
export const usageFilterDimensions = usageFilterDimensionSchema.options;

export const usagePaidBySchema = z.enum(['credits', 'plan', 'key']);
export type UsagePaidBy = z.infer<typeof usagePaidBySchema>;

export const usageQuerySchema = z.object({
  from: z.iso.datetime({ offset: true }),
  to: z.iso.datetime({ offset: true }),
  group: z.array(usageDimensionSchema).min(1).max(2),
  filters: z.partialRecord(usageFilterDimensionSchema, z.array(z.string().max(300)).max(200)).default({}),
  timeZone: z.string().max(64).default('UTC'),
});
export type UsageQuery = z.infer<typeof usageQuerySchema>;

export const usageMeasuresSchema = z.object({
  requests: z.number().nonnegative(),
  inputTokens: z.number().nonnegative(),
  outputTokens: z.number().nonnegative(),
  totalTokens: z.number().nonnegative(),
  credits: z.number().nonnegative(),
  billedUsd: z.number().nonnegative(),
  planValueUsd: z.number().nonnegative(),
  fallbacks: z.number().nonnegative(),
});
export type UsageMeasures = z.infer<typeof usageMeasuresSchema>;
export type UsageMeasure = keyof UsageMeasures;

export const usagePlanStatusSchema = z.object({
  status: z.enum(['available', 'limit-reached', 'reconnect']),
  limitedAt: z.string().nullable(),
  premiumRequests: z.object({ remaining: z.number(), entitlement: z.number() }).nullable(),
});
export type UsagePlanStatus = z.infer<typeof usagePlanStatusSchema>;

export const usageConnectionSchema = z.object({
  id: z.string(),
  provider: z.enum([
    'chatgpt',
    'claude',
    'copilot',
    'byok-anthropic',
    'byok-openai',
    'byok-google',
    'byok-xai',
    'byok-openai-compatible',
  ]),
  ownerMembershipId: z.string(),
  plan: z.string().nullable(),
  status: usagePlanStatusSchema,
});
export type UsageConnection = z.infer<typeof usageConnectionSchema>;

export const usageResourceCategorySchema = z.enum(['compute', 'storage']);
export type UsageResourceCategory = z.infer<typeof usageResourceCategorySchema>;

export const usageResourceSchema = z.object({
  category: usageResourceCategorySchema,
  activity: z.string(),
  id: z.string(),
  events: z.number().nonnegative(),
  credits: z.number().nonnegative(),
  billedUsd: z.number().nonnegative(),
});
export type UsageResource = z.infer<typeof usageResourceSchema>;

export const usageReportSchema = z.object({
  viewer: z.object({ membershipId: z.string(), admin: z.boolean() }),
  balance: z.object({
    available: z.number().nullable(),
    granted: z.number().nullable(),
    grace: z.number().nonnegative().nullable().optional(),
    creditsPerUsd: z.number().positive().default(100),
  }),
  rows: z.array(usageMeasuresSchema.extend({ keys: z.array(z.string()) })),
  series: z.array(usageMeasuresSchema.extend({ date: z.string(), key: z.string() })),
  options: z.partialRecord(usageFilterDimensionSchema, z.array(usageMeasuresSchema.extend({ value: z.string() }))),
  resources: z.array(usageResourceSchema).default([]),
  labels: z.object({
    models: z.record(z.string(), z.object({ name: z.string(), vendor: z.string().nullable() })),
    agents: z.record(z.string(), z.string()),
    connections: z.record(z.string(), usageConnectionSchema),
  }),
  detailSince: z.string().nullable(),
  truncated: z.boolean(),
});
export type UsageReport = z.infer<typeof usageReportSchema>;
