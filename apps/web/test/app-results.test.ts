import assert from 'node:assert/strict';
import test from 'node:test';
import { appResults } from '../src/features/chat/app-result-helpers.ts';
import type { ConversationMessage } from '../src/features/chat/conversation-api.ts';

type Tool = ConversationMessage['tools'][number];

const tool = (overrides: Partial<Tool>): Tool => ({
  id: 'call-1',
  tool: 'apps.create',
  status: 'completed',
  ...overrides,
});

test('appResults merges published status and liveUrl across create and build tool calls', () => {
  const appId = '11111111-1111-4111-8111-111111111111';
  const merged = appResults([
    tool({
      id: 'call-1',
      tool: 'apps.create',
      apps: [{ appId, slug: 'tulipfarm-status', title: 'TulipFarm Status', kind: 'public' }],
    }),
    tool({
      id: 'call-2',
      // eslint-disable-next-line tulipfarm/product-copy -- A tool name, not user-facing copy.
      tool: 'apps.preview.build',
      apps: [
        {
          appId,
          slug: 'tulipfarm-status',
          title: 'TulipFarm Status',
          kind: 'public',
          buildStatus: 'succeeded',
          published: true,
          liveUrl: 'https://tulipfarm-status.apps.tulipfarm.ai',
        },
      ],
    }),
  ]);
  assert.deepEqual(merged, [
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
});

test('appResults preserves published flag for private apps updated via apps.page.replace', () => {
  const appId = '22222222-2222-4222-8222-222222222222';
  const merged = appResults([
    tool({
      id: 'call-1',
      tool: 'apps.page.replace',
      apps: [{ appId, slug: 'ops-board', title: 'Ops Board', kind: 'private', published: true }],
    }),
  ]);
  assert.deepEqual(merged, [
    {
      appId,
      slug: 'ops-board',
      title: 'Ops Board',
      kind: 'private',
      buildStatus: undefined,
      published: true,
      liveUrl: undefined,
    },
  ]);
});
