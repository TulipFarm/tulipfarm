import { z } from 'zod';
import { modelProviderSchema } from './model-capabilities.ts';
import { modelFamilyIdSchema, modelIdentifierSchema } from './model-identifier.ts';

const family = z.strictObject({
  id: modelFamilyIdSchema,
  displayName: z.string().min(1),
  vendor: modelIdentifierSchema.describe(
    'Who makes the model, from the catalog entry; clients use it for branding and show a neutral logo when unknown',
  ),
  currentVersion: z
    .string()
    .min(1)
    .nullable()
    .describe('Active registry model ID, including restricted routes; null when no active mapping exists'),
  provider: modelProviderSchema,
  inputCreditsPerMillionTokens: z
    .number()
    .nonnegative()
    .nullable()
    .describe(
      'Date-effective base-context input rate, before aggregate rounding; null when unknown or the family is unmetered',
    ),
  outputCreditsPerMillionTokens: z
    .number()
    .nonnegative()
    .nullable()
    .describe(
      'Date-effective base-context output rate, before aggregate rounding; null when unknown or the family is unmetered',
    ),
  speed: z
    .number()
    .positive()
    .nullable()
    .default(null)
    .describe('Output tokens per second from the catalog, for the picker speed rating; null when unknown'),
  quality: z
    .number()
    .positive()
    .nullable()
    .default(null)
    .describe('Benchmark score from the catalog, for the picker quality rating; null when unknown'),
  imageInput: z
    .boolean()
    .default(false)
    .describe('Reads attached images directly; otherwise it reads their recognised text'),
  imageModelId: modelFamilyIdSchema
    .nullable()
    .default(null)
    .describe("Image model paired with this family; null uses the workspace's default image model"),
  planUsage: z
    .strictObject({
      plan: z.enum(['own', 'shared']).describe("The member's own plan, or one shared with them"),
      status: z
        .enum(['available', 'limit-reached'])
        .describe("Learned from replies: the plan's last reply refused for its usage limit, until it answers again"),
      limitedAt: z.iso
        .datetime({ offset: true })
        .nullable()
        .describe('When the plan last refused a reply for its usage limit; null while available'),
      premiumRequests: z
        .strictObject({ remaining: z.number().int().nonnegative(), entitlement: z.number().int().positive() })
        .nullable()
        .describe("GitHub Copilot's remaining premium requests this period; null when unknown or not Copilot"),
    })
    .optional()
    .describe('Usage status of the plan a plan model runs on for the member; absent for models the workspace pays for'),
});

export const modelCatalogFamilySchema = z.discriminatedUnion('available', [
  family.extend({
    available: z.literal(true),
    unavailableReason: z.null(),
    mappingRevision: modelIdentifierSchema,
    pricingRevision: modelIdentifierSchema,
    fallbackFor: z.array(modelFamilyIdSchema).describe('Source families for which this family is an eligible fallback'),
  }),
  family.extend({
    available: z.literal(false),
    unavailableReason: z
      .enum(['model-family-unavailable', 'model-family-paused', 'workspace-disabled'])
      .describe(
        'Platform unavailability takes precedence over a platform pause, and a pause over workspace disablement. A paused family is served for existing agents and chats but cannot be chosen for new ones. Workspace enabled state is reported by model-policy/availability.',
      ),
    mappingRevision: modelIdentifierSchema.nullable(),
    pricingRevision: modelIdentifierSchema.nullable(),
    fallbackFor: z.array(modelFamilyIdSchema).max(0),
  }),
]);

const aspectCredits = z.strictObject({
  square: z.number().nonnegative(),
  portrait: z.number().nonnegative(),
  landscape: z.number().nonnegative(),
});
export const modelCatalogImageModelSchema = z.strictObject({
  id: modelFamilyIdSchema,
  displayName: z.string().min(1),
  vendor: modelIdentifierSchema,
  provider: modelProviderSchema,
  edits: z.boolean().describe('Can edit or combine source images'),
  available: z.boolean(),
  unavailableReason: z
    .enum(['image-model-unavailable', 'image-model-paused', 'workspace-disabled'])
    .nullable()
    .describe(
      'Null when available. Not served by this deployment, paused by the operator, or disabled by the workspace.',
    ),
  creditsPerImage: z
    .strictObject({ standard: aspectCredits, high: aspectCredits })
    .nullable()
    .describe('Credits per generated image by quality and shape; null when priced by tokens or unmetered'),
  outputCreditsPerMillionTokens: z
    .number()
    .nonnegative()
    .nullable()
    .describe('Date-effective base output rate for token-priced image models; null otherwise'),
});

export const modelCatalogSchema = z.strictObject({
  families: z.array(modelCatalogFamilySchema),
  imageModels: z.array(modelCatalogImageModelSchema).default([]),
  defaultChatFamilyId: modelFamilyIdSchema
    .nullable()
    .optional()
    .describe("Family new chats and agents use unless the person chose one: the server catalog's default model"),
  planFee: z
    .boolean()
    .optional()
    .describe('True when chat replies on a connected ChatGPT, Claude or GitHub Copilot plan also cost a credit fee'),
});
export type ModelCatalog = z.infer<typeof modelCatalogSchema>;
export type ModelCatalogFamily = z.infer<typeof modelCatalogFamilySchema>;
export type ModelCatalogImageModel = z.infer<typeof modelCatalogImageModelSchema>;
