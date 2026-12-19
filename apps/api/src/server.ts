import '@tulipfarm/config/load-secret-files';
import { spawn, type ChildProcess } from 'node:child_process';
import { apiBinary } from './api-binary.ts';
import { once } from 'node:events';
import { configuredExecutionBackend, shutdownExtensions, startExtensions } from '@tulipfarm/extensions';
import { executionConfiguration } from '@tulipfarm/config/execution';
import { captureException, log, startTelemetry } from '@tulipfarm/observability';
import { buildInfo } from './build-info.ts';
import { apiRole, apiTelemetryService } from './api-role.ts';

const role = apiRole();
const service = apiTelemetryService(role);
await startExtensions('api', { resolve: specifier => import.meta.resolve(specifier), service });
try {
  configuredExecutionBackend(executionConfiguration());
} catch (error) {
  await shutdownExtensions();
  throw error;
}
const telemetry = startTelemetry(buildInfo, { serviceName: service });
const buildApp = role === 'jobs' ? (await import('./jobs-app.ts')).buildJobsApp : (await import('./app.ts')).buildApp;
const { logUnconfiguredIntegrations } = await import('./integration-status.ts');

const { loadModelCatalog } = await import('@tulipfarm/config');
const { publicGuideWarnings } = await import('./public-guide-model.ts');
const { publicWebConfiguration } = await import('@tulipfarm/config/public-web');
publicWebConfiguration();
for (const msg of [...loadModelCatalog().warnings, ...publicGuideWarnings()])
  console.warn(JSON.stringify({ level: 'warn', msg }));

if (role !== 'jobs' && !process.env.TULIPFARM_API_FALLBACK && !process.env.BETTER_AUTH_SECRET) {
  const { authConfig } = await import('./better-auth.ts');
  process.env.BETTER_AUTH_SECRET = authConfig().secret;
}
const app = buildApp();
let front: ChildProcess | undefined;
let stopping = false;

async function shutdown() {
  if (stopping) return;
  stopping = true;
  front?.kill('SIGTERM');
  try {
    await app.close();
  } catch (error) {
    captureException(error);
    log('error', 'lifecycle', 'shutdown_failed');
    process.exitCode = 1;
  } finally {
    await Promise.all([telemetry?.shutdown(), shutdownExtensions()]);
  }
}

process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);

try {
  const portValue = process.env.PORT ?? '3001';
  const port = Number(portValue);

  if (!/^\d+$/.test(portValue) || !Number.isInteger(port) || port > 65535) {
    throw new Error('PORT must be an integer between 0 and 65535');
  }

  const host = process.env.HOST ?? '127.0.0.1';
  if (role === 'jobs') {
    await app.listen({ host, port });
  } else if (process.env.TULIPFARM_API_FALLBACK) {
    const fallback = new URL(process.env.TULIPFARM_API_FALLBACK);
    if (fallback.hostname !== '127.0.0.1' || Number(fallback.port) !== port)
      throw new Error('API backend must match the supervised loopback listener');
    await app.listen({ host: '127.0.0.1', port });
  } else {
    const backend = await app.listen({ host: '127.0.0.1', port: 0 });
    front = spawn(apiBinary(), [], {
      stdio: 'inherit',
      env: { ...process.env, TULIPFARM_API_BIND: host, TULIPFARM_API_PORT: portValue, TULIPFARM_API_FALLBACK: backend },
    });
    front.once('close', () => {
      if (stopping) return;
      process.exitCode = 1;
      void shutdown();
    });
    await once(front, 'spawn');
  }
  logUnconfiguredIntegrations();
} catch (error) {
  captureException(error);
  log('error', 'lifecycle', 'startup_failed');
  process.exitCode = 1;
  await shutdown();
}
