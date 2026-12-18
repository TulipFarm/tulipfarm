import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { AppId } from '@tulipfarm/apps';
import { s3AppStorage, selectAppPublisher } from '@tulipfarm/apps/sites';
import { appRepositories, readSourceBundles, type AppTransaction } from '@tulipfarm/apps/store';
import { appBuilder, appHost, creditGate } from '@tulipfarm/extensions';
import { errorAttributes, log } from '@tulipfarm/observability';
import { objectStorageClient } from '@tulipfarm/workspaces/object-storage';
import { commonCompatibility } from '@tulipfarm/workspace-storage/runtime';
import { loadWorkspaceMachineSizes } from '@tulipfarm/workspace-storage/machine-sizes';
import { Pool } from 'pg';
import { databasePools } from '@tulipfarm/config/database-connections';
import { z } from 'zod';
import { createAppActivities, namedWorkspaces, type AppWork } from './app-activities.ts';
import { createAppServerActivities } from './app-server-activities.ts';

type WorkspaceRuntime = {
  transaction<T>(
    workspaceId: string,
    compatibility: { readonly minimum: number; readonly maximum: number },
    action: (tx: AppTransaction & { readonly commonVersion: number }) => Promise<T>,
  ): Promise<T>;
};

export function createAppComposition(options: {
  readonly runtime: WorkspaceRuntime;
  readonly discover: (after: string | null) => Promise<string[]>;
  readonly env?: NodeJS.ProcessEnv;
}) {
  const env = options.env ?? process.env;
  const bucket = env.TULIPFARM_OBJECT_STORAGE_APPS_BUCKET;
  if (!bucket) return undefined;
  const client = objectStorageClient(env);
  const objects = s3AppStorage(client, bucket);
  const platform = new Pool({
    connectionString: z.url().parse(env.WORKSPACE_AUTHORING_DATABASE_URL),
    max: databasePools.appPlatform,
  });
  const transact = <T>(workspaceId: string, action: (tx: AppTransaction) => Promise<T>) =>
    options.runtime.transaction(workspaceId, commonCompatibility, action);
  const repositories = appRepositories({ root: join(tmpdir(), 'tulipfarm-apps'), storage: { client, bucket } });
  const work: AppWork = {
    transact,
    platform,
    objects,
    publisher: selectAppPublisher(env, objects, platform),
    builder: appBuilder(),
    host: appHost(),
    credits: creditGate(),
    source: async (workspaceId, appId, commit) =>
      repositories.open(
        workspaceId,
        appId as AppId,
        commit as Parameters<typeof repositories.open>[2],
        await transact(workspaceId, tx => readSourceBundles(tx, appId as AppId)),
      ),
    async *workspaces() {
      const seen = new Set(await namedWorkspaces(platform));
      let after: string | null = null;
      for (;;) {
        const page = await options.discover(after);
        if (!page.length) break;
        for (const id of page) seen.add(id);
        after = page.at(-1)!;
      }
      yield* seen;
    },
    resolveMemoryMiB: workspaceId =>
      loadWorkspaceMachineSizes(options.runtime, workspaceId).then(settings => settings.executionMemoryMiB),
    resolveCpuMillis: workspaceId =>
      loadWorkspaceMachineSizes(options.runtime, workspaceId).then(settings => settings.executionCpuMillis),
  };
  const { reconcileApps, meterAppTraffic, meterAppUsage: _meterWindow, ...activities } = createAppActivities(work);
  const { reconcileAppServers, sweepServerArtifacts, ...serverActivities } = createAppServerActivities(work);
  return {
    activities: { ...activities, ...serverActivities },
    platform,
    async reconcile(signal: AbortSignal) {
      const failures = (
        await Promise.allSettled([reconcileApps(signal), reconcileAppServers(signal), sweepServerArtifacts(signal)])
      )
        .filter(result => result.status === 'rejected')
        .map(result => result.reason);
      if (failures.length) throw new AggregateError(failures, 'App reconcile failed');
    },
    async meter(signal: AbortSignal, now = Date.now()) {
      const unread = await meterAppTraffic(now, signal);
      if (unread)
        log('warn', 'dependency', 'call_failed', { operation: 'app.usage', ...errorAttributes(unread.error) });
    },
    close: () => platform.end(),
  };
}

export function repeatFromStart(run: () => Promise<void>, ms: number) {
  let running: Promise<void> | undefined;
  const tick = () => {
    running ??= run().finally(() => {
      running = undefined;
    });
  };
  const timer = setInterval(tick, ms);
  timer.unref();
  tick();
  return {
    async stop() {
      clearInterval(timer);
      await running;
    },
  };
}
