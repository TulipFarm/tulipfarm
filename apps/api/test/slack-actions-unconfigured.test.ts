import assert from 'node:assert/strict';
import test from 'node:test';
import Fastify from 'fastify';
import { registerSlackActions } from '../src/slack-actions.ts';

const workspaceId = '11111111-1111-4111-8111-111111111111';

function buildApp(authenticated: boolean) {
  const app = Fastify();
  const auth = {
    api: {
      getSession: async () =>
        authenticated
          ? {
              user: { id: '22222222-2222-4222-8222-222222222222', email: 'dev@tulipfarm.test' },
              session: { id: '33333333-3333-4333-8333-333333333333' },
            }
          : null,
    },
  } as unknown as Parameters<typeof registerSlackActions>[1]['auth'];

  registerSlackActions(app, {
    auth,
    pool: { query: async () => ({ rows: [], rowCount: 0 }) } as unknown as Parameters<
      typeof registerSlackActions
    >[1]['pool'],
    runtime: {} as Parameters<typeof registerSlackActions>[1]['runtime'],
    resolveConfirmationCredential: async () => '',
  });
  return app;
}

test('unconfigured slack destinations route returns empty list on GET and 503 on PUT', async t => {
  const previous = process.env.SLACK_CONFIGURATION;
  delete process.env.SLACK_CONFIGURATION;
  t.after(() => {
    if (previous === undefined) delete process.env.SLACK_CONFIGURATION;
    else process.env.SLACK_CONFIGURATION = previous;
  });

  const app = buildApp(true);
  t.after(() => app.close());

  const getOk = await app.inject({
    method: 'GET',
    url: `/workspaces/${workspaceId}/slack/destinations`,
  });
  assert.equal(getOk.statusCode, 200);
  assert.equal(getOk.headers['cache-control'], 'no-store');
  assert.deepEqual(getOk.json(), { destinations: [] });

  const badId = await app.inject({
    method: 'GET',
    url: '/workspaces/not-a-uuid/slack/destinations',
  });
  assert.equal(badId.statusCode, 400);
  assert.deepEqual(badId.json(), { error: 'invalid-request' });

  const putUntrusted = await app.inject({
    method: 'PUT',
    url: `/workspaces/${workspaceId}/slack/destinations`,
    headers: { origin: 'https://evil.example' },
    payload: {},
  });
  assert.equal(putUntrusted.statusCode, 403);
  assert.deepEqual(putUntrusted.json(), { error: 'untrusted-origin' });

  const putBadId = await app.inject({
    method: 'PUT',
    url: '/workspaces/not-a-uuid/slack/destinations',
    headers: { origin: 'http://localhost:5173' },
    payload: {},
  });
  assert.equal(putBadId.statusCode, 400);
  assert.deepEqual(putBadId.json(), { error: 'invalid-request' });

  const putUnavailable = await app.inject({
    method: 'PUT',
    url: `/workspaces/${workspaceId}/slack/destinations`,
    headers: { origin: 'http://localhost:5173' },
    payload: {},
  });
  assert.equal(putUnavailable.statusCode, 503);
  assert.deepEqual(putUnavailable.json(), { error: 'slack-action-unavailable' });
});

test('unconfigured slack destinations route requires authentication', async t => {
  const previous = process.env.SLACK_CONFIGURATION;
  delete process.env.SLACK_CONFIGURATION;
  t.after(() => {
    if (previous === undefined) delete process.env.SLACK_CONFIGURATION;
    else process.env.SLACK_CONFIGURATION = previous;
  });

  const app = buildApp(false);
  t.after(() => app.close());

  const getResponse = await app.inject({
    method: 'GET',
    url: `/workspaces/${workspaceId}/slack/destinations`,
  });
  assert.equal(getResponse.statusCode, 401);
  assert.deepEqual(getResponse.json(), { error: 'sign-in-required' });

  const putResponse = await app.inject({
    method: 'PUT',
    url: `/workspaces/${workspaceId}/slack/destinations`,
    headers: { origin: 'http://localhost:5173' },
    payload: {},
  });
  assert.equal(putResponse.statusCode, 401);
  assert.deepEqual(putResponse.json(), { error: 'sign-in-required' });
});
