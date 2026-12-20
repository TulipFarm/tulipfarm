import { z } from 'zod';
import { salesSandbox, scenarios } from './sales-local.ts';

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

const { simulator, offer } = salesSandbox(scenario);
console.log(JSON.stringify({ scenario, offer }));
const { startWorker } = await import('../src/worker.ts');
await startWorker(undefined, undefined, { workspaceId, installationId, userId, simulator });
