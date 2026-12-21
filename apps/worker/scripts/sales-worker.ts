import { z } from 'zod';
import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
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

const directory = join(homedir(), '.tulipfarm', 'sales-sandbox');
mkdirSync(directory, { recursive: true, mode: 0o700 });
const { simulator, offer } = salesSandbox(
  scenario,
  new DatabaseSync(join(directory, `${workspaceId}-${installationId}.sqlite`)),
);
console.log(JSON.stringify({ scenario, offer }));
const { startWorker } = await import('../src/worker.ts');
await startWorker(undefined, undefined, { workspaceId, installationId, userId, simulator });
