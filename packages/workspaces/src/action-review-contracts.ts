import { z } from 'zod';
import { reviewActionSchema, reviewPolicySchema } from '@tulipfarm/workspace-storage/action-review-contracts';

const revision = z.number().int().nonnegative();
export const reviewActions = reviewActionSchema.options;
export const actionReviewSettingsSchema = reviewPolicySchema.extend({ canManage: z.boolean() });
export const saveReviewSchema = z.discriminatedUnion('mode', [
  z.strictObject({ mode: z.literal('auto'), expectedRevision: revision }),
  z.strictObject({ mode: z.literal('risk'), expectedRevision: revision }),
  z.strictObject({
    mode: z.literal('ask'),
    expectedRevision: revision,
    actions: z
      .array(reviewActionSchema)
      .min(1)
      .max(reviewActions.length)
      .refine(actions => new Set(actions).size === actions.length, 'Choose each action once'),
  }),
]);
