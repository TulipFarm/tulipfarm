import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import type { createSystemPackages } from '@tulipfarm/agents/system-packages';
import { errorAttributes } from '@tulipfarm/observability';
import { backgroundSweep, readyWorkspaces, sweepIntervals } from './background-sweep.ts';
import { runInstallation } from './system-package-runner.ts';

export function registerSystemPackageSweep(
  app: FastifyInstance,
  pool: Pool,
  service: ReturnType<typeof createSystemPackages>,
) {
  let after: string | null = null;
  backgroundSweep(
    app,
    async stopped => {
      const workspaces = await readyWorkspaces(pool, after, 20);
      for (const workspace of workspaces) {
        if (stopped()) return;
        try {
          for (const installation of await service.pending(workspace.workspace_id)) {
            if (stopped()) return;
            await runInstallation(
              service,
              app.log,
              { workspaceId: workspace.workspace_id, user: installation.user_id, id: installation.id },
              stopped,
            );
          }
        } catch (error) {
          app.log.error(
            { workspaceId: workspace.workspace_id, ...errorAttributes(error) },
            'Package installation discovery will retry',
          );
        }
        after = workspace.workspace_id;
      }
      if (workspaces.length < 20) after = null;
    },
    'Package installation discovery will retry',
    'system-package-dispatch',
    { intervalMs: sweepIntervals.recovery },
  );
}
