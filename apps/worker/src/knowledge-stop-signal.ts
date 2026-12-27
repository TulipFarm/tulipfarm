import { Context } from '@temporalio/activity';

export function stopSignal(): { signal?: AbortSignal } {
  try {
    return { signal: Context.current().cancellationSignal };
  } catch {
    return {};
  }
}
