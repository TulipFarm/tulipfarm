import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Recommendation, RecommendationSignals } from '@tulipfarm/recommendations';
import type { WorkspaceRuntime } from '@tulipfarm/workspaces/storage';
import {
  attachRecommendationPreviews,
  createLiveRecommendationPreviewSampler,
} from '../src/recommendation-previews.ts';

const baseSignals: RecommendationSignals = {
  slack: false,
  google: true,
  gmail: true,
  googleCalendar: true,
  github: true,
  table: null,
  workflow: false,
  knowledge: false,
  teammates: false,
};

const dummyRuntime = {} as WorkspaceRuntime;

test('live sampler reads 7-day metadata from Gmail, Calendar, and GitHub and attaches samples by brand', async () => {
  const googleCalls: unknown[] = [];
  const google = {
    read: async (_workspaceId: string, _userId: string, input: unknown) => {
      googleCalls.push(input);
      const op = (input as { operation: { kind: string; messageId?: string } }).operation;
      if (op.kind === 'gmail.messages.list') {
        return { data: { messages: [{ id: 'm1' }, { id: 'm2' }, { id: 'm3' }, { id: 'm4' }] } };
      }
      if (op.kind === 'gmail.messages.get') {
        return {
          data: {
            payload: {
              headers: [
                { name: 'Subject', value: `Customer thread ${op.messageId}` },
                { name: 'From', value: 'Jane Doe <jane@acme.test>' },
                { name: 'Date', value: 'Thu, 10 Dec 2026 12:00:00 +0000' },
              ],
            },
          },
        };
      }
      if (op.kind === 'calendar.events.list') {
        return {
          data: {
            items: [
              {
                summary: 'Q4 Launch Review',
                start: { dateTime: '2026-12-13T15:00:00.000Z' },
                attendees: [{ email: 'a@acme.test' }, { email: 'b@acme.test' }],
              },
            ],
          },
        };
      }
      return { data: {} };
    },
  };

  const github = {
    list: async () => ({
      accounts: [{ id: 'gh-1', state: 'connected', useForChat: true, identity: { login: 'octocat' } }],
    }),
    withCredential: async <T>(
      _workspaceId: string,
      _principal: string,
      _id: string,
      operation: (credential: { accessToken: string; identity: { login: string } }) => Promise<T>,
    ) => operation({ accessToken: 'tok-readonly', identity: { login: 'octocat' } }),
  };

  const fetchedUrls: string[] = [];
  const fetcher: typeof fetch = async input => {
    fetchedUrls.push(String(input));
    return new Response(
      JSON.stringify({
        items: [
          {
            number: 412,
            title: 'Fix retry race in worker',
            repository_url: 'https://api.github.com/repos/acme/api',
            pull_request: {},
          },
        ],
      }),
      { status: 200, headers: { 'content-type': 'application/json' } },
    );
  };

  const sampler = createLiveRecommendationPreviewSampler(dummyRuntime, {
    google,
    github,
    fetcher,
    now: () => new Date('2026-12-12T10:00:00.000Z'),
  });

  const previews = await sampler({
    workspaceId: 'ws-1',
    userId: 'user-1',
    signals: baseSignals,
  });

  assert.equal(previews.gmail?.kind, 'live');
  assert.equal(previews.gmail?.items.length, 3);
  assert.equal(previews.gmail?.items[0]?.title, 'Customer thread m1');
  assert.equal(previews.gmail?.items[0]?.subtitle, 'Jane Doe');

  assert.equal(previews['google-calendar']?.kind, 'live');
  assert.equal(previews['google-calendar']?.items[0]?.title, 'Q4 Launch Review');
  assert.equal(previews['google-calendar']?.items[0]?.subtitle, '2 attendees');

  assert.equal(previews.github?.kind, 'live');
  assert.equal(previews.github?.items[0]?.title, 'Fix retry race in worker');
  assert.equal(previews.github?.items[0]?.subtitle, 'acme/api');
  assert.equal(previews.github?.items[0]?.meta, 'PR #412');
  assert.equal(fetchedUrls.length, 1);
  assert.ok(fetchedUrls[0]?.includes('involves%3Aoctocat'));

  const recommendations: Recommendation[] = [
    {
      id: 'connect-apps',
      kind: 'onboarding',
      label: 'Connect apps',
      brands: ['gmail'],
      action: { kind: 'open', destination: 'integrations' },
    },
    {
      id: 'inbox-triage',
      kind: 'prompt',
      label: 'Summarize recent customer emails',
      brands: ['gmail'],
      action: { kind: 'prompt', prompt: 'Summarize recent customer emails.' },
    },
    {
      id: 'pr-review',
      kind: 'prompt',
      label: 'Review open pull requests',
      brands: ['github'],
      action: { kind: 'prompt', prompt: 'Review open pull requests.' },
    },
  ];

  const attached = attachRecommendationPreviews(recommendations, previews);
  assert.equal(attached[0]?.preview, undefined);
  assert.equal(attached[1]?.preview?.kind, 'live');
  assert.equal(attached[1]?.preview?.sourceLabel, 'Gmail · last 7 days');
  assert.equal(attached[2]?.preview?.kind, 'live');
  assert.equal(attached[2]?.preview?.sourceLabel, 'GitHub · last 7 days');
});

test('live sampler fails open when one provider errors while still returning healthy providers', async () => {
  const google = {
    read: async (_workspaceId: string, _userId: string, input: unknown) => {
      const op = (input as { operation: { kind: string } }).operation;
      if (op.kind === 'gmail.messages.list') throw new Error('gmail token expired');
      return {
        data: {
          items: [{ summary: 'Weekly Sync', start: { date: '2026-12-14' } }],
        },
      };
    },
  };
  const github = {
    list: async () => {
      throw new Error('github unavailable');
    },
    withCredential: async () => {
      throw new Error('should not be called');
    },
  };

  const sampler = createLiveRecommendationPreviewSampler(dummyRuntime, {
    google,
    github,
    now: () => new Date('2026-12-12T10:00:00.000Z'),
  });

  const previews = await sampler({
    workspaceId: 'ws-1',
    userId: 'user-1',
    signals: baseSignals,
  });

  assert.equal(previews.gmail, undefined);
  assert.equal(previews.github, undefined);
  assert.equal(previews['google-calendar']?.kind, 'live');
  assert.equal(previews['google-calendar']?.items[0]?.title, 'Weekly Sync');
});
