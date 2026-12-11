import { z } from 'zod';
import { modelFamilyIdSchema, modelIdentifierSchema as identifier } from './model-identifier.ts';
import { modelProviderSchema } from './model-capabilities.ts';

export { modelFamilyIdSchema, modelIdentifierSchema } from './model-identifier.ts';

const ratesSchema = z
  .strictObject({
    input: z.number().nonnegative(),
    output: z.number().nonnegative(),
    cacheRead: z.number().nonnegative().optional(),
    cacheWrite: z.number().nonnegative().optional(),
    cacheWrite5m: z.number().nonnegative().optional(),
    cacheWrite1h: z.number().nonnegative().optional(),
  })
  .readonly();
export const modelPriceSchema = z
  .strictObject({
    validFrom: z.iso.date().nullable(),
    validUntilExclusive: z.iso.date().nullable(),
    promptTokensAbove: z.number().int().nonnegative().nullable(),
    usdPerMillionTokens: ratesSchema,
  })
  .readonly();
export type ModelPrice = z.infer<typeof modelPriceSchema>;

export const modelMappingSchema = z
  .strictObject({
    format: z.literal(1),
    revision: identifier,
    pricingRevision: identifier,
    families: z
      .array(z.strictObject({ id: modelFamilyIdSchema, modelId: identifier }).readonly())
      .min(1)
      .readonly(),
  })
  .superRefine((value, ctx) => {
    if (new Set(value.families.map(family => family.id)).size !== value.families.length)
      ctx.addIssue({ code: 'custom', message: 'Duplicate model family' });
  })
  .readonly();

const tokenLimit = z.number().int().positive().max(Number.MAX_SAFE_INTEGER);

export const qualifiedModelRouteSchema = z
  .strictObject({
    id: identifier,
    modelId: identifier,
    provider: modelProviderSchema,
    deployment: z.string().min(1).max(200),
    location: identifier,
    adapterVersion: z.literal(1),
    qualification: z.string().min(1).max(500),
    lifecycle: z.enum(['candidate', 'current', 'deprecated', 'retired']),
    maxInputTokens: tokenLimit,
    maxOutputTokens: tokenLimit,
    boundedDecision: z.literal(true),
  })
  .readonly();
export const resolvedModelShapeSchema = z
  .strictObject({
    familyId: modelFamilyIdSchema,
    modelId: identifier,
    mappingRevision: identifier,
    pricingRevision: identifier,
    route: qualifiedModelRouteSchema,
    rates: z.array(modelPriceSchema).min(1).readonly(),
  })
  .readonly();
export type ResolvedModel = z.infer<typeof resolvedModelShapeSchema>;

export class ModelResolutionError extends Error {
  readonly code: 'unknown-family' | 'unknown-model' | 'unsupported-pricing' | 'route-unavailable' | 'ambiguous-route';
  constructor(code: ModelResolutionError['code']) {
    super(code);
    this.code = code;
  }
}
