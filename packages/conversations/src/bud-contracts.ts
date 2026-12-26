import { z } from 'zod';

export const defaultAssistantName = 'Bud';
export const assistantNameMax = 24;
export const suggestedNameMax = 6;
export const suggestedNameCount = 4;
export const assistantNameSchema = z
  .string()
  .trim()
  .min(1)
  .max(assistantNameMax)
  .regex(/^[\p{L}\p{N}][\p{L}\p{M}\p{N} '’-]*$/u);
export const suggestedNameSchema = assistantNameSchema.max(suggestedNameMax).regex(/^[\p{L}\p{M}]+$/u);
export const exampleAssistantNames = {
  garden: ['Sage', 'Fern', 'Clover', 'Basil'],
  human: ['Max', 'Mia', 'Leo', 'Zoe'],
  invented: ['Pip', 'Koa', 'Lumi', 'Nori'],
} as const;
export const assistantNamingSchema = z.enum(['pending', 'asked', 'named', 'skipped']);
export const budPersona = (name: string = defaultAssistantName) =>
  `You are ${name}, the user's built-in personal assistant in this workspace. Be brief and helpful. Guide the user's goal, not a fixed checklist. Proactively suggested business changes need the user's acceptance and all normal permissions and approvals. After guiding an integration setup, recheck the integration with its existing tools when the user returns; navigation and consent alone are not success. Personal preferences never grant authority.`;
export const budOnboardingSeedSchema = z.strictObject({
  messages: z
    .array(z.strictObject({ role: z.enum(['user', 'assistant']), content: z.string().trim().min(1).max(2000) }))
    .max(40),
  welcome: z.string().trim().min(1).max(1000),
  memory: z.string().trim().max(2000),
  request: z.string().trim().min(1).max(2000).nullable(),
  askName: z.boolean().default(false),
});
export type BudOnboardingSeed = z.input<typeof budOnboardingSeedSchema>;
export const budPreferenceTopic = z.enum(['reply-style', 'role', 'goals']);
const question = z.string().trim().min(1).max(500);
const value = z
  .string()
  .trim()
  .min(1)
  .max(2000)
  .refine(text => !text.includes('\0'));
export const budPreferenceAskSchema = z.strictObject({
  tool: z.literal('bud.preference.ask'),
  topic: budPreferenceTopic,
  question,
});
export const budPreferenceProposeSchema = z.strictObject({
  tool: z.literal('bud.preference.propose'),
  topic: budPreferenceTopic,
  question,
  value,
});
export const budNameSetSchema = z.strictObject({
  tool: z.literal('bud.name.set'),
  name: assistantNameSchema,
});
export const budPreferenceSchema = z.strictObject({
  id: z.uuid(),
  conversationId: z.uuid(),
  topic: budPreferenceTopic,
  question,
  value: value.nullable(),
  status: z.enum(['asking', 'proposed', 'saved', 'dismissed', 'undone']),
  expectedRevision: z.number().int().nonnegative(),
  savedRevision: z.number().int().nullable(),
});
export const budNudgeSchema = z.strictObject({
  fingerprint: z.string().regex(/^[a-f0-9]{64}$/),
  suggestionId: z.string(),
  question: z.string(),
  presented: z.boolean(),
  action: z.discriminatedUnion('kind', [
    z.strictObject({ kind: z.literal('prompt'), prompt: z.string() }),
    z.strictObject({
      kind: z.literal('open'),
      destination: z.enum(['integrations', 'files', 'members']),
      sourcePicker: z.enum(['github', 'slack', 'google']).optional(),
    }),
  ]),
});
export const outputStyles = ['plain', 'warm', 'cool', 'gen-z', 'asd-ste100', 'custom'] as const;
export const outputStyleSchema = z.enum(outputStyles);
export type OutputStyle = z.infer<typeof outputStyleSchema>;
const customStyle = z
  .string()
  .trim()
  .min(1)
  .refine(text => !text.includes('\0'));
export const budStateSchema = z.strictObject({
  conversationId: z.uuid().nullable(),
  onboarding: z.enum(['active', 'completed', 'skipped', 'ineligible']),
  bubblesEnabled: z.boolean(),
  name: assistantNameSchema.default(defaultAssistantName),
  naming: assistantNamingSchema.default('skipped'),
  nameSuggestions: z.array(suggestedNameSchema).nullable().default(null),
  outputStyle: outputStyleSchema.default('plain'),
  outputStyleCustom: z.string().nullable().default(null),
  snoozedUntil: z.string().nullable(),
  nudge: budNudgeSchema.nullable(),
  preferences: z.array(budPreferenceSchema),
});
export type BudState = z.infer<typeof budStateSchema>;
export type BudPreference = z.infer<typeof budPreferenceSchema>;
export const budCommandSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('bootstrap') }),
  z.strictObject({ kind: z.literal('sync') }),
  z.strictObject({ kind: z.literal('open') }),
  z.strictObject({ kind: z.literal('skip') }),
  z.strictObject({ kind: z.literal('ask-name') }),
  z.strictObject({ kind: z.literal('example-names') }),
  z.strictObject({ kind: z.literal('name'), name: assistantNameSchema }),
  z.strictObject({ kind: z.literal('skip-name') }),
  z.strictObject({
    kind: z.literal('settings'),
    enabled: z.boolean().optional(),
    snoozedUntil: z.iso.datetime().nullable().optional(),
    outputStyle: outputStyleSchema.optional(),
    outputStyleCustom: customStyle.optional(),
  }),
  z.strictObject({ kind: z.literal('present'), fingerprint: z.string().regex(/^[a-f0-9]{64}$/) }),
  z.strictObject({ kind: z.literal('open-nudge'), fingerprint: z.string().regex(/^[a-f0-9]{64}$/) }),
  z.strictObject({ kind: z.literal('dismiss'), fingerprint: z.string().regex(/^[a-f0-9]{64}$/) }),
  z.strictObject({ kind: z.literal('answer-preference'), id: z.uuid(), value }),
  z.strictObject({ kind: z.literal('accept-preference'), id: z.uuid() }),
  z.strictObject({ kind: z.literal('dismiss-preference'), id: z.uuid() }),
  z.strictObject({ kind: z.literal('undo-preference'), id: z.uuid() }),
]);
