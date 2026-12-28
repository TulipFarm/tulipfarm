import { modelErrorClass, modelErrorClasses } from './model-errors.ts';

const codes = new Set<string>([
  'execution-outcome-unknown',
  'deadline',
  'interrupted',
  'output-limit',
  'invalid-output',
  'closed',
  'queue_full',
  'wait_timeout',
  'caller_left',
  'pool_capacity',
  'stale_credential',
  'incompatible_version',
  'updating',
  'runtime_unavailable',
  'catalog-http',
  'catalog-response',
  'catalog-byte-limit',
  'catalog-invalid-schema',
  'network-failed',
  'address-denied',
  'access-denied',
  'mcp-egress-denied',
  'investigation-boundary-denied',
  'turn-superseded',
  'reply-stopped',
  'github-chat-unsupported',
  'unauthorized',
  'forbidden',
  'not-found',
  'invalid-input',
  'invalid-request',
  'validation-error',
  'rate-limit',
  'rate-limited',
  'too-many-requests',
  'internal-error',
  'service-unavailable',
  'request-aborted',
  'timeout',
  'conflict',
  'disabled',
  'expired',
  'failed',
  'error',
  'blocked',
  'rejected',
  'cancelled',
  'outcome-unknown',
  'unknown',
  'tool-failed',
  'tool-limit',
  'limit',
  'limit-reached',
  'credit-limit',
  'context-limit',
  'attempts-exhausted',
  'transient-failure',
  'reply-interrupted',
  'worker-restart',
  'tool-unavailable',
  'credits-exhausted',
  'credits-unavailable',
  'project-context-too-large',
  'skill-unavailable',
  'table-creation-failed',
  'table-creation-receipt-unattributed',
  'table-creation-owner-changed',
  'table-creation-definition-changed',
  'table-creation-generation-superseded',
  'table-creation-xmin-mismatch',
  'table-activation-unavailable',
  'compaction-paused',
  'compaction-unavailable',
  'compaction-not-found',
  'plan-budget',
  'task-limit',
  'delegation-depth',
  'delegation-limit',
  'continuation-conflict',
  'idempotency-conflict',
  'version-conflict',
  'generation-conflict',
  'record-conflict',
  'draft-stale',
  'stale-revision',
  'invalid-query',
  'approval-required',
  'review-required',
  'approval-pending',
  'batch-required',
  'rows-already-added',
  'import-file-failed',
  'import-paste-failed',
  'empty-paste',
  'table-not-found',
  'no-change',
  'invalid-name',
  'invalid-move',
  'subject-not-found',
  'file-not-found',
  'attachment-unknown',
  'invalid-selection',
  'invalid-header',
  'duplicate-header',
  'malformed-row',
  'invalid-value',
  'unsupported-cell',
  'malformed-file',
  'byte-limit',
  'row-limit',
  'column-limit',
  'digest-mismatch',
  'snapshot-unavailable',
  'snapshot-conflict',
  'import-unavailable',
  'import-mapping-invalid',
  'import-values-invalid',
  'import-not-prepared',
  'table-linked',
  'workflow-active',
  'invalid-transform',
  'invalid-import',
  'proposal-too-large',
  'proposal-stale',
  'proposal-storage-unavailable',
  'proposal-unavailable',
  'table-title-immutable',
  'table-name-unavailable',
  'import-table-not-found',
  'proposal-conflict',
  'stale-proposal',
  'task-read-unsupported',
  'task-run-conflict',
  'task-not-completed',
  'activation-selection-required',
  'recovery-empty',
  'plan-open',
  'plan-closed',
  'plan-not-found',
  'plan-source-unavailable',
  'plan-operation-unavailable',
  'not-starter',
  'budget-lowered',
  'account-disabled',
  'account-conflict',
  'account-unavailable',
  'account-reconnect-required',
  'account-authorization-denied',
  'account-limit-reached',
  'selection-required',
  'selection-conflict',
  'read-unavailable',
  'read-forbidden',
  'read-limit',
  'read-unqualified',
  'read-invalid',
  'batch-conflict',
  'batch-approval-required',
  'batch-unresolved',
  'batch-unavailable',
  'batch-expired',
  'batch-tool-limit',
  'credential-unavailable',
  'discovery-failed',
  'integration-unavailable',
  'integration-blocked',
  'incompatible-tool',
  'oauth-conflict',
  'mcp-unavailable',
  'knowledge-unavailable',
  'google-integration-required',
  'slack-access-required',
  'app-not-in-channel',
  'requester-not-in-channel',
  'provider-unavailable',
  'provider-error',
  'provider-rate-limit',
  'runtime-unavailable',
  'model-request-failed',
  'model-invalid-response',
  'model-request-not-dispatched',
  'conversation-model-unavailable',
  'conversation-model-unpriced',
  'conversation-context-overflow',
  'invalid-package',
  'package-limit',
  'package-mismatch',
  'package-unavailable',
  'import-expired',
  'import-conflict',
  'source-rate-limit',
  'source-unavailable',
  'source-unsupported',
  'source-not-https',
  'source-not-public',
  'source-invalid-url',
  'source-limit',
  'github-rate-limited',
  'github-unavailable',
  'source-access-revoked',
  'source-changed',
  'no-skills',
  'skill-in-use',
  'skill-archived',
  'skill-revision-required',
  'skill-storage-unavailable',
  'invalid-values',
  'duplicate-key',
  'linked-record',
  'stale-generation',
  'table-maintenance',
  'member-table-protected',
  'member-field-protected',
  'member-inactive',
  'member-unavailable',
  'member-link-conflict',
  'member-selection-required',
  'member-profile-pending',
  'member-profile-failed',
  'account-changed',
  'already-active',
  'already-disabled',
  'atlassian-unavailable',
  'authorization-lock-upgrade',
  'code-steps-unavailable',
  'coding-steps-unavailable',
  'decision-service-unavailable',
  'delegation-tools',
  'dependency-cycle',
  'github-repository-not-connected',
  'group-assignee',
  'hierarchy-cycle',
  'hierarchy-dependency',
  'invalid-arguments',
  'invalid-operation',
  'invalid-schedule',
  'invalid-transition',
  'knowledge-action-required',
  'knowledge-search-unavailable',
  'message-not-found',
  'missing-specialist',
  'missing-task',
  'outside-scope',
  'plan-only',
  'plan-criterion-unknown',
  'plan-criterion-unproven',
  'plan-requirement-unproven',
  'plan-own-receipt',
  'plan-receipt-unusable',
  'planning-budget',
  'planning-coverage',
  'planning-evidence',
  'planning-prerequisite',
  'planning-required',
  'planning-verification',
  'provider-source-denied',
  'record-field-unavailable',
  'record-source-denied',
  'record-trigger-unavailable',
  'result-too-large',
  'review-unavailable',
  'schedule-in-past',
  'self-dependency',
  'settled-prerequisite',
  'settled-task',
  'slack-disabled',
  'untrusted-origin',
  'draft-unavailable',
  'agent-not-found',
  'task-not-found',
  'task-not-shared',
  'parent-cycle',
  'run-state-protected',
  'assignment-protected',
  'slack-not-linked',
  'slack-reconnect-required',
  'slack-action-changed',
  'slack-action-unavailable',
  'slack-app-mismatch',
  'slack-app-unavailable',
  'slack-attachment-conflict',
  'slack-channel-membership-required',
  'slack-channels-disabled',
  'slack-event-unavailable',
  'slack-grants-conflict',
  'slack-installation-unavailable',
  'slack-linking-disabled',
  'slack-not-found',
  'slack-release-disabled',
  'slack-sender-changed',
  'slack-signature-invalid',
  'slack-unavailable',
  'table-authority-revoked',
  'table-input-invalid',
  'table-step-access-denied',
  'table-step-field-unavailable',
  'table-task-not-shared',
  'table-unavailable',
  'too-deep',
  'too-many-dependencies',
  'too-many-specialists',
  'too-many-tasks',
  'agent-archived',
  'agent-delete-required',
  'agent-not-archived',
  'already-connected',
  'browser-unavailable',
  'budget-exhausted',
  'destination-required',
  'draft-busy',
  'endpoint-denied',
  'file-busy',
  'file-manager-required',
  'file-not-allowed',
  'file-not-trashed',
  'file-trashed',
  'folder-ambiguous',
  'folder-unavailable',
  'follow-up-chat-required',
  'hosted-unavailable',
  'inputs-too-large',
  'integrations-unavailable',
  'invalid-site',
  'limit-exceeded',
  'marketplace-package-url-required',
  'memory-invalid',
  'memory-rejected',
  'memory-unavailable',
  'name-taken',
  'needs-a-person',
  'not-allowed',
  'not-available',
  'operation-policy-denied',
  'package-identity-mismatch',
  'package-json-invalid',
  'package-redirect-refused',
  'package-schema-invalid',
  'private-to-author',
  'project-audience-denied',
  'project-changed',
  'project-manager-required',
  'recipe-invalid',
  'registry-unavailable',
  'reminder-not-set',
  'revert-unavailable',
  'reminder-target',
  'secrets-unavailable',
  'sharing-too-large',
  'skill-manage-required',
  'skill-not-archived',
  'skill-resource-unavailable',
  'slack-message-not-in-thread',
  'slack-permission-required',
  'slack-thread-private',
  'slack-thread-required',
  'stale-draft',
  'superseded',
  'table-ambiguous',
  'table-not-ready',
  'table-still-applying',
  'tasks-table',
  'tasks-table-protected',
  'tasks-field-protected',
  'tasks-unavailable',
  'workflow-archived',
  'web-not-public',
  'web-dns',
  'web-upstream-4xx',
  'web-upstream-5xx',
  'web-empty',
  'web-timeout',
  'web-load-failed',
  'web-scraper-error',
  'workflow-manage-required',
  'workflow-not-archived',
  'FST_ERR_VALIDATION',
  'FST_ERR_CTP_BODY_TOO_LARGE',
  'FST_ERR_CTP_INVALID_JSON_BODY',
  'FST_ERR_CTP_INVALID_MEDIA_TYPE',
  'FST_ERR_NOT_FOUND',
  'FST_ERR_BAD_STATUS_CODE',
]);

const reasons: Record<string, string> = {
  closed: 'Workspace storage pool is closed',
  queue_full: 'Workspace storage wait queue is full',
  wait_timeout: 'Workspace storage wait or operation deadline exceeded',
  pool_capacity: 'Workspace storage pool capacity reached',
  stale_credential: 'Workspace storage credential is stale',
  incompatible_version: 'Workspace storage schema version is incompatible',
  updating: 'Workspace storage is waiting for the release common migrations',
  runtime_unavailable: 'Workspace storage runtime is unavailable',
  'runtime-unavailable': 'Runtime is unavailable',
  'catalog-http': 'Registry catalog returned an unsuccessful HTTP status',
  'catalog-response': 'Registry catalog response could not be read',
  'response-limit': 'MCP response byte limit reached',
  'catalog-byte-limit': 'Registry catalog byte limit reached',
  'catalog-invalid-schema': 'Registry catalog response schema is invalid',
  'network-failed': 'Network request failed',
  'export-timeout': 'Telemetry export timed out',
  'export-concurrency-limit': 'Telemetry export concurrency limit reached',
  'export-retry-exhausted': 'Telemetry export retries exhausted',
  'export-empty': 'Telemetry exporter had nothing to send',
  'export-http': 'Telemetry endpoint returned an unsuccessful HTTP status',
  ECONNRESET: 'Network connection was reset',
  ECONNREFUSED: 'Network connection was refused',
  ETIMEDOUT: 'Network connection timed out',
  ENOTFOUND: 'Network hostname could not be resolved',
  EAI_AGAIN: 'Network hostname lookup temporarily failed',
  EPIPE: 'Network connection was closed while writing',
  EADDRINUSE: 'Network port is already in use',
  EACCES: 'Operating system permission denied',
  ENOENT: 'File or program does not exist',
  ERR_INVALID_URL: 'A configured URL is not valid',
  'port-invalid': 'PORT is not a valid port number',
  'api-backend-mismatch': 'API backend address does not match the supervised listener',
  CERT_HAS_EXPIRED: 'TLS certificate has expired',
  UNABLE_TO_VERIFY_LEAF_SIGNATURE: 'TLS certificate could not be verified',
  DEPTH_ZERO_SELF_SIGNED_CERT: 'TLS certificate is self-signed',
  ERR_TLS_CERT_ALTNAME_INVALID: 'TLS certificate hostname does not match',
  'address-denied': 'Network destination was denied',
  '08001': 'Database connection could not be established',
  '08006': 'Database connection failed',
  '08003': 'Database connection does not exist',
  '3D000': 'Database does not exist',
  '28P01': 'Database authentication failed',
  '28000': 'Database authorization failed',
  '42501': 'Database permission denied',
  '42P01': 'Database relation does not exist',
  '42703': 'Database column does not exist',
  '53300': 'Database connection limit reached',
  '53400': 'Database configuration limit exceeded',
  '57014': 'Database query was canceled',
  '55P03': 'Database lock could not be acquired',
  '57P01': 'Database is shutting down',
  '57P02': 'Database crashed',
  '57P03': 'Database cannot accept integrations',
  '25P02': 'Database transaction is already failed',
  '25P03': 'Database idle transaction timeout',
  '25P04': 'Database transaction timeout',
  '40001': 'Database transaction serialization failed',
  '40P01': 'Database deadlock detected',
  '23505': 'Database unique constraint violated',
  '23503': 'Database foreign key constraint violated',
  '23502': 'Database not-null constraint violated',
  '23514': 'Database check constraint violated',
  'table-title-immutable': 'Table titles cannot change after creation',
  'table-name-unavailable': 'A referenced table has no permanent name',
  'import-table-not-found': 'An import names no readable table that fits the file',
  'model-unpriced': 'The selected model has no price',
  'model-family-unavailable': 'The requested model family is not configured',
  'model-context-unavailable': 'Model context could not be assembled',
  'model-budget-exceeded': 'The model call would exceed its budget',
  'model-lease-expired': 'The model call lease expired',
  'model-retry-conflict': 'A model retry conflicted with another attempt',
  'model-policy-revision-conflict': 'The model policy changed during the request',
  'model-provider-response-failed': 'The model provider response could not be read',
  'skill-review-model-unavailable': 'No model is configured for skill review',
  'guide-model-unavailable': 'No model is configured for the public guide',
  'compaction-model-unavailable': 'No model is configured for chat compaction',
  'compaction-model-failed': 'The compaction model call failed',
  'compaction-invalid-summary': 'The compaction model returned an invalid summary',
  'compaction-ineffective': 'Compaction would not reduce the chat context',
  'compaction-unmeasured': 'Chat context size could not be measured for compaction',
  'tool-not-admitted': 'The model chose a tool the task does not offer',
  'invalid-tool-call': 'The model chose an invalid tool call',
  'mcp-origin-denied': 'The model chose an MCP tool the task cannot use',
  'parallel-write': 'The model chose parallel writes',
  'table-unavailable': 'The model chose a table the task cannot open',
  'task-has-unfinished-proposal': 'The model answered while an approved batch was still running',
  'invalid-decision': 'The model step could not be read as a tool call or a reply',
};
for (const code of Object.keys(reasons)) codes.add(code);
for (const code of modelErrorClasses) codes.add(code);

const types = new Set([
  'Error',
  'TypeError',
  'RangeError',
  'ReferenceError',
  'SyntaxError',
  'URIError',
  'EvalError',
  'AggregateError',
  'AbortError',
  'TimeoutError',
  'AccessDenied',
  'PersonalMemoryDenied',
  'McpEgressDenied',
  'ExternalActionWaiting',
  'StorageUnavailableError',
  'McpNetworkError',
  'ZodError',
  'OTLPExporterError',
]);
const exportMessages: Record<string, string> = {
  'Request Timeout': 'export-timeout',
  'Request timed out': 'export-timeout',
  'Concurrent export limit reached': 'export-concurrency-limit',
  'Concurrency Limit reached': 'export-concurrency-limit',
  'Export failed with retryable status': 'export-retry-exhausted',
  'Nothing to send': 'export-empty',
};
const errorStages = [
  'metadata',
  'storage-connect',
  'storage-query',
  'cleanup',
  'dispatch',
  'workspace-discovery',
  'maintenance-connect',
  'maintenance-identity',
  'maintenance-settings',
  'maintenance-role',
  'maintenance-transaction',
  'workspace-access',
  'workspace-migration-lock',
  'table-cleanup-authorization',
  'table-cleanup-proposals',
  'table-cleanup-history',
  'table-cleanup-receipts',
  'table-cleanup-generation',
  'table-cleanup-catalog',
  'table-cleanup-generation-data',
  'table-cleanup-drop',
  'table-cleanup-imports',
  'table-cleanup-credentials',
  'table-cleanup-discovery',
  'table-cleanup-member-images',
] as const;
export type ErrorStage = (typeof errorStages)[number];
const stages = new Set<string>(errorStages);
const errorStage = new WeakMap<object, ErrorStage>();

export const chatStages = [
  'resume',
  'claim',
  'context',
  'prepare',
  'compaction',
  'files',
  'model',
  'memory',
  'tool',
  'tool-recovery',
  'delivery',
  'dispatch',
  'recovery',
] as const;
export type ChatStage = (typeof chatStages)[number];
const loggedStages = new Set<string>([...errorStages, ...chatStages]);

export function safeErrorStage(value: unknown): boolean {
  return typeof value === 'string' && loggedStages.has(value);
}

export function safeDiagnosticNumber(key: string, value: unknown): boolean {
  return (
    typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    (key === 'http.response.status_code' ? value >= 100 && value < 600 : value >= 0)
  );
}

export async function withErrorStage<T>(stage: ErrorStage, call: () => Promise<T>): Promise<T> {
  try {
    return await call();
  } catch (error) {
    if (typeof error === 'object' && error !== null && stages.has(stage) && !errorStage.has(error))
      errorStage.set(error, stage);
    throw error;
  }
}
const genericCodes = new Set([
  'error',
  'failed',
  'unknown',
  'internal-error',
  'provider',
  'provider-error',
  'runtime-unavailable',
]);

export function safeErrorReason(value: unknown): boolean {
  return typeof value === 'string' && (codes.has(value) || Object.values(reasons).includes(value));
}

export function safeErrorType(error: unknown): string {
  if (!(error instanceof Error)) return 'unknown';
  const code = telemetryErrorCode(error.message);
  if (code) return code;
  const name = error.name === 'Error' ? error.constructor.name : error.name;
  return types.has(name) ? name : 'Error';
}

const firstPartyFrame =
  /(?:node_modules\/(@tulipfarm(?:-private)?\/[a-z0-9-]+)|\/(?:packages|apps)\/([a-z0-9-]+)|\/(app))\/(?:dist|src)\/([A-Za-z0-9_./-]{1,160}?\.[cm]?[jt]sx?):(\d{1,6})/;
const errorOriginPattern = /^[@A-Za-z0-9/_.-]{1,240}:\d{1,6}$/;

export function safeErrorOrigin(value: unknown): boolean {
  return typeof value === 'string' && errorOriginPattern.test(value);
}

function errorOrigin(stack: unknown): string | undefined {
  if (typeof stack !== 'string') return undefined;
  for (const line of stack.split('\n').slice(1, 40)) {
    const match = firstPartyFrame.exec(line);
    if (!match) continue;
    const [, scoped, local, app, file, row] = match;
    const origin = `${scoped ?? local ?? app}/${file}:${row}`;
    if (!/observability\/(?:error-codes|index|temporal)\./.test(origin) && safeErrorOrigin(origin)) return origin;
  }
  return undefined;
}

const transientCodes = new Set([
  '40001',
  '40P01',
  '55P03',
  '57014',
  '08000',
  '08001',
  '08003',
  '08006',
  '08007',
  '57P01',
  '57P02',
  '57P03',
  'ECONNRESET',
  'ECONNREFUSED',
  'ETIMEDOUT',
  'EPIPE',
]);
const transientMessages = new Set([
  'timeout exceeded when trying to connect',
  'Connection terminated unexpectedly',
  'Connection terminated due to connection timeout',
]);
const transientStorageCodes = new Set(['queue_full', 'wait_timeout', 'pool_capacity', 'stale_credential', 'updating']);

export function transientStorageFailure(error: unknown): boolean {
  if (typeof error !== 'object' || error === null) return false;
  const { code, message, name } = error as { code?: unknown; message?: unknown; name?: unknown };
  if (name === 'StorageUnavailableError') return typeof code === 'string' && transientStorageCodes.has(code);
  return (
    (typeof code === 'string' && transientCodes.has(code)) ||
    (typeof message === 'string' && transientMessages.has(message))
  );
}

export function transientFailure(error: unknown, depth = 0): boolean {
  if (typeof error !== 'object' || error === null || depth > 8) return false;
  if (error instanceof AggregateError)
    return (
      Array.isArray(error.errors) &&
      error.errors.length > 0 &&
      error.errors.every(child => transientFailure(child, depth + 1))
    );
  return transientStorageFailure(error) || transientFailure((error as { cause?: unknown }).cause, depth + 1);
}

export function errorAttributes(error: unknown): {
  [key: string]: string | number | undefined;
  'error.type': string;
  'error.code'?: string;
  'error.reason'?: string;
  'error.stage'?: string;
  'error.origin'?: string;
} {
  const result: ReturnType<typeof errorAttributes> = { 'error.type': 'unknown' };
  const seen = new Set<object>();
  function visit(value: unknown, depth: number, inheritedStage?: string) {
    if (value === null || typeof value !== 'object' || depth > 8 || seen.size >= 32 || seen.has(value)) return;
    seen.add(value);
    const item = value as {
      code?: unknown;
      message?: unknown;
      stage?: unknown;
      cause?: unknown;
      errors?: unknown;
      stack?: unknown;
    };
    const origin = value instanceof Error ? errorOrigin(item.stack) : undefined;
    if (origin) result['error.origin'] = origin;
    const stage = errorStage.get(value) ?? item.stage;
    const selectedStage = typeof stage === 'string' && stages.has(stage) ? stage : inheritedStage;
    if (selectedStage && !result['error.stage'] && !result['error.code']) result['error.stage'] = selectedStage;
    if (result['error.type'] === 'unknown') result['error.type'] = safeErrorType(value);
    const exportHttp =
      value instanceof Error &&
      value.name === 'OTLPExporterError' &&
      typeof item.code === 'number' &&
      Number.isInteger(item.code) &&
      item.code >= 400 &&
      item.code < 600;
    if (exportHttp && typeof item.code === 'number') result['http.response.status_code'] = item.code;
    visit(item.cause, depth + 1, selectedStage);
    if (value instanceof AggregateError && Array.isArray(item.errors)) {
      for (const child of item.errors.slice(0, 8)) visit(child, depth + 1, selectedStage);
    }
    const code =
      telemetryErrorCode(item.code) ??
      telemetryErrorCode(item.message) ??
      (exportHttp ? 'export-http' : undefined) ??
      (value instanceof Error && typeof item.message === 'string' && Object.hasOwn(exportMessages, item.message)
        ? exportMessages[item.message]
        : undefined) ??
      (item.message === 'timeout exceeded when trying to connect' ? 'wait_timeout' : undefined) ??
      grpcCode(value);
    if (code && (!result['error.code'] || genericCodes.has(result['error.code']))) {
      result['error.code'] = code;
      result['error.reason'] = Object.hasOwn(reasons, code) ? reasons[code]! : code;
      result['error.type'] = safeErrorType(value);
      if (selectedStage) result['error.stage'] = selectedStage;
      else delete result['error.stage'];
    }
  }
  try {
    visit(error, 0);
  } catch {}
  return result;
}

const grpcCodes: Record<number, string> = { 4: 'timeout', 14: 'service-unavailable' };

function grpcCode(value: object): string | undefined {
  const item = value as { code?: unknown };
  if (!(value instanceof Error) || !('details' in value) || !('metadata' in value)) return undefined;
  return typeof item.code === 'number' && Object.hasOwn(grpcCodes, item.code) ? grpcCodes[item.code] : undefined;
}

export function telemetryErrorCode(value: unknown): string | undefined {
  if (typeof value !== 'string') return undefined;
  return codes.has(value) ? value : modelErrorClass(value);
}
