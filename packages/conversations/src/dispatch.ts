import { createConversationExecutor, type ConversationRuntime, type ReplyWork } from './runtime.ts';
import {
  observeChatStage,
  recordChatDispatch,
  withChatTurnRoot,
  type ChatDispatchSource,
} from '@tulipfarm/observability';

export const defaultDispatchGraceMs = 5_000;

export function replyWorkflow(work: ReplyWork) {
  return {
    workflowId: `conversation-reply-v1-${work.workspaceId}-${work.turnId}-${work.generation}`,
    taskQueue: process.env.TEMPORAL_TASK_QUEUE ?? 'tulipfarm',
    args: [work],
    workflowIdConflictPolicy: 'USE_EXISTING' as const,
    workflowIdReusePolicy: 'ALLOW_DUPLICATE' as const,
  };
}

export function createConversationDispatch(options: {
  runtime: ConversationRuntime;
  start: (work: ReplyWork, source: ChatDispatchSource) => Promise<void>;
  graceMs?: number;
}) {
  const executor = createConversationExecutor(options.runtime);
  const graceMs = options.graceMs ?? defaultDispatchGraceMs;
  return async (workspaceId: string, scope: { conversationId?: string; source?: ChatDispatchSource } = {}) => {
    const source = scope.source ?? 'sweep';
    const failures: unknown[] = [];
    for (const { work, reason } of await executor.lease(workspaceId, scope.conversationId, graceMs)) {
      let started = false;
      try {
        await withChatTurnRoot(source, () =>
          observeChatStage('dispatch', () => options.start(work, source), { dispatch_source: source }),
        );
        started = true;
        await executor.acknowledge(work, graceMs);
        recordChatDispatch(source, 'success', reason);
      } catch (error) {
        recordChatDispatch(source, 'error', reason);
        failures.push(error);
        if (!started) await executor.release(work).catch(() => undefined);
      }
    }
    if (failures.length) throw new AggregateError(failures.slice(0, 8), 'conversation-dispatch-incomplete');
  };
}
