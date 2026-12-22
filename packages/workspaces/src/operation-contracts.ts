import { z } from 'zod';
import { currentTerm } from '@tulipfarm/config/legacy-terms';

export const freeSampleRuns = 3;
export const maximumThreshold = 1_000_000;

export const operationExamples = {
  leads: { title: 'Qualify leads', metric: 'Minimum team size', threshold: 20, action: 'Route to sales' },
  support: {
    title: 'Triage tickets',
    metric: 'Customers affected before escalation',
    threshold: 10,
    action: 'Escalate to on-call',
  },
  bills: {
    title: 'Follow up on overdue bills',
    metric: 'Days overdue before a reminder',
    threshold: 7,
    action: 'Draft reminder',
  },
} as const;

export const operationDefinitionSchema = z.strictObject({
  kind: z.preprocess(currentTerm, z.enum(['leads', 'support', 'bills', 'custom'])),
  title: z.string().trim().min(1).max(300),
  metric: z.string().trim().min(1).max(80),
  threshold: z.number().min(0).max(maximumThreshold),
  action: z.string().trim().min(1).max(100),
});
export type OperationDefinition = z.infer<typeof operationDefinitionSchema>;
export const suggestedRule = { metric: 'Choose from description', threshold: 0, action: 'Choose from description' };
export const quoteRule = { metric: 'Quote above expected price (%)', action: 'Flag quote for review' };
export function isQuoteRequest(title: string) {
  return /\b(?:supplier|vendor)s?\b/i.test(title) && /\bquotes?\b/i.test(title);
}

export function isQuoteOperation(definition: OperationDefinition) {
  return definition.kind === 'custom' && isQuoteRequest(definition.title);
}

export function hasQuoteRule(definition: OperationDefinition) {
  return definition.metric === quoteRule.metric && definition.action === quoteRule.action;
}

export function needsQuotePercentage(definition: OperationDefinition) {
  return isQuoteOperation(definition) && definition.metric === suggestedRule.metric;
}

export const operationInputSchema = operationDefinitionSchema.refine(
  definition => !isQuoteOperation(definition) || hasQuoteRule(definition),
  { path: ['threshold'], message: 'Enter the percentage above the expected price.' },
);
export const sampleCaseSchema = z.strictObject({
  record: z.string(),
  outcome: z.string(),
  explanation: z.string(),
  value: z.number().optional(),
  draft: z.string().optional(),
});
export const operationPreviewSchema = z.strictObject({
  definition: operationDefinitionSchema,
  cases: z.tuple([sampleCaseSchema, sampleCaseSchema]),
  charged: z.string().regex(/^\d+$/).optional(),
  usageUnavailable: z.literal(true).optional(),
});
export type OperationSample = z.infer<typeof operationPreviewSchema>;

export function evaluateOperationSample(definition: OperationDefinition, previous: OperationSample | null) {
  const { kind, threshold, action, metric } = definition;
  function evaluate(record: string, value: number, fallback: string, detail = '') {
    const matches = value >= threshold;
    return {
      record,
      value,
      outcome: matches ? action : fallback,
      explanation: `${metric}: ${value} ${matches ? 'meets' : 'is below'} the threshold of ${threshold}.${matches && detail ? ` ${detail}` : ''}`,
    };
  }
  const samples = {
    leads: () => [
      evaluate(
        'Northwind · West region · Demo request for a team of 42',
        42,
        'Needs review',
        'Assign to Maya, the West region sales rep.',
      ),
      {
        record: 'Contoso · Demo request',
        outcome: 'Needs review',
        explanation: `${metric}: ${threshold}. Team size is missing. Ask the lead before routing.`,
      },
    ],
    support: () => [
      evaluate(
        'How do I invite my teammate? · 1 customer',
        1,
        'Draft reply: Open Members & teams and choose Invite members.',
      ),
      evaluate(
        'Checkout is unavailable · 125 customers',
        125,
        'Draft a support reply',
        'Customers cannot complete purchases. Notify the on-call team immediately.',
      ),
    ],
    bills: () => [
      evaluate(
        'Bill 4082 · Undisputed · 14 days overdue',
        14,
        'Wait before following up',
        'Draft: Hello, bill 4082 is two weeks overdue. Could you confirm when we can expect payment?',
      ),
      {
        record: 'Bill 4083 · 21 days overdue',
        outcome: 'Hold for finance',
        explanation: 'The customer disputes this bill. Do not send a reminder.',
      },
    ],
    custom: () =>
      previous?.cases.map(item => {
        if (item.value === undefined) return null;
        const result = evaluate(item.record, item.value, 'No action');
        return item.outcome === result.outcome && item.draft && previous.definition.threshold === threshold
          ? { ...result, draft: item.draft }
          : result;
      }),
  };
  const cases = samples[kind]();
  return cases?.every(Boolean) ? operationPreviewSchema.parse({ definition, cases }) : null;
}

const operationSampleStatusSchema = z.object({
  id: z.uuid(),
  status: z.enum(['pricing', 'quoted', 'queued', 'running', 'settling', 'failed']),
  quote: z
    .object({
      estimate: z.string().regex(/^\d+$/),
      maximum: z.string().regex(/^\d+$/),
      expires: z.number(),
    })
    .optional(),
  failure: z.enum(['credits', 'expired', 'unavailable']).optional(),
});
export const operationDraftSchema = z.object({
  id: z.uuid(),
  revision: z.number().int().positive(),
  definition: operationDefinitionSchema,
  preview: operationPreviewSchema.nullable(),
  previousPreview: operationPreviewSchema.nullable(),
  sample: operationSampleStatusSchema.nullish(),
});
export type OperationDraft = z.infer<typeof operationDraftSchema>;
export const operationResponseSchema = z.object({
  drafts: z.array(operationDraftSchema),
  remaining: z.number().int().min(0).max(freeSampleRuns),
  approvalRequired: z.boolean(),
});
export const operationCommandSchema = z
  .strictObject({
    id: z.uuid(),
    revision: z.number().int().min(0),
    definition: operationDefinitionSchema,
    preview: z.boolean(),
    decision: z.enum(['confirm', 'cancel']).optional(),
    quoteId: z.uuid().optional(),
  })
  .refine(
    ({ definition, revision, decision }) =>
      decision === 'cancel' ||
      (revision > 0 ? !needsQuotePercentage(definition) : operationInputSchema.safeParse(definition).success),
  );
