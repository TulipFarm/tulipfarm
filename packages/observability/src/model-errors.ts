import { isPlanProvider } from '@tulipfarm/config/model-catalog-file';

export const modelErrorClasses = Object.freeze([
  'auth',
  'not_found',
  'rate_limited',
  'quota_exceeded',
  'bad_request',
  'content_filtered',
  'context_too_long',
  'timeout',
  'network',
  'server_error',
  'invalid_response',
  'incomplete_response',
  'cancelled',
  'unknown',
] as const);
export type ModelErrorClass = (typeof modelErrorClasses)[number];

export const modelFailureClasses = Object.freeze({
  configuration: 'not_found',
  authentication: 'auth',
  permission: 'auth',
  quota: 'quota_exceeded',
  'rate-limit': 'rate_limited',
  overload: 'server_error',
  unavailable: 'server_error',
  refusal: 'content_filtered',
  'context-overflow': 'context_too_long',
  'invalid-request': 'bad_request',
  'invalid-decision': 'invalid_response',
  'invalid-response': 'invalid_response',
  'incomplete-response': 'incomplete_response',
  'output-limit': 'invalid_response',
  cancelled: 'cancelled',
  timeout: 'timeout',
  transport: 'network',
  'provider-error': 'unknown',
  'request-failed': 'unknown',
  'chatgpt-usage-limit': 'quota_exceeded',
  'chatgpt-reconnect': 'auth',
  'chatgpt-not-eligible': 'auth',
  'chatgpt-member-required': 'not_found',
  'claude-usage-limit': 'quota_exceeded',
  'claude-reconnect': 'auth',
  'claude-not-eligible': 'auth',
  'claude-member-required': 'not_found',
  'copilot-usage-limit': 'quota_exceeded',
  'copilot-reconnect': 'auth',
  'copilot-not-eligible': 'auth',
  'copilot-member-required': 'not_found',
} as const satisfies Record<string, ModelErrorClass>);
export type ModelFailureReason = keyof typeof modelFailureClasses;

export function modelErrorClass(message: unknown): ModelErrorClass | undefined {
  if (typeof message !== 'string' || !message.startsWith('model-')) return undefined;
  const reason = message.slice('model-'.length);
  return Object.hasOwn(modelFailureClasses, reason) ? modelFailureClasses[reason as ModelFailureReason] : undefined;
}

export const fallbackEligibleClasses: ReadonlySet<ModelErrorClass> = new Set([
  'not_found',
  'auth',
  'quota_exceeded',
  'rate_limited',
  'server_error',
  'timeout',
  'network',
  'invalid_response',
]);

export const modelFallbackOutcomes = Object.freeze(['used', 'not_configured', 'not_eligible', 'failed'] as const);
export type ModelFallbackOutcome = (typeof modelFallbackOutcomes)[number];

export const billingSources = Object.freeze(['plan', 'hosted'] as const);
export type BillingSource = (typeof billingSources)[number];
export function billingSource(provider: string): BillingSource {
  return isPlanProvider(provider) ? 'plan' : 'hosted';
}

export const modelUsageOutcomes = Object.freeze(['reported', 'unknown'] as const);
export type ModelUsageOutcome = (typeof modelUsageOutcomes)[number];
export const modelUsageUnknownReasons = Object.freeze(['missing', 'invalid'] as const);
export type ModelUsageUnknownReason = (typeof modelUsageUnknownReasons)[number];
const usageShapePattern =
  /^[a-z0-9_.]{1,96}=(?:\d{1,16}|null|[a-z]{1,8})(?:,[a-z0-9_.]{1,96}=(?:\d{1,16}|null|[a-z]{1,8})){0,31}$/;

export function usageShape(usage: unknown): string | undefined {
  const fields: string[] = [];
  const visit = (value: unknown, path: string, depth: number) => {
    if (fields.length >= 32) return;
    if (value === null) fields.push(`${path}=null`);
    else if (typeof value === 'number')
      fields.push(`${path}=${Number.isSafeInteger(value) && value >= 0 ? value : 'nan'}`);
    else if (typeof value === 'object' && !Array.isArray(value) && depth < 2) {
      for (const [key, inner] of Object.entries(value))
        if (/^[a-z0-9_]{1,40}$/.test(key)) visit(inner, path ? `${path}.${key}` : key, depth + 1);
    } else fields.push(`${path}=${Array.isArray(value) ? 'array' : typeof value}`);
  };
  if (usage === null || typeof usage !== 'object' || Array.isArray(usage)) return undefined;
  visit(usage, '', 0);
  const shape = fields.join(',');
  return usageShapePattern.test(shape) ? shape : undefined;
}

export function safeUsageShape(value: unknown): boolean {
  return typeof value === 'string' && usageShapePattern.test(value);
}

const providerCodePattern = /^[A-Za-z0-9._:-]{1,64}$/;
export const providerMessageLimit = 200;

export function safeProviderCode(value: unknown): string | undefined {
  const text = typeof value === 'number' && Number.isSafeInteger(value) ? String(value) : value;
  return typeof text === 'string' && providerCodePattern.test(text) ? text : undefined;
}

export function sanitizeProviderMessage(value: unknown, request?: string): string | undefined {
  if (typeof value !== 'string') return undefined;
  const cleaned = value
    .slice(0, 1000)
    .replace(/\p{Cc}+/gu, ' ')
    .replace(/\bhttps?:\/\/\S+/gi, '[url]')
    .replace(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g, '[email]')
    .replace(/\b(?:bearer|basic)\s+\S+/gi, '[credential]')
    .replace(/\b(?:sk|pk|rk|ak|key|api[-_]?key|token|secret)[-_][A-Za-z0-9_-]{6,}\b/gi, '[credential]')
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, '[id]')
    .replace(/"[^"]{25,}"|'[^']{25,}'|`[^`]{25,}`|“[^”]{25,}”/g, '[text]')
    .replace(/\b[A-Za-z0-9+/=_-]{32,}\b/g, '[token]')
    .replace(/\s+/g, ' ')
    .trim();
  const text = request ? redactEchoes(cleaned, request) : cleaned;
  if (!text) return undefined;
  return text.length > providerMessageLimit ? `${text.slice(0, providerMessageLimit - 1)}…` : text;
}

const echoMinimum = 12;

function redactEchoes(text: string, request: string): string {
  const words = text.split(' ');
  const kept: string[] = [];
  for (let start = 0; start < words.length;) {
    let end = start - 1;
    let phrase = '';
    while (end + 1 < words.length) {
      const longer = phrase ? `${phrase} ${words[end + 1]}` : (words[end + 1] ?? '');
      if (!request.includes(longer)) break;
      phrase = longer;
      end++;
    }
    if (phrase.length >= echoMinimum) {
      if (kept.at(-1) !== '[text]') kept.push('[text]');
      start = end + 1;
    } else {
      kept.push(words[start] ?? '');
      start++;
    }
  }
  return kept.join(' ');
}

export const responseRejections = [
  'schema',
  'finish-reason',
  'empty',
  'tool-arguments',
  'tool-envelope',
  'bud-only',
] as const;
export type ResponseRejection = (typeof responseRejections)[number];

export type ModelCallDiagnostics = {
  errorClass: ModelErrorClass;
  status?: number | undefined;
  providerCode?: string | undefined;
  providerRequestId?: string | undefined;
  providerMessage?: string | undefined;
  outputStarted: boolean;
  rejection?: ResponseRejection | undefined;
  finishReason?: string | undefined;
  retryAfterMs?: number | undefined;
  stream?: StreamDiagnostics | undefined;
};

export type StreamDiagnostics = {
  events: number;
  lastEvent?: string | undefined;
  readError?: string | undefined;
  eventError?: string | undefined;
  bytes?: number | undefined;
  contentType?: string | undefined;
  processingMs?: string | undefined;
  edgeRequestId?: string | undefined;
  bodyPreview?: string | undefined;
};

export const rateLimitWaitMs = 2_000;
export const retryRateLimitedModel = (retryAfterMs: number | null | undefined) =>
  retryAfterMs !== null && retryAfterMs !== undefined && retryAfterMs <= rateLimitWaitMs;

export class ModelCallError extends Error {
  readonly code: ModelErrorClass;
  readonly reason: string;
  readonly modelDiagnostics: ModelCallDiagnostics;
  constructor(
    reason: string,
    diagnostics: Omit<ModelCallDiagnostics, 'errorClass' | 'stream'> & {
      errorClass?: ModelErrorClass;
      request?: string | undefined;
      stream?: (Omit<StreamDiagnostics, 'readError'> & { readError?: unknown }) | undefined;
    },
    options?: { cause?: unknown },
  ) {
    super(`model-${reason}`, options);
    this.name = 'ModelCallError';
    this.reason = reason;
    this.code = diagnostics.errorClass ?? modelErrorClass(`model-${reason}`) ?? 'unknown';
    this.modelDiagnostics = {
      errorClass: this.code,
      outputStarted: diagnostics.outputStarted,
      ...(diagnostics.status === undefined ? {} : { status: diagnostics.status }),
      ...(safeProviderCode(diagnostics.providerCode)
        ? { providerCode: safeProviderCode(diagnostics.providerCode) }
        : {}),
      ...(diagnostics.rejection && responseRejections.includes(diagnostics.rejection)
        ? { rejection: diagnostics.rejection }
        : {}),
      ...(safeProviderCode(diagnostics.finishReason)
        ? { finishReason: safeProviderCode(diagnostics.finishReason) }
        : {}),
      ...(diagnostics.retryAfterMs === undefined ? {} : { retryAfterMs: diagnostics.retryAfterMs }),
      ...(diagnostics.providerRequestId && /^[A-Za-z0-9._:-]{1,128}$/.test(diagnostics.providerRequestId)
        ? { providerRequestId: diagnostics.providerRequestId }
        : {}),
    };
    const message = sanitizeProviderMessage(diagnostics.providerMessage, diagnostics.request);
    if (message) this.modelDiagnostics.providerMessage = message;
    if (diagnostics.stream) this.modelDiagnostics.stream = streamDiagnostics(diagnostics.stream, diagnostics.request);
  }
}

function streamDiagnostics(
  stream: Omit<StreamDiagnostics, 'readError'> & { readError?: unknown },
  request: string | undefined,
): StreamDiagnostics {
  const lastEvent = safeProviderCode(stream.lastEvent);
  const readError = sanitizeProviderMessage(
    typeof stream.readError === 'string' ? stream.readError : describeError(stream.readError),
    request,
  );
  const eventError = sanitizeProviderMessage(stream.eventError, request);
  const bodyPreview = sanitizeProviderMessage(stream.bodyPreview?.replace(/\s+/g, ' '), request);
  const contentType = /^[\w.+-]{1,64}\/[\w.+-]{1,64}(; ?[\w-]{1,32}=[\w.-]{1,32})?$/.test(stream.contentType ?? '')
    ? stream.contentType
    : undefined;
  const processingMs = /^\d{1,9}$/.test(stream.processingMs ?? '') ? stream.processingMs : undefined;
  const edgeRequestId = /^[A-Za-z0-9-]{1,64}$/.test(stream.edgeRequestId ?? '') ? stream.edgeRequestId : undefined;
  const count = (value: number | undefined) =>
    value !== undefined && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
  const bytes = count(stream.bytes);
  return {
    events: count(stream.events) ?? 0,
    ...(bytes === undefined ? {} : { bytes }),
    ...(lastEvent ? { lastEvent } : {}),
    ...(readError ? { readError } : {}),
    ...(eventError ? { eventError } : {}),
    ...(contentType ? { contentType } : {}),
    ...(processingMs ? { processingMs } : {}),
    ...(edgeRequestId ? { edgeRequestId } : {}),
    ...(bodyPreview ? { bodyPreview } : {}),
  };
}

export function describeError(error: unknown): string | undefined {
  const parts: string[] = [];
  for (let value = error, depth = 0; value && depth < 4; depth++) {
    if (typeof value !== 'object') {
      parts.push(String(value));
      break;
    }
    const { name, code, message } = value as { name?: unknown; code?: unknown; message?: unknown };
    const label = [name, code].filter(part => typeof part === 'string' || typeof part === 'number').join(' ');
    parts.push([label, typeof message === 'string' ? message : ''].filter(Boolean).join(': '));
    value = (value as { cause?: unknown }).cause;
  }
  return parts.filter(Boolean).join(' < ') || undefined;
}

export function modelCallReason(error: unknown): string | undefined {
  for (let value = error, depth = 0; value && typeof value === 'object' && depth < 8; depth++) {
    if (value instanceof ModelCallError) return value.reason;
    value = (value as { cause?: unknown }).cause;
  }
  return undefined;
}

export function modelCallDiagnostics(error: unknown): ModelCallDiagnostics | undefined {
  for (let value = error, depth = 0; value && typeof value === 'object' && depth < 8; depth++) {
    if (value instanceof ModelCallError) return value.modelDiagnostics;
    value = (value as { cause?: unknown }).cause;
  }
  return undefined;
}
