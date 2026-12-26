import { Client, Connection } from '@temporalio/client';
import { temporalConnectionOptions } from '@tulipfarm/config/temporal';
import { createConversationDispatch, replyWorkflow } from '@tulipfarm/conversations/dispatch';
import type { ConversationRuntime } from '@tulipfarm/conversations/runtime';

const startDeadlineMs = 2000;

export function createReplyDispatcher(runtime: ConversationRuntime) {
  const connection = Connection.lazy(temporalConnectionOptions());
  const client = new Client({ connection, namespace: process.env.TEMPORAL_NAMESPACE ?? 'default' });
  const dispatch = createConversationDispatch({
    runtime,
    start: async work => {
      await connection.withDeadline(Date.now() + startDeadlineMs, () =>
        client.workflow.start('conversationReply', replyWorkflow(work)),
      );
    },
  });
  return {
    next: (workspaceId: string, conversationId: string) => dispatch(workspaceId, { conversationId, source: 'next' }),
    close: () => connection.close(),
  };
}
