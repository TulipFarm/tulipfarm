export const routeErrorEvent = 'route_error_shown';

export type RouteErrorProperties = {
  kind: 'asset' | 'request' | 'network' | 'other';
  status?: number;
  errorType: string;
};

const errorTypes = new Set(['Error', 'TypeError', 'SyntaxError', 'RangeError', 'ReferenceError']);

export function routeErrorProperties(error: unknown, assetFailure: boolean): RouteErrorProperties {
  const name = error instanceof Error ? error.name : '';
  const errorType = errorTypes.has(name) ? name : 'Error';
  if (assetFailure) return { kind: 'asset', errorType };
  const status = typeof error === 'object' && error !== null && 'status' in error ? error.status : undefined;
  if (typeof status === 'number' && Number.isInteger(status) && status >= 400 && status <= 599)
    return { kind: 'request', status, errorType };
  if (error instanceof TypeError) return { kind: 'network', errorType };
  return { kind: 'other', errorType };
}
