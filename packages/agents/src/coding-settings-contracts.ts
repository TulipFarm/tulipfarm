import { z } from 'zod';
import { modelFamilyIdSchema } from '@tulipfarm/config/model-identifier';
import { planModelOfFamily } from '@tulipfarm/config/plan-models';
import { codingAgents, type CodingAgent } from './coding-run-contracts.ts';

const settings = { defaultModelId: modelFamilyIdSchema.nullable() };

export const codingModelUnavailableReasons = ['turned-off', 'private-endpoint', 'unsupported-provider'] as const;
export const codingModelSources = ['workspace', 'subscription', 'byok'] as const;

export const codingSettingsCommandSchema = z.strictObject({
  requestId: z.uuid(),
  expectedRevision: z.number().int().nonnegative().max(2147483646),
  ...settings,
});
export const codingModelChoiceSchema = z.object({
  id: modelFamilyIdSchema,
  name: z.string(),
  source: z.enum(codingModelSources),
  provider: z.string(),
  agent: z.enum(codingAgents),
  unavailableReason: z.enum(codingModelUnavailableReasons).nullable(),
});
export const codingSettingsSchema = z.object({
  ...settings,
  defaultModelName: z.string().nullable(),
  defaultAgent: z.enum(codingAgents).nullable(),
  revision: z.number().int().nonnegative(),
  editorMembershipId: z.uuid().nullable(),
  updatedAt: z.string().nullable(),
  models: z.array(codingModelChoiceSchema),
});
export const codingSettingsReceiptSchema = codingSettingsSchema.extend({ requestId: z.uuid() });

export type CodingModelChoice = z.infer<typeof codingModelChoiceSchema>;
export type CodingSettings = z.infer<typeof codingSettingsSchema>;
export type CodingSettingsCommand = z.infer<typeof codingSettingsCommandSchema>;

export function codingAgentOfModel(familyId: string): CodingAgent {
  const provider = planModelOfFamily(familyId)?.provider;
  if (provider === 'claude') return 'claude-code';
  if (provider === 'chatgpt') return 'codex';
  if (provider === 'copilot') return 'copilot';
  return 'pi';
}
