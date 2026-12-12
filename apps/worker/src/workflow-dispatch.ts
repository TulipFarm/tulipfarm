import { Client, Connection } from '@temporalio/client';
import { temporalConnectionOptions } from '@tulipfarm/config/temporal';
import { businessWorkflowId, wakeSignal, type Work } from '@tulipfarm/workflows/contracts';

export function createWorkflowDispatcher(failure: (workspaceId: string, runId: string) => void) {
  const connection = Connection.lazy(temporalConnectionOptions());
  const client = new Client({ connection, namespace: process.env.TEMPORAL_NAMESPACE ?? 'default' });
  const taskQueue = process.env.TEMPORAL_TASK_QUEUE ?? 'tulipfarm';
  const wake = async (work: Work) => {
    try {
      await connection.withDeadline(Date.now() + 5000, () =>
        client.workflow.signalWithStart('businessWorkflowV1', {
          workflowId: businessWorkflowId(work),
          taskQueue,
          args: [work],
          signal: wakeSignal,
          signalArgs: [],
          workflowIdConflictPolicy: 'USE_EXISTING',
          workflowIdReusePolicy: 'ALLOW_DUPLICATE',
        }),
      );
    } catch {
      failure(work.workspaceId, work.runId);
    }
  };
  return {
    wake,
    close: () => connection.close().catch(() => undefined),
  };
}
