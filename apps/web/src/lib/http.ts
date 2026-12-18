export function requestSignal(signal?: AbortSignal) {
  const timeout = AbortSignal.timeout(15_000);
  return signal ? AbortSignal.any([signal, timeout]) : timeout;
}

const transientStatuses = new Set([502, 503, 504]);
const readRetryDelayMs = 300;
const contentionRetries = 3;
const maxRetryWaitMs = 5250;

function waitForRetry(signal: AbortSignal, delayMs: number) {
  return new Promise<void>((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const abort = () => {
      clearTimeout(timer);
      reject(signal.reason);
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', abort);
      resolve();
    }, delayMs);
    signal.addEventListener('abort', abort, { once: true });
  });
}

async function contended(response: Response) {
  if (response.status !== 503) return false;
  return (
    responseError(
      await response
        .clone()
        .json()
        .catch(() => null),
      '',
    ) === 'temporarily-unavailable'
  );
}

function retryDelayMs(response: Response) {
  const value = response.headers.get('Retry-After')?.trim();
  const hint = !value ? 1000 : /^\d+(?:\.\d+)?$/.test(value) ? Number(value) * 1000 : Date.parse(value) - Date.now();
  const base = Number.isNaN(hint) ? 1000 : Math.max(readRetryDelayMs, hint);
  return base + Math.random() * 250;
}

let writeHold: Promise<void> | null = null;

export function holdWrites(confirmation: Promise<void>) {
  const hold = confirmation.finally(() => {
    if (writeHold === hold) writeHold = null;
  });
  hold.catch(() => {});
  writeHold = hold;
}

export async function writesAllowed() {
  for (let hold = writeHold; hold;) {
    try {
      await hold;
      return;
    } catch {
      if (writeHold && writeHold !== hold) hold = writeHold;
      else throw new Error('Could not confirm your workspace access. Reload the page and try again.');
    }
  }
}

export async function jsonResponse(
  url: string,
  options: { method?: string; body?: unknown; signal: AbortSignal; cache?: RequestCache },
) {
  const method = options.method ?? 'GET';
  const send = () =>
    fetch(url, {
      method,
      credentials: 'include',
      signal: options.signal,
      ...(options.cache === undefined ? {} : { cache: options.cache }),
      ...(options.body === undefined
        ? {}
        : { headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(options.body) }),
    });
  if (method !== 'GET') {
    await writesAllowed();
    options.signal.throwIfAborted();
  }
  let gatewayRetried = method !== 'GET';
  for (let contention = 0; ;) {
    let response: Response;
    try {
      response = await send();
    } catch (error) {
      if (gatewayRetried || !(error instanceof TypeError) || options.signal.aborted) throw error;
      gatewayRetried = true;
      await waitForRetry(options.signal, readRetryDelayMs);
      continue;
    }
    if (response.status === 429) {
      const delay = retryDelayMs(response);
      if (gatewayRetried || contention || delay > maxRetryWaitMs) return response;
      gatewayRetried = true;
      await response.body?.cancel().catch(() => {});
      await waitForRetry(options.signal, delay);
      continue;
    }
    if (contention < contentionRetries && (await contended(response))) {
      const delay = retryDelayMs(response);
      if (delay > maxRetryWaitMs) return response;
      contention++;
      await response.body?.cancel().catch(() => {});
      await waitForRetry(options.signal, delay);
      continue;
    }
    if (gatewayRetried || !transientStatuses.has(response.status)) return response;
    gatewayRetried = true;
    await response.body?.cancel().catch(() => {});
    await waitForRetry(options.signal, readRetryDelayMs);
  }
}

export async function readJson(response: Response, tolerateInvalid = false): Promise<unknown> {
  return tolerateInvalid ? response.json().catch(() => null) : response.json();
}

export function responseError(value: unknown, fallback: string) {
  return typeof value === 'object' && value !== null && 'error' in value && typeof value.error === 'string'
    ? value.error
    : fallback;
}

export async function requestJson(
  url: string,
  options: {
    method?: string | undefined;
    body?: unknown;
    signal?: AbortSignal | undefined;
    cache?: RequestCache | undefined;
    tolerateInvalid?: boolean | undefined;
    onError: (response: Response, value: unknown) => Error;
  },
): Promise<unknown> {
  const response = await jsonResponse(url, {
    ...(options.method === undefined ? {} : { method: options.method }),
    ...(options.body === undefined ? {} : { body: options.body }),
    ...(options.cache === undefined ? {} : { cache: options.cache }),
    signal: options.signal ?? requestSignal(),
  });
  const value = await readJson(response, options.tolerateInvalid ?? !response.ok);
  if (!response.ok) throw options.onError(response, value);
  return value;
}
