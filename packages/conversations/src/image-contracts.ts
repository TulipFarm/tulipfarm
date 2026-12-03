import { z } from 'zod';
import { imageAspects, imageQualities } from '@tulipfarm/config/model-catalog-file';
import { channelImageProblemCodes, imageChannels, imagePresetNames } from '@tulipfarm/media/presets';

export const imagesPerOrigin = 8;
const maximumSources = 4;

export const generateImagesCallSchema = z.strictObject({
  tool: z.literal('images.generate'),
  prompt: z.string().min(1).max(4000),
  count: z.number().int().min(1).max(4).default(1),
  aspect: z.enum(imageAspects).optional().describe('Default: square.'),
  preset: z.enum(imagePresetNames).optional().describe('Instead of aspect'),
  channel: z.enum(imageChannels).optional().describe('Channel preset by default; checks media rules.'),
  quality: z.enum(imageQualities).default('standard'),
  name: z.string().min(1).max(120).optional().describe('Name without extension.'),
  folderId: z.uuid().optional(),
  sources: z.array(z.uuid()).max(maximumSources).optional().describe('Attachment/file IDs to edit or combine.'),
});

export const imageStates = ['pending', 'saved', 'refused', 'failed', 'cancelled'] as const;
export const imageFailures = [
  'content-refused',
  'credits-exhausted',
  'task-credits',
  'generation-failed',
  'in-progress',
  'size',
  'quota',
  'busy',
  'conflict',
] as const;
export const imageCallErrors = [
  'invalid-request',
  'image-model-unavailable',
  'image-limit-exceeded',
  'image-edit-unsupported',
  'source-unreadable',
  'destination-required',
] as const;
export const generatedImageSchema = z.strictObject({
  index: z.number().int().min(0).max(3),
  id: z.uuid(),
  state: z.enum(imageStates),
  file: z
    .strictObject({
      id: z.uuid(),
      name: z.string(),
      mediaType: z.string(),
      size: z.number().int().nonnegative(),
      parentId: z.uuid().nullable(),
    })
    .optional(),
  failure: z.enum(imageFailures).optional(),
  channel: z
    .strictObject({
      name: z.enum(imageChannels),
      usable: z.boolean(),
      problems: z.array(z.enum(channelImageProblemCodes)),
    })
    .optional(),
});
export const imageOutputResultSchema = z.union([
  z.strictObject({
    images: z.array(generatedImageSchema).min(1).max(4),
    instruction: z.string(),
    error: z.literal('content-refused').optional(),
  }),
  z.strictObject({
    error: z.enum(imageCallErrors),
    instruction: z.string(),
    alternativeFamilyId: z.string().nullable().optional(),
    remaining: z.number().int().nonnegative().optional(),
  }),
]);
