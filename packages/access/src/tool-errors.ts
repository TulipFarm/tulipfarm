import { z } from 'zod';

export type ToolErrorCategory = 'NotFound' | 'Denied' | 'Validation' | 'Conflict' | 'Retryable';

const guidance = {
  NotFound: {
    message: 'The requested item is not available. Find the current item and try again.',
    instruction:
      'Find the current item using an authorized list or search, then use its exact identifier. Do not invent identifiers, infer missing permissions, or broaden scope.',
  },
  Denied: {
    message: 'This action is not allowed in the current scope.',
    instruction:
      'Stop this action and explain the scope restriction. Do not retry, switch identities, change grants, broaden scope, or use another tool to bypass the restriction.',
  },
  Validation: {
    message: 'Some inputs are invalid. Check the current fields and correct them.',
    instruction:
      'Read the current schema or tool contract and repair only the invalid inputs before retrying once. Preserve the requested scope and do not repeat completed writes.',
  },
  Conflict: {
    message: 'The item changed or this action conflicts with its current state. Refresh it before trying again.',
    instruction:
      'Read the current state and reconcile the requested change before retrying once with fresh version guards. Do not overwrite newer changes, repeat completed writes, or bypass required review.',
  },
  Retryable: {
    message: 'This step is temporarily unavailable. Check its status before trying again.',
    instruction:
      'This is a temporary failure, not a permission denial. Retry a read at most once after a short delay. Before retrying a write, check whether it completed and use the same idempotency key. If its outcome cannot be verified, stop and explain the uncertainty.',
  },
} satisfies Record<ToolErrorCategory, { message: string; instruction: string }>;

export function toolFailure(category: ToolErrorCategory, code: string) {
  return {
    error: code,
    category,
    repairable: category !== 'Denied',
    retryable: category === 'Retryable',
    ...guidance[category],
  };
}

export type ToolFailure = ReturnType<typeof toolFailure>;

export class ToolExecutionError extends Error {
  readonly failure: ToolFailure | undefined;

  constructor(category: ToolErrorCategory | undefined, code: string, diagnostic = code) {
    super(diagnostic);
    this.failure = category ? toolFailure(category, code) : undefined;
  }
}

const inputValidationErrors = new WeakSet<z.ZodError>();

export function isToolInputValidationError(error: unknown): error is z.ZodError {
  return error instanceof z.ZodError && inputValidationErrors.has(error);
}

export function parseToolInput<S extends z.ZodType>(schema: S, input: unknown): z.output<S> {
  const parsed = schema.safeParse(input);
  if (!parsed.success) {
    inputValidationErrors.add(parsed.error);
    throw parsed.error;
  }
  return parsed.data;
}
