import type { FastifyInstance } from 'fastify';
import { errorAttributes } from '@tulipfarm/observability';
import { officialSkillsConfig } from '@tulipfarm/agents/official-skills';
import {
  startOfficialSkillsCachePoller,
  syncOfficialSkillsToStore,
  type OfficialSkillsQueryablePool,
} from '@tulipfarm/agents/official-skills-store';
import { backgroundSweep } from './background-sweep.ts';

export function registerOfficialSkillsSync(app: FastifyInstance, pool: OfficialSkillsQueryablePool) {
  const config = officialSkillsConfig();
  const abort = new AbortController();
  let poller: ReturnType<typeof startOfficialSkillsCachePoller> | undefined;

  app.addHook('onReady', async () => {
    poller = startOfficialSkillsCachePoller({
      pool,
      onError: error => {
        app.log.error(errorAttributes(error), 'Official skills cache refresh failed');
      },
    });
  });

  app.addHook('onClose', async () => {
    abort.abort();
    await poller?.stop();
  });

  backgroundSweep(
    app,
    async () => {
      const result = await syncOfficialSkillsToStore({ pool, signal: abort.signal });
      if (result.status === 'updated') {
        app.log.info(
          {
            bundleSha256: result.bundleSha256,
            commitSha: result.commitSha,
            skillCount: result.skillCount,
          },
          'Official skills bundle synced',
        );
      }
    },
    'Official skills sync failed',
    'official-skills-sync',
    { immediate: true, intervalMs: config.syncIntervalSeconds * 1000 },
  );
}
