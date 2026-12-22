import { z } from 'zod';
import { currentTerm } from '@tulipfarm/config/legacy-terms';
import { createWorkspaceSchema } from './contracts.ts';
import { operationDefinitionSchema, operationInputSchema } from './operation-contracts.ts';
import { onboardingGoalIds, onboardingPersonas, onboardingWorkAreaIds, starterAgentIds } from './onboarding-catalog.ts';

export const onboardingTokenSchema = z.string().regex(/^[a-f0-9]{64}$/);
export const workspaceUrlAvailabilitySchema = z.strictObject({ available: z.boolean() });
const answerText = z.string().trim().min(1).max(300);

export const onboardingFirstAgentSchema = z
  .object({
    name: z.string().trim().min(1).max(120),
    instructions: z.string().trim().min(1),
    templateId: z.string().trim().min(1).max(60).nullable().optional(),
  })
  .strict();
export type OnboardingFirstAgent = z.infer<typeof onboardingFirstAgentSchema>;

export const onboardingProfileSchema = z
  .object({
    goal: z
      .object({ id: z.enum(onboardingGoalIds).nullable(), text: answerText.nullable() })
      .strict()
      .nullable()
      .default(null),
    about: answerText.nullable().default(null),
    website: z
      .url({ protocol: /^https?$/ })
      .max(200)
      .nullable()
      .default(null),
    site: z.string().trim().max(600).nullable().default(null),
    persona: z.enum(onboardingPersonas).nullable().default(null),
    workAreas: z.array(z.enum(onboardingWorkAreaIds)).max(onboardingWorkAreaIds.length).default([]),
    tools: z.array(z.string().trim().min(1).max(40)).max(30).default([]),
    firstAgent: onboardingFirstAgentSchema.nullable().default(null),
    sampleTask: z.literal(true).optional(),
    answers: z
      .array(z.object({ question: answerText, answer: answerText }).strict())
      .max(4)
      .default([]),
    selectedAgents: z
      .array(z.preprocess(currentTerm, z.enum(starterAgentIds)))
      .max(starterAgentIds.length)
      .refine(ids => new Set(ids).size === ids.length, 'Each agent can be selected once.')
      .default([]),
    agentRequests: z.array(answerText).max(3).default([]),
  })
  .strict();
export type OnboardingProfile = z.infer<typeof onboardingProfileSchema>;

export const emptyOnboardingProfile: OnboardingProfile = {
  goal: null,
  about: null,
  website: null,
  site: null,
  persona: null,
  workAreas: [],
  tools: [],
  firstAgent: null,
  answers: [],
  selectedAgents: [],
  agentRequests: [],
};

export const onboardingDetailsSchema = createWorkspaceSchema
  .pick({ name: true, slug: true })
  .extend({
    accountType: z.enum(['personal', 'business']),
    operation: operationDefinitionSchema.optional(),
    firstChatPrompt: z.string().trim().min(1).max(1000).optional(),
    autoSlug: z.boolean().optional(),
    messages: z
      .array(
        z
          .object({
            role: z.enum(['user', 'assistant']),
            content: z.string().min(1).max(2000),
          })
          .strict(),
      )
      .max(40)
      .default([]),
    profile: onboardingProfileSchema.optional(),
  })
  .strict();
export const onboardingInputSchema = onboardingDetailsSchema.extend({ operation: operationInputSchema.optional() });
export const saveOnboardingDetailsSchema = onboardingInputSchema.partial({ slug: true });
export const saveOnboardingSchema = z
  .object({
    token: onboardingTokenSchema,
    details: saveOnboardingDetailsSchema,
  })
  .strict();
export const resumeOnboardingSchema = z.object({ token: onboardingTokenSchema }).strict();
export const completeOnboardingSchema = resumeOnboardingSchema.extend({
  challengeToken: z.string().max(2048).optional(),
});
export const onboardingDraftSchema = z.object({
  id: z.uuid(),
  details: onboardingDetailsSchema,
  expiresAt: z.iso.datetime(),
});
export type OnboardingDetails = z.infer<typeof onboardingDetailsSchema>;
export type SaveOnboardingDetails = z.infer<typeof saveOnboardingDetailsSchema>;
