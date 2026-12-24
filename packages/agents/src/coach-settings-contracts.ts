import { z } from 'zod';
import { modelFamilyIdSchema } from '@tulipfarm/config/model-identifier';

const settings = { modelId: modelFamilyIdSchema.nullable() };

export const coachModelUnavailableReasons = [
  'limits-not-set',
  'personal-plan',
  'turned-off',
  'not-served',
  'input-limit',
  'output-limit',
  'price-unknown',
  'spend-limit',
] as const;
export const coachModelSources = ['workspace', 'subscription', 'byok'] as const;

export const coachSettingsCommandSchema = z.strictObject({
  requestId: z.uuid(),
  expectedRevision: z.number().int().nonnegative().max(2147483646),
  ...settings,
});
export const coachModelChoiceSchema = z.object({
  id: modelFamilyIdSchema,
  name: z.string(),
  source: z.enum(coachModelSources),
  provider: z.string(),
  unavailableReason: z.enum(coachModelUnavailableReasons).nullable(),
});
export const coachSettingsSchema = z.object({
  ...settings,
  deploymentModelName: z.string().nullable(),
  limitsSet: z.boolean(),
  revision: z.number().int().nonnegative(),
  editorMembershipId: z.uuid().nullable(),
  updatedAt: z.string().nullable(),
  models: z.array(coachModelChoiceSchema),
});
export const coachSettingsReceiptSchema = coachSettingsSchema.extend({ requestId: z.uuid() });

export type CoachModelUnavailableReason = (typeof coachModelUnavailableReasons)[number];
export type CoachModelChoice = z.infer<typeof coachModelChoiceSchema>;
export type CoachSettings = z.infer<typeof coachSettingsSchema>;
export type CoachSettingsCommand = z.infer<typeof coachSettingsCommandSchema>;
