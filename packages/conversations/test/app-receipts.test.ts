import assert from 'node:assert/strict';
import test from 'node:test';
import { appReferences } from '../src/app-receipts.ts';
import { savedToolRecords } from '../src/saved-tool-records.ts';

const actor = {
  userId: '11111111-1111-4111-8111-111111111111',
  membershipId: '22222222-2222-4222-8222-222222222222',
  role: 'owner' as const,
};

const appId = '33333333-3333-4333-8333-333333333333';
const buildId = 'a'.repeat(64);

test('appReferences hydrates liveUrl and published for a published public app build', async () => {
  const previous = process.env.TULIPFARM_APP_SITES_DOMAIN;
  process.env.TULIPFARM_APP_SITES_DOMAIN = 'apps.tulipfarm.ai';
  try {
    const tx = {
      schema: 'ws_test',
      client: {
        async query(sql: string) {
          if (sql.includes('to_regclass')) return { rows: [{ installed: true }] };
          if (sql.includes('tf_app_builds')) return { rows: [{ key: buildId, app_id: appId, status: 'succeeded' }] };
          return {
            rows: [
              {
                key: appId,
                slug: 'tulipfarm-status',
                title: 'TulipFarm Status',
                kind: 'public',
                public_name: 'tulipfarm-status',
                live_release_id: '44444444-4444-4444-8444-444444444444',
              },
            ],
          };
        },
      },
    };
    const refs = await appReferences(savedToolRecords(tx as never, actor, []), {
      // eslint-disable-next-line tulipfarm/product-copy -- A tool name, not user-facing copy.
      tool: 'apps.preview.build',
      status: 'completed',
      output: {
        result: {
          appId,
          slug: 'tulipfarm-status',
          title: 'TulipFarm Status',
          buildId,
          status: 'succeeded',
          published: true,
        },
      },
    });
    assert.deepEqual(refs, [
      {
        appId,
        slug: 'tulipfarm-status',
        title: 'TulipFarm Status',
        kind: 'public',
        buildStatus: 'succeeded',
        published: true,
        liveUrl: 'https://tulipfarm-status.apps.tulipfarm.ai',
      },
    ]);
  } finally {
    if (previous === undefined) delete process.env.TULIPFARM_APP_SITES_DOMAIN;
    else process.env.TULIPFARM_APP_SITES_DOMAIN = previous;
  }
});
