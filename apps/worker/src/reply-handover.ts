import { Context } from '@temporalio/activity';
import { ReplyHandedOver } from '@tulipfarm/conversations/runtime';

export const handoverToolMilliseconds = 30_000;

function activitySignal() {
  try {
    return Context.current().cancellationSignal;
  } catch {
    return undefined;
  }
}

export function workerStopping(signal = activitySignal()) {
  return Boolean(signal?.aborted && signal.reason?.message === 'WORKER_SHUTDOWN');
}

export function replyHandover(
  session: { stop(reason: unknown): void; whileLeased<T>(work: Promise<T>): Promise<T> },
  resumable: boolean,
  toolMilliseconds = handoverToolMilliseconds,
) {
  const signal = resumable ? activitySignal() : undefined;
  let running = 0;
  let stopping = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  const handOver = () => session.stop(new ReplyHandedOver());
  const onStop = () => {
    if (!workerStopping(signal)) return;
    stopping = true;
    if (!running) handOver();
    else timer = setTimeout(handOver, toolMilliseconds);
  };
  if (signal?.aborted) onStop();
  else signal?.addEventListener('abort', onStop, { once: true });
  return {
    async tool<T>(work: () => Promise<T>): Promise<T> {
      if (stopping) return session.whileLeased(new Promise<never>(() => undefined));
      running++;
      try {
        return await work();
      } finally {
        running--;
        if (stopping && !running) handOver();
      }
    },
    close() {
      signal?.removeEventListener('abort', onStop);
      clearTimeout(timer);
    },
  };
}
