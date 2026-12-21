import { z } from 'zod';
import { employeeSandbox, scenarios } from './employee-local.ts';

const [workspaceId, installationId, userId, scenario] = z
  .tuple([z.uuid(), z.uuid(), z.uuid(), z.enum(scenarios)])
  .parse(process.argv.slice(2));
if (
  process.env.NODE_ENV !== 'development' ||
  process.env.TULIPFARM_ALLOW_PLAN_ONLY_MODELS !== 'true' ||
  new URL(process.env.WORKSPACE_AUTHORING_DATABASE_URL ?? '').hostname !== '127.0.0.1' ||
  (process.env.TEMPORAL_ADDRESS ?? '127.0.0.1:7233') !== '127.0.0.1:7233'
)
  throw new Error('Use the isolated development stack only');

const local = employeeSandbox(workspaceId, scenario);
console.log(JSON.stringify({ scenario, hire: local.hire }));
const { startWorker } = await import('../src/worker.ts');
await startWorker({
  employee: {
    workspaceId,
    installationId,
    userId,
    providers: {
      ...local.providers,
      async read(check, hire) {
        const snapshot = await local.providers.read(check, hire);
        console.log(JSON.stringify({ scenario, check, effects: local.effects, snapshot }));
        return snapshot;
      },
    },
  },
});
