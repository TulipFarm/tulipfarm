import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import type { Messages } from '@tulipfarm/messages';
import type { MessageWork } from '@tulipfarm/messages/contracts';
import { backgroundSweep, readyWorkspaces, sweepIntervals } from './background-sweep.ts';
import type { createTemporalClient } from './temporal.ts';

type Temporal = ReturnType<typeof createTemporalClient>;

export const startMessageCheck = (temporal: Temporal, work: MessageWork) =>
  temporal.connection.withDeadline(Date.now() + 10_000, () =>
    temporal.client.workflow.start('messageCheck', {
      workflowId: `message-check-v1-${work.workspaceId}-${work.sourceId}`,
      taskQueue: process.env.TEMPORAL_TASK_QUEUE ?? 'tulipfarm',
      args: [work],
      workflowIdConflictPolicy: 'USE_EXISTING',
      workflowIdReusePolicy: 'ALLOW_DUPLICATE',
    }),
  );

export function registerMessageDispatch(
  app: FastifyInstance,
  dependencies: { pool: Pool; service: Pick<Messages, 'due'>; temporal: Temporal },
) {
  const failure = 'Message check will retry';
  let after: string | null = null;
  backgroundSweep(
    app,
    async stopped => {
      const rows = await readyWorkspaces(dependencies.pool, after, 100);
      for (const { workspace_id: workspaceId } of rows) {
        if (stopped()) return;
        try {
          for (const work of await dependencies.service.due(workspaceId))
            await startMessageCheck(dependencies.temporal, work);
        } catch {
          app.log.error({ workspaceId }, failure);
        }
        after = workspaceId;
      }
      if (rows.length < 100) after = null;
    },
    failure,
    'message-dispatch',
    { intervalMs: sweepIntervals.sync },
  );
}
