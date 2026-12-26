import { z } from 'zod';
import { timeZoneSchema } from '@tulipfarm/workspace-storage/proactivity-contracts';
import {
  recommendationPreviewItemSchema,
  recommendationPreviewSchema,
  type RecommendationPreview,
  type RecommendationPreviewItem,
} from './contracts.ts';

export { recommendationPreviewItemSchema, recommendationPreviewSchema };
export type CoachPreview = RecommendationPreview;
export type CoachPreviewItem = RecommendationPreviewItem;

export const coachBrandSchema = z.enum(['gmail', 'google-calendar', 'google-drive', 'slack', 'github', 'jira']);
export type CoachBrand = z.infer<typeof coachBrandSchema>;

export const coachVisualSchema = z.enum([
  'google',
  'channels',
  'knowledge',
  'inbox',
  'agent',
  'workflow',
  'table',
  'code',
  'team',
]);
export type CoachVisual = z.infer<typeof coachVisualSchema>;

export const coachTopicSchema = z.enum([
  'focus',
  'reply-style',
  'workflow-goal',
  'briefing-time',
  'signal-channels',
  'autonomy',
]);
export type CoachTopic = z.infer<typeof coachTopicSchema>;

export const coachLearnedPreferenceSchema = z.strictObject({
  topic: coachTopicSchema,
  label: z.string().trim().min(1).max(60),
  value: z.string().trim().min(1).max(240),
});
export type CoachLearnedPreference = z.infer<typeof coachLearnedPreferenceSchema>;

export const coachBriefingAssetSchema = z.strictObject({
  id: z.uuid(),
  name: z.string().trim().min(1).max(120),
  kind: z.enum(['agent', 'table', 'workflow']),
});
export type CoachBriefingAsset = z.infer<typeof coachBriefingAssetSchema>;

export const coachTeammateBriefingSchema = z.strictObject({
  fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
  activeMemberCount: z.number().int().positive(),
  summary: z.string().trim().min(1).max(240),
  highlights: z.array(coachBriefingAssetSchema).max(6),
  topPrompt: z.string().trim().min(1).max(2000),
});
export type CoachTeammateBriefing = z.infer<typeof coachTeammateBriefingSchema>;

export const coachGoogleAppSchema = z.enum(['gmail', 'calendar', 'drive']);
export type CoachGoogleApp = z.infer<typeof coachGoogleAppSchema>;

export const coachActionSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('connect'),
    provider: z.enum(['google', 'slack', 'github']),
    googleApp: coachGoogleAppSchema.optional(),
  }),
  z.strictObject({
    kind: z.literal('open'),
    destination: z.enum([
      'integrations',
      'files',
      'knowledge',
      'members',
      'agents',
      'workflows',
      'tables',
      'account',
      'usage',
    ]),
    sourcePicker: z.enum(['github', 'slack', 'google']).optional(),
    entityId: z.uuid().optional(),
    tab: z.string().min(1).max(40).optional(),
  }),
  z.strictObject({
    kind: z.literal('bind-slack'),
    agentId: z.uuid(),
    agentName: z.string().trim().min(1).max(120),
  }),
  z.strictObject({
    kind: z.literal('prompt'),
    prompt: z.string().trim().min(1).max(2000),
    mode: z.enum(['normal', 'plan', 'code', 'app', 'diagnose']).optional(),
  }),
  z.strictObject({
    kind: z.literal('answer'),
    topic: coachTopicSchema,
    value: z.string().trim().min(1).max(240),
    followUpPrompt: z.string().trim().min(1).max(2000).optional(),
  }),
]);
export type CoachAction = z.infer<typeof coachActionSchema>;

export const coachChoiceSchema = z.strictObject({
  id: z.string().min(1).max(100),
  label: z.string().trim().min(1).max(80),
  description: z.string().trim().min(1).max(140).optional(),
  visual: coachVisualSchema.optional(),
  brands: z.array(coachBrandSchema).max(3).optional(),
  action: coachActionSchema,
});
export type CoachChoice = z.infer<typeof coachChoiceSchema>;

export const coachCardCategorySchema = z.enum(['attention', 'suggestion', 'graduation', 'system']);
export type CoachCardCategory = z.infer<typeof coachCardCategorySchema>;

export const coachBundleStepSchema = z.strictObject({
  kind: z.enum(['source', 'table', 'agent', 'workflow', 'destination']),
  label: z.string().trim().min(1).max(40),
  brand: coachBrandSchema.optional(),
});
export type CoachBundleStep = z.infer<typeof coachBundleStepSchema>;

export const coachBundleSchema = z.strictObject({
  steps: z.array(coachBundleStepSchema).min(2).max(5),
});
export type CoachBundle = z.infer<typeof coachBundleSchema>;

export const coachCardSchema = z.strictObject({
  id: z.string().min(1).max(100),
  fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
  kind: z.enum(['action', 'question']),
  category: coachCardCategorySchema.optional(),
  evidence: z.string().trim().min(1).max(120).optional(),
  bundle: coachBundleSchema.optional(),
  preview: recommendationPreviewSchema.optional(),
  title: z.string().trim().min(1).max(120),
  description: z.string().trim().min(1).max(220),
  visual: coachVisualSchema,
  brands: z.array(coachBrandSchema).max(4),
  ctaLabel: z.string().trim().min(1).max(40).optional(),
  action: coachActionSchema.optional(),
  choices: z.array(coachChoiceSchema).max(4).optional(),
});
export type CoachCard = z.infer<typeof coachCardSchema>;

export const coachStepSchema = z.strictObject({
  id: z.string().min(1).max(100),
  label: z.string().trim().min(1).max(80),
  completed: z.boolean(),
  card: coachCardSchema,
});
export type CoachStep = z.infer<typeof coachStepSchema>;

export const coachSignalsSchema = z.strictObject({
  signedInWithGoogle: z.boolean(),
  emailDomainKind: z.enum(['business', 'personal']),
});
export type CoachSignals = z.infer<typeof coachSignalsSchema>;

export const coachDirectionSchema = z.enum(['engineering', 'marketing', 'support', 'operations']);
export type CoachDirection = z.infer<typeof coachDirectionSchema>;

export const coachRecommendationStatusSchema = z.enum([
  'ready',
  'pending',
  'running',
  'failed',
  'budget-paused',
  'unavailable',
]);
export type CoachRecommendationStatus = z.infer<typeof coachRecommendationStatusSchema>;

export const coachContextSchema = z.strictObject({
  direction: coachDirectionSchema.nullable(),
  connected: z.strictObject({
    gmail: z.boolean(),
    calendar: z.boolean(),
    drive: z.boolean(),
    slack: z.boolean(),
    github: z.boolean(),
  }),
  counts: z.strictObject({
    agents: z.number().int().nonnegative(),
    tables: z.number().int().nonnegative(),
    workflows: z.number().int().nonnegative(),
  }),
  recommendationsStatus: coachRecommendationStatusSchema,
  lastUpdatedAt: z.string().nullable(),
});
export type CoachContext = z.infer<typeof coachContextSchema>;

export const coachStateSchema = z.strictObject({
  mode: z.enum(['starter', 'ongoing', 'quiet']),
  progress: z.strictObject({
    completed: z.number().int().nonnegative(),
    total: z.number().int().nonnegative(),
  }),
  starter: z.array(coachStepSchema).max(4),
  card: coachCardSchema.nullable(),
  cards: z.array(coachCardSchema).default([]),
  dismissed: z.array(coachCardSchema).default([]),
  cooldownUntil: z.string().nullable().default(null),
  signals: coachSignalsSchema,
  context: coachContextSchema.optional(),
  remembered: z.array(coachLearnedPreferenceSchema).default([]),
  briefing: coachTeammateBriefingSchema.nullable().default(null),
});
export type CoachState = z.infer<typeof coachStateSchema>;

export const coachDismissSchema = z.strictObject({
  fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
  suggestionId: z.string().min(1).max(100),
  pauseSidebar: z.boolean().optional(),
});

export const coachRestoreSchema = z.strictObject({
  fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
});

export const coachSnoozeSchema = z.strictObject({
  hours: z.union([z.literal(0), z.literal(1), z.literal(4), z.literal(24), z.literal(48)]),
});

export const coachAnswerSchema = z.strictObject({
  fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
  suggestionId: z.string().min(1).max(100),
  topic: coachTopicSchema,
  value: z.string().trim().min(1).max(240),
  pauseSidebar: z.boolean().optional(),
  timeZone: timeZoneSchema.optional(),
});

export const coachStarterSchema = z.strictObject({
  collapsed: z.boolean(),
});
