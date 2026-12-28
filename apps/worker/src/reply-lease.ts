import { AccessDenied } from '@tulipfarm/access';
import { errorAttributes, log } from '@tulipfarm/observability';
import { StorageUnavailableError, transientStorageError } from '@tulipfarm/workspace-storage/runtime';

export function keepReplyLease(input: {
  renew: (deadlineAt: number) => Promise<void>;
  leaseMilliseconds: number;
  intervalMilliseconds: number;
  renewedAt?: number;
  retryMilliseconds?: number;
  maxRetryMilliseconds?: number;
  marginMilliseconds?: number;
  now?: () => number;
}) {
  const {
    renew,
    leaseMilliseconds,
    intervalMilliseconds,
    retryMilliseconds = 1_000,
    maxRetryMilliseconds = 5_000,
    marginMilliseconds = 5_000,
    now = Date.now,
  } = input;
  let renewedAt = input.renewedAt ?? now();
  const controller = new AbortController();
  let closed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
  const deadline = () => renewedAt + leaseMilliseconds - marginMilliseconds;

  const report = (error: unknown, outcome: 'retry' | 'lost', attempt: number) =>
    log('warn', 'activity', 'call_failed', {
      ...errorAttributes(error),
      operation: 'chat.lease-renewal',
      outcome,
      attempt,
    });
  const lose = (error: unknown) => {
    if (closed || controller.signal.aborted) return;
    clearTimeout(timer);
    clearTimeout(deadlineTimer);
    controller.abort(error);
  };
  let attempt = 1;
  let running = false;
  const schedule = (delay: number) => {
    if (closed || controller.signal.aborted) return;
    clearTimeout(timer);
    timer = setTimeout(() => void run(), Math.max(0, delay));
    timer.unref?.();
  };
  const timedOut = () => {
    const error = new StorageUnavailableError('wait_timeout');
    report(error, 'lost', attempt);
    lose(error);
  };
  const watch = () => {
    if (closed || controller.signal.aborted) return;
    clearTimeout(deadlineTimer);
    deadlineTimer = setTimeout(
      () => {
        if (closed || controller.signal.aborted) return;
        if (now() < deadline()) return watch();
        timedOut();
      },
      Math.max(0, deadline() - now()),
    );
    deadlineTimer.unref?.();
  };

  async function run() {
    if (closed || controller.signal.aborted) return;
    const started = now();
    if (started >= deadline()) return timedOut();
    running = true;
    try {
      await renew(Math.floor(deadline()));
      running = false;
      if (closed || controller.signal.aborted) return;
      renewedAt = Math.max(renewedAt, started);
      attempt = 1;
      watch();
      schedule(renewedAt + intervalMilliseconds - now());
    } catch (error) {
      running = false;
      if (closed || controller.signal.aborted) return;
      const expired = error instanceof AccessDenied && now() >= renewedAt + leaseMilliseconds;
      const transient = expired || (!(error instanceof AccessDenied) && transientStorageError(error));
      const delay = Math.min(retryMilliseconds * 2 ** (attempt - 1), maxRetryMilliseconds);
      const retry = transient && now() + delay < deadline();
      const failure = expired ? new StorageUnavailableError('wait_timeout') : error;
      report(failure, retry ? 'retry' : 'lost', attempt);
      if (!retry) return lose(failure);
      attempt++;
      schedule(delay);
    }
  }

  if (now() >= deadline()) timedOut();
  else {
    watch();
    schedule(renewedAt + intervalMilliseconds - now());
  }
  return {
    get lost(): unknown {
      return controller.signal.aborted ? controller.signal.reason : undefined;
    },
    signal: controller.signal,
    stop: lose,
    renewed(startedAt: number) {
      if (startedAt <= renewedAt) return;
      renewedAt = startedAt;
      watch();
      if (running) return;
      attempt = 1;
      schedule(renewedAt + intervalMilliseconds - now());
    },
    async guard<T>(work: Promise<T>): Promise<T> {
      const { signal } = controller;
      if (signal.aborted) {
        work.catch(() => undefined);
        throw signal.reason;
      }
      let onAbort: (() => void) | undefined;
      const lost = new Promise<never>((_, reject) => {
        onAbort = () => reject(signal.reason);
        signal.addEventListener('abort', onAbort, { once: true });
      });
      work.catch(() => undefined);
      lost.catch(() => undefined);
      try {
        return await Promise.race([work, lost]);
      } finally {
        signal.removeEventListener('abort', onAbort!);
      }
    },
    close() {
      closed = true;
      clearTimeout(timer);
      clearTimeout(deadlineTimer);
    },
  };
}
