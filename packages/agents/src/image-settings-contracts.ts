import { z } from 'zod';
import { modelFamilyIdSchema } from '@tulipfarm/config/model-identifier';

const settings = {
  recognitionFamilyId: modelFamilyIdSchema.nullable(),
  defaultImageModelId: modelFamilyIdSchema.nullable(),
  generationEnabled: z.boolean(),
};

export const imageSettingsCommandSchema = z.strictObject({
  requestId: z.uuid(),
  expectedRevision: z.number().int().nonnegative().max(2147483646),
  ...settings,
});
export const imageSettingsChoiceSchema = z.object({
  id: modelFamilyIdSchema,
  name: z.string(),
  enabled: z.boolean(),
});
export const imageSettingsSchema = z.object({
  ...settings,
  revision: z.number().int().nonnegative(),
  editorMembershipId: z.uuid().nullable(),
  updatedAt: z.string().nullable(),
  effective: z.object({
    recognitionFamilyId: modelFamilyIdSchema.nullable(),
    defaultImageModelId: modelFamilyIdSchema.nullable(),
  }),
  recognitionFamilies: z.array(imageSettingsChoiceSchema),
  imageModels: z.array(imageSettingsChoiceSchema),
});
export const imageSettingsReceiptSchema = imageSettingsSchema.extend({ requestId: z.uuid() });

export type ImageSettings = z.infer<typeof imageSettingsSchema>;
export type ImageSettingsCommand = z.infer<typeof imageSettingsCommandSchema>;
