import { requestJson, responseError } from '@/lib/http';
import { TableRequestError } from './request-state';

const defaultFallbackMessage = 'Could not complete the request. Check your connection and try again.';

export function createTableRequester(options: {
  fallbackCode: string;
  messages?: Partial<Record<string, string>> | undefined;
  fallbackMessage?: string | ((status: number, code: string) => string) | undefined;
  tolerateInvalid?: boolean | undefined;
}) {
  const fallbackMessage = options.fallbackMessage ?? defaultFallbackMessage;
  return (url: string, signal?: AbortSignal, method = 'GET', body?: unknown) =>
    requestJson(url, {
      method,
      body,
      signal,
      cache: 'no-store',
      tolerateInvalid: options.tolerateInvalid ?? true,
      onError: (response, value) => {
        const code = responseError(value, options.fallbackCode);
        const message =
          options.messages?.[code] ??
          (typeof fallbackMessage === 'function' ? fallbackMessage(response.status, code) : fallbackMessage);
        return new TableRequestError(response.status, code, message);
      },
    });
}
