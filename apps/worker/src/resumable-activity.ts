import { ApplicationFailure, Context } from '@temporalio/activity';
import type { IsolatedResume } from '@tulipfarm/agents/chat-execution';

export type ResumableRun = {
  signal: AbortSignal;
  resume: IsolatedResume;
  remembered: unknown;
  remember(progress: unknown): void;
};

export async function resumable<T>(
  work: (run: ResumableRun) => Promise<T>,
  options: { failures?: number } = {},
): Promise<T> {
  const context = Context.current();
  const { attempt, activityId, workflowExecution, heartbeatDetails } = context.info;
  const { cancellationSignal: signal } = context;
  const lost = () => {
    const ended = context.cancellationDetails?.cancelRequested || context.cancellationDetails?.notFound;
    return signal.aborted && !ended;
  };
  let progress: unknown = heartbeatDetails;
  const beat = () => context.heartbeat(progress);
  const heartbeat = setInterval(beat, 20_000);
  try {
    return await work({
      signal,
      resume: { key: `${workflowExecution?.runId}:${activityId}`, attempt, lost },
      remembered: heartbeatDetails,
      remember(value) {
        progress = value;
        beat();
      },
    });
  } catch (error) {
    if (lost())
      throw ApplicationFailure.create({
        message: 'The worker stopped before this work finished.',
        type: 'WorkerStopped',
        nonRetryable: false,
      });
    if (signal.aborted || attempt < (options.failures ?? 1)) throw error;
    throw ApplicationFailure.fromError(error, { nonRetryable: true });
  } finally {
    clearInterval(heartbeat);
  }
}
