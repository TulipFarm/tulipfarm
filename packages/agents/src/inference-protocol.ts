import { z } from 'zod';
import {
  byokWireProvider,
  calculateUsageCost,
  isByokProvider,
  modelApiSupported,
  modelEndpointProblem,
  modelCapabilities,
  modelCapabilitiesSchema,
  modelCallOutputTokenLimit,
  reasoningRequestFields,
  usageTokenCounts,
  type ModelCapabilities,
  type ResolvedModel,
} from '@tulipfarm/config';
import { billingSource, errorSite, log, ModelCallError } from '@tulipfarm/observability';
import { modelDecisionSchema, type DecisionRejectionInfo } from './model.ts';
import { providerFetch } from './provider-fetch.ts';
import { planSessionFetch, type PlanSessionProvider, type OnModelActivity } from './plan-sessions.ts';
import { type StreamTrace } from './inference-stream.ts';
import { withoutReasoningMarkup } from './reasoning-markup.ts';
import { modelCallTimeoutMs } from '@tulipfarm/config/timeouts';
export { serverSentEvents } from './inference-stream.ts';

const credentialSchema = z.string().regex(/^[\x21-\x7e]{1,4096}$/);
const routeFields = {
  endpoint: z.url(),
  model: z.string().regex(/^[a-zA-Z0-9._-]{1,100}$/),
  timeoutMs: z.number().int().min(1).max(modelCallTimeoutMs).default(modelCallTimeoutMs),
  maxOutputTokens: z.number().int().min(1).max(modelCallOutputTokenLimit).default(4096),
  capabilities: modelCapabilitiesSchema.optional(),
};
export const inferenceRouteSchema = z
  .discriminatedUnion('provider', [
    z.strictObject({ provider: z.literal('anthropic'), ...routeFields, apiKey: credentialSchema }),
    z.strictObject({ provider: z.literal('openai'), ...routeFields, apiKey: credentialSchema }),
    z.strictObject({ provider: z.literal('xai'), ...routeFields, apiKey: credentialSchema }),
    z.strictObject({ provider: z.literal('google'), ...routeFields, apiKey: credentialSchema }),
    z.strictObject({ provider: z.literal('github-copilot'), ...routeFields, apiKey: credentialSchema }),
    z.strictObject({ provider: z.literal('chatgpt'), ...routeFields, accessToken: credentialSchema.optional() }),
    z.strictObject({ provider: z.literal('claude'), ...routeFields, accessToken: credentialSchema.optional() }),
    z.strictObject({ provider: z.literal('copilot'), ...routeFields, accessToken: credentialSchema.optional() }),
    z.strictObject({ provider: z.literal('byok-anthropic'), ...routeFields, accessToken: credentialSchema.optional() }),
    z.strictObject({ provider: z.literal('byok-openai'), ...routeFields, accessToken: credentialSchema.optional() }),
    z.strictObject({ provider: z.literal('byok-xai'), ...routeFields, accessToken: credentialSchema.optional() }),
    z.strictObject({
      provider: z.literal('byok-google'),
      ...routeFields,
      model: z.string().regex(/^[a-zA-Z0-9._:/@-]{1,200}$/),
      accessToken: credentialSchema.optional(),
    }),
    z.strictObject({
      provider: z.literal('byok-openai-compatible'),
      ...routeFields,
      model: z.string().regex(/^[a-zA-Z0-9._:/@-]{1,200}$/),
      accessToken: credentialSchema.optional(),
    }),
    z.strictObject({
      provider: z.literal('openai-compatible'),
      ...routeFields,
      model: z.string().regex(/^[a-zA-Z0-9._:/@-]{1,200}$/),
      apiKey: credentialSchema,
    }),
    z.strictObject({
      provider: z.literal('azure'),
      ...routeFields,
      auth: z.discriminatedUnion('kind', [
        z.strictObject({ kind: z.literal('api-key'), value: credentialSchema }),
        z.strictObject({ kind: z.literal('bearer'), value: credentialSchema }),
      ]),
    }),
  ])
  .refine(
    route =>
      modelEndpointProblem(route.provider, route.endpoint, process.env) === null &&
      modelApiSupported(route.provider, route.capabilities?.api),
  );

export function routeCapabilities(
  route: Pick<z.output<typeof inferenceRouteSchema>, 'provider' | 'model' | 'capabilities'>,
): ModelCapabilities {
  return modelCapabilities(route.provider, route.model, route.capabilities);
}
export type CapableRoute = Parameters<typeof routeCapabilities>[0];

export type InferenceRoute = z.input<typeof inferenceRouteSchema>;
type ParsedRoute = z.output<typeof inferenceRouteSchema>;
export type OpenAiShapedRoute = Extract<
  ParsedRoute,
  {
    provider:
      | 'azure'
      | 'openai'
      | 'xai'
      | 'openai-compatible'
      | 'github-copilot'
      | 'chatgpt'
      | 'copilot'
      | 'byok-openai'
      | 'byok-xai'
      | 'byok-openai-compatible';
  }
>;
export const planRouteProviders = [
  'chatgpt',
  'claude',
  'copilot',
  'byok-anthropic',
  'byok-openai',
  'byok-google',
  'byok-xai',
  'byok-openai-compatible',
] as const;
export type PlanRouteProvider = (typeof planRouteProviders)[number];
export function isPlanRoute<T extends { provider: string }>(
  route: T,
): route is Extract<T, { provider: PlanRouteProvider }> {
  return (planRouteProviders as readonly string[]).includes(route.provider);
}
export const planSessionRoute = (route: {
  provider: string;
}): route is { provider: PlanSessionProvider | 'github-copilot' } =>
  route.provider === 'claude' || route.provider === 'copilot' || route.provider === 'github-copilot';
export function dispatchProviderRequest(
  route: ParsedRoute,
  url: string,
  headers: Record<string, string>,
  body: string,
  signal: AbortSignal,
  onActivity?: OnModelActivity,
): Promise<Response> {
  if (planSessionRoute(route)) {
    return planSessionFetch(
      route.provider === 'github-copilot' ? 'copilot' : route.provider,
      route.provider === 'github-copilot' ? route.apiKey : (route.accessToken ?? ''),
      body,
      signal,
      onActivity,
    );
  }
  return providerFetch(url, {
    method: 'POST',
    headers,
    body,
    redirect: 'manual',
    signal,
  });
}
export const anthropicKey = (config: Extract<ParsedRoute, { provider: 'anthropic' | 'claude' | 'byok-anthropic' }>) =>
  config.provider === 'claude'
    ? {}
    : { 'x-api-key': config.provider === 'byok-anthropic' ? (config.accessToken ?? '') : config.apiKey };
export const googleKey = (config: Extract<ParsedRoute, { provider: 'google' | 'byok-google' }>) =>
  config.provider === 'byok-google' ? (config.accessToken ?? '') : config.apiKey;

export function openAiWire(config: OpenAiShapedRoute) {
  if (config.provider === 'github-copilot')
    return { base: config.endpoint, auth: { authorization: 'Bearer ' + config.apiKey } };
  if (config.provider === 'chatgpt' || config.provider === 'copilot')
    return { base: config.endpoint, auth: { authorization: 'Bearer ' + (config.accessToken ?? '') } };
  if (
    config.provider === 'byok-openai' ||
    config.provider === 'byok-xai' ||
    config.provider === 'byok-openai-compatible'
  ) {
    const endpoint = config.endpoint.endsWith('/') ? config.endpoint : `${config.endpoint}/`;
    return {
      base: new URL(endpoint).pathname === '/' ? `${endpoint}v1/` : endpoint,
      auth: { authorization: `Bearer ${config.accessToken ?? ''}` },
    };
  }
  if (config.provider !== 'azure')
    return {
      base: new URL(config.endpoint).pathname === '/' ? `${config.endpoint}v1/` : config.endpoint,
      auth: { authorization: `Bearer ${config.apiKey}` },
    };
  return {
    base: `${config.endpoint}openai/v1/`,
    auth:
      config.auth.kind === 'api-key'
        ? { 'api-key': config.auth.value }
        : { authorization: `Bearer ${config.auth.value}` },
  };
}
export type InferenceUsage =
  | { kind: 'unknown' }
  | {
      kind: 'known';
      input: number;
      output: number;
      cacheRead: number;
      cacheWrite: number;
      cacheWrite5m: number;
      cacheWrite1h: number;
    };

export function modelUsageQuote(
  resolution: ResolvedModel,
  maxInputTokens: number,
  maxOutputTokens: number,
  date = new Date().toISOString().slice(0, 10),
) {
  return {
    modelId: resolution.modelId,
    pricingRevision: resolution.pricingRevision,
    rates: resolution.rates,
    maxInputTokens: Math.min(maxInputTokens, resolution.route.maxInputTokens),
    maxOutputTokens: Math.min(maxOutputTokens, resolution.route.maxOutputTokens),
    date,
  };
}

export function pricedInferenceUsage(resolution: ResolvedModel, usage: InferenceUsage, maxOutputTokens: number) {
  if (usage.kind !== 'known') return null;
  const { kind, ...counts } = usage;
  try {
    const cost = calculateUsageCost({
      ...modelUsageQuote(resolution, resolution.route.maxInputTokens, maxOutputTokens),
      usage: { kind, tokens: counts },
    });
    return cost.kind === 'known' ? cost.providerPicoUsd : null;
  } catch {
    return null;
  }
}

export function pricedUsage(
  input: Omit<Parameters<typeof calculateUsageCost>[0], 'usage'> & {
    usage: { kind: 'known'; tokens: Parameters<typeof usageTokenCounts>[0] };
  },
  worstCase: bigint,
  attempt: { provider: string; model: string },
): ReturnType<typeof calculateUsageCost> {
  try {
    return calculateUsageCost(input);
  } catch (error) {
    const { tokens } = input.usage;
    const reported = (() => {
      try {
        const cost = calculateUsageCost({
          ...input,
          maxInputTokens: Number.MAX_SAFE_INTEGER,
          maxOutputTokens: Number.MAX_SAFE_INTEGER,
        });
        return cost.kind === 'known' && BigInt(cost.providerPicoUsd) <= worstCase ? cost : undefined;
      } catch {
        return undefined;
      }
    })();
    log('warn', 'activity', 'call_failed', {
      operation: 'chat.usage-cost',
      outcome: reported ? 'over_limit' : 'estimated',
      'gen_ai.provider.name': attempt.provider,
      'gen_ai.request.model': attempt.model,
      'billing.source': billingSource(attempt.provider),
      'gen_ai.usage.input_tokens': usageTokenCounts(tokens).inputTokens,
      'gen_ai.usage.output_tokens': tokens.output,
      ...(errorSite(error) ? { 'error.site': errorSite(error) } : {}),
    });
    if (reported) return reported;
    return {
      kind: 'known',
      providerPicoUsd: worstCase.toString(),
      pricingRevision: input.pricingRevision,
      modelId: input.modelId,
      date: input.date,
      promptTokensAbove: null,
    };
  }
}

type UsageReport = {
  usage(input: number, output: number): void;
  usageUnknown(reason: 'missing' | 'invalid', providerUsage?: unknown): void;
};

function providerUsage(body: unknown): unknown {
  if (body === null || typeof body !== 'object') return undefined;
  const value = body as { usage?: unknown; usageMetadata?: unknown };
  return value.usage ?? value.usageMetadata ?? undefined;
}

export function reportUsage(report: UsageReport, value: InferenceUsage, body: unknown) {
  if (value.kind === 'known') {
    report.usage(
      value.input + value.cacheRead + value.cacheWrite + value.cacheWrite5m + value.cacheWrite1h,
      value.output,
    );
    return;
  }
  const sent = providerUsage(body);
  report.usageUnknown(sent === undefined ? 'missing' : 'invalid', sent);
}

export type InferenceFailure =
  | 'configuration'
  | 'authentication'
  | 'permission'
  | 'quota'
  | 'rate-limit'
  | 'overload'
  | 'unavailable'
  | 'refusal'
  | 'context-overflow'
  | 'invalid-request'
  | 'invalid-decision'
  | 'output-limit'
  | 'cancelled'
  | 'timeout'
  | 'transport'
  | 'provider-error'
  | PlanRouteFailure;
export type PlanFailure = 'usage-limit' | 'reconnect' | 'not-eligible';
const planFailurePattern =
  /^model-(?:chatgpt|claude|copilot|byok-anthropic|byok-openai|byok-google|byok-xai|byok-openai-compatible)-(usage-limit|reconnect|not-eligible)$/;
export function planFailure(error: unknown): PlanFailure | undefined {
  return error instanceof Error ? (planFailurePattern.exec(error.message)?.[1] as PlanFailure | undefined) : undefined;
}

export const planRouteFailure = (reason: string) => planFailure(new Error(`model-${reason}`));

export type PlanRouteFailure = `${PlanRouteProvider}-${PlanFailure | 'member-required'}`;
export type ChatGptFailure = Extract<PlanRouteFailure, `chatgpt-${string}`>;
export const memberRequired = (provider: PlanRouteProvider): PlanRouteFailure => `${provider}-member-required`;
export type Attribution = { actualModel: string | null; requestId: string | null; usage: InferenceUsage };
export type InferenceResult = Attribution & {
  planConnectionId?: string | null;
} & (
    | { kind: 'success'; decision: z.infer<typeof modelDecisionSchema> }
    | {
        kind: 'failure';
        reason: InferenceFailure;
        status: number | null;
        retryAfterMs: number | null;
        dispatch?: 'not-started';
        decisionRejection?: DecisionRejectionInfo;
      }
  );

export function unwrapDecision(value: unknown): unknown {
  const wrapped = z.object({ decision: z.string() }).safeParse(value);
  if (!wrapped.success) return value;
  try {
    return { ...(value as object), decision: JSON.parse(wrapped.data.decision) };
  } catch {
    return value;
  }
}
const count = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
export const identity = z
  .string()
  .regex(/^[a-zA-Z0-9._:/-]{1,256}$/)
  .catch('');
export const metadataSchema = z.object({
  model: identity.optional(),
  modelVersion: identity.optional(),
  responseId: identity.optional(),
  request_id: identity.optional(),
});
const errorSchema = z.union([
  z.object({
    error: z.object({
      code: z.union([z.string(), z.number()]).optional(),
      type: z.string().optional(),
      status: z.string().optional(),
      message: z.string().optional(),
      param: z.string().nullish(),
    }),
  }),
  z.object({ detail: z.string() }).transform(({ detail }) => ({
    error: { code: undefined, message: detail, type: undefined, status: undefined, param: undefined },
  })),
  z.object({ error: z.string(), code: z.union([z.string(), z.number()]).optional() }).transform(({ error, code }) => ({
    error: { code, message: error, type: undefined, status: undefined, param: undefined },
  })),
  z
    .object({
      choices: z
        .array(
          z.object({
            content_filter_results: z.object({
              error: z.object({ code: z.union([z.string(), z.number()]).optional(), message: z.string().optional() }),
            }),
          }),
        )
        .min(1),
    })
    .transform(({ choices }) => ({
      error: { ...choices[0]!.content_filter_results.error, type: undefined, status: undefined, param: undefined },
    })),
]);

export function failure(
  reason: InferenceFailure,
  status: number | null,
  attribution: Attribution = { actualModel: null, requestId: null, usage: { kind: 'unknown' } },
  retryAfterMs: number | null = null,
  decisionRejection?: DecisionRejectionInfo,
): Extract<InferenceResult, { kind: 'failure' }> {
  return {
    kind: 'failure',
    reason,
    status,
    retryAfterMs,
    ...(decisionRejection ? { decisionRejection } : {}),
    ...attribution,
  };
}

export function googleSchema(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(googleSchema);
  const object = z.record(z.string(), z.unknown()).safeParse(value);
  if (!object.success) return value;
  return Object.fromEntries(
    Object.entries(object.data).flatMap(([key, item]) => {
      if (['properties', 'patternProperties', '$defs', 'definitions'].includes(key)) {
        const entries = z.record(z.string(), z.unknown()).parse(item);
        return [
          [key, Object.fromEntries(Object.entries(entries).map(([name, schema]) => [name, googleSchema(schema)]))],
        ];
      }
      if (['enum', 'examples', 'default'].includes(key)) return key === 'default' ? [] : [[key, item]];
      if (['$schema', 'default', 'format', 'pattern', 'minLength', 'maxLength'].includes(key)) return [];
      if (key === 'const') return [['enum', [item]]];
      return [[key === 'oneOf' ? 'anyOf' : key, googleSchema(item)]];
    }),
  );
}

export function anthropicToolChoice(capabilities: ModelCapabilities) {
  return capabilities.toolChoice === 'auto'
    ? { type: 'auto', disable_parallel_tool_use: true }
    : { type: 'tool', name: 'select_action', disable_parallel_tool_use: true };
}
function azureTools(capabilities: ModelCapabilities, description: string, parameters: unknown) {
  return {
    tools: [{ type: 'function', function: { name: 'select_action', description, parameters } }],
    tool_choice:
      capabilities.toolChoice === 'auto' ? 'auto' : { type: 'function', function: { name: 'select_action' } },
    parallel_tool_calls: false,
  };
}

const azureSchemas = new WeakMap<object, unknown>();
const ollamaSchemas = new WeakMap<object, unknown>();
export function chatToolSchema(parameters: object, provider: string, base: string) {
  const localOllama = provider === 'openai-compatible' && base === 'http://host.docker.internal:11434/v1/';
  const cache = localOllama ? ollamaSchemas : azureSchemas;
  let converted = cache.get(parameters);
  if (converted === undefined) {
    converted = azureSchema(parameters, localOllama);
    cache.set(parameters, converted);
  }
  return converted;
}

export function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function azureSchema(value: unknown, localOllama: boolean): unknown {
  if (Array.isArray(value)) return value.map(item => azureSchema(item, localOllama));
  if (!isPlainRecord(value)) return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(([key, item]) => !(localOllama && key === 'maxLength' && typeof item === 'number' && item > 2000))
      .map(([key, item]) => {
        if (key === 'const') return ['enum', [item]];
        if (key === 'enum' || key === 'examples' || key === 'default') return [key, item];
        if (key === 'properties' || key === 'patternProperties' || key === '$defs' || key === 'definitions') {
          if (!isPlainRecord(item)) throw new TypeError(`JSON Schema ${key} must be an object`);
          return [
            key,
            Object.fromEntries(Object.entries(item).map(([name, schema]) => [name, azureSchema(schema, localOllama)])),
          ];
        }
        return [key, azureSchema(item, localOllama)];
      }),
  );
}

export function openAiShapedRequest(
  config: OpenAiShapedRoute,
  messages: { role: string; content: string | readonly object[] }[],
  description: string,
  schema?: object,
) {
  const wire = openAiWire(config);
  const headers = { 'content-type': 'application/json', ...wire.auth };
  const capabilities = routeCapabilities(config);
  if (capabilities.api === 'responses')
    return {
      url: `${wire.base}responses`,
      headers,
      body: {
        model: config.model,
        input: messages,
        max_output_tokens: config.maxOutputTokens,
        store: false,
        ...(schema
          ? {
              tools: [{ type: 'function', name: 'select_action', description, parameters: schema, strict: false }],
              tool_choice: capabilities.toolChoice === 'auto' ? 'auto' : { type: 'function', name: 'select_action' },
              parallel_tool_calls: false,
            }
          : {}),
        ...reasoningRequestFields(capabilities, Boolean(schema)),
      },
    };
  return {
    url: `${wire.base}chat/completions`,
    headers,
    body: {
      model: config.model,
      messages,
      max_completion_tokens: config.maxOutputTokens,
      ...(schema ? azureTools(capabilities, description, chatToolSchema(schema, config.provider, wire.base)) : {}),
      ...reasoningRequestFields(capabilities, Boolean(schema)),
    },
  };
}

const anthropicUsageSchema = z.object({
  usage: z.object({
    input_tokens: count,
    output_tokens: count,
    cache_read_input_tokens: count,
    cache_creation_input_tokens: count,
    cache_creation: z.object({ ephemeral_5m_input_tokens: count, ephemeral_1h_input_tokens: count }).nullish(),
  }),
});
const chatUsageSchema = z.object({
  usage: z.object({
    prompt_tokens: count,
    completion_tokens: count,
    total_tokens: count.nullish(),
    prompt_tokens_details: z.object({ cached_tokens: count.nullish() }).nullish(),
    completion_tokens_details: z.object({ reasoning_tokens: count.nullish() }).nullish(),
    prompt_cache_hit_tokens: count.nullish(),
  }),
});
const responsesUsageSchema = z.object({
  usage: z.object({
    input_tokens: count,
    output_tokens: count,
    total_tokens: count.nullish(),
    input_tokens_details: z.object({ cached_tokens: count.nullish() }).nullish(),
  }),
});

export function openAiUsage(
  capabilities: Pick<ModelCapabilities, 'api' | 'reasoningTokensInOutput'>,
  body: unknown,
): InferenceUsage {
  const unknown = { kind: 'unknown' } satisfies InferenceUsage;
  const known = (input: number, output: number, cacheRead: number) =>
    ({
      kind: 'known',
      input,
      output,
      cacheRead,
      cacheWrite: 0,
      cacheWrite5m: 0,
      cacheWrite1h: 0,
    }) satisfies InferenceUsage;
  if (capabilities.api === 'responses') {
    const parsed = responsesUsageSchema.safeParse(body);
    if (!parsed.success) return unknown;
    const u = parsed.data.usage;
    const cacheRead = u.input_tokens_details?.cached_tokens ?? 0;
    if (cacheRead > u.input_tokens || (u.total_tokens != null && u.input_tokens + u.output_tokens !== u.total_tokens))
      return unknown;
    return known(u.input_tokens - cacheRead, u.output_tokens, cacheRead);
  }
  const parsed = chatUsageSchema.safeParse(body);
  if (!parsed.success) return unknown;
  const u = parsed.data.usage;
  const cacheRead = u.prompt_tokens_details?.cached_tokens ?? u.prompt_cache_hit_tokens ?? 0;
  const reasoning = u.completion_tokens_details?.reasoning_tokens ?? 0;
  const output =
    u.total_tokens == null
      ? u.completion_tokens + (capabilities.reasoningTokensInOutput ? reasoning : 0)
      : u.prompt_tokens + u.completion_tokens === u.total_tokens
        ? u.completion_tokens
        : u.prompt_tokens + u.completion_tokens + reasoning === u.total_tokens
          ? u.completion_tokens + reasoning
          : null;
  if (output === null || cacheRead > u.prompt_tokens) return unknown;
  return known(u.prompt_tokens - cacheRead, output, cacheRead);
}
const googleUsageSchema = z.object({
  usageMetadata: z.object({
    promptTokenCount: count,
    candidatesTokenCount: count.default(0),
    thoughtsTokenCount: count.default(0),
    cachedContentTokenCount: count.default(0),
    totalTokenCount: count,
    toolUsePromptTokenCount: count.optional(),
  }),
});

export function usage(route: CapableRoute, body: unknown): InferenceUsage {
  const unknown = { kind: 'unknown' } satisfies InferenceUsage;
  const empty = {
    kind: 'known',
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    cacheWrite5m: 0,
    cacheWrite1h: 0,
  } satisfies InferenceUsage;
  switch (route.provider) {
    case 'anthropic':
    case 'claude':
    case 'byok-anthropic': {
      const parsed = anthropicUsageSchema.safeParse(body);
      if (!parsed.success) return unknown;
      const u = parsed.data.usage;
      const ttl = u.cache_creation;
      if (ttl && ttl.ephemeral_5m_input_tokens + ttl.ephemeral_1h_input_tokens !== u.cache_creation_input_tokens)
        return unknown;
      return {
        ...empty,
        input: u.input_tokens,
        output: u.output_tokens,
        cacheRead: u.cache_read_input_tokens,
        cacheWrite: ttl ? 0 : u.cache_creation_input_tokens,
        cacheWrite5m: ttl?.ephemeral_5m_input_tokens ?? 0,
        cacheWrite1h: ttl?.ephemeral_1h_input_tokens ?? 0,
      };
    }
    case 'github-copilot':
    case 'chatgpt':
    case 'copilot':
    case 'openai':
    case 'xai':
    case 'openai-compatible':
    case 'byok-openai':
    case 'byok-xai':
    case 'byok-openai-compatible':
    case 'azure': {
      return openAiUsage(routeCapabilities(route), body);
    }
    case 'google':
    case 'byok-google': {
      const parsed = googleUsageSchema.safeParse(body);
      if (!parsed.success) return unknown;
      const u = parsed.data.usageMetadata;
      if (
        u.cachedContentTokenCount > u.promptTokenCount ||
        (u.toolUsePromptTokenCount !== undefined && u.toolUsePromptTokenCount !== 0) ||
        u.promptTokenCount + u.candidatesTokenCount + u.thoughtsTokenCount !== u.totalTokenCount
      )
        return unknown;
      return {
        ...empty,
        input: u.promptTokenCount - u.cachedContentTokenCount,
        output: u.candidatesTokenCount + u.thoughtsTokenCount,
        cacheRead: u.cachedContentTokenCount,
      };
    }
  }
}

const maxRetryAfterMs = Number.MAX_SAFE_INTEGER;
const googleErrorDetailsSchema = z.object({ error: z.object({ details: z.array(z.unknown()).optional() }) });
const googleRetryInfoSchema = z.object({
  '@type': z.literal('type.googleapis.com/google.rpc.RetryInfo'),
  retryDelay: z.string().regex(/^\d+(\.\d{1,9})?s$/),
});
const googleErrorDetailSchema = z.object({ '@type': z.string(), reason: z.string().optional() });

function boundedRetryAfterMs(ms: number): number {
  return Math.min(maxRetryAfterMs, Math.ceil(ms));
}

function secondsToRetryAfterMs(value: string): number {
  const [seconds, fraction = ''] = value.split('.');
  return boundedRetryAfterMs(Number(seconds) * 1000 + Math.ceil(Number(fraction.padEnd(9, '0')) / 1_000_000));
}

export function headerRetryAfterMs(headers: Headers): number | null {
  const value = headers.get('retry-after');
  if (value === null) return null;
  if (/^\d+(\.\d{1,9})?$/.test(value)) return secondsToRetryAfterMs(value);
  const date = new Date(value);
  if (!Number.isFinite(date.getTime()) || date.toUTCString() !== value) return null;
  return boundedRetryAfterMs(Math.max(0, date.getTime() - Date.now()));
}

export function googleRetryAfterMs(body: unknown, headerMs: number | null): number | null {
  const parsed = googleErrorDetailsSchema.safeParse(body);
  let retryAfterMs = headerMs;
  for (const detail of parsed.success ? (parsed.data.error.details ?? []) : []) {
    const info = googleRetryInfoSchema.safeParse(detail);
    if (!info.success) continue;
    const ms = secondsToRetryAfterMs(info.data.retryDelay.slice(0, -1));
    retryAfterMs = Math.max(retryAfterMs ?? 0, ms);
  }
  return retryAfterMs;
}

function googleQuotaSignal(body: unknown, message: string): boolean {
  if (/quota|billing|credit|spend|daily|per[ _-]?day|monthly|limit\s*[:=]\s*0\b/i.test(message)) return true;
  const parsed = googleErrorDetailsSchema.safeParse(body);
  if (!parsed.success) return true;
  return (parsed.data.error.details ?? []).some(detail => {
    const info = googleErrorDetailSchema.safeParse(detail);
    return (
      !info.success ||
      info.data['@type'] === 'type.googleapis.com/google.rpc.QuotaFailure' ||
      /quota|billing|credit|daily|monthly|exhausted/i.test(info.data.reason ?? '')
    );
  });
}

export function providerErrorDetail(body: unknown): { code?: string; message?: string } {
  const error = errorSchema.safeParse(body);
  if (!error.success) return {};
  const { code, type, status, message, param } = error.data.error;
  const named = [code, type, status].find(value => value !== undefined && value !== '');
  const text = param ? `${message ?? ''} (param ${param})`.trim() : message;
  return {
    ...(named === undefined ? {} : { code: String(named) }),
    ...(text ? { message: text } : {}),
  };
}

export function modelHttpError(
  response: { status: number; headers: Headers },
  body: unknown,
  provider: InferenceRoute['provider'],
  outputStarted = false,
  request?: string,
  stream?: StreamTrace,
) {
  const detail = providerErrorDetail(body);
  const headerMs = headerRetryAfterMs(response.headers);
  const retryAfterMs =
    provider === 'google' || provider === 'byok-google' ? googleRetryAfterMs(body, headerMs) : headerMs;
  return new ModelCallError(httpFailure(response.status, body, provider, retryAfterMs), {
    status: response.status,
    retryAfterMs: retryAfterMs ?? undefined,
    providerCode: detail.code,
    providerRequestId: response.headers.get('x-request-id') ?? undefined,
    providerMessage: detail.message,
    outputStarted,
    request,
    stream,
  });
}

function chatGptFailure(status: number, codes: readonly string[]): InferenceFailure | undefined {
  const has = (...values: string[]) => values.some(value => codes.includes(value));
  if (has('subscription_sharing_usage_limit_exceeded')) return 'chatgpt-usage-limit';
  if (has('subscription_sharing_user_not_eligible')) return 'chatgpt-not-eligible';
  if (has('subscription_sharing_usage_unavailable', 'subscription_sharing_user_unavailable')) return 'unavailable';
  if (has('subscription_sharing_unsupported_capability')) return 'invalid-request';
  if (has('subscription_sharing_route_not_supported') || codes.some(code => code.startsWith('chatpass_v2_')))
    return 'permission';
  if (has('subscription_sharing_invalid_user') || status === 401) return 'chatgpt-reconnect';
  return undefined;
}

export function httpFailure(
  status: number,
  body: unknown,
  provider: InferenceRoute['provider'],
  retryAfterMs: number | null,
): InferenceFailure {
  const error = errorSchema.safeParse(body);
  const codes = error.success
    ? [error.data.error.code, error.data.error.type, error.data.error.status].map(value =>
        String(value ?? '').toLowerCase(),
      )
    : [];
  const has = (...values: string[]) => values.some(value => codes.includes(value));
  const message = error.success ? (error.data.error.message ?? '') : '';
  if (provider === 'chatgpt') {
    const failure = chatGptFailure(status, codes);
    if (failure) return failure;
  }
  if (provider === 'claude' || provider === 'copilot') {
    if (has('plan_usage_limit')) return `${provider}-usage-limit`;
    if (has('plan_reconnect')) return `${provider}-reconnect`;
    if (has('plan_not_eligible')) return `${provider}-not-eligible`;
    if (has('plan_unavailable')) return 'unavailable';
  }
  if (provider === 'github-copilot') {
    if (has('plan_usage_limit')) return 'quota';
    if (has('plan_reconnect')) return 'authentication';
    if (has('plan_not_eligible')) return 'permission';
    if (has('plan_unavailable')) return 'unavailable';
  }
  if (isByokProvider(provider)) {
    const wire = httpFailure(status, body, byokWireProvider(provider), retryAfterMs);
    if (wire === 'authentication') return `${provider}-reconnect`;
    if (wire === 'quota' || wire === 'rate-limit') return `${provider}-usage-limit`;
    return wire;
  }
  if (status === 401 || has('authentication_error', 'unauthenticated', 'invalid_api_key')) return 'authentication';
  if (provider === 'xai' && status === 400 && /api key/i.test(message)) return 'authentication';
  if (has('insufficient_quota', 'billing_hard_limit_reached', 'billing_error', 'quota_exceeded') || status === 402)
    return 'quota';
  if (
    provider === 'anthropic' &&
    [400, 429].includes(status) &&
    /credit balance|spend (?:cap|limit)|usage limit|billing/i.test(message)
  )
    return 'quota';
  if (provider === 'xai' && status === 403 && /credit|spending limit|billing/i.test(message)) return 'quota';
  if (has('content_filter', 'content_policy_violation')) return 'refusal';
  if (has('context_length_exceeded', 'model_context_window_exceeded', 'request_too_large')) return 'context-overflow';
  if (status === 403) return 'permission';
  if (provider === 'azure' && status === 404 && !error.success) return 'unavailable';
  if (
    [301, 302, 303, 307, 308, 404].includes(status) ||
    has('deploymentnotfound', 'model_not_found', 'not_found_error', 'notfound', 'not_found')
  )
    return 'configuration';
  if (
    [400, 413].includes(status) &&
    /prompt is too long|maximum (?:context|prompt) length|input token count .*exceeds|exceeds? the maximum number of tokens|exceeds? (?:the )?context (?:limit|window)|request too large/i.test(
      message,
    )
  )
    return 'context-overflow';
  if (status === 429) {
    if (provider === 'anthropic') return has('rate_limit_error') && retryAfterMs !== null ? 'rate-limit' : 'quota';
    if (provider === 'azure' && has('rate_limit_exceeded', 'ratelimitreached', '429')) return 'rate-limit';
    if ((provider === 'openai' || provider === 'openai-compatible') && has('rate_limit_exceeded')) return 'rate-limit';
    if (provider === 'xai' && !/credit|spending limit|quota|billing/i.test(message)) return 'rate-limit';
    if (
      provider === 'google' &&
      has('resource_exhausted', '429') &&
      retryAfterMs !== null &&
      !googleQuotaSignal(body, message)
    )
      return 'rate-limit';
    return 'quota';
  }
  if (has('overloaded_error') || status === 529) return 'overload';
  if ([500, 502, 503, 504].includes(status)) return 'unavailable';
  if (has('internal', 'internal_error', 'internal_server_error', 'server_error', 'api_error', 'service_unavailable'))
    return 'unavailable';
  if ([400, 413, 422].includes(status)) return 'invalid-request';
  if (status >= 200 && status < 300) return 'unavailable';
  return 'provider-error';
}

export const anthropicResponseSchema = z.object({
  stop_reason: z.string(),
  content: z.array(
    z.discriminatedUnion('type', [
      z.object({ type: z.literal('tool_use'), name: z.string(), input: z.unknown() }),
      z.object({ type: z.literal('text'), text: z.string() }),
      z.object({ type: z.literal('thinking') }),
      z.object({ type: z.literal('redacted_thinking') }),
    ]),
  ),
});
export const azureResponseSchema = z.object({
  choices: z
    .array(
      z.object({
        finish_reason: z.string(),
        message: z.object({
          content: z.string().nullish(),
          refusal: z.string().nullable().optional(),
          tool_calls: z
            .array(
              z.object({
                type: z.literal('function'),
                function: z.object({ name: z.string(), arguments: z.string() }),
              }),
            )
            .optional(),
        }),
      }),
    )
    .length(1),
});
export const responsesResponseSchema = z.object({
  status: z.string(),
  incomplete_details: z.object({ reason: z.string() }).nullish(),
  output: z.array(
    z.discriminatedUnion('type', [
      z.object({ type: z.literal('function_call'), name: z.string(), arguments: z.string(), status: z.string() }),
      z.object({ type: z.literal('reasoning') }),
      z.object({
        type: z.literal('message'),
        content: z.array(
          z.discriminatedUnion('type', [
            z.object({ type: z.literal('output_text'), text: z.string() }),
            z.object({ type: z.literal('refusal') }),
          ]),
        ),
      }),
    ]),
  ),
});
export const googlePromptFeedbackSchema = z.object({
  promptFeedback: z.object({ blockReason: z.string().optional() }),
});
export const googleResponseSchema = z.object({
  candidates: z
    .array(z.object({ finishReason: z.string(), content: z.unknown().optional() }))
    .max(1)
    .optional(),
});
export const googleContentSchema = z.object({
  parts: z.array(z.object({ text: z.string(), thought: z.boolean().optional() })),
});

export function decision(
  route: CapableRoute,
  body: unknown,
): { kind: 'decision'; value: unknown; written?: string } | { kind: 'failure'; reason: InferenceFailure } {
  const invalid = { kind: 'failure', reason: 'invalid-decision' } satisfies ReturnType<typeof decision>;
  const capabilities = routeCapabilities(route);
  const answer = (text: string) =>
    text.trim()
      ? { kind: 'decision' as const, value: { decision: { kind: 'answer', text } }, written: text.trim() }
      : invalid;
  switch (route.provider) {
    case 'anthropic':
    case 'claude':
    case 'byok-anthropic': {
      const parsed = anthropicResponseSchema.safeParse(body);
      if (!parsed.success) return invalid;
      const data = parsed.data;
      if (data.stop_reason === 'refusal') return { kind: 'failure', reason: 'refusal' };
      if (data.stop_reason === 'model_context_window_exceeded') return { kind: 'failure', reason: 'context-overflow' };
      if (data.stop_reason === 'max_tokens') return { kind: 'failure', reason: 'output-limit' };
      const calls = data.content.filter(block => block.type === 'tool_use');
      if (capabilities.toolChoice === 'auto' && data.stop_reason === 'end_turn' && calls.length === 0)
        return answer(data.content.flatMap(block => (block.type === 'text' ? [block.text] : [])).join(''));
      const call = calls[0];
      if (data.stop_reason !== 'tool_use' || calls.length !== 1 || call?.name !== 'select_action') return invalid;
      return { kind: 'decision', value: call.input };
    }
    case 'github-copilot':
    case 'chatgpt':
    case 'copilot':
    case 'openai':
    case 'xai':
    case 'openai-compatible':
    case 'byok-openai':
    case 'byok-xai':
    case 'byok-openai-compatible':
    case 'azure': {
      if (capabilities.api === 'responses') {
        const parsed = responsesResponseSchema.safeParse(body);
        if (!parsed.success) return invalid;
        const data = parsed.data;
        if (data.incomplete_details?.reason === 'max_output_tokens') return { kind: 'failure', reason: 'output-limit' };
        if (
          data.incomplete_details?.reason === 'content_filter' ||
          data.output.some(item => item.type === 'message' && item.content.some(part => part.type === 'refusal'))
        )
          return { kind: 'failure', reason: 'refusal' };
        const calls = data.output.filter(item => item.type === 'function_call');
        if (capabilities.toolChoice === 'auto' && data.status === 'completed' && calls.length === 0)
          return answer(
            data.output
              .flatMap(item =>
                item.type === 'message'
                  ? item.content.flatMap(part => (part.type === 'output_text' ? [part.text] : []))
                  : [],
              )
              .join(''),
          );
        const call = calls[0];
        if (
          data.status !== 'completed' ||
          calls.length !== 1 ||
          call?.name !== 'select_action' ||
          call.status !== 'completed'
        )
          return invalid;
        try {
          return { kind: 'decision', value: JSON.parse(call.arguments) };
        } catch {
          return invalid;
        }
      }
      const parsed = azureResponseSchema.safeParse(body);
      if (!parsed.success) return invalid;
      const choice = parsed.data.choices[0];
      if (!choice) return invalid;
      if (choice.message.refusal || choice.finish_reason === 'content_filter')
        return { kind: 'failure', reason: 'refusal' };
      if (choice.finish_reason === 'length') return { kind: 'failure', reason: 'output-limit' };
      if (capabilities.toolChoice === 'auto' && choice.finish_reason === 'stop' && !choice.message.tool_calls?.length)
        return answer(withoutReasoningMarkup(choice.message.content ?? ''));
      const call = choice.message.tool_calls?.[0];
      if (
        !['tool_calls', 'stop'].includes(choice.finish_reason) ||
        choice.message.tool_calls?.length !== 1 ||
        call?.function.name !== 'select_action'
      )
        return invalid;
      try {
        return { kind: 'decision', value: JSON.parse(call.function.arguments) };
      } catch {
        return invalid;
      }
    }
    case 'google':
    case 'byok-google': {
      const feedback = googlePromptFeedbackSchema.safeParse(body);
      if (
        feedback.success &&
        feedback.data.promptFeedback.blockReason &&
        feedback.data.promptFeedback.blockReason !== 'BLOCK_REASON_UNSPECIFIED'
      )
        return { kind: 'failure', reason: 'refusal' };
      const parsed = googleResponseSchema.safeParse(body);
      if (!parsed.success) return invalid;
      const candidate = parsed.data.candidates?.[0];
      if (!candidate) return invalid;
      if (
        ['SAFETY', 'RECITATION', 'BLOCKLIST', 'PROHIBITED_CONTENT', 'SPII', 'IMAGE_SAFETY'].includes(
          candidate.finishReason,
        )
      )
        return { kind: 'failure', reason: 'refusal' };
      if (candidate.finishReason === 'MAX_TOKENS') return { kind: 'failure', reason: 'output-limit' };
      const content = googleContentSchema.safeParse(candidate.content);
      if (!content.success) return invalid;
      const parts = content.data.parts.filter(part => !part.thought);
      if (candidate.finishReason !== 'STOP' || parts.length !== 1) return invalid;
      try {
        return { kind: 'decision', value: JSON.parse(parts[0]?.text ?? '') };
      } catch {
        return invalid;
      }
    }
  }
}
