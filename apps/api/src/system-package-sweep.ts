import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import type { createSystemPackages } from '@tulipfarm/agents/system-packages';
import { errorAttributes } from '@tulipfarm/observability';
import { backgroundSweep, readyWorkspaces, sweepIntervals } from './background-sweep.ts';
import type { InstallationRunner } from './system-package-runner.ts';

const page = 100;

export function registerSystemPackageSweep(
  app: FastifyInstance,
  pool: Pool,
  service: ReturnType<typeof createSystemPackages>,
  run: InstallationRunner,
) {
  backgroundSweep(
    app,
    async stopped => {
      let after: string | null = null;
      while (!stopped()) {
        const workspaces = await readyWorkspaces(pool, after, page);
        for (const { workspace_id: workspaceId } of workspaces) {
          if (stopped()) return;
          try {
            for (const { user_id: user, id } of await service.pending(workspaceId)) run({ workspaceId, user, id });
          } catch (error) {
            app.log.error({ workspaceId, ...errorAttributes(error) }, 'Package installation discovery will retry');
          }
          after = workspaceId;
        }
        if (workspaces.length < page) return;
      }
    },
    'Package installation discovery will retry',
    'system-package-dispatch',
    { intervalMs: sweepIntervals.recovery },
  );
}
