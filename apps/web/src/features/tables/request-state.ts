export type ReadState<T> =
  | { kind: 'loading' }
  | { kind: 'ready'; data: T; refreshing: boolean; error: string | null }
  | { kind: 'error'; message: string; busy?: true; updating?: 'retrying' | 'stopped' }
  | { kind: 'unavailable'; status: number };

export const taskNotSharedMessage =
  'Not assigned. This task is private and that person can’t open it. Ask the task owner to share it with them first.';

export class TableRequestError extends Error {
  readonly status: number;
  readonly code: string;
  readonly fieldId: string | undefined;
  readonly fieldIds: string[] | undefined;
  accessLost = true;
  constructor(status: number, code: string, message: string, fieldId?: string, fieldIds?: string[]) {
    super(message);
    this.status = status;
    this.code = code;
    this.fieldId = fieldId;
    this.fieldIds = fieldIds;
  }
}

export function beginRead<T>(state: ReadState<T>): ReadState<T> {
  return state.kind === 'ready' ? { ...state, refreshing: true, error: null } : { kind: 'loading' };
}

export function failedRead<T>(state: ReadState<T>, error: unknown): ReadState<T> {
  if (error instanceof TableRequestError && error.accessLost && [401, 403, 404].includes(error.status)) {
    return { kind: 'unavailable', status: error.status };
  }
  const message =
    error instanceof TableRequestError
      ? error.message
      : 'The request could not be completed. Check your connection and try again.';
  return state.kind === 'ready' ? { ...state, refreshing: false, error: message } : { kind: 'error', message };
}

export type WriteState<T> =
  | { kind: 'idle' }
  | { kind: 'sending'; input: T }
  | { kind: 'uncertain'; input: T; message: string }
  | { kind: 'rejected'; message: string; conflict?: { fieldIds: string[]; input: T } }
  | { kind: 'accepted' };

export function confirmedRejection(error: unknown): string | null {
  return error instanceof TableRequestError &&
    error.status >= 400 &&
    error.status < 500 &&
    ![408, 429].includes(error.status)
    ? error.message
    : null;
}

export function failedWrite<T>(input: T, error: unknown): WriteState<T> {
  const rejection = confirmedRejection(error);
  if (rejection !== null)
    return error instanceof TableRequestError && error.code === 'duplicate-key' && error.fieldIds?.length
      ? { kind: 'rejected', message: rejection, conflict: { fieldIds: error.fieldIds, input } }
      : { kind: 'rejected', message: rejection };
  return {
    kind: 'uncertain',
    input,
    message:
      'We could not confirm the outcome. Your input is kept here. Check status before trying the same operation again.',
  };
}
