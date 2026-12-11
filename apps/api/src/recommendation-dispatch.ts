import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import { z } from 'zod';
import { createRecommendationWork } from '@tulipfarm/recommendations/work';
import { recommendationEligibility } from '@tulipfarm/recommendations/configuration';
import type { WorkspaceRuntime } from '@tulipfarm/workspaces/storage';
import type { createTemporalClient } from './temporal.ts';
import { backgroundSweep, readyWorkspaces, sweepIntervals } from './background-sweep.ts';

export async function dispatchRecommendationMember(
  temporal: ReturnType<typeof createTemporalClient>,
  workspaceId: string,
  membershipId: string,
) {
  await temporal.connection.withDeadline(Date.now() + 10_000, () =>
    temporal.client.workflow.signalWithStart('rebuildRecommendations', {
      workflowId: `recommendations-v1-${workspaceId}-${membershipId}`,
      taskQueue: `${process.env.TEMPORAL_TASK_QUEUE ?? 'tulipfarm'}-recommendations`,
      args: [workspaceId, membershipId],
      signal: 'wakeRecommendations',
      signalArgs: [],
      workflowIdConflictPolicy: 'USE_EXISTING',
      workflowIdReusePolicy: 'ALLOW_DUPLICATE',
    }),
  );
}

async function activeSessionUserIds(pool: Pick<Pool, 'query'>): Promise<string[]> {
  return z
    .array(z.object({ user_id: z.string() }))
    .parse(
      (
        await pool.query(
          `SELECT DISTINCT user_id::text AS user_id FROM app.sessions WHERE expires_at > clock_timestamp()`,
        )
      ).rows,
    )
    .map(row => row.user_id);
}

export function registerRecommendationDispatch(
  app: FastifyInstance,
  dependencies: {
    pool: Pool;
    runtime: WorkspaceRuntime;
    temporal: ReturnType<typeof createTemporalClient>;
  },
) {
  const work = createRecommendationWork(dependencies.runtime);
  const eligible = recommendationEligibility(dependencies.pool);
  let after: string | null = null;
  const memberCursors = new Map<string, string>();
  backgroundSweep(
    app,
    async stopped => {
      const activeUserIds = await activeSessionUserIds(dependencies.pool).catch(() => null);
      const workspaces = await readyWorkspaces(dependencies.pool, after, 100);
      for (const row of workspaces) {
        if (stopped()) return;
        try {
          await work.compactEvents(row.workspace_id);
          await work.expireInvitations(row.workspace_id);
          if (activeUserIds && activeUserIds.length > 0) {
            await work.enqueueScheduledRefreshes(row.workspace_id, { activeUserIds });
          }
          const members = await work.pending(row.workspace_id, memberCursors.get(row.workspace_id) ?? null);
          for (const member of members) {
            if (stopped()) return;
            if (!(await eligible(row.workspace_id, member.userId))) continue;
            try {
              await dispatchRecommendationMember(dependencies.temporal, row.workspace_id, member.membershipId);
              app.log.info(
                {
                  workspaceId: row.workspace_id,
                  membershipId: member.membershipId,
                  queueAgeMs: Math.max(0, Date.now() - member.queuedAt.getTime()),
                },
                'Recommendation work dispatched',
              );
            } catch {
              app.log.error(
                { workspaceId: row.workspace_id, membershipId: member.membershipId },
                'Recommendation member delivery will retry',
              );
            }
          }
          if (members.length === 100) memberCursors.set(row.workspace_id, members.at(-1)!.membershipId);
          else memberCursors.delete(row.workspace_id);
        } catch {
          app.log.error({ workspaceId: row.workspace_id }, 'Recommendation delivery will retry');
        }
        after = row.workspace_id;
      }
      if (workspaces.length < 100) after = null;
    },
    'Recommendation queue discovery will retry',
    'recommendation-dispatch',
    { intervalMs: sweepIntervals.sync },
  );
}
