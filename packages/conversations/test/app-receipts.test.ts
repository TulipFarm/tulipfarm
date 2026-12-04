import assert from 'node:assert/strict';
import test from 'node:test';
import { appReferences } from '../src/app-receipts.ts';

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
          if (sql.includes('tf_app_builds')) return { rows: [{ status: 'succeeded' }] };
          return {
            rows: [
              {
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
    const refs = await appReferences(tx as never, actor as never, {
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

test('appReferences recognizes apps.page.replace for published private apps', async () => {
  const tx = {
    schema: 'ws_test',
    client: {
      async query() {
        return {
          rows: [
            {
              slug: 'ops-board',
              title: 'Ops Board',
              kind: 'private',
              public_name: null,
              live_release_id: '55555555-5555-4555-8555-555555555555',
            },
          ],
        };
      },
    },
  };
  const refs = await appReferences(tx as never, actor as never, {
    tool: 'apps.page.replace',
    status: 'completed',
    output: {
      result: {
        appId,
        slug: 'ops-board',
        title: 'Ops Board',
        published: true,
      },
    },
  });
  assert.deepEqual(refs, [
    {
      appId,
      slug: 'ops-board',
      title: 'Ops Board',
      kind: 'private',
      published: true,
    },
  ]);
});
