import { z } from 'zod';

export const journeySchema = z.enum(['support', 'sales', 'marketing', 'onboarding', 'delivery']);
export type Journey = z.infer<typeof journeySchema>;
