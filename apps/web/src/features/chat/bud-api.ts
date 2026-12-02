import type { BudState } from '@tulipfarm/conversations/bud-contracts';
import { budStateSchema } from '@tulipfarm/conversations/bud-contracts';
import { apiOrigin } from '@/lib/auth';
import { jsonResponse, readJson, requestSignal, responseError } from '@/lib/http';
import type { BudCommand } from './bud-context';

export class BudRequestError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/** Reads Bud for the signed-in member, or runs one Bud command and returns the new state. */
export async function request(workspaceId: string, signal: AbortSignal, command?: BudCommand): Promise<BudState> {
  const response = await jsonResponse(`${apiOrigin}/v1/workspaces/${workspaceId}/bud`, {
    signal: requestSignal(signal),
    cache: 'no-store',
    ...(command ? { method: 'POST', body: command } : {}),
  });
  const body = await readJson(response);
  if (!response.ok) throw new BudRequestError(response.status, responseError(body, 'bud-unavailable'));
  return budStateSchema.parse(body);
}
