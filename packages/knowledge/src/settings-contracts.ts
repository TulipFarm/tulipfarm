import { z } from 'zod';

export const knowledgeSettingsSchema = z.strictObject({ mediaRecognition: z.boolean(), canManage: z.boolean() });
export const knowledgeSettingsUpdateSchema = z.strictObject({ mediaRecognition: z.boolean() });
export type KnowledgeSettings = z.infer<typeof knowledgeSettingsSchema>;
