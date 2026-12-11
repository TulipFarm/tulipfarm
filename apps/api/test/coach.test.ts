import assert from 'node:assert/strict';
import { test } from 'node:test';
import Fastify from 'fastify';
import { AccessDenied } from '@tulipfarm/access';
import { StorageUnavailableError } from '@tulipfarm/workspace-storage/runtime';
import type { WorkspaceRuntime } from '@tulipfarm/workspaces/storage';
import { registerCoach } from '../src/coach.ts';

const workspaceId = '11111111-1111-4111-8111-111111111111';
const auth = (userId: string | null) =>
  ({
    api: {
      getSession: async () => (userId ? { user: { id: userId }, session: { id: 'sess-1' } } : null),
    },
  }) as unknown as Parameters<typeof registerCoach>[1]['auth'];

test('coach routes reject unauthenticated requests, bad UUIDs, and cross-origin mutations', async () => {
  const app = Fastify();
  registerCoach(app, {
    auth: auth(null),
    runtime: {
      transaction: async () => {
        throw new Error('unused');
      },
    } as unknown as WorkspaceRuntime,
  });

  const unauth = await app.inject({ method: 'GET', url: `/workspaces/${workspaceId}/coach` });
  assert.equal(unauth.statusCode, 401);

  await app.close();

  const authed = Fastify();
  registerCoach(authed, {
    auth: auth('user-1'),
    runtime: {
      transaction: async () => {
        throw new AccessDenied();
      },
    } as unknown as WorkspaceRuntime,
  });

  const badId = await authed.inject({ method: 'GET', url: '/workspaces/not-a-uuid/coach' });
  assert.equal(badId.statusCode, 400);

  const denied = await authed.inject({ method: 'GET', url: `/workspaces/${workspaceId}/coach` });
  assert.equal(denied.statusCode, 404);

  const crossOrigin = await authed.inject({
    method: 'POST',
    url: `/workspaces/${workspaceId}/coach/snooze`,
    headers: { origin: 'https://evil.example', 'content-type': 'application/json' },
    payload: { hours: 24 },
  });
  assert.equal(crossOrigin.statusCode, 403);

  const badBody = await authed.inject({
    method: 'POST',
    url: `/workspaces/${workspaceId}/coach/snooze`,
    headers: { origin: 'http://localhost:5173', 'content-type': 'application/json' },
    payload: { hours: 99 },
  });
  assert.equal(badBody.statusCode, 400);

  const badRestore = await authed.inject({
    method: 'POST',
    url: `/workspaces/${workspaceId}/coach/restore`,
    headers: { origin: 'http://localhost:5173', 'content-type': 'application/json' },
    payload: { fingerprint: 'not-hex' },
  });
  assert.equal(badRestore.statusCode, 400);

  const crossOriginRefresh = await authed.inject({
    method: 'POST',
    url: `/workspaces/${workspaceId}/coach/refresh`,
    headers: { origin: 'https://evil.example', 'content-type': 'application/json' },
    payload: {},
  });
  assert.equal(crossOriginRefresh.statusCode, 403);

  const deniedRefresh = await authed.inject({
    method: 'POST',
    url: `/workspaces/${workspaceId}/coach/refresh`,
    headers: { origin: 'http://localhost:5173', 'content-type': 'application/json' },
    payload: {},
  });
  assert.equal(deniedRefresh.statusCode, 404);

  await authed.close();
});

test('coach routes map storage unavailable to 503', async () => {
  const app = Fastify();
  registerCoach(app, {
    auth: auth('user-1'),
    runtime: {
      transaction: async () => {
        throw new StorageUnavailableError('unavailable', 'db offline');
      },
    } as unknown as WorkspaceRuntime,
  });

  const response = await app.inject({ method: 'GET', url: `/workspaces/${workspaceId}/coach` });
  assert.equal(response.statusCode, 503);
  assert.equal(response.headers['cache-control'], 'no-store');
  await app.close();
});

test('coach refresh dispatches recommendation work immediately after commit', async () => {
  const membershipId = '22222222-2222-4222-8222-222222222222';
  const dispatched: Array<{ workspaceId: string; membershipId: string }> = [];
  const state = {
    mode: 'ongoing' as const,
    progress: { completed: 3, total: 4 },
    starter: [],
    card: null,
    cards: [],
    dismissed: [],
    cooldownUntil: null,
    signals: { signedInWithGoogle: false, emailDomainKind: 'business' as const },
    context: {
      direction: null,
      connected: { gmail: false, calendar: false, drive: false, slack: false, github: false },
      counts: { agents: 0, tables: 0, workflows: 0 },
      recommendationsStatus: 'pending' as const,
      lastUpdatedAt: null,
    },
  };
  const app = Fastify();
  registerCoach(app, {
    auth: auth('user-1'),
    runtime: {
      transaction: async () => ({ membershipId, state }),
    } as unknown as WorkspaceRuntime,
    dispatch: async (wsId, memberId) => {
      dispatched.push({ workspaceId: wsId, membershipId: memberId });
    },
  });

  const response = await app.inject({
    method: 'POST',
    url: `/workspaces/${workspaceId}/coach/refresh`,
    headers: { origin: 'http://localhost:5173', 'content-type': 'application/json' },
    payload: {},
  });
  assert.equal(response.statusCode, 200);
  assert.deepEqual(dispatched, [{ workspaceId, membershipId }]);
  await app.close();
});
