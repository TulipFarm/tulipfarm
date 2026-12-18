import { z } from 'zod';
import { ToolExecutionError } from '@tulipfarm/access/tool-errors';

export const migrationStatusSchema = z.enum([
  'queued',
  'planning',
  'waiting_for_confirmation',
  'blocked',
  'applying',
  'applied',
  'failed',
  'rejected',
  'superseded',
]);
export class TableError extends ToolExecutionError {
  readonly code: string;
  readonly status: 400 | 404 | 409 | 503;
  constructor(code: string, status: 400 | 404 | 409 | 503 = 409) {
    super(
      status === 400 ? 'Validation' : status === 404 ? 'NotFound' : status === 503 ? 'Retryable' : 'Conflict',
      status === 400
        ? 'table-input-invalid'
        : status === 404
          ? 'table-not-found'
          : status === 503
            ? 'table-unavailable'
            : 'table-conflict',
      code,
    );
    this.code = code;
    this.status = status;
  }
}
