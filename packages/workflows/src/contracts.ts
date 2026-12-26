import { z } from 'zod';
import { sourceSchema, snippetPayloadSchema, stepMachineSchema } from '@tulipfarm/workflow-snippets/protocol';
import { canonical } from '@tulipfarm/workflow-snippets/canonical';
import { providerTriggerSchema } from './provider-contracts.ts';
import { outputPathIssues, stepValueEntries } from './output-fields.ts';

export { DEFAULT_CODE_STEP_CPU_MILLIS, DEFAULT_CODE_STEP_MEMORY_MIB } from '@tulipfarm/workflow-snippets/protocol';

const githubLoginSchema = z.string().regex(/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})$/, 'Expected a GitHub login');
export const codingModelSchema = z
  .string()
  .trim()
  .min(1)
  .max(128)
  .regex(/^[A-Za-z0-9._:/-]+$/, 'Expected a model ID')
  .refine(value => !value.startsWith('-'), 'Expected a model ID');
export {
  stepValueEntries,
  outputAt,
  outputChoices,
  outputPathIssues,
  sampledOutputChoices,
  stepOutputShapes,
  type OutputShape,
  type OutputTable,
} from './output-fields.ts';
export {
  providerSourceSchema,
  providerIntegrationInputSchema,
  providerIntegrationSchema,
  providerStatusSchema,
  providerUpdateSchema,
} from './provider-contracts.ts';
export {
  providerTestInputSchema,
  providerTestResultSchema,
  providerResourceInputSchema,
  providerResourceResultSchema,
  type ProviderResourceInput,
} from './provider-contracts.ts';

export const idSchema = z.uuid().transform(value => value.toLowerCase());
export const principalSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('person'), id: idSchema }),
  z.strictObject({ kind: z.literal('team'), id: idSchema }),
]);
export const sharingSchema = z.strictObject({
  principal: principalSchema,
  permissions: z.array(z.enum(['read', 'invoke', 'manage'])).max(3),
});
export const providerSharingSchema = z.strictObject({
  principal: principalSchema,
  permissions: z.array(z.enum(['use', 'manage'])).max(2),
});
export const grantsSchema = z.array(
  z.object({ membershipId: idSchema.nullable(), teamId: idSchema.nullable(), permission: z.string() }),
);
export const workflowPersonSchema = z.object({ id: idSchema, userId: z.string(), name: z.string() });
export const sharingCandidatesSchema = z.object({
  membershipId: idSchema,
  people: z.array(workflowPersonSchema),
  teams: z.array(z.object({ id: idSchema, name: z.string() })),
});
export const sponsorshipSchema = z.strictObject({
  sponsorMembershipId: idSchema.optional(),
  historyAudience: z.array(idSchema).min(1).max(100),
});
export const commandSchema = z.strictObject({
  commandId: idSchema,
  expectedGeneration: z.number().int().positive().max(2147483646),
});
export const activationSchema = commandSchema.extend({ revision: idSchema, enabled: z.boolean() });
export const triggerSwitchSchema = commandSchema.extend({
  triggerId: z.string().regex(/^[a-z][a-z0-9_]{0,47}$/),
  enabled: z.boolean(),
});
export const webhookModeSchema = z.enum(['bearer', 'signed', 'github', 'stripe']);
export const webhookKeyValueSchema = z.string().regex(/^[a-f0-9]{64}$/);
export const webhookSigningSecretSchema = z.string().min(1).max(256);
export const webhookToleranceSeconds = 300;
export const webhookGraceSeconds = { default: 86400, maximum: 7 * 86400 } as const;
export const webhookTimestampHeader = 'x-tulipfarm-timestamp';
export const webhookSignatureHeader = 'x-tulipfarm-signature';
export const webhookKeySchema = commandSchema
  .extend({
    mode: webhookModeSchema,
    secret: webhookSigningSecretSchema.optional(),
    graceSeconds: z.number().int().min(0).max(webhookGraceSeconds.maximum).default(webhookGraceSeconds.default),
  })
  .refine(input => (input.mode === 'stripe' ? input.secret !== undefined : input.secret === undefined), {
    message: 'A Stripe signing secret is required only for Stripe mode',
    path: ['secret'],
  });
export const payloadSchema = snippetPayloadSchema;
const name = z.string().regex(/^[a-z][a-z0-9_]{0,47}$/);
export const maxWaitSeconds = 366 * 86400;
const instantSchema = z.union([z.iso.datetime({ offset: true }), z.iso.date().transform(date => `${date}T00:00:00Z`)]);
export const valueSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('literal'), value: payloadSchema }),
  z.strictObject({ kind: z.literal('input'), path: z.array(z.string().max(100)).max(16) }),
  z.strictObject({ kind: z.literal('step'), step: name, path: z.array(z.string().max(100)).max(16) }),
  z.strictObject({
    kind: z.literal('trigger'),
    path: z.array(z.enum(['id', 'kind'])).max(1),
  }),
]);
export const templatePlaceholder = /\{\{\s*([a-z][a-z0-9_]{0,47})\s*\}\}/g;
export const textTemplateSchema = z
  .strictObject({
    kind: z.literal('template'),
    template: z.string().min(1),
    values: z
      .record(name, valueSchema)
      .refine(values => Object.keys(values).length >= 1 && Object.keys(values).length <= 16, 'Map 1 to 16 values'),
  })
  .superRefine((text, context) => {
    const used = new Set(Array.from(text.template.matchAll(templatePlaceholder), match => match[1]!));
    for (const key of used)
      if (!Object.hasOwn(text.values, key))
        context.addIssue({ code: 'custom', message: `Placeholder {{${key}}} has no value`, path: ['template'] });
    for (const key of Object.keys(text.values))
      if (!used.has(key))
        context.addIssue({
          code: 'custom',
          message: `Value ${key} is not used in the template`,
          path: ['values', key],
        });
  });
export const slackTextSchema = z.union([valueSchema, textTemplateSchema]);
export type SlackText = z.infer<typeof slackTextSchema>;
export type TextTemplate = z.infer<typeof textTemplateSchema>;
const requestHeaderNameSchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9-]{0,63}$/)
  .refine(
    header => !['authorization', 'cookie', 'proxy-authorization', 'host', 'content-length'].includes(header),
    'Restricted request header',
  );
export const httpMethods = ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] as const;
export const decideQuestionSchema = z.discriminatedUnion('type', [
  z.strictObject({
    type: z.literal('choice'),
    question: z.string().trim().min(1).max(500),
    criteria: z
      .record(z.string().trim().min(1).max(64), z.string().trim().min(1).max(300))
      .refine(c => Object.keys(c).length >= 2 && Object.keys(c).length <= 12, 'Define 2 to 12 choices'),
  }),
  z.strictObject({
    type: z.literal('noul'),
    question: z.string().trim().min(1).max(500),
    criteria: z.string().trim().min(1).max(500),
  }),
]);
export type DecideQuestion = z.infer<typeof decideQuestionSchema>;
export const decideStepSchema = z.strictObject({
  id: name,
  kind: z.literal('decide'),
  input: valueSchema,
  questions: z
    .record(name, decideQuestionSchema)
    .refine(q => Object.keys(q).length >= 1 && Object.keys(q).length <= 16, 'Define 1 to 16 questions'),
  minConfidence: z.number().min(0).max(1).default(0.7),
  onUncertain: z.enum(['continue', 'fail']).default('continue'),
});
export type DecideStep = z.infer<typeof decideStepSchema>;

export const httpStepSchema = z
  .strictObject({
    id: name,
    kind: z.literal('http'),
    method: z.enum(httpMethods),
    url: z
      .url()
      .refine(value => !URL.canParse(value) || new URL(value).protocol === 'https:', 'HTTP steps require an HTTPS URL'),
    headers: z.record(requestHeaderNameSchema, valueSchema).default({}),
    body: valueSchema.optional(),
    readback: z
      .strictObject({
        protocol: z.literal('operation-result-v1'),
        url: z.url().max(2048),
        targetField: z.string().min(1).max(128),
      })
      .optional(),
    credential: z
      .strictObject({ integrationId: idSchema, header: requestHeaderNameSchema.default('x-api-key') })
      .optional(),
  })
  .superRefine((step, context) => {
    if (step.readback) {
      const endpoint = URL.parse(step.readback.url);
      if (
        !step.body ||
        step.method === 'GET' ||
        !endpoint ||
        endpoint.protocol !== 'https:' ||
        endpoint.origin !== URL.parse(step.url)?.origin ||
        endpoint.username ||
        endpoint.password ||
        endpoint.port ||
        endpoint.search ||
        endpoint.hash ||
        (step.credential && !['x-api-key', 'api-key'].includes(step.credential.header))
      )
        context.addIssue({
          code: 'custom',
          message:
            'Readback requires a write body, a same-origin HTTPS lookup without parameters and an optional API key credential',
          path: ['readback'],
        });
    }
    if ((step.method === 'GET' || step.method === 'DELETE') && step.body)
      context.addIssue({ code: 'custom', message: 'GET and DELETE requests cannot include a body', path: ['body'] });
  });
const fieldIdSchema = z.uuid().refine(value => value === value.toLowerCase(), 'Use the lowercase field ID');
const rowFieldsSchema = z
  .record(fieldIdSchema, valueSchema)
  .refine(fields => Object.keys(fields).length >= 1, 'Map at least one field');
export const rowFilterSchema = z.discriminatedUnion('op', [
  z.strictObject({ fieldId: fieldIdSchema, op: z.enum(['eq', 'ne', 'lt', 'lte', 'gt', 'gte']), value: valueSchema }),
  z.strictObject({ fieldId: fieldIdSchema, op: z.enum(['is-null', 'not-null']) }),
]);
export const comparisonSchema = z.discriminatedUnion('op', [
  z.strictObject({ left: valueSchema, op: z.enum(['eq', 'ne', 'lt', 'lte', 'gt', 'gte']), right: valueSchema }),
  z.strictObject({ left: valueSchema, op: z.enum(['is-empty', 'not-empty']) }),
]);
export type Comparison = z.infer<typeof comparisonSchema>;
export const defaultTaskLimits = { toolCalls: 200, activeMilliseconds: 7200000 };
export const maximumTaskLimits = { toolCalls: 2000, activeMilliseconds: 28800000 };
export const configurableMaximumTaskLimits = { toolCalls: 20000, activeMilliseconds: 86400000 };
export const taskCreditCeilingSchema = z.number().int().min(1).max(200000).optional();
export const agentTaskLimitsSchema = z.strictObject({
  toolCalls: z.number().int().min(1).max(configurableMaximumTaskLimits.toolCalls).default(defaultTaskLimits.toolCalls),
  activeMilliseconds: z
    .number()
    .int()
    .min(1000)
    .max(configurableMaximumTaskLimits.activeMilliseconds)
    .default(defaultTaskLimits.activeMilliseconds),
  credits: taskCreditCeilingSchema,
});
export const workflowCodingAgents = ['claude-code', 'codex', 'copilot', 'pi'] as const;
export const workflowRepositorySchema = z
  .string()
  .regex(/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/)
  .refine(value => !['.', '..'].includes(value.split('/')[1]!), 'Expected owner/name');
export const stepSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    id: name,
    kind: z.literal('condition'),
    when: comparisonSchema,
    ifMet: z.array(name),
    otherwise: z.array(name),
  }),
  z.strictObject({
    id: name,
    kind: z.literal('transform'),
    fields: z.record(name, valueSchema),
  }),
  z.strictObject({
    id: name,
    kind: z.literal('delay'),
    seconds: z.number().int().min(1).max(maxWaitSeconds),
    resumeOn: z
      .strictObject({
        trigger: name,
        fromStep: name.optional(),
        match: z
          .array(
            z
              .array(z.string().regex(/^[a-zA-Z0-9_-]{1,64}$/))
              .min(1)
              .max(8),
          )
          .min(1)
          .max(8),
      })
      .optional(),
  }),
  z.strictObject({ id: name, kind: z.literal('wait-until'), at: valueSchema }),
  z.strictObject({
    id: name,
    kind: z.literal('human'),
    prompt: z.union([z.string().min(1), textTemplateSchema]),
    timeoutSeconds: z.number().int().min(60).max(2592000),
  }),
  z.strictObject({
    id: name,
    kind: z.literal('code'),
    language: z.enum(['javascript', 'typescript', 'python', 'bash']),
    source: z.string().min(1),
    input: valueSchema,
    machine: stepMachineSchema.optional(),
  }),
  z.strictObject({
    id: name,
    kind: z.literal('agent'),
    agentId: idSchema,
    prompt: valueSchema,
    context: valueSchema.optional(),
    triggerContext: z.boolean().optional(),
    activationId: idSchema.optional(),
    limits: agentTaskLimitsSchema.default(defaultTaskLimits),
  }),
  z
    .strictObject({
      id: name,
      kind: z.literal('coding'),
      agent: z.enum(workflowCodingAgents),
      model: codingModelSchema.optional(),
      repository: valueSchema,
      prompt: valueSchema,
      context: valueSchema.optional(),
      triggerContext: z.boolean().optional(),
      branch: valueSchema.optional(),
      pullRequest: z.boolean().default(true),
      completion: z.enum(['open', 'ready', 'merge']).optional(),
      title: valueSchema.optional(),
      githubAccount: githubLoginSchema.optional(),
      githubSecret: idSchema.optional(),
      planConnectionId: idSchema.optional(),
      machine: stepMachineSchema.optional(),
    })
    .refine(step => step.pullRequest || !step.completion || step.completion === 'open', {
      path: ['completion'],
      message: 'Shipping requires a pull request.',
    }),
  httpStepSchema,
  decideStepSchema,
  z
    .strictObject({
      id: name,
      kind: z.literal('slack-message'),
      destinationId: idSchema,
      text: slackTextSchema,
      sender: z.enum(['user', 'app']).optional(),
    })
    .refine(
      step =>
        step.text.kind !== 'literal' ||
        (typeof step.text.value === 'string' && step.text.value.length >= 1 && step.text.value.length <= 4000),
      { path: ['text'], message: 'Slack message text must contain 1 to 4,000 characters' },
    ),
  z.strictObject({
    id: name,
    kind: z.literal('find-rows'),
    tableId: idSchema,
    filters: z.array(rowFilterSchema),
    limit: z.number().int().min(1),
  }),
  z.strictObject({ id: name, kind: z.literal('create-row'), tableId: idSchema, fields: rowFieldsSchema }),
  z.strictObject({
    id: name,
    kind: z.literal('update-row'),
    tableId: idSchema,
    row: valueSchema,
    fields: rowFieldsSchema,
  }),
]);
export type Step = z.infer<typeof stepSchema>;
export type TableStep = Extract<Step, { kind: 'find-rows' | 'create-row' | 'update-row' }>;
export const isTableStep = (step: Step): step is TableStep =>
  step.kind === 'find-rows' || step.kind === 'create-row' || step.kind === 'update-row';
export type AgentStep = Extract<Step, { kind: 'agent' }>;
export type CodingStep = Extract<Step, { kind: 'coding' }>;
export const codingBranchSchema = z
  .string()
  .min(1)
  .max(255)
  .regex(/^[A-Za-z0-9._/-]+$/)
  .refine(
    value =>
      !value.startsWith('-') &&
      !value.startsWith('/') &&
      !value.endsWith('/') &&
      !value.endsWith('.lock') &&
      !value.includes('..') &&
      !value.includes('//'),
    'Expected a branch name',
  );
export const codingStepJobSchema = z.strictObject({
  agent: z.enum(workflowCodingAgents),
  model: codingModelSchema.nullable().default(null),
  repository: workflowRepositorySchema,
  branch: codingBranchSchema.nullable(),
  prompt: z.string().min(1),
  pullRequest: z.boolean(),
  completion: z.enum(['open', 'ready', 'merge']).optional(),
  title: z.string().min(1).max(256).nullable(),
  githubAccount: githubLoginSchema.nullable().default(null),
  githubSecret: idSchema.nullable().default(null),
  planConnectionId: idSchema.nullable().default(null),
  machine: stepMachineSchema.optional(),
});
export type CodingStepJob = z.infer<typeof codingStepJobSchema>;
const shippingSha = z.string().regex(/^[a-f0-9]{40}$/);
export const codingShippingSchema = z.discriminatedUnion('status', [
  z.strictObject({ status: z.literal('ready'), headSha: shippingSha }),
  z.strictObject({ status: z.literal('merged'), headSha: shippingSha, mergeSha: shippingSha }),
]);
export const codingStepOutputSchema = z.strictObject({
  shipping: codingShippingSchema.optional(),
  status: z.enum(['changed', 'unchanged']),
  agent: z.enum(workflowCodingAgents),
  repository: workflowRepositorySchema,
  base: z.string().max(255).nullable(),
  message: z.string(),
  files: z.array(z.string().max(1024)).max(100),
  diffTruncated: z.boolean(),
  branch: z.string().max(255).nullable(),
  pullRequest: z
    .strictObject({
      number: z.number().int().positive(),
      url: z.string().max(2048),
      headSha: z
        .string()
        .regex(/^[a-f0-9]{40}$/)
        .optional(),
      repositoryId: z.number().int().positive().optional(),
      pullRequestId: z.number().int().positive().optional(),
    })
    .nullable(),
});
export type CodingStepOutput = z.infer<typeof codingStepOutputSchema>;
export const codingStepErrors = [
  'unavailable',
  'plan-required',
  'github-account-required',
  'clone-failed',
  'agent-failed',
  'timed-out',
  'push-failed',
  'pull-request-failed',
  'human-intervention-required',
  'interrupted',
] as const;
export type CodingStepError = (typeof codingStepErrors)[number];
export const codingStepResultSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('completed'), output: codingStepOutputSchema }),
  z.strictObject({
    kind: z.literal('failed'),
    error: z.enum(codingStepErrors),
    message: z.string().default(''),
    log: z.string().optional(),
  }),
]);
export type CodingStepResult = z.infer<typeof codingStepResultSchema>;
export const codingReceiptSchema = z.object({
  jobId: z.string().regex(/^[a-f0-9-]{36}$/),
  state: z.enum(['starting', 'running']),
  job: codingStepJobSchema,
  checkpoint: codingStepOutputSchema.optional(),
  result: codingStepResultSchema.optional(),
});
export function stepValues(step: Step): z.infer<typeof valueSchema>[] {
  return stepValueEntries(step).map(entry => entry.value);
}
export type ConditionStep = Extract<Step, { kind: 'condition' }>;
export const conditionOutputSchema = z.object({
  matched: z.boolean(),
  ran: z.array(z.string()),
  skipped: z.array(z.string()),
});
export function stepGates(steps: Step[]) {
  const gates = new Map<string, Set<string>>();
  for (const step of steps) {
    const own = gates.get(step.id) ?? new Set<string>();
    gates.set(step.id, own);
    if (step.kind !== 'condition') continue;
    for (const branch of ['ifMet', 'otherwise'] as const)
      for (const target of step[branch]) {
        const targetGates = gates.get(target) ?? new Set<string>();
        for (const gate of [`${step.id}:${branch}`, ...own]) targetGates.add(gate);
        gates.set(target, targetGates);
      }
  }
  return gates;
}
function chosenGates(steps: Step[], outputs: Map<string, z.infer<typeof payloadSchema>>) {
  const chosen = new Set<string>();
  for (const step of steps) {
    if (step.kind === 'condition' && outputs.has(step.id))
      chosen.add(`${step.id}:${conditionOutputSchema.parse(outputs.get(step.id)).matched ? 'ifMet' : 'otherwise'}`);
  }
  return chosen;
}
function oppositeGate(gate: string) {
  const [step, branch] = gate.split(':');
  return `${step}:${branch === 'ifMet' ? 'otherwise' : 'ifMet'}`;
}
const declinedOutputSchema = z.object({ approved: z.literal(false) });
function readsDecision(
  steps: Map<string, Step>,
  value: z.infer<typeof valueSchema>,
  requestId: string,
  acceptsWhole = false,
): boolean {
  if (value.kind !== 'step') return false;
  const [head, ...rest] = value.path;
  if (value.step === requestId) return head === undefined ? acceptsWhole : head === 'approved';
  const source = steps.get(value.step);
  if (source?.kind === 'code') return stepValues(source).some(inner => readsDecision(steps, inner, requestId, true));
  if (source?.kind !== 'transform') return false;
  if (head === undefined)
    return (
      acceptsWhole && Object.values(source.fields).some(field => readsDecision(steps, field, requestId, acceptsWhole))
    );
  const field = source.fields[head];
  return (
    field?.kind === 'step' &&
    readsDecision(steps, { ...field, path: [...field.path, ...rest] }, requestId, acceptsWhole)
  );
}
export function declinedStep(steps: Step[], outputs: Map<string, z.infer<typeof payloadSchema>>) {
  const byId = new Map(steps.map(step => [step.id, step]));
  const gates = stepGates(steps);
  const chosen = chosenGates(steps, outputs);
  return (
    steps.find(
      request =>
        request.kind === 'human' &&
        declinedOutputSchema.safeParse(outputs.get(request.id)).success &&
        !steps.some(
          step =>
            step.kind === 'condition' &&
            ![...(gates.get(step.id) ?? [])].some(gate => chosen.has(oppositeGate(gate))) &&
            stepValues(step).some(value => readsDecision(byId, value, request.id)),
        ),
    ) ?? null
  );
}
export function nextStep(steps: Step[], outputs: Map<string, z.infer<typeof payloadSchema>>) {
  const chosen = chosenGates(steps, outputs);
  const gates = stepGates(steps);
  for (const [index, step] of steps.entries()) {
    if (outputs.has(step.id)) continue;
    if ([...(gates.get(step.id) ?? [])].every(gate => chosen.has(gate))) return { step, index };
  }
  return null;
}
export const rowReferenceSchema = z.object({ tableId: idSchema.optional(), recordId: idSchema, token: z.uuid() });
export const foundRowsSchema = z.object({
  tableId: idSchema,
  rows: z.array(z.object({ recordId: idSchema, token: z.uuid(), values: z.record(z.string(), z.unknown()) })),
  more: z.boolean(),
});
export const rowChangeSchema = z.object({
  operation: z.enum(['created', 'updated']),
  tableId: idSchema,
  recordId: idSchema,
  token: z.uuid(),
  fieldIds: z.array(z.string()),
});
const credentialHeaders = ['authorization', 'cookie', 'proxy-authorization', 'tulipfarm-app-key', 'tulipfarm-request'];
const headerNameSchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9-]{0,63}$/)
  .refine(header => !credentialHeaders.includes(header), 'Credential headers cannot be copied');
export const webhookDedupeSchema = z.discriminatedUnion('source', [
  z.strictObject({ source: z.literal('header'), name: headerNameSchema }),
  z.strictObject({ source: z.literal('body'), path: z.array(z.string().min(1).max(100)).min(1).max(16) }),
  z.strictObject({ source: z.literal('hash') }),
]);
export const isSecretHeader = (header: string) => /signature|secret|token/.test(header);
export const rawWebhookSchema = z.strictObject({
  mode: z.literal('raw'),
  dedupe: webhookDedupeSchema,
  headers: z.array(headerNameSchema).max(16).optional(),
});
const cronMacros: Record<string, string> = {
  '@yearly': '0 0 1 1 *',
  '@annually': '0 0 1 1 *',
  '@monthly': '0 0 1 * *',
  '@weekly': '0 0 * * 0',
  '@daily': '0 0 * * *',
  '@midnight': '0 0 * * *',
  '@hourly': '0 * * * *',
  '@weekdays': '0 0 * * 1-5',
  '@weekends': '0 0 * * 0,6',
};
const monthNames = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];
const dayNames = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const numbered = (field: string, names: string[], first: number) =>
  field.replace(/[a-z]+/gi, word => {
    const index = names.indexOf(word.toLowerCase());
    return index !== -1 ? String(index + first) : word.toLowerCase() === 'l' ? 'L' : word;
  });
export function normalizeCronExpression(expression: string) {
  const trimmed = expression.trim();
  const fields = (cronMacros[trimmed.toLowerCase()] ?? trimmed).split(/\s+/);
  if (fields.length !== 5) return trimmed;
  const [minute, hour, day = '', month = '', weekday = ''] = fields;
  return [minute, hour, numbered(day, [], 0), numbered(month, monthNames, 1), numbered(weekday, dayNames, 0)].join(' ');
}
const cronExpressionSchema = z
  .string()
  .max(100)
  .transform(normalizeCronExpression)
  .pipe(z.string().regex(/^[\d*,/-]+ [\d*,/-]+ [\d*,/?L-]+ [\d*,/-]+ [\d*,/?L#-]+$/));
const timezoneSchema = z.string().min(1).max(100);
export const intervalTriggerSchema = z.strictObject({
  kind: z.literal('interval'),
  minutes: z.number().int().min(1).max(525600),
});
export const cronTriggerSchema = z.strictObject({
  kind: z.literal('cron'),
  expression: cronExpressionSchema,
  timezone: timezoneSchema,
});
const directionSchema = z.enum(['before', 'after']);
const recordOffsetSeconds = { minutes: 60, hours: 3600, days: 86400, weeks: 604800 } as const;
export const recordFieldScheduleSchema = z
  .discriminatedUnion('kind', [
    z.strictObject({
      kind: z.literal('date'),
      fieldId: idSchema,
      offset: z.strictObject({
        direction: directionSchema,
        amount: z.number().int().min(0).max(366),
        unit: z.enum(['days', 'weeks']),
      }),
      time: z.string().regex(/^([01]\d|2[0-3]):[0-5]\d$/),
      timezone: timezoneSchema,
    }),
    z.strictObject({
      kind: z.literal('timestamp'),
      fieldId: idSchema,
      offset: z.strictObject({
        direction: directionSchema,
        amount: z.number().int().min(0).max(527040),
        unit: z.enum(['minutes', 'hours', 'days']),
      }),
    }),
  ])
  .refine(field => field.offset.amount * recordOffsetSeconds[field.offset.unit] <= maxWaitSeconds, {
    message: 'Offset cannot exceed 366 days',
    path: ['offset', 'amount'],
  });
export type RecordFieldSchedule = z.infer<typeof recordFieldScheduleSchema>;
export function recordOffset(field: RecordFieldSchedule) {
  const sign = field.offset.direction === 'before' ? -1 : 1;
  return field.kind === 'date'
    ? { days: sign * field.offset.amount * (field.offset.unit === 'weeks' ? 7 : 1), seconds: 0 }
    : { days: 0, seconds: sign * field.offset.amount * recordOffsetSeconds[field.offset.unit] };
}
const orderedFilterValues = [
  z.strictObject({ kind: z.literal('numeric'), value: z.string().regex(/^-?\d{1,40}(\.\d{1,40})?$/) }),
  z.strictObject({ kind: z.literal('date'), value: z.iso.date() }),
  z.strictObject({ kind: z.literal('timestamp'), value: z.iso.datetime({ offset: true }) }),
] as const;
export const recordFilterSchema = z.union([
  z.strictObject({
    fieldId: idSchema,
    match: z.enum(['is', 'is-not']),
    value: z.discriminatedUnion('kind', [
      z.strictObject({
        kind: z.literal('text'),
        value: z
          .string()
          .min(1)
          .max(10000)
          .refine(
            value => !value.includes('\u0000') && !/[\uD800-\uDFFF]/u.test(value),
            'Expected well-formed Unicode without null bytes',
          ),
      }),
      z.strictObject({ kind: z.literal('boolean'), value: z.boolean() }),
      z.strictObject({ kind: z.literal('single-select'), optionId: idSchema }),
      ...orderedFilterValues,
    ]),
  }),
  z.strictObject({
    fieldId: idSchema,
    match: z.enum(['lt', 'lte', 'gt', 'gte']),
    value: z.discriminatedUnion('kind', [...orderedFilterValues]),
  }),
  z.strictObject({ fieldId: idSchema, match: z.enum(['is-empty', 'is-not-empty']) }),
]);
export type RecordFilter = z.infer<typeof recordFilterSchema>;
export const recordTriggerSchema = z.strictObject({
  kind: z.literal('record'),
  tableId: idSchema,
  field: recordFieldScheduleSchema,
  filter: recordFilterSchema.optional(),
});
export const rowEventSchema = z.enum(['created', 'updated', 'deleted']);
export type RowEvent = z.infer<typeof rowEventSchema>;
export const rowTriggerSchema = z
  .strictObject({
    kind: z.literal('row'),
    tableId: idSchema,
    event: rowEventSchema,
    fieldIds: z.array(fieldIdSchema).min(1).max(64).optional(),
    filter: recordFilterSchema.optional(),
  })
  .refine(trigger => trigger.event === 'updated' || trigger.fieldIds === undefined, {
    message: 'Only an update trigger can name fields',
    path: ['fieldIds'],
  });
export const rowEventBatchSize = 100;
export const githubTriggerEvents = {
  check_run: ['completed'],
  check_suite: ['completed'],
  pull_request_review: ['submitted', 'edited', 'dismissed'],
  pull_request_review_comment: ['created', 'edited', 'deleted'],
  star: ['created', 'deleted'],
  watch: ['started'],
  issues: ['opened', 'edited', 'closed', 'reopened', 'assigned', 'unassigned', 'labeled', 'unlabeled', 'deleted'],
  pull_request: [
    'opened',
    'edited',
    'closed',
    'reopened',
    'synchronize',
    'ready_for_review',
    'converted_to_draft',
    'assigned',
    'unassigned',
    'labeled',
    'unlabeled',
    'review_requested',
  ],
  issue_comment: ['created', 'edited', 'deleted'],
  push: [],
  release: ['published', 'unpublished', 'created', 'edited', 'deleted', 'prereleased', 'released'],
} as const satisfies Record<string, readonly string[]>;
export type GitHubTriggerEvent = keyof typeof githubTriggerEvents;
export const githubIdSchema = z.string().regex(/^[1-9][0-9]{0,19}$/);
export const githubEventFilterSchema = z
  .strictObject({
    event: z.enum(Object.keys(githubTriggerEvents) as [GitHubTriggerEvent, ...GitHubTriggerEvent[]]),
    actions: z.array(z.string()).min(1).max(16).optional(),
  })
  .refine(
    filter =>
      filter.actions === undefined ||
      (new Set(filter.actions).size === filter.actions.length &&
        filter.actions.every(action => (githubTriggerEvents[filter.event] as readonly string[]).includes(action))),
    { message: 'Name each action once, and only actions this event has', path: ['actions'] },
  );
export type GitHubEventFilter = z.infer<typeof githubEventFilterSchema>;
export const githubRepositoriesSchema = z.union([
  z
    .array(githubIdSchema)
    .min(1)
    .max(1000)
    .refine(ids => new Set(ids).size === ids.length, { message: 'Name each repository once' }),
  z.strictObject({ organizationId: githubIdSchema, includeFuture: z.literal(true) }),
]);
export type GitHubRepositories = z.infer<typeof githubRepositoriesSchema>;
export const githubTriggerSchema = z
  .strictObject({
    kind: z.literal('github'),
    repositories: githubRepositoriesSchema,
    events: z.array(githubEventFilterSchema).min(1).max(8),
  })
  .refine(trigger => new Set(trigger.events.map(item => item.event)).size === trigger.events.length, {
    message: 'Name each event once',
    path: ['events'],
  });
export type GitHubTrigger = z.infer<typeof githubTriggerSchema>;
export const gmailTriggerSchema = z.strictObject({
  kind: z.literal('gmail'),
  integrationId: idSchema,
  labelIds: z.array(z.string().trim().min(1).max(128)).max(20).optional(),
  from: z.string().trim().min(1).max(254).optional(),
  to: z.string().trim().min(1).max(254).optional(),
  subject: z.string().trim().min(1).max(254).optional(),
  repliesOnly: z.boolean().optional(),
  excludeOwnSent: z.boolean().default(true),
  minutes: z.number().int().min(1).max(1440).default(5),
});
export type GmailTrigger = z.infer<typeof gmailTriggerSchema>;
export const triggerIdSchema = name;
const triggerIdentity = { id: triggerIdSchema, label: z.string().trim().min(1).max(100).optional() };
export const identifiedProviderTriggerSchema = providerTriggerSchema.extend(triggerIdentity);
export const identifiedGmailTriggerSchema = gmailTriggerSchema.extend(triggerIdentity);
export const triggerSchema = z.discriminatedUnion('kind', [
  recordTriggerSchema.extend(triggerIdentity),
  rowTriggerSchema.safeExtend(triggerIdentity),
  identifiedProviderTriggerSchema,
  githubTriggerSchema.safeExtend(triggerIdentity),
  identifiedGmailTriggerSchema,
  z.strictObject({ ...triggerIdentity, kind: z.literal('webhook'), payload: rawWebhookSchema.optional() }),
  z.strictObject({ ...triggerIdentity, kind: z.literal('event'), name }),
  z.strictObject({
    ...triggerIdentity,
    kind: z.literal('once'),
    at: z.iso.datetime(),
    timezone: timezoneSchema.optional(),
  }),
  intervalTriggerSchema.extend(triggerIdentity),
  cronTriggerSchema.extend(triggerIdentity),
]);
export type Trigger = z.infer<typeof triggerSchema>;
export const triggerVariantSchema = z.discriminatedUnion('kind', [
  recordTriggerSchema,
  rowTriggerSchema,
  providerTriggerSchema,
  githubTriggerSchema,
  gmailTriggerSchema,
  z.strictObject({ kind: z.literal('webhook'), payload: rawWebhookSchema.optional() }),
  z.strictObject({ kind: z.literal('event'), name }),
  z.strictObject({ kind: z.literal('once'), at: z.iso.datetime(), timezone: timezoneSchema.optional() }),
  intervalTriggerSchema,
  cronTriggerSchema,
]);
export type TriggerVariant = z.infer<typeof triggerVariantSchema>;
export type TriggerKind = Trigger['kind'];
export const triggerKinds = [
  'record',
  'row',
  'provider',
  'github',
  'gmail',
  'webhook',
  'event',
  'once',
  'interval',
  'cron',
] as const satisfies readonly TriggerKind[];
export const triggerKindSchema = z.enum(triggerKinds);
export const scheduleTriggerKinds = ['once', 'interval', 'cron'] as const satisfies readonly TriggerKind[];
export const eventDrivenTriggerKinds = [
  'record',
  'row',
  'provider',
  'github',
  'gmail',
  'webhook',
  'event',
] as const satisfies readonly TriggerKind[];
export const isScheduleTrigger = (
  trigger: Trigger,
): trigger is Extract<Trigger, { kind: 'once' | 'interval' | 'cron' }> =>
  (scheduleTriggerKinds as readonly string[]).includes(trigger.kind);
export const isUnattendedTrigger = (trigger: Trigger) => trigger.kind !== 'event';
export type RunTrigger = { id: string | null; kind: TriggerKind | 'manual' };
export const manualRunTrigger: RunTrigger = { id: null, kind: 'manual' };
export const runTriggerKey = '$trigger';
export function onceTriggerName(at: string, timezone = 'UTC') {
  const parts = Object.fromEntries(
    new Intl.DateTimeFormat('en-GB', {
      day: 'numeric',
      month: 'short',
      year: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
      hourCycle: 'h23',
      timeZone: timezone,
    })
      .formatToParts(new Date(at))
      .map(part => [part.type, part.value]),
  );
  return `Once on ${parts.day} ${parts.month} ${parts.year} at ${parts.hour}:${parts.minute} (${timezone.replaceAll('_', ' ')})`;
}
export function triggerSummary(trigger: Trigger): string {
  switch (trigger.kind) {
    case 'once':
      return onceTriggerName(trigger.at, trigger.timezone);
    case 'interval':
      return trigger.minutes === 1 ? 'Every minute' : `Every ${trigger.minutes} minutes`;
    case 'cron':
      return `Cron ${trigger.expression} (${trigger.timezone})`;
    case 'webhook':
      return 'Webhook';
    case 'event':
      return `Event ${trigger.name}`;
    case 'record':
      return 'Record date';
    case 'row':
      return `Row ${trigger.event}`;
    case 'provider':
      return `Provider ${trigger.event}`;
    case 'github':
      return `GitHub ${trigger.events
        .map(item => `${item.event}${item.actions ? ` (${item.actions.join(', ')})` : ''}`)
        .join(', ')}`;
    case 'gmail': {
      const parts: string[] = [];
      if (trigger.repliesOnly) parts.push('replies');
      if (trigger.from) parts.push(`from ${trigger.from}`);
      if (trigger.to) parts.push(`to ${trigger.to}`);
      if (trigger.subject) parts.push(`subject "${trigger.subject}"`);
      if (trigger.labelIds?.length) parts.push(`labels ${trigger.labelIds.join(', ')}`);
      return parts.length ? `Gmail (${parts.join(', ')})` : 'Gmail';
    }
    default: {
      const exhaustive: never = trigger;
      return exhaustive;
    }
  }
}
function rowLoop(trigger: Trigger, step: Step) {
  return (
    trigger.kind === 'row' &&
    'tableId' in step &&
    step.tableId === trigger.tableId &&
    ((step.kind === 'create-row' && trigger.event === 'created') ||
      (step.kind === 'update-row' &&
        trigger.event === 'updated' &&
        (!trigger.fieldIds || trigger.fieldIds.some(id => id in step.fields))))
  );
}
export const definitionSchema = z
  .strictObject({
    version: z.literal(1),
    name: z.string().trim().min(1).max(100),
    triggers: z.array(triggerSchema),
    steps: z.array(stepSchema).min(1),
  })
  .superRefine((definition, context) => {
    const triggerIds = new Set<string>();
    for (const [index, trigger] of definition.triggers.entries()) {
      if (triggerIds.has(trigger.id))
        context.addIssue({ code: 'custom', message: 'Duplicate trigger ID', path: ['triggers', index, 'id'] });
      triggerIds.add(trigger.id);
    }
    const known = new Set<string>();
    const positions = new Map(definition.steps.map((step, index) => [step.id, index]));
    const gates = stepGates(definition.steps);
    for (const [index, step] of definition.steps.entries()) {
      if (step.kind === 'delay' && step.resumeOn) {
        const source = definition.triggers.find(trigger => trigger.id === step.resumeOn?.trigger);
        if (source?.kind !== 'github' && source?.kind !== 'provider')
          context.addIssue({
            code: 'custom',
            message: 'Name a GitHub or provider trigger',
            path: ['steps', index, 'resumeOn', 'trigger'],
          });
      }
      if (known.has(step.id))
        context.addIssue({ code: 'custom', message: 'Duplicate step ID', path: ['steps', index, 'id'] });
      for (const value of stepValues(step)) {
        if (value.kind === 'step' && !known.has(value.step))
          context.addIssue({ code: 'custom', message: 'Reference must name an earlier step', path: ['steps', index] });
        else if (
          value.kind === 'step' &&
          ![...(gates.get(value.step) ?? [])].every(gate => gates.get(step.id)?.has(gate))
        )
          context.addIssue({
            code: 'custom',
            message: 'Reference must name a step that runs whenever this step runs',
            path: ['steps', index],
          });
      }
      if (step.kind === 'condition') {
        const targets = [...step.ifMet, ...step.otherwise];
        if (!targets.length)
          context.addIssue({
            code: 'custom',
            message: 'A condition must name at least one step to run or skip',
            path: ['steps', index],
          });
        if (new Set(targets).size !== targets.length)
          context.addIssue({ code: 'custom', message: 'A step can belong to only one branch', path: ['steps', index] });
        if (targets.some(target => (positions.get(target) ?? -1) <= index))
          context.addIssue({ code: 'custom', message: 'A branch must name later steps', path: ['steps', index] });
      }
      if (step.kind === 'wait-until' && step.at.kind === 'literal' && !instantSchema.safeParse(step.at.value).success)
        context.addIssue({
          code: 'custom',
          message: 'Wait time must be an ISO date or date-time',
          path: ['steps', index, 'at'],
        });
      if (step.kind === 'condition') {
        const sides = 'right' in step.when ? [step.when.left, step.when.right] : [];
        for (const [side, other] of [sides, [...sides].reverse()]) {
          if (side?.kind !== 'trigger' || other?.kind !== 'literal' || !side.path.length) continue;
          const named =
            side.path[0] === 'id'
              ? typeof other.value === 'string' && triggerIds.has(other.value)
              : other.value === 'manual' || triggerKindSchema.safeParse(other.value).success;
          if (!named)
            context.addIssue({
              code: 'custom',
              message: side.path[0] === 'id' ? 'No trigger has this ID' : 'Not a trigger kind',
              path: ['steps', index, 'when'],
            });
        }
      }
      if (definition.triggers.some(trigger => rowLoop(trigger, step)))
        context.addIssue({
          code: 'custom',
          message: 'A step cannot make the row change that triggers this workflow',
          path: ['steps', index],
        });
      known.add(step.id);
    }
  });
export type Definition = z.infer<typeof definitionSchema>;
export const authoredDefinitionSchema = definitionSchema.superRefine((definition, context) => {
  for (const issue of outputPathIssues(definition)) context.addIssue(issue);
  for (const [triggerIndex, trigger] of definition.triggers.entries())
    if (trigger.kind === 'webhook')
      for (const [index, header] of (trigger.payload?.headers ?? []).entries()) {
        if (isSecretHeader(header))
          context.addIssue({
            code: 'custom',
            message: 'Signature and secret headers cannot be copied',
            path: ['triggers', triggerIndex, 'payload', 'headers', index],
          });
      }
  for (const [index, step] of definition.steps.entries()) {
    if (step.kind === 'code' && !sourceSchema.safeParse(step.source).success)
      context.addIssue({
        code: 'custom',
        message: 'Serialized source exceeds 32 KiB',
        path: ['steps', index, 'source'],
      });
  }
});
export const saveSchema = z.strictObject({
  revision: idSchema,
  expectedRevision: idSchema.nullable(),
  definition: authoredDefinitionSchema,
});
export const startSchema = z.strictObject({ requestId: idSchema, input: payloadSchema });
export const workSchema = z.strictObject({ workspaceId: idSchema, runId: idSchema });
export type Work = z.infer<typeof workSchema>;
export const statusSchema = z.enum([
  'queued',
  'running',
  'waiting',
  'completed',
  'declined',
  'cancelled',
  'blocked',
  'failed',
  'skipped',
]);
export const disabledReasonSchema = z.enum([
  'sponsor-access-lost',
  'provider-backlog',
  'record-field-unavailable',
  'consecutive-failures',
]);
export type DisabledReason = z.infer<typeof disabledReasonSchema>;
export const rowQueueSchema = z.object({
  available: z.boolean(),
  pending: z.number().int().nonnegative(),
  blocked: z.number().int().nonnegative(),
  cancelled: z.number().int().nonnegative(),
  oldestAt: z.string().nullable(),
  blockers: z.array(
    z.object({
      reason: z.enum([
        'capacity',
        'values-too-large',
        'values-unavailable',
        'workflow-disabled',
        'revision-replaced',
        'workflow-archived',
      ]),
      count: z.number().int().positive(),
    }),
  ),
});
export const triggerWebhookSchema = z.object({
  configured: z.boolean(),
  mode: webhookModeSchema.nullable().default(null),
  rotation: z.boolean().default(false),
  previous: z.object({ mode: webhookModeSchema, expiresAt: z.string() }).nullable().default(null),
});
export const workflowTriggerSchema = z.object({
  id: triggerIdSchema,
  kind: triggerKindSchema,
  enabled: z.boolean(),
  summary: z.string(),
  nextRunAt: z.string().nullable(),
  webhook: triggerWebhookSchema.nullable(),
});
export type WorkflowTrigger = z.infer<typeof workflowTriggerSchema>;
export const workflowActivitySchema = z.object({
  lastSuccessAt: z.string().nullable(),
});
export const workflowRecoverySchema = z.object({
  status: z.enum(['recovering', 'catching-up', 'recovered']),
  errorCode: z.string().nullable(),
  since: z.string().nullable(),
  nextAttemptAt: z.string().nullable(),
  waiting: z.number().int().nonnegative(),
  check: z.array(z.object({ runId: idSchema, error: z.string().nullable() })),
});
export type WorkflowRecoveryStatus = z.infer<typeof workflowRecoverySchema>;
export const workflowSchema = z.object({
  activity: workflowActivitySchema.optional(),
  id: idSchema,
  revision: idSchema,
  activeRevision: idSchema.nullable(),
  enabled: z.boolean(),
  generation: z.number().int().positive(),
  nextRunAt: z.string().nullable(),
  definition: definitionSchema,
  activeTriggers: z.array(triggerSchema).nullable(),
  triggers: z.array(workflowTriggerSchema).default([]),
  disabledReason: disabledReasonSchema.nullable().default(null),
  capabilities: z
    .object({ read: z.boolean(), invoke: z.boolean(), manage: z.boolean() })
    .default({ read: false, invoke: false, manage: false }),
  codeStepsAvailable: z.boolean().default(false),
  sponsorMembershipId: idSchema.nullable().default(null),
  sponsor: workflowPersonSchema.nullable().default(null),
  sponsorshipAccepted: z.boolean().default(false),
  historyAudience: z.array(idSchema).default([]),
  upcomingRecords: z
    .array(z.object({ recordId: idSchema, dueAt: z.string() }))
    .nullable()
    .default(null),
  archivedAt: z.string().nullable().default(null),
  recovery: workflowRecoverySchema.nullable().default(null),
  rowQueue: rowQueueSchema.nullable().default(null),
  agentId: idSchema.nullable().default(null),
  recoveredRunId: idSchema.nullable().optional(),
});
export const webhookKeyIssuedSchema = z.object({ workflow: workflowSchema, key: webhookKeyValueSchema.nullable() });
export const webhookDeliveryRetention = { count: 50, days: 30 } as const;
export const webhookOutcomeSchema = z.string().regex(/^[a-z0-9-]{1,64}$/);
export const webhookDeliverySchema = z.object({
  id: idSchema,
  receivedAt: z.string(),
  status: z.number().int(),
  outcome: webhookOutcomeSchema,
  requestId: z.string().nullable(),
  bodyBytes: z.number().int().nullable(),
  runStarted: z.boolean(),
  runId: idSchema.nullable(),
  test: z.boolean(),
});
export const webhookDeliveryLogSchema = z.object({
  available: z.boolean(),
  deliveries: z.array(webhookDeliverySchema),
});
export const webhookTestSchema = z.strictObject({ requestId: idSchema });
export const runSourceSchema = z.enum([
  'manual',
  'webhook',
  'schedule',
  'event',
  'provider',
  'github',
  'gmail',
  'record',
  'row',
  'retry',
]);
export const runSchema = z.object({
  id: idSchema,
  workflowId: idSchema,
  revision: idSchema,
  status: statusSchema,
  source: runSourceSchema,
  triggerId: triggerIdSchema.nullable().default(null),
  firedTriggerIds: z.array(triggerIdSchema).default([]),
  input: payloadSchema,
  createdAt: z.string(),
  scheduledFor: z.string().nullable().default(null),
  startedAt: z.string().nullable().default(null),
  finishedAt: z.string().nullable().default(null),
  error: z.string().nullable(),
});
export const withheldOutputSchema = z.strictObject({ withheld: z.literal('source-access') });
export const withheldOutput: z.infer<typeof withheldOutputSchema> = { withheld: 'source-access' };
export const receiptSchema = z.object({
  stepId: name,
  ordinal: z.number().int(),
  status: z.enum(['waiting', 'completed']),
  output: payloadSchema.nullable(),
  prompt: z.string().nullable(),
  dueAt: z.string().nullable().default(null),
  respondedBy: workflowPersonSchema.nullable().default(null),
});
export const unfinishedStatuses = ['queued', 'running', 'waiting'] as const;
export const runHistoryPageSize = 50;
export const runHistoryCursorSchema = z
  .string()
  .max(100)
  .refine(value => {
    const [createdAt, id, extra] = value.split('~');
    return extra === undefined && z.iso.datetime().safeParse(createdAt).success && idSchema.safeParse(id).success;
  });
export const runHistoryQuerySchema = z.strictObject({
  status: statusSchema.optional(),
  before: runHistoryCursorSchema.optional(),
  triggerId: triggerIdSchema.optional(),
});
export type RunHistoryQuery = z.infer<typeof runHistoryQuerySchema>;
export const runHistoryPageSchema = z.object({
  runs: z.array(runSchema.extend({ steps: z.array(receiptSchema) })),
  nextCursor: runHistoryCursorSchema.nullable(),
  totalCount: z.number().int().nonnegative().optional(),
});
export const definitionQuerySchema = z.strictObject({
  revision: z.union([z.enum(['saved', 'active']), idSchema]).default('saved'),
});
export const definitionViewSchema = z.object({
  workflowId: idSchema,
  revision: idSchema,
  savedRevision: idSchema,
  activeRevision: idSchema.nullable(),
  definition: definitionSchema,
  actor: workflowPersonSchema.nullable(),
  canManage: z.boolean(),
  archived: z.boolean(),
});
export const runDetailSchema = z.object({
  run: runSchema.extend({ steps: z.array(receiptSchema) }),
  definition: definitionSchema,
  actor: workflowPersonSchema.nullable(),
  canManage: z.boolean(),
});
export type DefinitionView = z.infer<typeof definitionViewSchema>;
export type RunDetail = z.infer<typeof runDetailSchema>;
export type Progress = { kind: 'continue' } | { kind: 'wait'; seconds: number } | { kind: 'done' };
export const workflowInboxItemSchema = z.object({
  id: idSchema,
  kind: z.enum(['waiting', 'action_required']),
  workflowId: idSchema,
  workflowName: z.string(),
  runId: idSchema,
  stepId: name.optional(),
  taskId: idSchema.optional(),
  error: z.string().optional(),
  summary: z.string().nullable(),
  failureCount: z.number().int().positive().optional(),
  autoPaused: z.boolean().optional(),
  createdAt: z.string(),
});
export type WorkflowInboxItem = z.infer<typeof workflowInboxItemSchema>;

export const businessWorkflowId = (work: Work) => `business-workflow-v1-${work.workspaceId}-${work.runId}`;
export const wakeSignal = 'wakeBusinessWorkflow';
export function waitUntilInstant(value: z.infer<typeof payloadSchema>) {
  const parsed = instantSchema.safeParse(value);
  const time = parsed.success ? Date.parse(parsed.data) : NaN;
  if (!Number.isFinite(time)) throw new Error('wait-until-invalid');
  return new Date(time);
}

export function transform(
  fields: z.infer<typeof stepSchema> & { kind: 'transform' },
  input: z.infer<typeof payloadSchema>,
  outputs: Map<string, z.infer<typeof payloadSchema>>,
) {
  return payloadSchema.parse(
    Object.fromEntries(
      Object.entries(fields.fields).map(([key, expression]) => [key, resolveValue(expression, input, outputs)]),
    ),
  );
}
export function resolveValue(
  expression: z.infer<typeof valueSchema>,
  input: z.infer<typeof payloadSchema>,
  outputs: Map<string, z.infer<typeof payloadSchema>>,
) {
  if (expression.kind === 'literal') return expression.value;
  let value: unknown =
    expression.kind === 'input'
      ? input
      : expression.kind === 'trigger'
        ? (outputs.get(runTriggerKey) ?? manualRunTrigger)
        : outputs.get(expression.step);
  for (const part of expression.path) {
    if (value === null || typeof value !== 'object' || !Object.hasOwn(value, part)) throw new Error('missing-value');
    value = Reflect.get(value, part);
  }
  if (value === undefined) throw new Error('missing-value');
  return payloadSchema.parse(value);
}
export type SlackTextOrigin = 'input' | 'reviewed' | 'generated';
export function slackTextOrigin(definition: Definition, text: SlackText): SlackTextOrigin | null {
  const combined = (values: SlackTextOrigin[]): SlackTextOrigin =>
    values.includes('generated') ? 'generated' : values.includes('reviewed') ? 'reviewed' : 'input';
  const origin = (value: z.infer<typeof valueSchema> | SlackText): SlackTextOrigin => {
    if (value.kind === 'template') return combined(['reviewed', ...Object.values(value.values).map(origin)]);
    if (value.kind === 'literal' || value.kind === 'trigger') return 'reviewed';
    if (value.kind === 'input') return 'input';
    const source = definition.steps.find(step => step.id === value.step);
    if (!source) throw new Error('missing-step');
    if (source.kind === 'transform') return combined(Object.values(source.fields).map(origin));
    if (source.kind === 'code' || source.kind === 'http')
      return combined(['reviewed', ...stepValues(source).map(origin)]);
    return source.kind === 'agent' ? 'generated' : 'input';
  };
  try {
    return origin(text);
  } catch {
    return null;
  }
}
export function resolveSlackText(
  text: SlackText,
  input: z.infer<typeof payloadSchema>,
  outputs: Map<string, z.infer<typeof payloadSchema>>,
) {
  if (text.kind !== 'template') return resolveValue(text, input, outputs);
  return text.template.replace(templatePlaceholder, (_match, key: string) => {
    const value = resolveValue(text.values[key]!, input, outputs);
    if (value === null) return '';
    if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return String(value);
    throw new Error('template-value-not-text');
  });
}

type Payload = z.infer<typeof payloadSchema>;
const decimalPattern = /^-?\d{1,40}(\.\d{1,40})?$/;
export class ConditionIncomparable extends Error {
  constructor() {
    super('condition-values-incomparable');
  }
}
const numericOperand = Symbol('numeric-operand');
type NumericOperand = { [numericOperand]: string };
export const typedValueSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('numeric'), value: z.string().nullable() }),
  z.object({ kind: z.literal('single-select'), optionId: z.string().nullable() }),
  z.object({ kind: z.literal('multi-select'), optionIds: z.array(z.string()) }),
  z.object({ kind: z.enum(['text', 'boolean', 'date', 'timestamp']), value: z.unknown() }),
]);
function operand(expression: z.infer<typeof valueSchema>, input: Payload, outputs: Map<string, Payload>): unknown {
  let value: Payload;
  try {
    value = resolveValue(expression, input, outputs);
  } catch (error) {
    if (error instanceof Error && error.message === 'missing-value') return null;
    throw error;
  }
  const typed = typedValueSchema.safeParse(value);
  if (!typed.success) return value;
  switch (typed.data.kind) {
    case 'numeric':
      if (typed.data.value !== null && !decimalPattern.test(typed.data.value)) throw new ConditionIncomparable();
      return typed.data.value === null ? null : { [numericOperand]: typed.data.value };
    case 'single-select':
      return typed.data.optionId;
    case 'multi-select':
      return typed.data.optionIds;
    default:
      return typed.data.value;
  }
}
const empty = (value: unknown) => value === null || value === '' || (Array.isArray(value) && value.length === 0);
function numberDecimal(value: number) {
  const [coefficient = '', exponent] = value.toString().split(/[eE]/);
  if (exponent === undefined) return coefficient;
  const negative = coefficient.startsWith('-');
  const [whole = '', fraction = ''] = coefficient.replace('-', '').split('.');
  const digits = whole + fraction;
  const point = whole.length + Number(exponent);
  const expanded =
    point <= 0
      ? `0.${'0'.repeat(-point)}${digits}`
      : point >= digits.length
        ? `${digits}${'0'.repeat(point - digits.length)}`
        : `${digits.slice(0, point)}.${digits.slice(point)}`;
  return negative ? `-${expanded}` : expanded;
}
const isNumericOperand = (value: unknown): value is NumericOperand =>
  typeof value === 'object' && value !== null && numericOperand in value;
function decimal(value: unknown) {
  if (isNumericOperand(value)) return value[numericOperand];
  return typeof value === 'number' && Number.isFinite(value) ? numberDecimal(value) : null;
}
function compareDecimals(left: string, right: string) {
  const parse = (text: string) => {
    const [whole = '', fraction = ''] = text.replace('-', '').split('.');
    const digits = { whole: whole.replace(/^0+(?=\d)/, ''), fraction: fraction.replace(/0+$/, '') };
    return { ...digits, negative: text.startsWith('-') && (digits.whole !== '0' || digits.fraction !== '') };
  };
  const a = parse(left),
    b = parse(right);
  if (a.negative !== b.negative) return a.negative ? -1 : 1;
  const width = Math.max(a.fraction.length, b.fraction.length);
  const magnitude =
    a.whole.length !== b.whole.length
      ? a.whole.length - b.whole.length
      : a.whole !== b.whole
        ? a.whole < b.whole
          ? -1
          : 1
        : a.fraction.padEnd(width, '0') < b.fraction.padEnd(width, '0')
          ? -1
          : a.fraction.padEnd(width, '0') > b.fraction.padEnd(width, '0')
            ? 1
            : 0;
  return a.negative ? -magnitude : magnitude;
}
function measured(left: unknown, right: unknown) {
  const leftDecimal = decimal(left),
    rightDecimal = decimal(right);
  if (leftDecimal !== null && rightDecimal !== null) return compareDecimals(leftDecimal, rightDecimal);
  if (typeof left === 'number' && typeof right === 'number' && !Number.isNaN(left - right)) return left - right;
  const leftInstant = instantSchema.safeParse(left),
    rightInstant = instantSchema.safeParse(right);
  if (leftInstant.success && rightInstant.success) return Date.parse(leftInstant.data) - Date.parse(rightInstant.data);
  return null;
}
function order(left: unknown, right: unknown) {
  const difference = measured(left, right);
  if (difference !== null) return difference;
  if (typeof left === 'string' && typeof right === 'string') return left < right ? -1 : left > right ? 1 : 0;
  throw new ConditionIncomparable();
}
const equal = (left: unknown, right: unknown) => {
  const difference = measured(left, right);
  return difference === null ? canonical(left) === canonical(right) : difference === 0;
};
export function evaluateCondition(when: Comparison, input: Payload, outputs: Map<string, Payload>) {
  const left = operand(when.left, input, outputs);
  if (!('right' in when)) return when.op === 'is-empty' ? empty(left) : !empty(left);
  const right = operand(when.right, input, outputs);
  switch (when.op) {
    case 'eq':
      return equal(left, right);
    case 'ne':
      return !equal(left, right);
    case 'lt':
      return order(left, right) < 0;
    case 'lte':
      return order(left, right) <= 0;
    case 'gt':
      return order(left, right) > 0;
    case 'gte':
      return order(left, right) >= 0;
  }
}
export function runCondition(
  step: ConditionStep,
  input: Payload,
  outputs: Map<string, Payload>,
): z.infer<typeof conditionOutputSchema> {
  const matched = evaluateCondition(step.when, input, outputs);
  return { matched, ran: matched ? step.ifMet : step.otherwise, skipped: matched ? step.otherwise : step.ifMet };
}

export const operationOverviewItemSchema = z.object({
  id: idSchema,
  name: z.string(),
  enabled: z.boolean(),
  triggerSummary: z.string(),
  runs24h: z.number().int().nonnegative(),
  withinPolicy24h: z.number().int().nonnegative(),
  waiting24h: z.number().int().nonnegative(),
  blocked24h: z.number().int().nonnegative(),
  runningNow: z.number().int().nonnegative(),
  lastRunAt: z.string().nullable(),
  lastRunStatus: statusSchema.nullable(),
  lastRunId: idSchema.nullable(),
});

export const operationsAttentionItemSchema = z.object({
  id: idSchema,
  kind: z.enum(['waiting', 'blocked']),
  workflowId: idSchema,
  workflowName: z.string(),
  runId: idSchema,
  stepId: z.string().optional(),
  summary: z.string(),
  createdAt: z.string(),
});

export const operationsOverviewSchema = z.object({
  windowHours: z.number().int().positive(),
  hasOperations: z.boolean(),
  summary: z.object({
    totalRuns: z.number().int().nonnegative(),
    withinPolicy: z.number().int().nonnegative(),
    needsDecision: z.number().int().nonnegative(),
    blocked: z.number().int().nonnegative(),
    running: z.number().int().nonnegative(),
    activeOperations: z.number().int().nonnegative(),
  }),
  attention: z.array(operationsAttentionItemSchema),
  operations: z.array(operationOverviewItemSchema),
});

export type OperationOverviewItem = z.infer<typeof operationOverviewItemSchema>;
export type OperationsAttentionItem = z.infer<typeof operationsAttentionItemSchema>;
export type OperationsOverview = z.infer<typeof operationsOverviewSchema>;
