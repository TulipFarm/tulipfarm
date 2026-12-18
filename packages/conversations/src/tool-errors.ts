import { setTimeout as delay } from 'node:timers/promises';
import { AccessDenied, ToolExecutionError, isToolInputValidationError, toolFailure } from '@tulipfarm/access';
import { transientStorageError } from '@tulipfarm/workspace-storage/runtime';
import { retryableDatabaseConflict } from './runtime-helpers.ts';

const retryableReads = new Set([
  'skills.read',
  'schema.inspect',
  'schema.status',
  'schema.context',
  'tables.list',
  'tables.definitions',
  'tables.import.attachments',
  'rows.list',
  'rows.page',
  'rows.get',
  'rows.summarize',
  'rows.reverse',
  'workflows.list',
  'workflows.read',
  'workflows.runs',
  'workflows.run',
  'workflows.providers',
  'files.list',
  'files.read',
]);

export function repairableToolFailure(error: unknown) {
  if (error instanceof AccessDenied) return undefined;
  if (error instanceof ToolExecutionError) return error.failure;
  if (error instanceof Error && error.name === 'TableValidationError')
    return toolFailure('Validation', 'table-input-invalid');
  if (isToolInputValidationError(error))
    return {
      ...toolFailure('Validation', 'invalid-arguments'),
      issues: error.issues.map(({ path, code }) => ({ path, code })),
    };
  if (transientStorageError(error)) return toolFailure('Retryable', 'tool-temporarily-unavailable');
  return undefined;
}

export function readOnlyTool(name: string) {
  return retryableReads.has(name);
}

export async function retryToolRead<T>(name: string, operation: () => Promise<T>, ownsTransaction = false) {
  for (let retries = 0; ; retries++) {
    try {
      return await operation();
    } catch (error) {
      const conflict = retryableDatabaseConflict(error);
      if (
        retries >= 2 ||
        !readOnlyTool(name) ||
        error instanceof AccessDenied ||
        (conflict ? !ownsTransaction : repairableToolFailure(error)?.category !== 'Retryable')
      )
        throw error;
      await delay(100 * 2 ** retries);
    }
  }
}
