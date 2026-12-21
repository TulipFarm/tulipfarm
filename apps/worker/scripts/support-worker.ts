import { z } from 'zod';
import { sandbox } from './support-local.ts';

const [workspaceId, installationId, userId, scenario] = z
  .tuple([z.uuid(), z.uuid(), z.uuid(), z.enum(['receipt', 'approved-refund'])])
  .parse(process.argv.slice(2));
if (
  process.env.NODE_ENV !== 'development' ||
  process.env.TULIPFARM_ALLOW_PLAN_ONLY_MODELS !== 'true' ||
  new URL(process.env.WORKSPACE_AUTHORING_DATABASE_URL ?? '').hostname !== '127.0.0.1' ||
  (process.env.TEMPORAL_ADDRESS ?? '127.0.0.1:7233') !== '127.0.0.1:7233'
)
  throw new Error('Use the isolated development stack only');

const local = sandbox(scenario === 'receipt' ? 'receipt' : 'refund', workspaceId);
local.enabled = true;
if (scenario === 'approved-refund') local.approve('finance-01');
local.lose.add('send');
const { startWorker } = await import('../src/worker.ts');
await startWorker({
  support: {
    workspaceId,
    installationId,
    userId,
    providers: {
      ...local.providers,
      async read(ticket) {
        const snapshot = await local.providers.read(ticket);
        console.log(JSON.stringify({ scenario, effects: local.effects, snapshot }));
        return snapshot;
      },
    },
  },
});
