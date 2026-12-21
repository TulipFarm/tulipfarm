import { Client, Connection } from '@temporalio/client';
import { temporalConnectionOptions } from '@tulipfarm/config/temporal';
import { createBackgroundJob } from '@tulipfarm/observability';
import { qualified, workspaceSchemaPending } from '@tulipfarm/workspace-storage/runtime';
import { operationCompatibility, runOperation } from '@tulipfarm/workspaces/operation-service';
import type { WorkspaceStore } from '@tulipfarm/workspaces/storage';

export function createOperationDispatch(
  runtime: WorkspaceStore['runtime'],
  discover: (after: string | null) => Promise<string[]>,
) {
  const connection = Connection.lazy(temporalConnectionOptions());
  const client = new Client({ connection, namespace: process.env.TEMPORAL_NAMESPACE ?? 'default' });
  const job = createBackgroundJob('operation-dispatch', 30);
  let after: string | null = null;
  let busy: Promise<void> | undefined;
  async function sweep() {
    const workspaces = await discover(after);
    const failures: unknown[] = [];
    for (const workspace of workspaces) {
      try {
        const ids = await runtime.transaction(
          workspace,
          operationCompatibility,
          async tx =>
            (
              await tx.client.query<{ id: string }>(
                `SELECT id FROM ${qualified(tx.schema, 'tf_operations')} WHERE state IN ('active','paused')`,
              )
            ).rows,
        );
        for (const { id } of ids)
          await connection.withDeadline(Date.now() + 5000, () =>
            client.workflow.start('businessOperationV1', {
              workflowId: `business-operation:${workspace}:${id}`,
              taskQueue: process.env.TEMPORAL_TASK_QUEUE ?? 'tulipfarm',
              workflowIdConflictPolicy: 'USE_EXISTING',
              workflowIdReusePolicy: 'ALLOW_DUPLICATE',
              args: [workspace, id],
            }),
          );
      } catch (error) {
        if (!workspaceSchemaPending(error)) failures.push(error);
      }
      after = workspace;
    }
    if (workspaces.length < 10) after = null;
    if (failures.length) throw new AggregateError(failures, 'Operation dispatch incomplete');
  }
  function tick() {
    if (!busy)
      busy = job
        .run(sweep)
        .then(
          () => undefined,
          () => undefined,
        )
        .finally(() => {
          busy = undefined;
        });
  }
  const timer = setInterval(tick, 30000);
  timer.unref();
  tick();
  return {
    activities: { evaluateBusinessOperation: (workspace: string, id: string) => runOperation(runtime, workspace, id) },
    async close() {
      clearInterval(timer);
      await busy;
      job.close();
      await connection.close();
    },
  };
}
