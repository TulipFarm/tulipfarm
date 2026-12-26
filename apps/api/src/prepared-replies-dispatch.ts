import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import type { createPreparedReplies } from '@tulipfarm/google-workspace/replies';
import { backgroundSweep, readyWorkspaces, sweepIntervals } from './background-sweep.ts';
import type { createTemporalClient } from './temporal.ts';

export function registerPreparedReplyDispatch(
  app: FastifyInstance,
  dependencies: {
    pool: Pool;
    service: Pick<ReturnType<typeof createPreparedReplies>, 'due'>;
    temporal: ReturnType<typeof createTemporalClient>;
  },
) {
  const failure = 'Prepared reply discovery will retry';
  let after: string | null = null;
  backgroundSweep(
    app,
    async stopped => {
      const rows = await readyWorkspaces(dependencies.pool, after, 100);
      for (const { workspace_id: workspaceId } of rows) {
        if (stopped()) return;
        try {
          for (const work of await dependencies.service.due(workspaceId))
            await dependencies.temporal.connection.withDeadline(Date.now() + 10_000, () =>
              dependencies.temporal.client.workflow.start('gmailPreparedReplies', {
                workflowId: `gmail-prepared-replies-v1-${work.workspaceId}-${work.settingsId}`,
                taskQueue: process.env.TEMPORAL_TASK_QUEUE ?? 'tulipfarm',
                args: [work],
                workflowIdConflictPolicy: 'USE_EXISTING',
                workflowIdReusePolicy: 'ALLOW_DUPLICATE',
              }),
            );
        } catch {
          app.log.error({ workspaceId }, failure);
        }
        after = workspaceId;
      }
      if (rows.length < 100) after = null;
    },
    failure,
    'prepared-reply-dispatch',
    { intervalMs: sweepIntervals.sync },
  );
}
