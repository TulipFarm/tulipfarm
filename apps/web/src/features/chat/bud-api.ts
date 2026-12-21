import type { BudState } from '@tulipfarm/conversations/bud-contracts';
import { budStateSchema } from '@tulipfarm/conversations/bud-contracts';
import { apiOrigin } from '@/lib/auth';
import { requestJson, requestSignal, responseError } from '@/lib/http';
import type { BudCommand } from './bud-context';

export class BudRequestError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export async function request(workspaceId: string, signal: AbortSignal, command?: BudCommand): Promise<BudState> {
  const result = await requestJson(`${apiOrigin}/v1/workspaces/${workspaceId}/bud`, {
    signal: requestSignal(signal),
    cache: 'no-store',
    tolerateInvalid: false,
    ...(command ? { method: 'POST', body: command } : {}),
    onError: (response, body) => new BudRequestError(response.status, responseError(body, 'bud-unavailable')),
  });
  if (!command && result && typeof result === 'object' && 'initialized' in result && result.initialized === false)
    return request(workspaceId, signal, { kind: 'bootstrap' });
  return budStateSchema.parse(result);
}
