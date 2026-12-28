import '@tulipfarm/config/load-secret-files';
import { spawn, type ChildProcess } from 'node:child_process';
import { apiBinary } from './api-binary.ts';
import { once } from 'node:events';
import { configuredExecutionBackend, shutdownExtensions, startExtensions } from '@tulipfarm/extensions';
import { executionConfiguration } from '@tulipfarm/config/execution';
import { captureException, errorAttributes, errorSite, log, startTelemetry } from '@tulipfarm/observability';
import { buildInfo } from './build-info.ts';
import { apiRole, apiTelemetryService } from './api-role.ts';
import { workerHealthProbe } from '@tulipfarm/config/worker-health';

const role = apiRole();
const probe = role === 'jobs' ? undefined : workerHealthProbe(process.env);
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
const { closePlanSessions } = await import('@tulipfarm/agents/plan-sessions');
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
let timer: NodeJS.Timeout | undefined;
let lastHealthy: boolean | undefined;
async function checkWorker() {
  if (!probe || stopping) return;
  const healthy = await probe().then(
    () => true,
    () => false,
  );
  if (healthy !== lastHealthy) {
    console.info(JSON.stringify({ level: healthy ? 'info' : 'warn', event: 'worker_health_mtls', healthy }));
    lastHealthy = healthy;
  }
  if (!stopping) timer = setTimeout(checkWorker, 30000).unref();
}

async function shutdown() {
  if (stopping) return;
  stopping = true;
  clearTimeout(timer);
  front?.kill('SIGTERM');
  try {
    await app.close();
  } catch (error) {
    captureException(error);
    log('error', 'lifecycle', 'shutdown_failed', { ...errorAttributes(error), 'error.site': errorSite(error) });
    process.exitCode = 1;
  } finally {
    setTimeout(() => {
      log('error', 'lifecycle', 'shutdown_failed');
      process.exit();
    }, 10_000).unref();
    await Promise.all([closePlanSessions(), telemetry?.shutdown(), shutdownExtensions()]);
  }
}

process.once('SIGINT', shutdown);
process.once('SIGTERM', shutdown);

try {
  const portValue = process.env.PORT ?? '3001';
  const port = Number(portValue);

  if (!/^\d+$/.test(portValue) || !Number.isInteger(port) || port > 65535) {
    throw Object.assign(new Error('PORT must be an integer between 0 and 65535'), { code: 'port-invalid' });
  }

  const host = process.env.HOST ?? '127.0.0.1';
  if (role === 'jobs') {
    await app.listen({ host, port });
  } else if (process.env.TULIPFARM_API_FALLBACK) {
    const fallback = new URL(process.env.TULIPFARM_API_FALLBACK);
    if (fallback.hostname !== '127.0.0.1' || Number(fallback.port) !== port)
      throw Object.assign(new Error('API backend must match the supervised loopback listener'), {
        code: 'api-backend-mismatch',
      });
    await app.listen({ host: '127.0.0.1', port });
  } else {
    const backend = await app.listen({ host: '127.0.0.1', port: 0 });
    const frontEnv = Object.fromEntries(
      Object.entries(process.env).filter(([key]) => !key.startsWith('WORKER_HEALTH_')),
    );
    front = spawn(apiBinary(), [], {
      stdio: 'inherit',
      env: { ...frontEnv, TULIPFARM_API_BIND: host, TULIPFARM_API_PORT: portValue, TULIPFARM_API_FALLBACK: backend },
    });
    front.once('close', () => {
      if (stopping) return;
      process.exitCode = 1;
      void shutdown();
    });
    await once(front, 'spawn');
  }
  logUnconfiguredIntegrations();
  void checkWorker();
} catch (error) {
  captureException(error);
  log('error', 'lifecycle', 'startup_failed', { ...errorAttributes(error), 'error.site': errorSite(error) });
  process.exitCode = 1;
  await shutdown();
}
