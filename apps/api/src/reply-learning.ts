import type { FastifyBaseLogger } from 'fastify';
import type { ReplyLessonWork } from '@tulipfarm/conversations/reply-lessons';
import { errorAttributes } from '@tulipfarm/observability';
import type { createTemporalClient } from './temporal.ts';

const startTimeoutMs = 5_000;

export function createReplyLearning(options: {
  temporal: ReturnType<typeof createTemporalClient>;
  taskQueue: string;
  log: Pick<FastifyBaseLogger, 'warn'>;
}) {
  const { temporal, taskQueue, log } = options;
  const start = async (work: ReplyLessonWork) => {
    try {
      await temporal.connection.withDeadline(Date.now() + startTimeoutMs, () =>
        temporal.client.workflow.start('learnFromRating', {
          taskQueue,
          workflowId: `reply-lesson:${work.workspaceId}:${work.messageId}:${work.revision}`,
          workflowIdReusePolicy: 'REJECT_DUPLICATE',
          args: [work],
        }),
      );
    } catch (error) {
      if (error instanceof Error && error.name === 'WorkflowExecutionAlreadyStartedError') return;
      log.warn({ ...errorAttributes(error), operation: 'reply-lesson.start' }, 'call_failed');
    }
  };
  return (work: ReplyLessonWork) => void start(work);
}
