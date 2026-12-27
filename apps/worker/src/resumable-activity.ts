import { ApplicationFailure, Context } from '@temporalio/activity';
import type { IsolatedResume } from '@tulipfarm/agents/chat-execution';

export type ResumableRun = {
  signal: AbortSignal;
  resume: IsolatedResume & { lost(): Promise<boolean> };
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
  let replacement: Promise<boolean> | undefined;
  const lost = async () => {
    if (!signal.aborted || context.cancellationDetails?.cancelRequested) return false;
    if (!context.cancellationDetails?.notFound) return true;
    return (replacement ??= replaced(context));
  };
  let progress: unknown = heartbeatDetails;
  const beat = () => context.heartbeat(progress);
  const heartbeat = setInterval(beat, 20_000);
  const cleanups: (() => Promise<void>)[] = [];
  const cleanUp = async () => {
    for (const cleanup of cleanups) await cleanup();
  };
  try {
    const result = await work({
      signal,
      resume: {
        key: `${workflowExecution?.runId}:${activityId}`,
        attempt,
        lost,
        onEnd: cleanup => void cleanups.push(cleanup),
      },
      remembered: heartbeatDetails,
      remember(value) {
        progress = value;
        beat();
      },
    });
    await cleanUp();
    return result;
  } catch (error) {
    if (await lost())
      throw ApplicationFailure.create({
        message: 'The worker stopped before this work finished.',
        type: 'WorkerStopped',
        nonRetryable: false,
      });
    await cleanUp();
    if (signal.aborted || attempt < (options.failures ?? 1)) throw error;
    throw ApplicationFailure.fromError(error, { nonRetryable: true });
  } finally {
    clearInterval(heartbeat);
  }
}

async function replaced({ client, info }: Context) {
  if (!info.workflowExecution) return false;
  const { workflowId, runId } = info.workflowExecution;
  try {
    const { status, raw } = await client.workflow.getHandle(workflowId, runId).describe();
    return (
      status.name === 'RUNNING' && Boolean(raw.pendingActivities?.some(item => item.activityId === info.activityId))
    );
  } catch {
    return true;
  }
}
