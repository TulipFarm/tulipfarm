import { randomUUID } from 'node:crypto';
import { AsyncLocalStorage } from 'node:async_hooks';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { isIPv4, isIPv6 } from 'node:net';
import { buildInfoSchema, productionBuildSchema, type BuildInfo } from '@tulipfarm/build-info';
import {
  emailDomain,
  flagSubject,
  resolveFlagContext,
  type FlagUserInput,
  type FlagWorkspaceInput,
} from './flag-subjects.ts';
import {
  configuredFeatureFlag,
  featureFlagNames,
  featureFlags,
  isFeatureFlag,
  type FeatureFlag,
  type FeatureFlagScope,
  type FeatureFlagSnapshot,
} from '@tulipfarm/config/feature-flags';
import {
  analyticsEventProperties,
  isAnalyticsEvent,
  type AnalyticsEventName,
  type AnalyticsEventProperties,
} from '@tulipfarm/config/analytics-events';
import {
  captureAnalytics,
  flagProvider,
  identifyAnalyticsGroup,
  identifyAnalyticsPerson,
  flushExtensions,
  reportError,
  shutdownExtensions,
} from '@tulipfarm/extensions';
import {
  context,
  metrics,
  isSpanContextValid,
  ROOT_CONTEXT,
  SpanKind,
  SpanStatusCode,
  trace,
  TraceFlags,
  type Attributes,
  type BatchObservableCallback,
  type Context,
  type Histogram,
  type MeterProvider,
  type Span,
  type Tracer,
  type TracerProvider,
} from '@opentelemetry/api';
import { logs, SeverityNumber } from '@opentelemetry/api-logs';
import { NodeSDK } from '@opentelemetry/sdk-node';
import { resourceFromAttributes } from '@opentelemetry/resources';
import {
  BatchSpanProcessor,
  type ReadableSpan,
  type SpanExporter,
  type SpanProcessor,
} from '@opentelemetry/sdk-trace-base';
import { BatchLogRecordProcessor } from '@opentelemetry/sdk-logs';
import { AggregationType, PeriodicExportingMetricReader, type ViewOptions } from '@opentelemetry/sdk-metrics';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-proto';
import { OTLPMetricExporter } from '@opentelemetry/exporter-metrics-otlp-proto';
import { OTLPLogExporter } from '@opentelemetry/exporter-logs-otlp-proto';
import {
  errorAttributes,
  type ChatStage,
  safeDiagnosticNumber,
  safeErrorOrigin,
  safeErrorReason,
  safeErrorStage,
  safeErrorType,
  telemetryErrorCode,
  transientFailure,
  transientStorageFailure,
} from './error-codes.ts';
import {
  billingSource,
  billingSources,
  modelCallDiagnostics,
  modelErrorClasses,
  modelFallbackOutcomes,
  modelUsageOutcomes,
  modelUsageUnknownReasons,
  providerMessageLimit,
  responseRejections,
  safeProviderCode,
  safeUsageShape,
  usageShape,
  type BillingSource,
  type ModelFallbackOutcome,
  type ModelUsageUnknownReason,
} from './model-errors.ts';
import { modelFallbackReasons, type ModelFallbackReason } from '@tulipfarm/config/model-fallback';
import { alwaysSample, chatTurnSpan, telemetrySampler } from './sampling.ts';

export { context, ROOT_CONTEXT, SpanStatusCode, trace };
export { alwaysSample, chatTurnSpan, TelemetryRootSampler, telemetrySampler } from './sampling.ts';
export { errorAttributes, telemetryErrorCode, transientFailure, transientStorageFailure };
export { withErrorStage, type ChatStage, type ErrorStage } from './error-codes.ts';
export {
  registerFlagSubjectResolver,
  resetFlagSubjects,
  type FlagSubjectResolver,
  type FlagUserInput,
  type FlagWorkspaceInput,
  type ResolvedFlagContext,
} from './flag-subjects.ts';
export {
  billingSource,
  billingSources,
  fallbackEligibleClasses,
  ModelCallError,
  modelCallDiagnostics,
  modelCallReason,
  modelErrorClass,
  modelErrorClasses,
  modelFailureClasses,
  modelFallbackOutcomes,
  modelUsageOutcomes,
  modelUsageUnknownReasons,
  rateLimitWaitMs,
  responseRejections,
  retryRateLimitedModel,
  sanitizeProviderMessage,
  usageShape,
  type BillingSource,
  type ModelCallDiagnostics,
  type ModelErrorClass,
  type ModelFallbackOutcome,
  type ModelUsageOutcome,
  type ModelUsageUnknownReason,
  type ResponseRejection,
} from './model-errors.ts';

const scope = 'tulipfarm';
export const mediaOutcomes = [
  'recognized',
  'empty',
  'refused',
  'failed',
  'unavailable',
  'image',
  'delivered',
  'withheld',
] as const;
export type MediaOutcome = (typeof mediaOutcomes)[number];
export type MediaAttributes = {
  'media.kind'?: 'image' | 'page';
  'media.type'?: string;
  'media.bytes'?: number;
  'media.sources'?: number;
  'media.source_bytes'?: number;
  'media.quality'?: 'standard' | 'high';
  'media.outcome'?: MediaOutcome;
};
const mediaAttributeKeys = [
  'media.kind',
  'media.type',
  'media.bytes',
  'media.sources',
  'media.source_bytes',
  'media.quality',
  'media.outcome',
] as const satisfies readonly (keyof MediaAttributes)[];
const mediaTypePattern = /^(image|application)\/[a-z0-9][a-z0-9.+-]{0,63}$/;

function safeMediaAttribute(key: string, value: unknown) {
  if (key === 'media.kind') return value === 'image' || value === 'page';
  if (key === 'media.type') return typeof value === 'string' && mediaTypePattern.test(value);
  if (key === 'media.quality') return value === 'standard' || value === 'high';
  if (key === 'media.outcome') return (mediaOutcomes as readonly unknown[]).includes(value);
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

export const authorizationLockOutcomes = ['acquired', 'retried', 'failed'] as const;
export type AuthorizationLockOutcome = (typeof authorizationLockOutcomes)[number];

const spanAttributes = new Set([
  'http.request.method',
  'http.route',
  'http.response.status_code',
  'category',
  'operation',
  'outcome',
  'tool',
  'runtime',
  'status',
  'gen_ai.provider.name',
  'gen_ai.request.model',
  'marker_stripped',
  'gen_ai.operation.name',
  'build.commit',
  'gen_ai.usage.input_tokens',
  'gen_ai.usage.output_tokens',
  'error.type',
  'error.code',
  'error.reason',
  'error.issues',
  'error.stage',
  'error.origin',
  'failure_code',
  'duration_ms',
  'title_generation',
  'dispatch_source',
  'chat.purpose',
  'chat.request.sequence',
  'chat.request.wire_bytes',
  'chat.request.system_bytes',
  'chat.request.messages_bytes',
  'chat.request.tools_bytes',
  'chat.request.reminder_bytes',
  'chat.request.history_bytes',
  'chat.request.completion-evidence_bytes',
  'chat.request.candidate_bytes',
  'chat.discovery.offered',
  'chat.discovery.loaded',
  'chat.discovery.added',
  'chat.discovery.matched',
  'chat.compaction.trigger_tokens',
  'chat.compaction.window',
  'chat.compaction.after_tokens',
  'chat.compaction.summarised',
  'chat.compaction.stubbed',
  'chat.compaction.pruned',
  'chat.compaction.outcome',
  'chat.reply.tools',
  'chat.reply.attempts',
  'chat.reply.total_seconds',
  'chat.reply.first_text_seconds',
  'chat.reply.send_seconds',
  'chat.reply.queue_seconds',
  'chat.reply.model_seconds',
  'chat.reply.tools_seconds',
  'chat.reply.db_seconds',
  'chat.reply.overhead_seconds',
  'chat.stop.reason',
  'chat.app.tools',
  'chat.app.state_read',
  'chat.app.claim_replaced',
  'authorization_lock.mode',
  'authorization_lock.outcome',
  'authorization_lock.retries',
  'authorization_lock.waited_ms',
  'authorization_lock.held_ms',
  'attempt',
  'provider',
  'status_class',
  'job',
  'entryPoint',
  'run_id',
  'dependency.endpoint',
  'parser.elapsedMs',
  'parser.exitCode',
  'parser.signalNumber',
  'parser.rssBytes',
  'parser.outputBytes',
  'parser.diagnosticBytes',
  'output_started',
  'model_fallback',
  'fallback.provider',
  'fallback.model',
  'billing.source',
  'fallback.billing.source',
  'model_usage',
  'usage.unknown_reason',
  'fallback.reason',
  'plan.step.calls',
  'plan.retry.status',
  'plan.retry.delay_ms',
  ...mediaAttributeKeys,
]);
const logOnlyAttributes = new Set([
  'db.sqlstate',
  'db.message',
  'db.schema',
  'db.table',
  'db.column',
  'provider.error_code',
  'response.rejection',
  'response.finish_reason',
  'provider.error_message',
  'provider.request_id',
  'stream.events',
  'stream.last_event',
  'stream.read_error',
  'stream.event_error',
  'stream.bytes',
  'stream.content_type',
  'stream.processing_ms',
  'stream.edge_request_id',
  'stream.body_preview',
  'usage.shape',
  'slack.event_id',
  'github.ratelimit_remaining',
  'github.retry_after_s',
  'github.ratelimit_resource',
  'completion.reason',
  'layout.reason',
  'error.site',
  'authorization_lock.holder',
  'authorization_lock.caller',
  'task.id',
  'workspace.id',
  'conversation.id',
  'maintenance.job_id',
  'table',
  'workspace.version',
  'source.kinds',
  'decision.groups',
  'decision.selected_skills',
  'decision.loaded_skills',
  'decision.tools',
  'decision.source',
  'decision.kind',
  'decision.agreement',
  'decision.confidence_bucket',
  'review.action',
  'review.reason',
  'review.source_kind',
  'table.generation_xmin',
  'table.catalog_xmin',
  'table.current_xid',
  'harness.name',
  'harness.stage',
  'harness.exit_code',
]);
const errorSitePattern = /^[\w$.<>-]{1,80}@[\w.-]{1,80}:\d{1,6}( < [\w$.<>-]{1,80}@[\w.-]{1,80}:\d{1,6}){0,31}$/;
const rowIdPattern = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

const dependencyEndpoints = [
  'github-repository',
  'github-repository-selection',
  'github-repositories',
  'github-head',
  'github-tree',
  'github-issues',
  'github-issue',
  'github-comments',
  'github-content',
  'github-blob',
  'github-commits',
  'github-commit',
  'github-compare',
  'github-graphql',
] as const;
export type DependencyEndpoint = (typeof dependencyEndpoints)[number];
const endpoints = new Set<string>(dependencyEndpoints);
const titleGenerationOutcomeValues = ['generated', 'skipped', 'failed', 'timeout'] as const;
export type TitleGenerationOutcome = (typeof titleGenerationOutcomeValues)[number];
const titleGenerationOutcomes = new Set<string>(titleGenerationOutcomeValues);

function safeFailureCode(value: unknown): value is string {
  return typeof value === 'string' && /^[a-z][a-z-]{0,39}$/.test(value);
}

function safeAttribute(key: string, value: unknown, logLine = false): boolean {
  if (logLine && logOnlyAttributes.has(key)) {
    if (key === 'db.sqlstate') return typeof value === 'string' && /^[0-9A-Z]{5}$/.test(value);
    if (key === 'db.message')
      return (
        typeof value === 'string' &&
        value.length > 0 &&
        value.length <= 1024 &&
        [...value].every(character => character.charCodeAt(0) >= 32)
      );
    if (key.startsWith('db.')) return typeof value === 'string' && /^[a-zA-Z_][a-zA-Z0-9_$]{0,62}$/.test(value);
    if (key === 'provider.error_code' || key === 'response.finish_reason') return safeProviderCode(value) === value;
    if (key === 'response.rejection') return (responseRejections as readonly unknown[]).includes(value);
    if (key === 'usage.shape') return safeUsageShape(value);
    if (key === 'stream.events' || key === 'stream.bytes')
      return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
    if (key === 'stream.content_type')
      return (
        value === 'none' ||
        (typeof value === 'string' && /^[\w.+-]{1,64}\/[\w.+-]{1,64}(; ?[\w-]{1,32}=[\w.-]{1,32})?$/.test(value))
      );
    if (key === 'stream.processing_ms') return typeof value === 'string' && /^\d{1,9}$/.test(value);
    if (key === 'provider.request_id') return typeof value === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(value);
    if (key === 'stream.edge_request_id') return typeof value === 'string' && /^[A-Za-z0-9-]{1,64}$/.test(value);
    if (key === 'stream.last_event') return safeProviderCode(value) === value;
    if (key === 'slack.event_id') return typeof value === 'string' && rowIdPattern.test(value);
    if (['task.id', 'workspace.id', 'conversation.id', 'maintenance.job_id'].includes(key))
      return typeof value === 'string' && rowIdPattern.test(value);
    if (key === 'github.ratelimit_resource') return typeof value === 'string' && /^[a-z_]{1,32}$/.test(value);
    if (key.startsWith('github.')) return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
    if (key === 'completion.reason') return typeof value === 'string' && value.length > 0 && value.length <= 240;
    if (key === 'layout.reason') return typeof value === 'string' && value.length > 0 && value.length <= 240;
    if (key === 'harness.name' || key === 'harness.stage') return safeFailureCode(value);
    if (key === 'harness.exit_code') return typeof value === 'number' && Number.isSafeInteger(value);
    if (key === 'error.site' || key === 'authorization_lock.holder' || key === 'authorization_lock.caller')
      return typeof value === 'string' && errorSitePattern.test(value);
    if (key === 'table') return typeof value === 'string' && /^(tf_[a-z0-9_]{1,60}|custom|other)$/.test(value);
    if (key === 'workspace.version') return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
    if (key.startsWith('table.')) return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
    if (key === 'source.kinds')
      return typeof value === 'string' && /^[a-z][a-z-]{0,40}(,[a-z][a-z-]{0,40}){0,63}$/.test(value);
    if (key === 'decision.selected_skills' || key === 'decision.loaded_skills')
      return (
        typeof value === 'string' &&
        /^[a-z0-9][a-z0-9-]{0,63}(,[a-z0-9][a-z0-9-]{0,63}){0,2}$/.test(value) &&
        !value.split(',').some(id => rowIdPattern.test(id))
      );
    if (key === 'decision.groups')
      return typeof value === 'string' && /^[a-z][a-z-]{0,40}(,[a-z][a-z-]{0,40}){0,31}$/.test(value);
    if (key === 'decision.kind') return typeof value === 'string' && /^[a-z][a-z-]{0,40}$/.test(value);
    if (key === 'decision.source') return value === 'decision-model' || value === 'fallback';
    if (key === 'decision.agreement') return value === 'agree' || value === 'false-accept' || value === 'false-reject';
    if (key === 'decision.confidence_bucket')
      return value === '0-25' || value === '25-50' || value === '50-75' || value === '75-90' || value === '90-100';
    if (key === 'decision.tools') return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
    if (key === 'review.action' || key === 'review.reason' || key === 'review.source_kind')
      return typeof value === 'string' && /^[a-z][a-z-]{0,40}$/.test(value);
    return typeof value === 'string' && value.length > 0 && value.length <= providerMessageLimit;
  }
  if (!spanAttributes.has(key)) return false;
  if (key === 'output_started') return typeof value === 'boolean';
  if (key === 'attempt') return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
  if (key === 'model_fallback') return (modelFallbackOutcomes as readonly unknown[]).includes(value);
  if (key === 'billing.source' || key === 'fallback.billing.source')
    return (billingSources as readonly unknown[]).includes(value);
  if (key === 'model_usage') return (modelUsageOutcomes as readonly unknown[]).includes(value);
  if (key === 'fallback.reason') return (modelFallbackReasons as readonly unknown[]).includes(value);
  if (key.startsWith('plan.')) return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
  if (key === 'usage.unknown_reason') return (modelUsageUnknownReasons as readonly unknown[]).includes(value);
  if (key === 'error.reason') return safeErrorReason(value);
  if (key === 'error.stage') return safeErrorStage(value);
  if (key === 'error.origin') return safeErrorOrigin(value);
  if (key === 'failure_code') return safeFailureCode(value);
  if (key === 'dependency.endpoint') return typeof value === 'string' && endpoints.has(value);
  if (key === 'title_generation') return typeof value === 'string' && titleGenerationOutcomes.has(value);
  if (key === 'chat.stop.reason') return (chatStopReasons as readonly unknown[]).includes(value);
  if (key === 'chat.app.tools') return (chatAppTurnTools as readonly unknown[]).includes(value);
  if (key === 'chat.app.state_read' || key === 'chat.app.claim_replaced') return value === 'true' || value === 'false';
  if (key === 'authorization_lock.mode') return value === 'read' || value === 'write';
  if (key === 'authorization_lock.outcome') return (authorizationLockOutcomes as readonly unknown[]).includes(value);
  if (key.startsWith('authorization_lock.'))
    return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
  if (key === 'http.response.status_code') return safeDiagnosticNumber(key, value);
  if (key.startsWith('media.')) return safeMediaAttribute(key, value);
  return true;
}

export function sanitizeSpan(span: ReadableSpan): ReadableSpan {
  return {
    name: span.name,
    kind: span.kind,
    spanContext: () => span.spanContext(),
    ...(span.parentSpanContext ? { parentSpanContext: span.parentSpanContext } : {}),
    startTime: span.startTime,
    endTime: span.endTime,
    duration: span.duration,
    ended: span.ended,
    status: { code: span.status.code },
    attributes: Object.fromEntries(Object.entries(span.attributes).filter(([key, value]) => safeAttribute(key, value))),
    links: span.links.map(link => ({ context: link.context })),
    events: [],
    resource: span.resource,
    instrumentationScope: span.instrumentationScope,
    droppedAttributesCount: span.droppedAttributesCount,
    droppedEventsCount: span.droppedEventsCount,
    droppedLinksCount: span.droppedLinksCount,
  };
}

export function privateSpanExporter(exporter: SpanExporter): SpanExporter {
  return {
    export: (spans, callback) => exporter.export(spans.map(sanitizeSpan), callback),
    shutdown: () => exporter.shutdown(),
    forceFlush: async () => {
      await exporter.forceFlush?.();
    },
  };
}

export class TelemetryConfigError extends Error {
  readonly setting: string;
  constructor(setting: string) {
    super(`Invalid telemetry setting ${setting}`);
    this.name = 'TelemetryConfigError';
    this.setting = setting;
  }
}

export type TelemetryConfig = {
  ratio: number;
  jobRatio: number;
  headers: Record<string, string>;
  traces?: string;
  metrics?: string;
  logs?: string;
};

const headerToken = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/;
const reservedHeaders = new Set([
  'connection',
  'content-encoding',
  'content-length',
  'content-type',
  'host',
  'keep-alive',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);

function setting(value: string | undefined) {
  return value === undefined || value.trim() === '' ? undefined : value.trim();
}

function telemetryFlag(value: string | undefined, name: string) {
  const flag = setting(value);
  if (flag === undefined || flag === 'true') return true;
  if (flag === 'false') return false;
  throw new TelemetryConfigError(name);
}

function privateHost(hostname: string) {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '');
  if (isIPv4(host)) {
    const [a = 0, b = 0] = host.split('.').map(Number);
    return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
  }
  if (isIPv6(host)) return host === '::1' || /^f[cd][0-9a-f]{0,2}:/.test(host);
  return (
    !host.includes('.') ||
    host === 'localhost' ||
    ['.localhost', '.local', '.internal'].some(suffix => host.endsWith(suffix))
  );
}

function otlpUrl(value: string, name: string, allowHttp: boolean) {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new TelemetryConfigError(name);
  }
  if (
    url.username ||
    url.password ||
    url.search ||
    url.hash ||
    /[?#]/.test(url.href) ||
    !(url.protocol === 'https:' || (url.protocol === 'http:' && (allowHttp || privateHost(url.hostname))))
  )
    throw new TelemetryConfigError(name);
  return url.href;
}

function otlpHeaders(value: string | undefined, authorization: string | undefined) {
  const name = 'CLOUD_TELEMETRY_OTLP_HEADERS';
  const headers: Record<string, string> = {};
  const seen = new Set<string>();
  if (authorization !== undefined) {
    headers.Authorization = authorization;
    seen.add('authorization');
  }
  for (const pair of (value ?? '').split(',')) {
    if (pair.trim() === '') continue;
    const separator = pair.indexOf('=');
    if (separator < 0) throw new TelemetryConfigError(name);
    const key = pair.slice(0, separator).trim();
    let header: string;
    try {
      header = decodeURIComponent(pair.slice(separator + 1).trim());
    } catch {
      throw new TelemetryConfigError(name);
    }
    const lower = key.toLowerCase();
    if (
      !headerToken.test(key) ||
      reservedHeaders.has(lower) ||
      seen.has(lower) ||
      !/^[\x21-\x7e](?:[\x20-\x7e]*[\x21-\x7e])?$/.test(header)
    )
      throw new TelemetryConfigError(name);
    seen.add(lower);
    headers[key] = header;
  }
  return headers;
}

export function telemetryConfig(env: NodeJS.ProcessEnv): TelemetryConfig | undefined {
  if (env.NODE_ENV !== 'production' || env.CLOUD_TELEMETRY_ENABLED !== 'true') return undefined;
  const allowHttp = setting(env.CLOUD_TELEMETRY_OTLP_ALLOW_HTTP);
  if (allowHttp !== undefined && allowHttp !== 'true' && allowHttp !== 'false')
    throw new TelemetryConfigError('CLOUD_TELEMETRY_OTLP_ALLOW_HTTP');
  const base = setting(env.CLOUD_TELEMETRY_OTLP_ENDPOINT);
  const baseUrl =
    base === undefined
      ? undefined
      : otlpUrl(base, 'CLOUD_TELEMETRY_OTLP_ENDPOINT', allowHttp === 'true').replace(/\/$/, '');
  const signal = (
    enabled: string | undefined,
    enabledName: string,
    endpoint: string | undefined,
    endpointName: string,
    path: string,
  ) => {
    if (!telemetryFlag(enabled, enabledName)) return undefined;
    const own = setting(endpoint);
    if (own !== undefined) return otlpUrl(own, endpointName, allowHttp === 'true');
    if (baseUrl === undefined) throw new TelemetryConfigError('CLOUD_TELEMETRY_OTLP_ENDPOINT');
    return `${baseUrl}/v1/${path}`;
  };
  const traces = signal(
    env.CLOUD_TELEMETRY_TRACES_ENABLED,
    'CLOUD_TELEMETRY_TRACES_ENABLED',
    env.CLOUD_TELEMETRY_OTLP_TRACES_ENDPOINT,
    'CLOUD_TELEMETRY_OTLP_TRACES_ENDPOINT',
    'traces',
  );
  const metrics = signal(
    env.CLOUD_TELEMETRY_METRICS_ENABLED,
    'CLOUD_TELEMETRY_METRICS_ENABLED',
    env.CLOUD_TELEMETRY_OTLP_METRICS_ENDPOINT,
    'CLOUD_TELEMETRY_OTLP_METRICS_ENDPOINT',
    'metrics',
  );
  const logs = signal(
    env.CLOUD_TELEMETRY_LOGS_ENABLED,
    'CLOUD_TELEMETRY_LOGS_ENABLED',
    env.CLOUD_TELEMETRY_OTLP_LOGS_ENDPOINT,
    'CLOUD_TELEMETRY_OTLP_LOGS_ENDPOINT',
    'logs',
  );
  if (!traces && !metrics && !logs) throw new TelemetryConfigError('CLOUD_TELEMETRY_ENABLED');
  const authorization = setting(env.CLOUD_TELEMETRY_OTLP_AUTHORIZATION);
  if (
    authorization !== undefined &&
    !/^[!#$%&'*+.^_`|~0-9A-Za-z-]+ [\x21-\x7e](?:[\x20-\x7e]*[\x21-\x7e])?$/.test(authorization)
  )
    throw new TelemetryConfigError('CLOUD_TELEMETRY_OTLP_AUTHORIZATION');
  const headers = otlpHeaders(env.CLOUD_TELEMETRY_OTLP_HEADERS, authorization);
  const ratio = sampleRatio(env.CLOUD_TELEMETRY_SAMPLE_RATIO, '0.1', 'CLOUD_TELEMETRY_SAMPLE_RATIO');
  const jobRatio = sampleRatio(env.CLOUD_TELEMETRY_JOB_SAMPLE_RATIO, '0.01', 'CLOUD_TELEMETRY_JOB_SAMPLE_RATIO');
  if (setting(env.CLOUD_TELEMETRY_ENVIRONMENT) !== undefined && !telemetryEnvironment(env))
    throw new TelemetryConfigError('CLOUD_TELEMETRY_ENVIRONMENT');
  return {
    ratio,
    jobRatio,
    headers,
    ...(traces ? { traces } : {}),
    ...(metrics ? { metrics } : {}),
    ...(logs ? { logs } : {}),
  };
}

function sampleRatio(value: string | undefined, fallback: string, name: string) {
  const raw = setting(value) ?? fallback;
  const ratio = Number(raw);
  if (!/^(?:\d+(?:\.\d*)?|\.\d+)$/.test(raw) || !(ratio >= 0 && ratio <= 1)) throw new TelemetryConfigError(name);
  return ratio;
}

function telemetryEnvironment(env: NodeJS.ProcessEnv) {
  const value = setting(env.CLOUD_TELEMETRY_ENVIRONMENT);
  return value !== undefined && /^[a-z][a-z0-9-]{0,31}$/.test(value) ? value : undefined;
}

let dimensions: Attributes = {};
let buildCommit = 'development';

const serviceNamePattern = /^tulipfarm-[a-z][a-z0-9-]{0,47}$/;

export function telemetryIdentity(
  build: BuildInfo,
  production = process.env.NODE_ENV === 'production',
  serviceName?: string,
) {
  const identity = (production ? productionBuildSchema : buildInfoSchema).parse(build);
  if (serviceName !== undefined && !serviceNamePattern.test(serviceName))
    throw new Error('Telemetry service name must be tulipfarm-<lowercase label>');
  const service = serviceName ?? `tulipfarm-${identity.app}`;
  buildCommit = identity.commit;
  dimensions = {
    application: scope,
    environment: production ? (telemetryEnvironment(process.env) ?? 'production') : 'development',
    service,
    service_version: identity.version,
  };
  return resourceFromAttributes({
    'service.name': service,
    'service.namespace': scope,
    'service.version': identity.version,
    'service.instance.id': randomUUID(),
    'deployment.environment': dimensions.environment,
  });
}

export function startTelemetry(build: BuildInfo, options: { serviceName?: string | undefined } = {}) {
  const resource = telemetryIdentity(build, undefined, options.serviceName);
  const service = options.serviceName ?? `tulipfarm-${build.app}`;
  let config: TelemetryConfig | undefined;
  try {
    config = telemetryConfig(process.env);
  } catch (error) {
    process.stderr.write(
      `${JSON.stringify({
        level: 'error',
        event: 'telemetry_configuration_invalid',
        ...(error instanceof TelemetryConfigError ? { setting: error.setting } : {}),
      })}\n`,
    );
    return undefined;
  }
  if (!config) return undefined;
  const exportCounts = new Map<string, number>();
  const reportExport = (signal: string, target: string) => {
    let firstSuccess = true;
    let warningAfter = 0;
    return ({ code, error }: { code: number; error?: Error }) => {
      const outcome = code === 0 ? 'sent' : 'failed';
      const key = `${signal}:${outcome}:${target}`;
      exportCounts.set(key, (exportCounts.get(key) ?? 0) + 1);
      if ((code === 0 && firstSuccess) || (code !== 0 && Date.now() >= warningAfter)) {
        process.stdout.write(
          `${JSON.stringify({
            level: code === 0 ? 'info' : 'warn',
            event: 'telemetry_export',
            signal,
            target,
            outcome,
            service,
            version: build.version,
            commit: build.commit,
            ...(code === 0 ? {} : errorAttributes(error)),
          })}\n`,
        );
        if (code === 0) firstSuccess = false;
        else warningAfter = Date.now() + 60000;
      }
    };
  };
  const target = 'otlp';
  const headers = config.headers;
  const transport = (url: string) => ({ headers: { ...headers }, timeoutMillis: 2000, concurrencyLimit: 1, url });
  class TraceExporter extends OTLPTraceExporter {
    report = reportExport('traces', target);
    override export(
      spans: Parameters<OTLPTraceExporter['export']>[0],
      callback: Parameters<OTLPTraceExporter['export']>[1],
    ) {
      super.export(spans, result => {
        this.report(result);
        callback(result);
      });
    }
  }
  class LogExporter extends OTLPLogExporter {
    report = reportExport('logs', target);
    override export(
      records: Parameters<OTLPLogExporter['export']>[0],
      callback: Parameters<OTLPLogExporter['export']>[1],
    ) {
      super.export(records, result => {
        this.report(result);
        callback(result);
      });
    }
  }
  class MetricExporter extends OTLPMetricExporter {
    report = reportExport('metrics', target);
    override export(
      data: Parameters<OTLPMetricExporter['export']>[0],
      callback: Parameters<OTLPMetricExporter['export']>[1],
    ) {
      super.export(data, result => {
        this.report(result);
        callback(result);
      });
    }
  }
  const spanProcessors = config.traces
    ? [
        new BatchSpanProcessor(privateSpanExporter(new TraceExporter(transport(config.traces))), {
          maxQueueSize: 512,
          maxExportBatchSize: 64,
          scheduledDelayMillis: 5000,
          exportTimeoutMillis: 3000,
        }),
      ]
    : [];
  const spanProcessor: SpanProcessor = {
    onStart: (span, parent) => spanProcessors.forEach(processor => processor.onStart(span, parent)),
    onEnd: span => spanProcessors.forEach(processor => processor.onEnd(span)),
    forceFlush: async () => {
      await Promise.all(spanProcessors.map(processor => processor.forceFlush()));
    },
    shutdown: async () => {
      await Promise.all(spanProcessors.map(processor => processor.shutdown()));
    },
  };
  const logProcessors = config.logs
    ? [
        new BatchLogRecordProcessor({
          exporter: new LogExporter(transport(config.logs)),
          maxQueueSize: 512,
          maxExportBatchSize: 64,
          scheduledDelayMillis: 5000,
          exportTimeoutMillis: 3000,
        }),
      ]
    : [];
  const metricReaders = config.metrics
    ? [
        new PeriodicExportingMetricReader({
          exporter: new MetricExporter(transport(config.metrics)),
          exportIntervalMillis: 60000,
          exportTimeoutMillis: 3000,
        }),
      ]
    : [];
  const sdk = new NodeSDK({
    resource,
    autoDetectResources: false,
    instrumentations: [],
    sampler: telemetrySampler(config.ratio, config.jobRatio),
    spanProcessors: config.traces ? [spanProcessor] : [],
    metricReaders,
    logRecordProcessors: logProcessors,
    views: [
      ...[
        'call_time',
        'cloud_http_request_duration',
        'gen_ai_client_operation_duration',
        'gen_ai_client_time_to_first_token',
        'cloud_chat_stage_duration',
        'cloud_chat_detail_duration',
        'cloud_workspace_connection_duration',
        'cloud_background_job_duration',
        'cloud_dependency_duration',
        'cloud_temporal_schedule_to_start',
      ].map((instrumentName): ViewOptions => ({
        instrumentName,
        aggregation: {
          type: AggregationType.EXPLICIT_BUCKET_HISTOGRAM,
          options: { boundaries: [0.05, 0.25, 0.5, 1, 2.5, 10, 60] },
        },
      })),
      {
        instrumentName: 'operation.duration',
        aggregation: {
          type: AggregationType.EXPLICIT_BUCKET_HISTOGRAM,
          options: { boundaries: [...operationBuckets] },
        },
      },
      {
        instrumentName: 'cloud_chat_reply_duration',
        aggregation: {
          type: AggregationType.EXPLICIT_BUCKET_HISTOGRAM,
          options: { boundaries: [...chatReplyBuckets] },
        },
      },
      {
        instrumentName: 'cloud_chat_request_size',
        aggregation: {
          type: AggregationType.EXPLICIT_BUCKET_HISTOGRAM,
          options: { boundaries: [1024, 4096, 16384, 65536, 262144, 1048576, 4194304] },
        },
      },
      {
        instrumentName: 'cloud_chat_discovery_schemas',
        aggregation: {
          type: AggregationType.EXPLICIT_BUCKET_HISTOGRAM,
          options: { boundaries: [0, 1, 2, 4, 8, 16, 32, 64, 128, 256, 512] },
        },
      },
    ],
  });
  sdk.start();
  const meter = metrics.getMeter(scope);
  meter.createObservableCounter('cloud_telemetry_batches').addCallback(result => {
    for (const [key, count] of exportCounts) {
      const [signal, outcome, target] = key.split(':');
      result.observe(count, { ...dimensions, signal, outcome, target });
    }
  });
  meter.createObservableGauge('cloud_process_heartbeat', { unit: 's' }).addCallback(result => {
    result.observe(Date.now() / 1000, dimensions);
  });
  meter.createObservableGauge('cloud_process_memory', { unit: 'By' }).addCallback(result => {
    result.observe(process.memoryUsage().rss, dimensions);
  });
  createRuntimeMetrics();
  log('info', 'lifecycle', 'service_started');
  return {
    resource,
    spanProcessor,
    flush: () =>
      Promise.all([
        spanProcessor.forceFlush(),
        ...metricReaders.map(reader => reader.forceFlush()),
        ...logProcessors.map(processor => processor.forceFlush()),
        flushExtensions(),
      ]),
    shutdown: async () => {
      log('info', 'lifecycle', 'service_stopped');
      await Promise.all([sdk.shutdown(), shutdownExtensions()]);
    },
  };
}

type Category = 'http' | 'dependency' | 'activity' | 'inference' | 'tool' | 'task' | 'lifecycle';
type Event =
  | 'request_completed'
  | 'request_aborted'
  | 'service_started'
  | 'service_stopped'
  | 'integration_unconfigured'
  | 'startup_failed'
  | 'shutdown_failed'
  | 'database_connection_failed'
  | 'dispatch_failed'
  | 'call_completed'
  | 'call_failed'
  | 'reply_marker_stripped'
  | 'authorization_lock_failed'
  | 'authorization_lock_held'
  | 'task_status_changed';
type Level = 'debug' | 'info' | 'warn' | 'error';
const severity = {
  debug: SeverityNumber.DEBUG,
  info: SeverityNumber.INFO,
  warn: SeverityNumber.WARN,
  error: SeverityNumber.ERROR,
};
const backgroundContext = new AsyncLocalStorage<{ job: string; entryPoint: 'scheduler'; run_id: string }>();

export function errorSite(error: unknown, depth = 8): string | undefined {
  if (!(error instanceof Error) || !error.stack) return undefined;
  const frames = [];
  for (const line of error.stack.split('\n').slice(1)) {
    const match = /^\s*at (?:async )?(?:([\w$.<>-]+) )?\(?(?:file:\/\/)?([^()\s]+):(\d+):\d+\)?$/.exec(line);
    if (!match || /node_modules|^node:/.test(match[2]!)) continue;
    const file = match[2]!
      .split('/')
      .slice(-1)[0]!
      .replace(/\.[cm]?[jt]s$/, '');
    frames.push(`${(match[1] ?? 'anonymous').slice(-80)}@${file.slice(0, 80)}:${match[3]}`);
    if (frames.length === depth) break;
  }
  const site = frames.join(' < ');
  return errorSitePattern.test(site) ? site : undefined;
}

export function errorType(error: unknown) {
  return safeErrorType(error);
}

export function retryError(reason: string, error: unknown) {
  const state = typeof error === 'object' && error !== null && 'code' in error ? String(error.code) : '';
  return new Error(/^[0-9A-Z]{5}$/.test(state) ? `${reason}.${state.toLowerCase()}` : reason);
}

const knowledgeImportReasons = new Set([
  'permission-expired',
  'resource-limited',
  'provider',
  'quota',
  'integrity',
  'superseded',
  'conflict',
  'unsupported',
  'encrypted',
  'malformed',
  'ocr-required',
  'forbidden',
  'unauthenticated',
  'insufficient-scope',
  'not-linked',
  'stale-integration',
  'reconnect-required',
  'not-configured',
  'rate-limited',
  'transient',
  'not-found',
  'outside-selection',
  'source-changed',
  'response-too-large',
  'too-large',
  'invalid-cursor',
  'invalid-response',
  'invalid-selection',
  'content-limit',
  'document-rejected',
  'timeout',
  'rss-limit',
  'memory-monitor',
  'spawn',
  'abnormal-exit',
  'output-limit',
  'diagnostic-limit',
  'cancelled',
  'invalid-output',
  'unsupported-platform',
]);

const expectedKnowledgeImportFailures = new Set(['quota', 'resource-limited']);

function importLogLevel(outcome: 'skipped' | 'error', errorCode: string) {
  if (outcome !== 'error') return 'info';
  return expectedKnowledgeImportFailures.has(errorCode) ? 'warn' : 'error';
}

export function recordKnowledgeImport(
  stage: 'item' | 'source',
  outcome: 'ready' | 'skipped' | 'error',
  reason?: string,
  diagnostics: {
    elapsedMs?: number;
    exitCode?: number;
    signalNumber?: number;
    rssBytes?: number;
    outputBytes?: number;
    diagnosticBytes?: number;
    error?: unknown;
  } = {},
) {
  const errorCode = reason && knowledgeImportReasons.has(reason) ? reason : 'unclassified';
  const labels = {
    ...dimensions,
    provider: 'github',
    stage,
    outcome,
    ...(outcome === 'ready' ? {} : { error_code: errorCode }),
  };
  metrics.getMeter(scope).createCounter('cloud_knowledge_imports').add(1, labels);
  const details: Attributes = {};
  for (const key of ['elapsedMs', 'exitCode', 'signalNumber', 'rssBytes', 'outputBytes', 'diagnosticBytes'] as const) {
    const value = diagnostics[key];
    if (typeof value === 'number' && Number.isSafeInteger(value) && (key === 'exitCode' || value >= 0))
      details[`parser.${key}`] = value;
  }
  if (outcome !== 'ready')
    log(importLogLevel(outcome, errorCode), 'activity', outcome === 'error' ? 'call_failed' : 'call_completed', {
      operation: `knowledge.github.${stage}`,
      provider: 'github',
      outcome,
      'error.type': errorCode,
      'error.code': errorCode,
      ...(diagnostics.error === undefined ? {} : errorAttributes(diagnostics.error)),
      ...details,
    });
}

const operationBuckets = [0.05, 0.1, 0.15, 0.2, 0.25, 0.3, 0.5, 1, 2, 5, 10, 30, 60, 120, 300, 600, 1800];
const operationOutcomes = {
  'agent.save': ['accepted', 'conflict', 'failed'],
  'agent.setup': ['active', 'saved', 'conflict', 'failed'],
  'chat.reply': ['completed', 'blocked', 'failed', 'cancelled'],
};

export function recordOperationDuration(operation: keyof typeof operationOutcomes, outcome: string, seconds: number) {
  if (!Number.isFinite(seconds) || seconds < 0 || !operationOutcomes[operation]?.includes(outcome)) return;
  try {
    metrics
      .getMeter(scope)
      .createHistogram('operation.duration', {
        unit: 's',
        description: 'Server wall time from durable request to terminal result, including queuing and retries',
        advice: { explicitBucketBoundaries: [...operationBuckets] },
      })
      .record(seconds, { operation, outcome });
  } catch {}
}

const agentSetupStatuses: readonly string[] = ['saved', 'active', 'blocked', 'conflict', 'failed'];
const agentSetupErrorCode = /^[a-z][a-z0-9-]{0,63}$/;

export function recordAgentSetup(status: string, errorCode: string | null, error?: unknown) {
  try {
    const result = agentSetupStatuses.includes(status) ? status : 'unknown';
    const code = errorCode === null ? undefined : agentSetupErrorCode.test(errorCode) ? errorCode : 'unclassified';
    metrics
      .getMeter(scope)
      .createCounter('cloud_agent_setups', { description: 'Agent setups that reached a result, by status and error' })
      .add(1, { ...dimensions, status: result, error_code: code ?? 'none' });
    log(code ? 'warn' : 'info', 'activity', code ? 'call_failed' : 'call_completed', {
      operation: 'agents.setup',
      outcome: result,
      status: result,
      ...(error === undefined ? {} : { ...errorAttributes(error), 'error.site': errorSite(error) }),
      ...(code ? { 'error.code': code } : {}),
    });
  } catch {}
}

export const appReconcileRepairs = [
  'route-applied',
  'route-removed',
  'edge-projected',
  'claim-retired',
  'name-retired',
  'release-discarded',
  'endpoint-switched',
  'host-removed',
  'server-output-discarded',
] as const;
export type AppReconcileRepair = (typeof appReconcileRepairs)[number];

export function recordAppReconcileRepair(kind: AppReconcileRepair, count = 1) {
  metrics
    .getMeter(scope)
    .createCounter('cloud_app_reconcile_repairs', { description: 'Drift the app reconcile repaired, by kind' })
    .add(count, { ...dimensions, kind });
}

export function recordAppBuild(failureCode: string | null) {
  const outcome = failureCode === null ? 'succeeded' : 'failed';
  const code = failureCode === null ? 'none' : safeFailureCode(failureCode) ? failureCode : 'unknown';
  metrics
    .getMeter(scope)
    .createCounter('cloud_app_builds', { description: 'App builds that settled, by outcome and failure code' })
    .add(1, { ...dimensions, outcome, failure_code: code });
  trace.getActiveSpan()?.setAttributes({ outcome, ...(failureCode === null ? {} : { failure_code: code }) });
}

export function recordAppUsageReadFailure(source: 'traffic' | 'compute') {
  metrics
    .getMeter(scope)
    .createCounter('cloud_app_usage_read_failures', {
      description: 'App usage hours that could not be read, by source',
    })
    .add(1, { ...dimensions, source });
}

export const appKeyOutcomes = ['valid', 'invalid', 'missing-refused', 'unconfigured'] as const;
export type AppKeyOutcome = (typeof appKeyOutcomes)[number];

export function recordAppKeyCheck(outcome: AppKeyOutcome) {
  metrics
    .getMeter(scope)
    .createCounter('cloud_app_key_checks', { description: 'App data calls by app key outcome' })
    .add(1, { ...dimensions, outcome });
}

export function recordAuthorizationLock(
  mode: 'read' | 'write',
  outcome: AuthorizationLockOutcome,
  retries: number,
  waitedMs: number,
) {
  try {
    const meter = metrics.getMeter(scope);
    const labels = { ...dimensions, mode, outcome };
    meter
      .createCounter('cloud_authorization_lock_acquisitions', {
        description: 'Workspace authorization lock acquisitions, by mode and outcome',
      })
      .add(1, labels);
    if (retries > 0)
      meter
        .createCounter('cloud_authorization_lock_retries', {
          description: 'Workspace authorization lock waits that timed out and were retried',
        })
        .add(retries, labels);
    if (outcome === 'acquired') return;
    const attributes = {
      'authorization_lock.mode': mode,
      'authorization_lock.outcome': outcome,
      'authorization_lock.retries': retries,
      'authorization_lock.waited_ms': Math.round(waitedMs),
    };
    trace.getActiveSpan()?.setAttributes(attributes);
    if (outcome === 'failed') log('warn', 'dependency', 'authorization_lock_failed', attributes);
  } catch {}
}

const longLockHoldMs = 2_000;

export function recordAuthorizationLockHold(mode: 'read' | 'write', heldMs: number, holder: Error, caller?: Error) {
  if (heldMs < longLockHoldMs) return;
  try {
    const attributes = { 'authorization_lock.mode': mode, 'authorization_lock.held_ms': Math.round(heldMs) };
    trace.getActiveSpan()?.setAttributes(attributes);
    log('warn', 'dependency', 'authorization_lock_held', {
      ...attributes,
      'authorization_lock.holder': errorSite(holder),
      'authorization_lock.caller': errorSite(caller, 32),
    });
  } catch {}
}

export interface KnowledgeSyncSnapshot {
  failedItems: number;
  failedSources: number;
  stalledSources: number;
  reconnectSources: number;
  permissionRepositories: number;
  lostRepositories: number;
}

export function createKnowledgeSyncMetrics() {
  const meter = metrics.getMeter(scope);
  const labels = { ...dimensions, provider: 'github' };
  let snapshot: KnowledgeSyncSnapshot | undefined;
  let completedAt = 0;
  const failedItems = meter.createObservableGauge('cloud_knowledge_failed_items');
  const failedSources = meter.createObservableGauge('cloud_knowledge_failed_sources');
  const stalledSources = meter.createObservableGauge('cloud_knowledge_stalled_sources');
  const reconnectSources = meter.createObservableGauge('cloud_knowledge_reconnect_sources');
  const permissionRepositories = meter.createObservableGauge('cloud_knowledge_permission_repositories');
  const lostRepositories = meter.createObservableGauge('cloud_knowledge_lost_repositories');
  const scan = meter.createObservableGauge('cloud_knowledge_scan_completed', { unit: 's' });
  const instruments = [
    failedItems,
    failedSources,
    stalledSources,
    reconnectSources,
    permissionRepositories,
    lostRepositories,
    scan,
  ];
  const callback: Parameters<typeof meter.addBatchObservableCallback>[0] = result => {
    result.observe(scan, completedAt, labels);
    if (!snapshot) return;
    result.observe(failedItems, snapshot.failedItems, labels);
    result.observe(failedSources, snapshot.failedSources, labels);
    result.observe(stalledSources, snapshot.stalledSources, labels);
    result.observe(reconnectSources, snapshot.reconnectSources, labels);
    result.observe(permissionRepositories, snapshot.permissionRepositories, labels);
    result.observe(lostRepositories, snapshot.lostRepositories, labels);
  };
  meter.addBatchObservableCallback(callback, instruments);
  return {
    publish(value: KnowledgeSyncSnapshot) {
      if (Object.values(value).some(count => !Number.isSafeInteger(count) || count < 0))
        throw new Error('invalid-knowledge-sync-snapshot');
      snapshot = { ...value };
      completedAt = Date.now() / 1000;
    },
    close() {
      meter.removeBatchObservableCallback(callback, instruments);
    },
  };
}

export function recordWorkflowFailureCause(cause: 'service' | 'person' | 'definition' | 'unknown', errorCode: string) {
  metrics
    .getMeter(scope)
    .createCounter('cloud_workflow_failures', { description: 'Failed workflow runs, by cause and error code' })
    .add(1, { ...dimensions, cause, error_code: safeFailureCode(errorCode) ? errorCode : 'unknown' });
}

export function recordWorkflowRecovery(
  event: 'opened' | 'attempted' | 'drained' | 'succeeded' | 'released' | 'stopped',
) {
  metrics
    .getMeter(scope)
    .createCounter('cloud_workflow_recovery_events', { description: 'Workflow service recovery steps, by event' })
    .add(1, { ...dimensions, event });
}

type OpenWorkflowRecoveries = readonly { code: string; workflows: number; oldest: number }[];
const recoverySnapshotLifetimeMs = 5 * 60_000;
const workflowRecoveries = new Map<string, { at: number; open: OpenWorkflowRecoveries }>();
const observedRecoveryMeters = new WeakSet<object>();

export function observeWorkflowRecoveries(workspaceId: string, open: OpenWorkflowRecoveries) {
  if (open.length) workflowRecoveries.set(workspaceId, { at: Date.now(), open });
  else workflowRecoveries.delete(workspaceId);
  const provider = metrics.getMeterProvider();
  if (observedRecoveryMeters.has(provider)) return;
  observedRecoveryMeters.add(provider);
  const meter = provider.getMeter(scope);
  const count = meter.createObservableGauge('cloud_workflow_recoveries_open', {
    description: 'Workflows waiting for a failed service, by error code',
  });
  const oldest = meter.createObservableGauge('cloud_workflow_recovery_oldest', {
    description: 'Age of the oldest open workflow recovery, by error code',
    unit: 's',
  });
  meter.addBatchObservableCallback(
    result => {
      const totals = new Map<string, { workflows: number; oldest: number }>();
      for (const [id, snapshot] of workflowRecoveries) {
        const elapsed = Date.now() - snapshot.at;
        if (elapsed > recoverySnapshotLifetimeMs) {
          workflowRecoveries.delete(id);
          continue;
        }
        for (const item of snapshot.open) {
          const code = safeFailureCode(item.code) ? item.code : 'unknown';
          const total = totals.get(code) ?? { workflows: 0, oldest: 0 };
          totals.set(code, {
            workflows: total.workflows + item.workflows,
            oldest: Math.max(total.oldest, item.oldest + elapsed / 1000),
          });
        }
      }
      for (const [code, total] of totals) {
        result.observe(count, total.workflows, { ...dimensions, error_code: code });
        result.observe(oldest, total.oldest, { ...dimensions, error_code: code });
      }
    },
    [count, oldest],
  );
}

type GlobalMeterProvider = ReturnType<typeof metrics.getMeterProvider>;
type LogRecordCounter = ReturnType<ReturnType<GlobalMeterProvider['getMeter']>['createCounter']>;

const logRecordCounters = new WeakMap<GlobalMeterProvider, LogRecordCounter>();

function logRecordCounter(): LogRecordCounter {
  const provider = metrics.getMeterProvider();
  let counter = logRecordCounters.get(provider);
  if (!counter) {
    counter = provider.getMeter(scope).createCounter('cloud_log_records');
    logRecordCounters.set(provider, counter);
  }
  return counter;
}

export function log(level: Level, category: Category, event: Event, attributes: Attributes = {}) {
  const safe = Object.fromEntries(Object.entries(attributes).filter(([key, value]) => safeAttribute(key, value, true)));
  const active = trace.getSpan(context.active())?.spanContext();
  const sampled = active ? { trace_sampled: (active.traceFlags & TraceFlags.SAMPLED) === TraceFlags.SAMPLED } : {};
  const fields = { ...dimensions, ...backgroundContext.getStore(), ...safe, category, commit: buildCommit, ...sampled };
  process.stdout.write(
    `${JSON.stringify({ level, event, ...fields, trace_id: active?.traceId, span_id: active?.spanId })}\n`,
  );
  logs.getLogger(scope).emit({
    severityNumber: severity[level],
    severityText: level.toUpperCase(),
    body: event,
    attributes: fields,
    context: context.active(),
  });
  logRecordCounter().add(1, { ...dimensions, category, level });
}

function callMetrics(
  category: Category,
  operation: string,
  outcome: string,
  seconds: number,
  attributes: Attributes = {},
) {
  const labels = { ...dimensions, category, operation, outcome, ...attributes };
  const meter = metrics.getMeter(scope);
  meter.createCounter('call_count', { description: 'Completed calls, including failures' }).add(1, labels);
  if (category === 'http') return;
  meter.createHistogram('call_time', { unit: 's', description: 'End-to-end call latency' }).record(seconds, labels);
}

export async function observeWorkspaceConnection<T>(phase: 'wait' | 'hold', call: () => Promise<T>): Promise<T> {
  const start = performance.now();
  let outcome: 'success' | 'error' | 'timeout' = 'success';
  let span: Span | undefined;
  try {
    span = trace.getTracer(scope).startSpan(`workspace.connection.${phase}`, {
      attributes: { category: 'dependency', operation: `workspace.connection.${phase}`, 'build.commit': buildCommit },
    });
  } catch {}
  try {
    return await call();
  } catch (error) {
    outcome =
      error instanceof Error &&
      (error.message === 'timeout exceeded when trying to connect' ||
        error.message === 'Connection terminated due to connection timeout' ||
        ('code' in error && error.code === 'wait_timeout'))
        ? 'timeout'
        : 'error';
    throw error;
  } finally {
    const seconds = (performance.now() - start) / 1000;
    try {
      metrics
        .getMeter(scope)
        .createHistogram('cloud_workspace_connection_duration', { unit: 's' })
        .record(seconds, { ...dimensions, phase, outcome });
      span?.setAttribute('outcome', outcome);
      span?.setAttribute('duration_ms', seconds * 1000);
      if (outcome !== 'success') span?.setStatus({ code: SpanStatusCode.ERROR });
    } catch {
    } finally {
      try {
        span?.end();
      } catch {}
    }
  }
}

export async function observeStep<T>(name: string, call: () => Promise<T>): Promise<T> {
  let span: Span | undefined;
  try {
    span = trace.getTracer(scope).startSpan(name, { attributes: { 'build.commit': buildCommit } });
  } catch {}
  let outcome = 'success';
  try {
    return await call();
  } catch (error) {
    const code = error instanceof Error && 'code' in error ? error.code : undefined;
    outcome = typeof code === 'string' ? code : 'error';
    throw error;
  } finally {
    try {
      span?.setAttribute('outcome', outcome);
      if (outcome !== 'success') span?.setStatus({ code: SpanStatusCode.ERROR });
      span?.end();
    } catch {}
  }
}

export function createRuntimeMetrics(resolutionMs = 20) {
  const meter = metrics.getMeter(scope);
  const delay = monitorEventLoopDelay({ resolution: resolutionMs });
  delay.enable();
  let previous = performance.eventLoopUtilization();
  const p99 = meter.createObservableGauge('cloud_process_event_loop_delay_p99', {
    unit: 's',
    description: '99th percentile event-loop delay since the previous export',
  });
  const max = meter.createObservableGauge('cloud_process_event_loop_delay_max', {
    unit: 's',
    description: 'Longest event-loop delay since the previous export',
  });
  const utilization = meter.createObservableGauge('cloud_process_event_loop_utilization', {
    description: 'Share of time the event loop was busy since the previous export',
  });
  const heap = meter.createObservableGauge('cloud_process_heap_used', { unit: 'By' });
  const cpu = meter.createObservableCounter('cloud_process_cpu', {
    unit: 's',
    description: 'User and system CPU time of this process',
  });
  const observables = [p99, max, utilization, heap, cpu];
  const callback: BatchObservableCallback = result => {
    if (delay.count > 0) {
      result.observe(p99, delay.percentile(99) / 1e9, dimensions);
      result.observe(max, delay.max / 1e9, dimensions);
    }
    delay.reset();
    const current = performance.eventLoopUtilization();
    result.observe(utilization, performance.eventLoopUtilization(current, previous).utilization, dimensions);
    previous = current;
    result.observe(heap, process.memoryUsage().heapUsed, dimensions);
    const usage = process.cpuUsage();
    result.observe(cpu, (usage.user + usage.system) / 1e6, dimensions);
  };
  meter.addBatchObservableCallback(callback, observables);
  return {
    stop() {
      meter.removeBatchObservableCallback(callback, observables);
      delay.disable();
    },
  };
}

export type TemporalSlotReading = {
  taskQueue: string;
  kind: 'activity' | 'workflow';
  used: number;
  limit: number;
};
const temporalSlotReaders = new Set<() => Iterable<TemporalSlotReading>>();
let temporalSlotsRegistered = false;

export function observeTemporalSlots(read: () => Iterable<TemporalSlotReading>): () => void {
  temporalSlotReaders.add(read);
  if (!temporalSlotsRegistered) {
    temporalSlotsRegistered = true;
    const meter = metrics.getMeter(scope);
    const used = meter.createObservableGauge('cloud_temporal_worker_slots_used', {
      description: 'Activity or workflow tasks this worker is executing',
    });
    const limit = meter.createObservableGauge('cloud_temporal_worker_slots_limit', {
      description: 'Activity or workflow tasks this worker may execute at once',
    });
    meter.addBatchObservableCallback(
      result => {
        for (const reader of temporalSlotReaders) {
          try {
            for (const reading of reader()) {
              const labels = { ...dimensions, task_queue: reading.taskQueue, kind: reading.kind };
              result.observe(used, reading.used, labels);
              result.observe(limit, reading.limit, labels);
            }
          } catch {}
        }
      },
      [used, limit],
    );
  }
  return () => temporalSlotReaders.delete(read);
}

export function recordTemporalScheduleToStart(taskQueue: string, seconds: number) {
  try {
    metrics
      .getMeter(scope)
      .createHistogram('cloud_temporal_schedule_to_start', {
        unit: 's',
        description: 'Delay between scheduling an activity attempt and a worker starting it',
      })
      .record(Math.max(0, seconds), { ...dimensions, task_queue: taskQueue, kind: 'activity' });
  } catch {}
}

export type WorkspaceAdmissionReading = {
  active: number;
  activeBackground: number;
  queued: number;
  queuedBackground: number;
  limit: number;
};
const admissionReaders = new Set<() => WorkspaceAdmissionReading>();
let admissionRegistered = false;

export function observeWorkspaceAdmission(read: () => WorkspaceAdmissionReading): () => void {
  admissionReaders.add(read);
  if (!admissionRegistered) {
    admissionRegistered = true;
    const meter = metrics.getMeter(scope);
    const transactions = meter.createObservableGauge('cloud_workspace_storage_transactions', {
      description: 'Workspace transactions admitted or queued for admission',
    });
    const limit = meter.createObservableGauge('cloud_workspace_storage_transactions_limit', {
      description: 'Workspace transactions this process admits at once',
    });
    meter.addBatchObservableCallback(
      result => {
        const total = { active: 0, activeBackground: 0, queued: 0, queuedBackground: 0, limit: 0 };
        for (const reader of admissionReaders) {
          try {
            const reading = reader();
            for (const key of Object.keys(total) as (keyof typeof total)[]) total[key] += reading[key];
          } catch {}
        }
        for (const [state, work, value] of [
          ['active', 'request', total.active - total.activeBackground],
          ['active', 'background', total.activeBackground],
          ['queued', 'request', total.queued],
          ['queued', 'background', total.queuedBackground],
        ] as const)
          result.observe(transactions, value, { ...dimensions, state, work });
        result.observe(limit, total.limit, dimensions);
      },
      [transactions, limit],
    );
  }
  return () => admissionReaders.delete(read);
}

export function recordWorkspaceAdmissionRejection(reason: string, background: boolean) {
  try {
    metrics
      .getMeter(scope)
      .createCounter('cloud_workspace_storage_rejections', {
        description: 'Workspace transactions refused before running',
      })
      .add(1, { ...dimensions, reason, work: background ? 'background' : 'request' });
  } catch {}
}

export const backgroundJobs = [
  'agent-chat-discovery',
  'workspace-export',
  'agent-setup-discovery',
  'conversation-discovery',
  'table-dispatch',
  'system-package-dispatch',
  'workflow-dispatch',
  'provider-dispatch',
  'knowledge-dispatch',
  'knowledge-google-dispatch',
  'knowledge-slack-dispatch',
  'knowledge-github-dispatch',
  'github-body-retention',
  'github-delivery-retention',
  'knowledge-atlassian-dispatch',
  'knowledge-defaults-dispatch',
  'knowledge-keep-dispatch',
  'knowledge-retention-dispatch',
  'skill-import-dispatch',
  'agent-eval-dispatch',
  'google-heartbeat-dispatch',
  'message-dispatch',
  'recommendation-dispatch',
  'chat-latency-scan',
  'workspace-provisioning-dispatch',
  'onboarding-expiry',
  'abuse-expiry',
  'official-skills-sync',
  'mcp-hosted-sweep',
  'conversation-stream-expiry',
  'object-cleanup',
  'table-search',
  'table-names',
  'workflow-soul-sync',
  'audit-delivery',
  'secrets-expiry',
  'invitation-expiry',
  'table-cleanup',
  'email-dispatch',
  'slack-dispatch',
  'inbox-web-push',
  'recommendation-spend-projection',
  'member-profile-dispatch',
  'member-profile-projection',
  'agent-lessons',
  'social-publisher',
  'social-refresh',
  'app-reconcile',
  'app-usage',
  'resource-compute',
  'resource-storage',
  'credit-alerts',
  'row-assignments',
  'chat-recall-delivery',
  'chat-erasure',
] as const;
export type BackgroundJob = (typeof backgroundJobs)[number];

export function inBackgroundJob() {
  return backgroundContext.getStore() !== undefined;
}

export function createBackgroundJob(job: BackgroundJob, intervalSeconds: number) {
  const meter = metrics.getMeter(scope);
  const labels = { ...dimensions, background_job: job };
  const started = Date.now() / 1000;
  let lastCompletion = 0;
  let lastSuccess = 0;
  const expected = meter.createObservableGauge('cloud_background_job_expected');
  const interval = meter.createObservableGauge('cloud_background_job_interval', { unit: 's' });
  const registration = meter.createObservableGauge('cloud_background_job_started_at', { unit: 's' });
  const completion = meter.createObservableGauge('cloud_background_job_last_completion', { unit: 's' });
  const success = meter.createObservableGauge('cloud_background_job_last_success', { unit: 's' });
  const successAge = meter.createObservableGauge('cloud_background_job_success_age', { unit: 's' });
  const instruments = [expected, interval, registration, completion, success, successAge];
  const callback: Parameters<typeof meter.addBatchObservableCallback>[0] = result => {
    result.observe(expected, 1, labels);
    result.observe(interval, intervalSeconds, labels);
    result.observe(registration, started, labels);
    result.observe(completion, lastCompletion, labels);
    result.observe(success, lastSuccess, labels);
    result.observe(successAge, Math.max(0, Date.now() / 1000 - (lastSuccess || started)), labels);
  };
  meter.addBatchObservableCallback(callback, instruments);
  function start() {
    const attributes = { job, entryPoint: 'scheduler' as const, run_id: randomUUID() };
    const span = trace
      .getTracer(scope)
      .startSpan(`job.${job}`, { attributes: { ...attributes, 'build.commit': buildCommit } }, ROOT_CONTEXT);
    const startedAt = performance.now();
    return {
      attributes,
      parent: trace.setSpan(ROOT_CONTEXT, span),
      finish(result: 'success' | 'error', error?: unknown) {
        const outcome = result === 'error' && transientFailure(error) ? 'skipped' : result;
        lastCompletion = Date.now() / 1000;
        if (outcome === 'success') lastSuccess = lastCompletion;
        const seconds = (performance.now() - startedAt) / 1000;
        meter.createCounter('cloud_background_job_runs').add(1, { ...labels, outcome });
        meter.createHistogram('cloud_background_job_duration', { unit: 's' }).record(seconds, { ...labels, outcome });
        span.setAttribute('outcome', outcome);
        if (outcome === 'error') {
          const details = errorAttributes(error);
          span.setAttributes(details);
          span.setStatus({ code: SpanStatusCode.ERROR });
          log('error', 'activity', 'call_failed', {
            operation: `job.${job}`,
            outcome,
            duration_ms: seconds * 1000,
            ...details,
          });
          captureException(error);
        } else if (outcome === 'skipped') {
          const details = errorAttributes(error);
          span.setAttributes(details);
          log('warn', 'activity', 'call_failed', {
            operation: `job.${job}`,
            outcome,
            duration_ms: seconds * 1000,
            ...details,
          });
        }
        span.end();
      },
    };
  }
  return {
    async run<T>(call: () => Promise<T>): Promise<T> {
      const run = start();
      return backgroundContext.run(run.attributes, () =>
        context.with(run.parent, async () => {
          let outcome: 'success' | 'error' = 'error';
          let failure: unknown;
          try {
            const result = await call();
            outcome = 'success';
            return result;
          } catch (error) {
            failure = error;
            throw error;
          } finally {
            run.finish(outcome, failure);
          }
        }),
      );
    },
    runSync<T>(call: () => T): T {
      const run = start();
      return backgroundContext.run(run.attributes, () =>
        context.with(run.parent, () => {
          let outcome: 'success' | 'error' = 'error';
          let failure: unknown;
          try {
            const result = call();
            outcome = 'success';
            return result;
          } catch (error) {
            failure = error;
            throw error;
          } finally {
            run.finish(outcome, failure);
          }
        }),
      );
    },
    close() {
      meter.removeBatchObservableCallback(callback, instruments);
    },
  };
}

export type DependencyProvider = 'google' | 'github' | 'slack' | 'atlassian' | 'social' | 'mcp' | 'email' | 'turnstile';
export type DependencyOperation = 'request' | 'oauth' | 'rpc' | 'send' | 'verify' | 'download';
export type DependencyDiagnostics = {
  endpoint?: DependencyEndpoint;
  expectedStatuses?: readonly number[] | undefined;
};
export async function observeDependency<T>(
  provider: DependencyProvider,
  operation: DependencyOperation,
  call: () => Promise<T>,
  statusOf: (result: T) => number | undefined = () => undefined,
  diagnostics: DependencyDiagnostics = {},
): Promise<T> {
  const attributes = {
    provider,
    operation,
    category: 'dependency',
    ...(diagnostics.endpoint && endpoints.has(diagnostics.endpoint)
      ? { 'dependency.endpoint': diagnostics.endpoint }
      : {}),
  };
  return trace
    .getTracer(scope)
    .startActiveSpan(`dependency.${provider}.${operation}`, { kind: SpanKind.CLIENT, attributes }, async span => {
      const start = performance.now();
      let outcome = 'error';
      let statusClass = 'none';
      let statusCode: number | undefined;
      try {
        const result = await call();
        const status = statusOf(result);
        if (status !== undefined && status >= 100 && status < 600) statusClass = `${Math.floor(status / 100)}xx`;
        if (typeof status === 'number' && safeDiagnosticNumber('http.response.status_code', status)) {
          statusCode = status;
        }
        outcome =
          status !== undefined && status >= 400 && !diagnostics.expectedStatuses?.includes(status)
            ? 'error'
            : 'success';
        return result;
      } finally {
        const seconds = (performance.now() - start) / 1000;
        const labels = { ...dimensions, provider, operation, status_class: statusClass, outcome };
        metrics.getMeter(scope).createCounter('cloud_dependency_requests').add(1, labels);
        metrics.getMeter(scope).createHistogram('cloud_dependency_duration', { unit: 's' }).record(seconds, labels);
        const responseAttributes = statusCode === undefined ? {} : { 'http.response.status_code': statusCode };
        span.setAttributes({ outcome, status_class: statusClass, ...responseAttributes });
        if (outcome === 'error') {
          span.setStatus({ code: SpanStatusCode.ERROR });
          log('warn', 'dependency', 'call_failed', {
            ...attributes,
            ...responseAttributes,
            status_class: statusClass,
            outcome,
            duration_ms: seconds * 1000,
          });
        }
        span.end();
      }
    });
}

const dependencyFetchContext = new AsyncLocalStorage<boolean>();
export function observeFetch(
  provider: DependencyProvider,
  operation: DependencyOperation,
  fetcher: typeof fetch = globalThis.fetch,
  diagnostics: DependencyDiagnostics = {},
): typeof fetch {
  return (input, init) =>
    dependencyFetchContext.getStore()
      ? fetcher(input, init)
      : dependencyFetchContext.run(true, () =>
          observeDependency(
            provider,
            operation,
            () => fetcher(input, init),
            response => response.status,
            diagnostics,
          ),
        );
}

export type ChatStageFailure = { tool?: string; 'source.kinds'?: string; 'error.type'?: string };

export function sourceKinds(sources: readonly { kind: string }[]) {
  return [...new Set(sources.map(source => source.kind))].sort().join(',');
}

export async function observeChatStage<T>(
  phase: ChatStage,
  call: () => Promise<T>,
  attributes: { dispatch_source?: ChatDispatchSource } = {},
  failure?: (error: unknown) => ChatStageFailure,
): Promise<T> {
  const start = performance.now();
  let outcome = 'success';
  let failed: ChatStageFailure = {};
  try {
    return await call();
  } catch (error) {
    outcome = 'error';
    failed = failure?.(error) ?? {};
    throw error;
  } finally {
    const seconds = (performance.now() - start) / 1000;
    metrics
      .getMeter(scope)
      .createHistogram('cloud_chat_stage_duration', { unit: 's' })
      .record(seconds, { ...dimensions, phase, outcome });
    log('info', 'activity', 'call_completed', {
      operation: `chat.${phase}`,
      outcome,
      duration_ms: seconds * 1000,
      ...attributes,
      ...failed,
    });
  }
}

export type ChatDispatchSource = 'send' | 'next' | 'sweep';
export function activeTrace(): { traceId: string; sampled: boolean } | undefined {
  const active = trace.getSpan(context.active())?.spanContext();
  if (!active || !isSpanContextValid(active)) return undefined;
  return { traceId: active.traceId, sampled: (active.traceFlags & TraceFlags.SAMPLED) === TraceFlags.SAMPLED };
}

export async function withChatTurnRoot<T>(source: ChatDispatchSource, call: () => Promise<T>): Promise<T> {
  const parent = trace.getSpan(context.active())?.spanContext();
  const valid = parent !== undefined && isSpanContextValid(parent);
  if (source === 'send' && valid && (parent.traceFlags & TraceFlags.SAMPLED) === TraceFlags.SAMPLED) return call();
  const span = trace.getTracer(scope).startSpan(
    chatTurnSpan,
    {
      attributes: { dispatch_source: source, 'build.commit': buildCommit },
      ...(valid ? { links: [{ context: parent }] } : {}),
    },
    ROOT_CONTEXT,
  );
  try {
    return await context.with(trace.setSpan(ROOT_CONTEXT, span), call);
  } catch (error) {
    span.setAttributes(errorAttributes(error));
    span.setStatus({ code: SpanStatusCode.ERROR });
    throw error;
  } finally {
    span.end();
  }
}
export const chatDispatchReasons = ['undispatched', 'unclaimed', 'retry', 'expired', 'waiting'] as const;
export type ChatDispatchReason = (typeof chatDispatchReasons)[number];
export function recordChatDispatch(
  source: ChatDispatchSource,
  outcome: 'success' | 'error',
  reason: ChatDispatchReason = 'undispatched',
) {
  metrics
    .getMeter(scope)
    .createCounter('cloud_chat_dispatches', { description: 'Reply workflow starts by dispatch path' })
    .add(1, { ...dimensions, dispatch_source: source, dispatch_reason: reason, outcome });
}

export type DispatchSkipper =
  | 'github'
  | 'slack'
  | 'google'
  | 'atlassian'
  | 'defaults'
  | 'knowledge'
  | 'keep-knowledge'
  | 'knowledge-retention';
export function recordDispatchSkip(
  dispatcher: DispatchSkipper,
  reason: 'incompatible_version' | 'updating' = 'incompatible_version',
) {
  metrics
    .getMeter(scope)
    .createCounter('cloud_dispatch_skipped_workspaces', {
      description: 'Workspaces a background dispatcher skipped, by dispatcher and reason',
    })
    .add(1, { ...dimensions, dispatcher, reason });
}

export type ChatModelPurpose = 'reply' | 'completion' | 'title' | 'calendar' | 'compaction';
export type ChatDetailPhase =
  | 'turn'
  | 'send-request'
  | 'send-write'
  | 'actor'
  | 'request'
  | 'resume'
  | 'requester'
  | 'reply-start'
  | 'checkpoint'
  | 'credit-top-up'
  | 'publisher-open'
  | 'feature-flag'
  | 'subagent-pool'
  | 'publisher-close'
  | 'history'
  | 'render'
  | 'context-measure'
  | 'round-prepare'
  | 'catalog'
  | 'tool-preload'
  | 'memory'
  | 'inventory'
  | 'tool-schemas'
  | 'serialize'
  | 'authorize'
  | 'reserve'
  | 'provider'
  | 'response-parse'
  | 'settle'
  | 'decision-parse'
  | 'discovery'
  | 'sandbox-prepare'
  | 'sandbox-inputs'
  | 'sandbox-start'
  | 'sandbox-run'
  | 'sandbox-check'
  | 'sandbox-outputs'
  | 'sandbox-destroy'
  | 'completion-context'
  | 'completion-decision'
  | 'storage-admission'
  | 'storage-credentials'
  | 'storage-pool'
  | 'storage-connect'
  | 'storage-identity'
  | 'storage-fence'
  | 'storage-version'
  | 'storage-operation'
  | 'storage-begin'
  | 'storage-settings'
  | 'storage-commit'
  | 'storage-rollback'
  | 'storage-reset'
  | 'credit-account-lock'
  | 'credit-usage-lock';
type ChatReplyCategory = 'model' | 'tools' | 'db';
type ChatReplySums = Record<ChatReplyCategory, number> & { tools_used: boolean };
export type ChatReplyFinal = {
  status: 'completed' | 'failed' | 'blocked' | 'cancelled';
  wallSeconds: number;
  totalSeconds: number;
  sendSeconds: number | null;
  queueSeconds: number;
  firstTextSeconds: number | null;
  attempts: number;
  errorCode?: string | null | undefined;
  runtime?: ChatReplyRuntime | undefined;
};
export type ChatReplyRuntime = 'chat' | 'slack';
type ChatReplyClock = {
  key: string | undefined;
  since: number;
  active: Record<ChatReplyCategory, number>;
  sums: ChatReplySums;
  final?: ChatReplyFinal | undefined;
  cause?: string | undefined;
  model?: string | undefined;
  requested?: string | undefined;
  billing?: BillingSource | undefined;
  fallback?:
    | {
        from: string;
        to: string;
        fromBilling: BillingSource;
        toBilling: BillingSource;
        reason?: ModelFallbackReason | undefined;
      }
    | undefined;
};
type ChatDatabase = { transactions: number; milliseconds: number };
type ChatMeasurement = {
  counter: { value: number };
  database: ChatDatabase;
  purpose: ChatModelPurpose | 'turn' | 'send';
  sequence?: number;
  reply: ChatReplyClock;
};
const chatMeasurement = new AsyncLocalStorage<ChatMeasurement>();
export const chatReplySegments = ['total', 'first_text', 'send', 'queue', 'model', 'tools', 'db', 'overhead'] as const;
export const chatReplyBuckets = [0.1, 0.25, 0.5, 1, 1.5, 2, 3, 5, 8, 12, 20, 30, 60, 120, 300] as const;

function tickChatReply(clock: ChatReplyClock) {
  const now = performance.now();
  const seconds = (now - clock.since) / 1000;
  clock.since = now;
  if (clock.active.model > 0) clock.sums.model += seconds;
  else if (clock.active.tools > 0) clock.sums.tools += seconds;
  if (clock.active.db > 0) clock.sums.db += seconds;
}

async function inChatReplyCategory<T>(category: ChatReplyCategory | undefined, call: () => Promise<T>) {
  const clock = chatMeasurement.getStore()?.reply;
  if (!clock || !category) return call();
  tickChatReply(clock);
  clock.active[category]++;
  try {
    return await call();
  } finally {
    tickChatReply(clock);
    clock.active[category]--;
  }
}

function chatReplyCategory(phase: ChatDetailPhase): ChatReplyCategory | undefined {
  if (phase === 'provider') return 'model';
  if (
    phase === 'reserve' ||
    phase === 'settle' ||
    phase === 'reply-start' ||
    phase === 'checkpoint' ||
    phase.startsWith('storage-') ||
    phase.startsWith('credit-')
  )
    return 'db';
  return undefined;
}

const chatReplyCarry = new Map<string, ChatReplySums & { at: number }>();
const chatReplyCarryLimit = 1000;
const chatReplyCarryMs = 60 * 60 * 1000;

function carryChatReply(key: string, sums: ChatReplySums) {
  const now = Date.now();
  for (const [stored, value] of chatReplyCarry) {
    if (now - value.at <= chatReplyCarryMs && chatReplyCarry.size < chatReplyCarryLimit) break;
    chatReplyCarry.delete(stored);
  }
  chatReplyCarry.delete(key);
  chatReplyCarry.set(key, { ...sums, at: now });
}

function finishChatReply(clock: ChatReplyClock) {
  tickChatReply(clock);
  const carried = clock.key === undefined ? undefined : chatReplyCarry.get(clock.key);
  const sums: ChatReplySums = {
    model: clock.sums.model + (carried?.model ?? 0),
    tools: clock.sums.tools + (carried?.tools ?? 0),
    db: clock.sums.db + (carried?.db ?? 0),
    tools_used: clock.sums.tools_used || Boolean(carried?.tools_used),
  };
  if (!clock.final) {
    if (clock.key !== undefined && (sums.model || sums.tools || sums.db || sums.tools_used))
      carryChatReply(clock.key, sums);
    return;
  }
  if (clock.key !== undefined) chatReplyCarry.delete(clock.key);
  const { status, totalSeconds: total, sendSeconds, queueSeconds: queue, firstTextSeconds, attempts } = clock.final;
  recordOperationDuration('chat.reply', status, clock.final.wallSeconds);
  const outcome = status === 'completed' ? 'success' : status === 'cancelled' ? 'cancelled' : 'failed';
  const tools = sums.tools_used ? 'yes' : 'no';
  const values: Partial<Record<(typeof chatReplySegments)[number], number>> = {
    total,
    ...(firstTextSeconds === null ? {} : { first_text: firstTextSeconds }),
    ...(sendSeconds === null ? {} : { send: sendSeconds }),
    queue,
    model: sums.model,
    tools: sums.tools,
    db: sums.db,
    overhead: Math.max(0, total - queue - sums.model - sums.tools),
  };
  const histogram = metrics.getMeter(scope).createHistogram('cloud_chat_reply_duration', {
    unit: 's',
    description: 'Chat reply time by segment, recorded once per reply at its final state',
    advice: { explicitBucketBoundaries: [...chatReplyBuckets] },
  });
  const fields: Attributes = {};
  const model = clock.model ?? clock.requested ?? 'unknown';
  const fallback = clock.fallback;
  for (const segment of chatReplySegments) {
    const value = values[segment];
    if (value === undefined) continue;
    histogram.record(value, {
      ...dimensions,
      segment,
      outcome,
      tools,
      ...(segment === 'first_text' ? { 'gen_ai.request.model': model } : {}),
      ...(fallback ? { model_fallback: 'used' } : {}),
    });
    fields[`chat.reply.${segment}_seconds`] = value;
  }
  log('info', 'activity', 'call_completed', {
    operation: 'chat.reply.summary',
    outcome,
    'chat.reply.tools': tools,
    'chat.reply.attempts': attempts,
    'gen_ai.request.model': fallback?.from ?? model,
    ...((fallback?.fromBilling ?? clock.billing) ? { 'billing.source': fallback?.fromBilling ?? clock.billing } : {}),
    ...(fallback
      ? {
          model_fallback: 'used',
          'fallback.model': fallback.to,
          'fallback.billing.source': fallback.toBilling,
          ...(fallback.reason ? { 'fallback.reason': fallback.reason } : {}),
        }
      : {}),
    ...fields,
  });
  if (status === 'failed') recordChatReplyStopped(clock.final.errorCode, clock.final.runtime ?? 'chat', clock.cause);
}

export const chatStopReasons = [
  'context',
  'provider-timeout',
  'provider-error',
  'completion-check',
  'database',
  'credits',
  'other',
] as const;
export type ChatStopReason = (typeof chatStopReasons)[number];
const genericStopCodes = new Set(['attempts-exhausted', 'transient-failure']);
const databaseStopCodes = new Set([
  'closed',
  'queue_full',
  'wait_timeout',
  'caller_left',
  'pool_capacity',
  'stale_credential',
  'incompatible_version',
  'updating',
  'runtime_unavailable',
]);

function stopReasonOf(code: string): ChatStopReason | undefined {
  if (code === 'credits-exhausted' || code === 'credit-limit') return 'credits';
  if (
    code === 'context-limit' ||
    code === 'context_too_long' ||
    code === 'model-context-overflow' ||
    code === 'conversation-context-overflow' ||
    code === 'project-context-too-large' ||
    code.startsWith('compaction-')
  )
    return 'context';
  if (code === 'model-timeout' || code === 'model-transport' || code === 'timeout' || code === 'network')
    return 'provider-timeout';
  if (code === 'model-incomplete-response' || code === 'incomplete_response') return 'completion-check';
  if (
    code.startsWith('model-') ||
    code.startsWith('conversation-model-') ||
    (modelErrorClasses as readonly string[]).includes(code)
  )
    return 'provider-error';
  if (databaseStopCodes.has(code) || /^(08|25|40|53|55|57)[0-9A-Z]{3}$/.test(code)) return 'database';
  return undefined;
}

export function chatStopReason(errorCode: string | null | undefined, cause?: string): ChatStopReason {
  const stored = typeof errorCode === 'string' ? stopReasonOf(errorCode) : undefined;
  if (stored) return stored;
  if ((errorCode == null || genericStopCodes.has(errorCode)) && cause) return stopReasonOf(cause) ?? 'other';
  return 'other';
}

function recordChatReplyStopped(errorCode: string | null | undefined, runtime: ChatReplyRuntime, cause?: string) {
  const reason = chatStopReason(errorCode, cause);
  const code = telemetryErrorCode(errorCode) ?? telemetryErrorCode(cause);
  log('warn', 'activity', 'call_failed', {
    operation: 'chat.reply-stopped',
    outcome: 'failed',
    'chat.stop.reason': reason,
    runtime,
    ...(code ? { 'error.code': code } : {}),
  });
}

export function noteChatReplyCause(code: string | undefined) {
  const clock = chatMeasurement.getStore()?.reply;
  if (clock && code) clock.cause = code;
}

export async function withChatMeasurements<T>(call: () => Promise<T>, reply?: string): Promise<T> {
  if (chatMeasurement.getStore()) return call();
  const clock: ChatReplyClock = {
    key: reply,
    since: performance.now(),
    active: { model: 0, tools: 0, db: 0 },
    sums: { model: 0, tools: 0, db: 0, tools_used: false },
  };
  const database: ChatDatabase = { transactions: 0, milliseconds: 0 };
  return chatMeasurement.run({ counter: { value: 0 }, database, purpose: 'turn', reply: clock }, async () => {
    try {
      return await call();
    } finally {
      recordChatDatabase(database);
      finishChatReply(clock);
    }
  });
}

export async function withChatSendMeasurements<T>(waitedMs: number, call: () => Promise<T>): Promise<T> {
  if (chatMeasurement.getStore()) return call();
  const state: ChatMeasurement = {
    counter: { value: 0 },
    database: { transactions: 0, milliseconds: 0 },
    purpose: 'send',
    reply: {
      key: undefined,
      since: performance.now(),
      active: { model: 0, tools: 0, db: 0 },
      sums: { model: 0, tools: 0, db: 0, tools_used: false },
    },
  };
  finishChatDetail('send-request', state, performance.now() - Math.max(0, waitedMs), 'success');
  return chatMeasurement.run(state, call);
}

export function chatReplyMeasured() {
  const state = chatMeasurement.getStore();
  return state !== undefined && state.purpose !== 'send';
}

export function noteChatReplyFinal(final: ChatReplyFinal) {
  const state = chatMeasurement.getStore();
  if (state) state.reply.final = final;
}

export type ChatReplyTiming = {
  status: ChatReplyFinal['status'];
  requestedAt: Date | null;
  startedAt: Date;
  claimedAt: Date | null;
  finishedAt: Date;
  firstTextSeconds: number | null;
  humanWaitSeconds: number;
  externalWaitSeconds: number;
  inactiveSeconds: number;
  attempts: number;
  errorCode?: string | null | undefined;
  runtime?: ChatReplyRuntime | undefined;
};

export function chatReplyFinal(timing: ChatReplyTiming): ChatReplyFinal {
  const started = timing.startedAt.getTime();
  const sendSeconds = timing.requestedAt === null ? null : Math.max(0, (started - timing.requestedAt.getTime()) / 1000);
  const wall = (timing.finishedAt.getTime() - started) / 1000 + (sendSeconds ?? 0);
  const waits = timing.humanWaitSeconds + timing.externalWaitSeconds + timing.inactiveSeconds;
  const totalSeconds = Math.max(0, wall - waits);
  const afterSave = Math.max(0, totalSeconds - (sendSeconds ?? 0));
  const queued = timing.claimedAt ? (timing.claimedAt.getTime() - started) / 1000 : afterSave;
  return {
    status: timing.status,
    wallSeconds: wall,
    totalSeconds,
    sendSeconds: sendSeconds === null ? null : Math.min(totalSeconds, sendSeconds),
    queueSeconds: Math.min(afterSave, Math.max(0, queued)),
    firstTextSeconds: timing.firstTextSeconds === null ? null : timing.firstTextSeconds + (sendSeconds ?? 0),
    attempts: timing.attempts,
    ...(timing.errorCode === undefined ? {} : { errorCode: timing.errorCode }),
    ...(timing.runtime === undefined ? {} : { runtime: timing.runtime }),
  };
}

export async function guardChatReplyFinal<T>(call: () => Promise<T>): Promise<T> {
  const state = chatMeasurement.getStore();
  if (!state) return call();
  const before = state.reply.final;
  try {
    return await call();
  } catch (error) {
    state.reply.final = before;
    throw error;
  }
}

export function observeChatTool<T>(call: () => Promise<T>): Promise<T> {
  const clock = chatMeasurement.getStore()?.reply;
  if (clock) clock.sums.tools_used = true;
  return inChatReplyCategory('tools', call);
}

type ChatInstruments = { detail: Histogram; dbTransactions: Histogram; dbDuration: Histogram };

const chatInstrumentCache = new WeakMap<MeterProvider, ChatInstruments>();
const chatTracerCache = new WeakMap<TracerProvider, Tracer>();

function chatInstruments(): ChatInstruments {
  const provider = metrics.getMeterProvider();
  let instruments = chatInstrumentCache.get(provider);
  if (!instruments) {
    const meter = provider.getMeter(scope);
    instruments = {
      detail: meter.createHistogram('cloud_chat_detail_duration', { unit: 's' }),
      dbTransactions: meter.createHistogram('cloud_chat_db_transactions'),
      dbDuration: meter.createHistogram('cloud_chat_db_duration', { unit: 's' }),
    };
    chatInstrumentCache.set(provider, instruments);
  }
  return instruments;
}

function chatTracer(): Tracer {
  const provider = trace.getTracerProvider();
  let tracer = chatTracerCache.get(provider);
  if (!tracer) {
    tracer = provider.getTracer(scope);
    chatTracerCache.set(provider, tracer);
  }
  return tracer;
}

function recordChatDatabase(database: ChatDatabase) {
  if (!database.transactions) return;
  const instruments = chatInstruments();
  instruments.dbTransactions.record(database.transactions, dimensions);
  instruments.dbDuration.record(database.milliseconds / 1000, dimensions);
  log('info', 'activity', 'call_completed', {
    operation: 'chat.database',
    'db.transactions': database.transactions,
    duration_ms: database.milliseconds,
  });
}

export async function observeChatTransaction<T>(call: () => Promise<T>): Promise<T> {
  const state = chatMeasurement.getStore();
  if (!state) return call();
  const start = performance.now();
  try {
    return await call();
  } finally {
    state.database.transactions++;
    state.database.milliseconds += performance.now() - start;
  }
}

function chatDetailAttributes(state: ChatMeasurement): Attributes {
  return {
    'chat.purpose': state.purpose,
    ...(state.sequence === undefined ? {} : { 'chat.request.sequence': state.sequence }),
  };
}

const chatDetailLogMs = 1000;

function finishChatDetail(
  phase: ChatDetailPhase,
  state: ChatMeasurement,
  start: number,
  outcome: string,
  details?: ReturnType<typeof errorAttributes>,
) {
  const seconds = (performance.now() - start) / 1000;
  chatInstruments().detail.record(seconds, { ...dimensions, phase, purpose: state.purpose, outcome });
  if (outcome === 'success' && seconds * 1000 < chatDetailLogMs) return;
  log('info', 'activity', 'call_completed', {
    operation: `chat.detail.${phase}`,
    ...chatDetailAttributes(state),
    ...details,
    outcome,
    duration_ms: seconds * 1000,
  });
}

function failChatDetail(span: Span, error: unknown) {
  const details = errorAttributes(error);
  span.setAttributes(details);
  span.setStatus({ code: SpanStatusCode.ERROR });
  return details;
}

function startChatDetailSpan(phase: ChatDetailPhase, state: ChatMeasurement): Span {
  const name = `chat.detail.${phase}`;
  const span = chatTracer().startSpan(name);
  if (span.isRecording())
    span.setAttributes({ operation: name, ...chatDetailAttributes(state), 'build.commit': buildCommit });
  return span;
}

async function runChatDetail<T>(
  phase: ChatDetailPhase,
  state: ChatMeasurement,
  span: Span,
  call: () => Promise<T>,
): Promise<T> {
  const start = performance.now();
  let outcome = 'success';
  let details: ReturnType<typeof errorAttributes> | undefined;
  try {
    return await inChatReplyCategory(chatReplyCategory(phase), call);
  } catch (error) {
    outcome = 'error';
    details = failChatDetail(span, error);
    throw error;
  } finally {
    span.setAttribute('outcome', outcome);
    finishChatDetail(phase, state, start, outcome, details);
    span.end();
  }
}

function runChatDetailSync<T>(phase: ChatDetailPhase, state: ChatMeasurement, span: Span, call: () => T): T {
  const start = performance.now();
  const category = chatReplyCategory(phase);
  if (category) {
    tickChatReply(state.reply);
    state.reply.active[category]++;
  }
  let outcome = 'success';
  let details: ReturnType<typeof errorAttributes> | undefined;
  try {
    return call();
  } catch (error) {
    outcome = 'error';
    details = failChatDetail(span, error);
    throw error;
  } finally {
    if (category) {
      tickChatReply(state.reply);
      state.reply.active[category]--;
    }
    span.setAttribute('outcome', outcome);
    finishChatDetail(phase, state, start, outcome, details);
    span.end();
  }
}

export async function observeChatDetail<T>(phase: ChatDetailPhase, call: () => Promise<T>): Promise<T> {
  const state = chatMeasurement.getStore();
  if (!state) return call();
  const span = startChatDetailSpan(phase, state);
  return context.with(trace.setSpan(context.active(), span), runChatDetail<T>, undefined, phase, state, span, call);
}

export function observeChatDetailSync<T>(phase: ChatDetailPhase, call: () => T): T {
  const state = chatMeasurement.getStore();
  if (!state) return call();
  const span = startChatDetailSpan(phase, state);
  return context.with(trace.setSpan(context.active(), span), runChatDetailSync<T>, undefined, phase, state, span, call);
}

export function withChatModelRequest<T>(purpose: ChatModelPurpose, call: () => Promise<T>): Promise<T> {
  const state = chatMeasurement.getStore();
  if (!state) return call();
  const sequence = ++state.counter.value;
  return chatMeasurement.run(
    { counter: state.counter, database: state.database, purpose, sequence, reply: state.reply },
    async () => {
      let outcome = 'success';
      try {
        return await observeChatDetail('request', call);
      } catch (error) {
        outcome = 'error';
        throw error;
      } finally {
        metrics
          .getMeter(scope)
          .createCounter('cloud_chat_model_requests')
          .add(1, { ...dimensions, purpose, outcome });
      }
    },
  );
}

const chatRequestComponents = [
  'wire',
  'system',
  'messages',
  'tools',
  'reminder',
  'history',
  'completion-evidence',
  'candidate',
] as const;
export function recordChatRequestSizes(sizes: Partial<Record<(typeof chatRequestComponents)[number], number>>) {
  const state = chatMeasurement.getStore();
  if (!state) return;
  const attributes: Attributes = chatDetailAttributes(state);
  for (const component of chatRequestComponents) {
    const bytes = sizes[component];
    if (bytes === undefined) continue;
    if (!Number.isSafeInteger(bytes) || bytes < 0) throw new RangeError('invalid-chat-request-size');
    attributes[`chat.request.${component}_bytes`] = bytes;
    metrics
      .getMeter(scope)
      .createHistogram('cloud_chat_request_size', { unit: 'By' })
      .record(bytes, { ...dimensions, purpose: state.purpose, component });
  }
  log('info', 'inference', 'call_completed', { operation: 'chat.request-size', ...attributes });
}

export type ChatCompletionCheckOutcome = 'skipped_no_tools' | 'done' | 'continue' | 'error' | 'exhausted';
export function recordChatCompletionCheck(outcome: ChatCompletionCheckOutcome, reason?: string) {
  metrics
    .getMeter(scope)
    .createCounter('cloud_chat_completion_checks')
    .add(1, { ...dimensions, outcome });
  log('info', 'inference', 'call_completed', {
    operation: 'chat.completion-check',
    outcome,
    ...(reason ? { 'completion.reason': reason } : {}),
  });
}

const chatAppTurnTools = ['changed_built', 'changed', 'built', 'read', 'none'] as const;
export type ChatAppTurnTools = (typeof chatAppTurnTools)[number];
export function recordChatAppTurn(turn: { tools: ChatAppTurnTools; stateRead: boolean; claimReplaced: boolean }) {
  const attributes = {
    'chat.app.tools': turn.tools,
    'chat.app.state_read': String(turn.stateRead),
    'chat.app.claim_replaced': String(turn.claimReplaced),
  };
  metrics
    .getMeter(scope)
    .createCounter('cloud_chat_app_turns')
    .add(1, { ...dimensions, ...attributes });
  log('info', 'inference', 'call_completed', { operation: 'chat.app-turn', ...attributes });
}

export function recordChatDiscovery(counts: { offered: number; loaded: number; added: number; matched: number }) {
  const state = chatMeasurement.getStore();
  if (!state) return;
  const attributes: Attributes = chatDetailAttributes(state);
  for (const component of ['offered', 'loaded', 'added', 'matched'] as const) {
    const count = counts[component];
    if (!Number.isSafeInteger(count) || count < 0) throw new RangeError('invalid-chat-discovery-count');
    attributes[`chat.discovery.${component}`] = count;
    metrics
      .getMeter(scope)
      .createHistogram('cloud_chat_discovery_schemas')
      .record(count, { ...dimensions, component });
  }
  metrics.getMeter(scope).createCounter('cloud_chat_discoveries').add(1, dimensions);
  log('info', 'inference', 'call_completed', { operation: 'chat.discovery', ...attributes });
}

export type ChatContextCompactionOutcome = 'summarised' | 'stubbed';
export function recordChatContextCompaction(compaction: {
  triggerTokens: number;
  window: number;
  afterTokens: number;
  summarised: number;
  stubbed: number;
  pruned: number;
  outcome: ChatContextCompactionOutcome;
}) {
  const state = chatMeasurement.getStore();
  const attributes: Attributes = state ? chatDetailAttributes(state) : {};
  const counts = {
    trigger_tokens: compaction.triggerTokens,
    window: compaction.window,
    after_tokens: compaction.afterTokens,
    summarised: compaction.summarised,
    stubbed: compaction.stubbed,
    pruned: compaction.pruned,
  };
  for (const [name, count] of Object.entries(counts)) {
    if (!Number.isSafeInteger(count) || count < 0) throw new RangeError('invalid-chat-context-compaction-count');
    attributes[`chat.compaction.${name}`] = count;
  }
  const { outcome } = compaction;
  attributes['chat.compaction.outcome'] = outcome;
  metrics
    .getMeter(scope)
    .createCounter('cloud_chat_context_compactions')
    .add(1, { ...dimensions, outcome });
  metrics
    .getMeter(scope)
    .createHistogram('cloud_chat_context_compaction_ratio')
    .record(compaction.window ? compaction.afterTokens / compaction.window : 0, { ...dimensions, outcome });
  log('info', 'inference', 'call_completed', { operation: 'chat.context-compaction', ...attributes });
}

export const chatLatencyPhases = [
  'wall',
  'active',
  'queue',
  'processing',
  'human-wait',
  'external-wait',
  'first-text',
  'dispatch',
  'worker-start',
] as const;
export const chatLatencyBounds = [1, 2, 5, 10, 30, 60, 120, 300, 900, Infinity] as const;
export const chatLatencyStates = [
  'queued',
  'processing',
  'human-wait',
  'external-wait',
  'reconciling',
  'failed',
  'completed',
  'cancelled',
  'blocked',
] as const;
export const chatLatencyAlerts = ['queue', 'first-text', 'active'] as const;
export type ChatLatencySnapshot = {
  publication: { buckets: number[]; count: number; total: number };
  durations: { phase: (typeof chatLatencyPhases)[number]; buckets: number[]; count: number; total: number }[];
  states: { state: (typeof chatLatencyStates)[number]; count: number }[];
  oldest: { phase: (typeof chatLatencyAlerts)[number]; seconds: number }[];
  slow: { phase: (typeof chatLatencyAlerts)[number]; at: number }[];
  attempts: number;
};

export function createChatLatencyMetrics() {
  let latest: { snapshot: ChatLatencySnapshot; at: number } | undefined;
  const meter = metrics.getMeter(scope);
  const buckets = meter.createObservableGauge('cloud_chat_latency_window_bucket', {
    description: 'Cumulative duration buckets over the last 24 hours; use histogram_quantile without rate',
  });
  const counts = meter.createObservableGauge('cloud_chat_latency_window_count');
  const totals = meter.createObservableGauge('cloud_chat_latency_window_sum', { unit: 's' });
  const states = meter.createObservableGauge('cloud_chat_turns_window');
  const oldest = meter.createObservableGauge('cloud_chat_oldest', { unit: 's' });
  const slow = meter.createObservableGauge('cloud_chat_slow_last_seen', { unit: 's' });
  const attempts = meter.createObservableGauge('cloud_chat_attempts_window');
  const freshness = meter.createObservableGauge('cloud_chat_scan_completed', { unit: 's' });
  const publicationBuckets = meter.createObservableGauge('table_publication_window_bucket', {
    description:
      'Approval to last completed table in seconds, proposals completed in the last 24 hours; query without rate',
  });
  const publicationCount = meter.createObservableGauge('table_publication_window_count');
  const publicationTotal = meter.createObservableGauge('table_publication_window_sum', { unit: 's' });
  const instruments = [
    buckets,
    counts,
    totals,
    states,
    oldest,
    slow,
    attempts,
    freshness,
    publicationBuckets,
    publicationCount,
    publicationTotal,
  ];
  const callback: Parameters<typeof meter.addBatchObservableCallback>[0] = result => {
    if (!latest) return;
    const { snapshot, at } = latest;
    result.observe(freshness, at, dimensions);
    for (const [index, bound] of chatLatencyBounds.entries())
      result.observe(publicationBuckets, snapshot.publication.buckets[index]!, {
        ...dimensions,
        le: Number.isFinite(bound) ? String(bound) : '+Inf',
      });
    result.observe(publicationCount, snapshot.publication.count, dimensions);
    result.observe(publicationTotal, snapshot.publication.total, dimensions);
    for (const item of snapshot.durations) {
      for (const [index, bound] of chatLatencyBounds.entries())
        result.observe(buckets, item.buckets[index]!, {
          ...dimensions,
          phase: item.phase,
          le: Number.isFinite(bound) ? String(bound) : '+Inf',
        });
      result.observe(counts, item.count, { ...dimensions, phase: item.phase });
      result.observe(totals, item.total, { ...dimensions, phase: item.phase });
    }
    for (const item of snapshot.states) result.observe(states, item.count, { ...dimensions, status: item.state });
    for (const item of snapshot.oldest) result.observe(oldest, item.seconds, { ...dimensions, phase: item.phase });
    for (const item of snapshot.slow) result.observe(slow, item.at, { ...dimensions, phase: item.phase });
    result.observe(attempts, snapshot.attempts, dimensions);
  };
  meter.addBatchObservableCallback(callback, instruments);
  return {
    publish(snapshot: ChatLatencySnapshot) {
      latest = { snapshot, at: Date.now() / 1000 };
    },
    close() {
      meter.removeBatchObservableCallback(callback, instruments);
    },
  };
}

export async function observeCall<T>(
  category: 'dependency' | 'activity',
  operation: string,
  call: () => Promise<T>,
): Promise<T> {
  return trace
    .getTracer(scope)
    .startActiveSpan(operation, { attributes: { category, operation, 'build.commit': buildCommit } }, async span => {
      const start = performance.now();
      let outcome = 'success';
      try {
        return await call();
      } catch (error) {
        outcome = 'error';
        const details = errorAttributes(error);
        span.setAttributes(details);
        span.setStatus({ code: SpanStatusCode.ERROR });
        log('error', category, 'call_failed', { operation, ...details });
        throw error;
      } finally {
        span.setAttribute('outcome', outcome);
        callMetrics(category, operation, outcome, (performance.now() - start) / 1000);
        span.end();
      }
    });
}

export async function observeMedia<T>(
  operation: 'media.recognize' | 'media.deliver',
  attributes: MediaAttributes,
  call: (record: (values: MediaAttributes) => void) => Promise<T>,
): Promise<T> {
  return trace
    .getTracer(scope)
    .startActiveSpan(
      operation,
      { attributes: { category: 'activity', operation, ...attributes, 'build.commit': buildCommit } },
      async span => {
        const start = performance.now();
        const media: MediaAttributes = { ...attributes };
        let outcome = 'success';
        try {
          return await call(values => {
            Object.assign(media, values);
            span.setAttributes(values);
          });
        } catch (error) {
          outcome = 'error';
          const details = errorAttributes(error);
          span.setAttributes(details);
          span.setStatus({ code: SpanStatusCode.ERROR });
          log('error', 'activity', 'call_failed', { operation, ...media, ...details });
          throw error;
        } finally {
          span.setAttribute('outcome', outcome);
          callMetrics('activity', operation, outcome, (performance.now() - start) / 1000, {
            ...(media['media.kind'] ? { 'media.kind': media['media.kind'] } : {}),
            ...(media['media.outcome'] ? { 'media.outcome': media['media.outcome'] } : {}),
          });
          span.end();
        }
      },
    );
}

export type ToolRuntime = 'chat' | 'task' | 'slack' | 'agent';
export type ToolOutcome = 'success' | 'error' | 'result_error' | 'waiting' | 'blocked' | 'stopped';
const endedReplyCodes: ReadonlySet<string | undefined> = new Set(['reply-stopped', 'turn-superseded']);
export type ToolObservation = {
  outcome: ToolOutcome;
  errorCode?: unknown;
  errorType?: string;
  issues?: unknown;
  reason?: string;
  expected?: boolean;
};

const loggedToolFailures = new WeakSet<object>();
export function toolFailureLogged(error: unknown) {
  return typeof error === 'object' && error !== null && loggedToolFailures.has(error);
}

function issueCodes(error: unknown) {
  if (!(error instanceof Error) || error.name !== 'ZodError' || !('issues' in error)) return undefined;
  return issueList(error.issues);
}

function issueList(issues: unknown) {
  if (!Array.isArray(issues)) return undefined;
  return issues
    .slice(0, 20)
    .map(
      (issue: { path?: unknown; code?: unknown }) =>
        `${Array.isArray(issue.path) ? issue.path.join('.') : ''}:${String(issue.code)}`,
    );
}

export async function observeTool<T>(
  tool: string,
  runtime: ToolRuntime,
  call: () => Promise<T>,
  outcomeOf: (result: T) => ToolOutcome | ToolObservation = () => 'success',
): Promise<T> {
  const attributes = { tool, runtime, category: 'tool', operation: tool };
  return trace
    .getTracer(scope)
    .startActiveSpan(tool, { attributes: { ...attributes, 'build.commit': buildCommit } }, async span => {
      const start = performance.now();
      let outcome: ToolOutcome = 'error';
      let failure: string | undefined;
      let errorCode: string | undefined;
      let issues: string[] | undefined;
      let reason: string | undefined;
      let expected = false;
      let details: Partial<ReturnType<typeof errorAttributes>> = {};
      let lockUpgradeRetry = false;
      try {
        const result = await call();
        const observation = outcomeOf(result);
        outcome = typeof observation === 'string' ? observation : observation.outcome;
        if (typeof observation !== 'string') {
          errorCode = telemetryErrorCode(observation.errorCode);
          if (outcome === 'result_error') issues = issueList(observation.issues);
          reason = observation.reason;
          expected = outcome === 'result_error' && observation.expected === true;
          if (observation.errorType !== undefined)
            failure = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(observation.errorType) ? observation.errorType : 'Error';
        }
        return result;
      } catch (error) {
        if (
          typeof error === 'object' &&
          error !== null &&
          (error as { code?: unknown }).code === 'authorization-lock-upgrade'
        ) {
          lockUpgradeRetry = true;
          throw error;
        }
        details = errorAttributes(error);
        failure = details['error.type'];
        issues = issueCodes(error);
        if (typeof error === 'object' && error !== null) loggedToolFailures.add(error);
        errorCode = details['error.code'];
        if (endedReplyCodes.has(errorCode)) outcome = 'stopped';
        span.setAttributes(details);
        throw error;
      } finally {
        if (lockUpgradeRetry) {
          span.setAttribute('outcome', 'retry');
          span.end();
        } else {
          const failed = outcome === 'error' || outcome === 'result_error' || outcome === 'blocked';
          const seconds = (performance.now() - start) / 1000;
          if (failed) {
            errorCode ??= 'unclassified';
            if (outcome === 'result_error') failure ??= errorCode;
            span.setStatus({ code: SpanStatusCode.ERROR });
            span.setAttribute('error.code', errorCode);
            metrics
              .getMeter(scope)
              .createCounter('cloud_tool_failures')
              .add(1, { ...dimensions, tool, runtime, outcome, error_code: errorCode });
          }
          span.setAttribute('outcome', outcome);
          callMetrics('tool', tool, outcome, seconds, { tool, runtime });
          log(failed ? (expected ? 'warn' : 'error') : 'info', 'tool', failed ? 'call_failed' : 'call_completed', {
            ...attributes,
            ...details,
            outcome,
            duration_ms: seconds * 1000,
            ...(failed ? { 'error.code': errorCode } : {}),
            ...(failure ? { 'error.type': failure } : {}),
            ...(issues ? { 'error.issues': issues } : {}),
            ...(failed && reason ? { 'error.reason': reason } : {}),
          });
          span.end();
        }
      }
    });
}

export function recordTitleGeneration(outcome: TitleGenerationOutcome, seconds: number, errorCode?: string) {
  callMetrics('activity', 'chat.title', outcome, seconds);
  const failed = outcome === 'failed' || outcome === 'timeout';
  log(failed ? 'warn' : 'info', 'activity', failed ? 'call_failed' : 'call_completed', {
    operation: 'chat.title',
    title_generation: outcome,
    duration_ms: Math.round(seconds * 1000),
    ...(failed ? { 'error.code': telemetryErrorCode(errorCode) ?? 'model-request-failed' } : {}),
  });
}

export function recordSubagent(
  kind: 'saved' | 'helper',
  outcome: 'done' | 'failed' | 'timed-out' | 'stopped',
  seconds: number,
  credits: number,
) {
  const attributes = { 'subagent.kind': kind };
  callMetrics('activity', 'chat.subagent', outcome, seconds, attributes);
  metrics
    .getMeter(scope)
    .createCounter('cloud_chat_subagent_credits', { description: 'Credits spent by chat sub-agents' })
    .add(Math.max(0, credits), { ...dimensions, ...attributes, outcome });
  log(outcome === 'failed' ? 'warn' : 'info', 'activity', outcome === 'failed' ? 'call_failed' : 'call_completed', {
    operation: 'chat.subagent',
    ...attributes,
    outcome,
    duration_ms: Math.round(seconds * 1000),
  });
}

export type TaskFailure = { code: string; taskId: string; error?: unknown; check?: string };

export function recordTaskTransition(status: 'started' | 'paused' | 'failed' | 'completed', failure?: TaskFailure) {
  const failureCode =
    status === 'failed' ? (failure && safeFailureCode(failure.code) ? failure.code : 'unknown') : undefined;
  const attributes = { runtime: 'task', status, ...(failureCode ? { failure_code: failureCode } : {}) };
  metrics
    .getMeter(scope)
    .createCounter('cloud_agent_task_transitions')
    .add(1, { ...dimensions, ...attributes });
  if (!failureCode) {
    log('info', 'task', 'task_status_changed', attributes);
    return;
  }
  const details = {
    ...(failure?.error === undefined ? { 'error.type': 'unknown' } : errorAttributes(failure.error)),
    ...(failure?.check ? { 'error.code': failure.check } : {}),
  };
  const span = trace.getActiveSpan();
  span?.setAttributes({ failure_code: failureCode, ...details });
  span?.recordException({ name: details['error.type'], message: failureCode });
  span?.setStatus({ code: SpanStatusCode.ERROR });
  log('error', 'task', 'task_status_changed', {
    ...attributes,
    ...details,
    ...(failure ? { 'task.id': failure.taskId } : {}),
    ...(failure?.error instanceof Error ? { 'error.site': errorSite(failure.error) } : {}),
  });
}

export function startHttp(method: string, route: string, options: { alwaysSample?: boolean } = {}) {
  const safeMethod = /^(GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS|TRACE|CONNECT)$/.test(method) ? method : '_OTHER';
  const attributes = { 'http.request.method': safeMethod, 'http.route': route, 'build.commit': buildCommit };
  const span = trace
    .getTracer(scope)
    .startSpan(
      `${safeMethod} ${route}`,
      { kind: SpanKind.SERVER, attributes },
      options.alwaysSample ? alwaysSample(ROOT_CONTEXT) : ROOT_CONTEXT,
    );
  const spanContext = trace.setSpan(ROOT_CONTEXT, span);
  const start = performance.now();
  let finished = false;
  return {
    context: spanContext,
    finish(status: number, aborted = false, code?: unknown, error?: unknown) {
      if (finished) return;
      finished = true;
      context.with(spanContext, () => {
        const seconds = (performance.now() - start) / 1000;
        const outcome = aborted ? 'aborted' : status >= 500 ? 'error' : 'success';
        const details: Partial<ReturnType<typeof errorAttributes>> =
          !aborted && status >= 500 && error !== undefined ? errorAttributes(error) : {};
        const errorCode = aborted
          ? 'request-aborted'
          : status >= 400
            ? (details['error.code'] ?? telemetryErrorCode(code) ?? 'unclassified')
            : undefined;
        span.setAttributes(details);
        const labels = {
          ...dimensions,
          method: safeMethod,
          route,
          status_code: String(status),
          status_class: `${Math.floor(status / 100)}xx`,
        };
        const meter = metrics.getMeter(scope);
        meter.createCounter('cloud_http_requests').add(1, labels);
        meter.createHistogram('cloud_http_request_duration', { unit: 's' }).record(seconds, labels);
        if (errorCode) {
          meter.createCounter('cloud_http_errors').add(1, { ...labels, error_code: errorCode });
          span.setAttribute('error.code', errorCode);
        }
        callMetrics('http', route, outcome, seconds, labels);
        span.setAttribute('http.response.status_code', status);
        if (status >= 500 || aborted) span.setStatus({ code: SpanStatusCode.ERROR });
        if (!route.startsWith('/v1/health') || status >= 400 || aborted) {
          log(
            aborted ? 'warn' : status >= 500 ? 'error' : status >= 400 ? 'warn' : 'info',
            'http',
            aborted ? 'request_aborted' : 'request_completed',
            {
              ...attributes,
              ...details,
              'http.response.status_code': status,
              duration_ms: seconds * 1000,
              ...(errorCode ? { 'error.code': errorCode } : {}),
            },
          );
        }
        span.end();
      });
    },
  };
}

export function captureException(error: unknown, distinctId?: string) {
  reportError(error, distinctId);
}

export function captureEvent(
  event: string,
  distinctId: string,
  properties: Record<string, unknown> = {},
  groups?: Record<string, string>,
) {
  captureAnalytics({ event, distinctId, properties, ...(groups ? { groups } : {}) });
}

export function trackEvent<E extends AnalyticsEventName>(
  event: E,
  actor: { readonly userId?: string | null; readonly workspaceId?: string | null },
  properties: AnalyticsEventProperties<E> = {} as AnalyticsEventProperties<E>,
) {
  const distinctId = actor.userId || (actor.workspaceId ? `workspace:${actor.workspaceId}` : undefined);
  if (!distinctId || !isAnalyticsEvent(event)) return;
  captureAnalytics({
    event,
    distinctId,
    properties: {
      ...analyticsEventProperties(event, properties as Record<string, unknown>),
      ...(actor.workspaceId ? { workspace_id: actor.workspaceId } : {}),
    },
    ...(actor.workspaceId ? { groups: { workspace: actor.workspaceId } } : {}),
  });
}

export function identifyWorkspace(workspace: {
  readonly id: string;
  readonly name?: string;
  readonly slug?: string;
  readonly createdAt?: string | Date;
}) {
  const createdAt = workspace.createdAt instanceof Date ? workspace.createdAt.toISOString() : workspace.createdAt;
  identifyAnalyticsGroup({
    type: 'workspace',
    key: workspace.id,
    properties: {
      ...(workspace.name !== undefined && { name: workspace.name }),
      ...(workspace.slug !== undefined && { slug: workspace.slug }),
      ...(createdAt !== undefined && { created_at: createdAt }),
    },
  });
}

export function identifyUser(user: { readonly id: string; readonly email?: string | null }) {
  const domain = emailDomain(user.email ?? undefined);
  identifyAnalyticsPerson({ distinctId: user.id, properties: { ...(domain && { email_domain: domain }) } });
}

const flagFailure = (operation: string) => (error: unknown) =>
  log('warn', 'dependency', 'call_failed', { operation, outcome: 'fallback', ...errorAttributes(error) });

function contextFor(
  scope: FeatureFlagScope,
  user: FlagUserInput | null,
  workspace: FlagWorkspaceInput | undefined,
  onError = flagFailure('feature-flag.subject'),
) {
  if (scope === 'global') return Promise.resolve({});
  return resolveFlagContext(scope === 'user' ? (user ?? undefined) : undefined, workspace, onError);
}

export async function isFeatureEnabled(
  flag: FeatureFlag,
  user: FlagUserInput | null,
  workspace?: FlagWorkspaceInput,
  env: NodeJS.ProcessEnv = process.env,
) {
  return (await featureFlagAnswer(flag, user, workspace, env)).enabled;
}

export async function featureFlagAnswer(
  flag: FeatureFlag,
  user: FlagUserInput | null,
  workspace?: FlagWorkspaceInput,
  env: NodeJS.ProcessEnv = process.env,
): Promise<{ readonly enabled: boolean; readonly fromProvider: boolean }> {
  if (!isFeatureFlag(flag)) return { enabled: false, fromProvider: false };
  const provider = flagProvider();
  if (provider) {
    const { scope } = featureFlags[flag];
    let resolved = true;
    const subject = flagSubject(
      scope,
      await contextFor(scope, user, workspace, error => {
        resolved = false;
        flagFailure('feature-flag.subject')(error);
      }),
    );
    if (subject) {
      try {
        const answer = await provider.isEnabled(flag, subject);
        if (typeof answer === 'boolean') return { enabled: answer, fromProvider: resolved };
      } catch (error) {
        flagFailure(`feature-flag.${flag}`)(error);
      }
    }
  }
  return { enabled: configuredFeatureFlag(flag, env), fromProvider: false };
}

export async function featureFlagsEnabled(
  requested: readonly FeatureFlag[],
  user: FlagUserInput | null,
  workspace?: FlagWorkspaceInput,
  env: NodeJS.ProcessEnv = process.env,
): Promise<Map<FeatureFlag, boolean>> {
  const valid = [...new Set(requested.filter(isFeatureFlag))];
  const answers = new Map<FeatureFlag, boolean>();
  if (!valid.length) return answers;
  const provider = flagProvider();
  if (provider) {
    const scopes = [...new Set(valid.map(flag => featureFlags[flag].scope))];
    await Promise.all(
      scopes.map(async scope => {
        const flags = valid.filter(flag => featureFlags[flag].scope === scope);
        const subject = flagSubject(scope, await contextFor(scope, user, workspace));
        if (!subject) return;
        const evaluate = provider.evaluateMany
          ? async () => {
              try {
                return await provider.evaluateMany!(flags, subject);
              } catch (error) {
                flagFailure('feature-flag.snapshot')(error);
                return {};
              }
            }
          : async () =>
              Object.fromEntries(
                await Promise.all(
                  flags.map(async flag => {
                    try {
                      return [flag, await provider.isEnabled(flag, subject)] as const;
                    } catch (error) {
                      flagFailure(`feature-flag.${flag}`)(error);
                      return [flag, undefined] as const;
                    }
                  }),
                ),
              );
        const result = await evaluate();
        for (const flag of flags) {
          const answer = Object.hasOwn(result, flag) ? result[flag] : undefined;
          if (typeof answer === 'boolean') answers.set(flag, answer);
        }
      }),
    );
  }
  return new Map(valid.map(flag => [flag, answers.get(flag) ?? configuredFeatureFlag(flag, env)]));
}

export async function featureFlagSnapshot(
  user: FlagUserInput,
  workspace?: FlagWorkspaceInput,
  env: NodeJS.ProcessEnv = process.env,
): Promise<FeatureFlagSnapshot> {
  const answers = await featureFlagsEnabled(featureFlagNames, user, workspace, env);
  return Object.fromEntries(answers) as FeatureFlagSnapshot;
}

export function recordModelFallback(
  outcome: ModelFallbackOutcome,
  primary: { provider: string; model: string; errorClass: string },
  fallback?: { provider: string; model: string },
  reason?: ModelFallbackReason,
) {
  const labels = {
    ...dimensions,
    'gen_ai.provider.name': primary.provider,
    'gen_ai.request.model': primary.model,
    'billing.source': billingSource(primary.provider),
    ...(telemetryErrorCode(primary.errorClass) ? { 'error.type': primary.errorClass } : {}),
    model_fallback: outcome,
    ...(fallback
      ? {
          'fallback.provider': fallback.provider,
          'fallback.model': fallback.model,
          'fallback.billing.source': billingSource(fallback.provider),
        }
      : {}),
  };
  const measured = chatMeasurement.getStore();
  if (outcome === 'used' && fallback && measured?.purpose === 'reply')
    measured.reply.fallback = {
      from: primary.model,
      to: fallback.model,
      fromBilling: billingSource(primary.provider),
      toBilling: billingSource(fallback.provider),
      ...(reason ? { reason } : {}),
    };
  try {
    metrics
      .getMeter(scope)
      .createCounter('gen_ai_model_fallback', { description: 'Fallback decisions after a failed model call' })
      .add(1, labels);
  } catch {}
  log(outcome === 'used' ? 'warn' : outcome === 'failed' ? 'error' : 'info', 'inference', 'call_completed', {
    operation: 'chat.model-fallback',
    ...labels,
    ...(reason ? { 'fallback.reason': reason } : {}),
  });
}

export function withTelemetryContext<T>(parent: Context, call: () => T): T {
  return context.with(parent, call);
}

export async function observeInference<T>(
  model: { provider: string; model: string; operation: 'chat' | 'embeddings' | 'image_generation' },
  call: (report: {
    media: (values: MediaAttributes) => void;
    firstToken: () => void;
    usage: (input: number, output: number) => void;
    usageUnknown: (reason: ModelUsageUnknownReason, providerUsage?: unknown) => void;
    error: (error?: unknown) => void;
  }) => Promise<T>,
): Promise<T> {
  const attributes = {
    'gen_ai.provider.name': model.provider,
    'gen_ai.request.model': model.model,
    'gen_ai.operation.name': model.operation,
  };
  const measured = chatMeasurement.getStore();
  const reply = model.operation === 'chat' && measured?.purpose === 'reply' ? measured.reply : undefined;
  if (reply && reply.requested === undefined) {
    reply.requested = model.model;
    reply.billing ??= billingSource(model.provider);
  }
  return trace
    .getTracer(scope)
    .startActiveSpan(
      `${model.operation} ${model.model}`,
      { kind: SpanKind.CLIENT, attributes: { ...attributes, 'build.commit': buildCommit } },
      async span => {
        const start = performance.now();
        let outcome = 'success';
        let firstToken = false;
        let usage: { input: number; output: number } | undefined;
        let unknownUsage: { reason: ModelUsageUnknownReason; shape: string | undefined } | undefined;
        const meter = metrics.getMeter(scope);
        let failure: unknown;
        const fail = (error?: unknown) => {
          outcome = 'error';
          if (error !== undefined && failure === undefined) failure = error;
        };
        let errorType: string | undefined;
        const media: MediaAttributes = {};
        const finishFailure = () => {
          if (outcome !== 'error') return;
          const details = failure === undefined ? { 'error.type': 'unknown' } : errorAttributes(failure);
          const diagnostics = modelCallDiagnostics(failure);
          const spanDetails: Attributes = {
            ...details,
            ...(diagnostics
              ? {
                  'error.code': diagnostics.errorClass,
                  'error.type': diagnostics.errorClass,
                  output_started: diagnostics.outputStarted,
                  ...(diagnostics.status === undefined ? {} : { 'http.response.status_code': diagnostics.status }),
                }
              : {}),
          };
          errorType = String(spanDetails['error.code'] ?? spanDetails['error.type']);
          span.setAttributes(spanDetails);
          span.setStatus({ code: SpanStatusCode.ERROR });
          log('error', 'inference', 'call_failed', {
            ...attributes,
            ...media,
            ...spanDetails,
            ...(diagnostics?.providerCode ? { 'provider.error_code': diagnostics.providerCode } : {}),
            ...(diagnostics?.providerRequestId ? { 'provider.request_id': diagnostics.providerRequestId } : {}),
            ...(diagnostics?.providerMessage ? { 'provider.error_message': diagnostics.providerMessage } : {}),
            ...(diagnostics?.rejection ? { 'response.rejection': diagnostics.rejection } : {}),
            ...(diagnostics?.finishReason ? { 'response.finish_reason': diagnostics.finishReason } : {}),
            ...(diagnostics?.stream
              ? {
                  'stream.events': diagnostics.stream.events,
                  ...(diagnostics.stream.lastEvent ? { 'stream.last_event': diagnostics.stream.lastEvent } : {}),
                  ...(diagnostics.stream.readError ? { 'stream.read_error': diagnostics.stream.readError } : {}),
                  ...(diagnostics.stream.eventError ? { 'stream.event_error': diagnostics.stream.eventError } : {}),
                  ...(diagnostics.stream.bytes === undefined ? {} : { 'stream.bytes': diagnostics.stream.bytes }),
                  ...(diagnostics.stream.contentType ? { 'stream.content_type': diagnostics.stream.contentType } : {}),
                  ...(diagnostics.stream.processingMs
                    ? { 'stream.processing_ms': diagnostics.stream.processingMs }
                    : {}),
                  ...(diagnostics.stream.edgeRequestId
                    ? { 'stream.edge_request_id': diagnostics.stream.edgeRequestId }
                    : {}),
                  ...(diagnostics.stream.bodyPreview ? { 'stream.body_preview': diagnostics.stream.bodyPreview } : {}),
                }
              : {}),
          });
        };
        try {
          return await call({
            media(values) {
              Object.assign(media, values);
              span.setAttributes(values);
            },
            firstToken() {
              if (firstToken) return;
              firstToken = true;
              if (reply && reply.model === undefined) {
                reply.model = model.model;
                reply.billing = billingSource(model.provider);
              }
              meter
                .createHistogram('gen_ai_client_time_to_first_token', { unit: 's' })
                .record((performance.now() - start) / 1000, { ...dimensions, ...attributes });
            },
            usage(input, output) {
              if (Number.isSafeInteger(input) && input >= 0 && Number.isSafeInteger(output) && output >= 0)
                usage = { input, output };
            },
            usageUnknown(reason, providerUsage) {
              unknownUsage = { reason, shape: usageShape(providerUsage) };
            },
            error: fail,
          });
        } catch (error) {
          fail(error);
          throw error;
        } finally {
          const seconds = (performance.now() - start) / 1000;
          finishFailure();
          const labels = {
            ...dimensions,
            ...attributes,
            outcome,
            ...(errorType && telemetryErrorCode(errorType) ? { 'error.type': errorType } : {}),
          };
          callMetrics('inference', model.operation, outcome, seconds, attributes);
          meter.createHistogram('gen_ai_client_operation_duration', { unit: 's' }).record(seconds, labels);
          if (usage) {
            const tokens = meter.createCounter('gen_ai_client_tokens');
            tokens.add(usage.input, { ...labels, token_type: 'input' });
            tokens.add(usage.output, { ...labels, token_type: 'output' });
            span.setAttributes({
              'gen_ai.usage.input_tokens': usage.input,
              'gen_ai.usage.output_tokens': usage.output,
            });
          }
          if (model.operation === 'chat' && outcome === 'success') {
            const reported = usage !== undefined;
            try {
              meter
                .createCounter('gen_ai_model_usage', {
                  description: 'Successful model calls by whether the provider reported readable token usage',
                })
                .add(1, { ...labels, model_usage: reported ? 'reported' : 'unknown' });
            } catch {}
            if (!reported)
              log('warn', 'inference', 'call_failed', {
                ...attributes,
                operation: 'chat.model-usage',
                'error.type': 'usage-unknown',
                model_usage: 'unknown',
                'usage.unknown_reason': unknownUsage?.reason ?? 'missing',
                ...(unknownUsage?.shape ? { 'usage.shape': unknownUsage.shape } : {}),
              });
          }
          span.setAttribute('outcome', outcome);
          const { traceId, spanId } = span.spanContext();
          captureAnalytics({
            event: model.operation === 'embeddings' ? '$ai_embedding' : '$ai_generation',
            distinctId: traceId,
            properties: {
              $process_person_profile: false,
              $ai_trace_id: traceId,
              $ai_span_id: spanId,
              $ai_provider: model.provider,
              $ai_model: model.model,
              $ai_latency: seconds,
              $ai_is_error: outcome === 'error',
              ...(usage ? { $ai_input_tokens: usage.input, $ai_output_tokens: usage.output } : {}),
              service: dimensions.service,
              service_version: dimensions.service_version,
            },
          });
          span.end();
        }
      },
    );
}
