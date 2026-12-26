import assert from 'node:assert/strict';
import { test } from 'node:test';
import Fastify from 'fastify';
import { privateAppViewerHeader, type AppId, type MembershipId } from '@tulipfarm/apps';
import { signPrivateAppViewer } from '../../../packages/apps/test/gateway-fixture.ts';
import type { ExternalApi } from '../src/external-api.ts';
import { registerPrivateAppApi, type PrivateAppApiDependencies } from '../src/private-app-api.ts';

const secret = Buffer.from('private-app-api-test-secret-key-32b');
const baseClaim = {
  workspaceId: '11111111-1111-4111-8111-111111111111',
  appId: '22222222-2222-4222-8222-222222222222' as AppId,
  membershipId: '33333333-3333-4333-8333-333333333333' as MembershipId,
  mode: 'live' as const,
};

test('private-app-api verifies HMAC viewer claims, enforces allowlist, and serves /me', async t => {
  const app = Fastify();
  let role: 'use' | 'edit' | null = 'use';
  const listed: string[] = [];
  const api = {
    listTables: async (principal: { userId: string }) => {
      listed.push(principal.userId);
      return { tables: [], nextCursor: null };
    },
  } as unknown as ExternalApi;
  registerPrivateAppApi(app, {
    secret,
    resolveViewer: async claim =>
      role
        ? {
            userId: 'user-1',
            membershipId: claim.membershipId,
            workspaceId: claim.workspaceId,
            appId: claim.appId,
            appRole: role,
            mode: claim.mode,
          }
        : null,
    api,
    workflows: {} as PrivateAppApiDependencies['workflows'],
  });
  t.after(() => app.close());

  const noHeader = await app.inject({ method: 'GET', url: '/private-app-api/me' });
  assert.equal(noHeader.statusCode, 404);

  const token = signPrivateAppViewer(secret, { ...baseClaim, mintedAt: Math.floor(Date.now() / 1000) });
  const me = await app.inject({
    method: 'GET',
    url: '/private-app-api/me',
    headers: { [privateAppViewerHeader]: token },
  });
  assert.equal(me.statusCode, 200);
  assert.equal(me.json().userId, 'user-1');
  assert.equal(me.json().appRole, 'use');

  const tables = await app.inject({
    method: 'GET',
    url: '/private-app-api/tables',
    headers: { [privateAppViewerHeader]: token },
  });
  assert.equal(tables.statusCode, 200);
  assert.deepEqual(listed, ['user-1']);

  const forbidden = await app.inject({
    method: 'GET',
    url: '/private-app-api/billing',
    headers: { [privateAppViewerHeader]: token },
  });
  assert.equal(forbidden.statusCode, 403);

  const draftToken = signPrivateAppViewer(secret, {
    ...baseClaim,
    mode: 'draft',
    mintedAt: Math.floor(Date.now() / 1000),
  });
  const draftDenied = await app.inject({
    method: 'GET',
    url: '/private-app-api/me',
    headers: { [privateAppViewerHeader]: draftToken },
  });
  assert.equal(draftDenied.statusCode, 403);

  role = null;
  const revoked = await app.inject({
    method: 'GET',
    url: '/private-app-api/me',
    headers: { [privateAppViewerHeader]: token },
  });
  assert.equal(revoked.statusCode, 403);
});
