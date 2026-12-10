import assert from 'node:assert/strict';
import test from 'node:test';
import type { AuthorizationTransaction } from '@tulipfarm/access';
import { createSecretBrowserPreflight } from '../src/secret-browser-preflight.ts';

const baseRequest = {
  purpose: 'GitHub token for opening pull requests',
  destinations: [{ kind: 'host' as const, host: 'api.github.com' }],
  fields: [{ id: 'pat', label: 'GitHub PAT', kind: 'token' as const, placement: { kind: 'bearer' as const } }],
};

const baseInput = {
  workspaceId: '11111111-1111-4111-8111-111111111111',
  conversationId: '22222222-2222-4222-8222-222222222222',
  turnId: '33333333-3333-4333-8333-333333333333',
  membershipId: '44444444-4444-4444-8444-444444444444',
  request: baseRequest,
};

const browserHost = { url: 'http://127.0.0.1:4100', token: 'test-token' };

function fakeTx(priorToolCount: number): AuthorizationTransaction {
  return {
    schema: 'ws_test',
    client: {
      query: async () => ({ rowCount: priorToolCount, rows: priorToolCount ? [{ '?column?': 1 }] : [] }),
    },
  } as unknown as AuthorizationTransaction;
}

test('requests browser-assisted setup first when browser is available, no saved secret matches, and session is not open', async () => {
  const preflight = createSecretBrowserPreflight({
    resolveBrowserHost: () => browserHost,
    createClient: () => ({ state: async () => null }),
    hasMatchingSaved: async () => false,
  });
  const outcome = await preflight(fakeTx(0), baseInput);
  assert.equal(outcome.ok, false);
  assert.equal((outcome.result as { error?: string }).error, 'open-browser-first');
});

test('allows secrets.request directly when a matching saved secret already exists', async () => {
  const preflight = createSecretBrowserPreflight({
    resolveBrowserHost: () => browserHost,
    createClient: () => ({ state: async () => null }),
    hasMatchingSaved: async () => true,
  });
  const outcome = await preflight(fakeTx(0), baseInput);
  assert.deepEqual(outcome, { ok: true });
});

test('requests browser-assisted setup first when requireNew is true even if a matching saved secret exists', async () => {
  const preflight = createSecretBrowserPreflight({
    resolveBrowserHost: () => browserHost,
    createClient: () => ({ state: async () => null }),
    hasMatchingSaved: async () => true,
  });
  const outcome = await preflight(fakeTx(0), {
    ...baseInput,
    request: {
      ...baseRequest,
      fields: [{ ...baseRequest.fields[0], requireNew: true }],
    },
  });
  assert.equal(outcome.ok, false);
  assert.equal((outcome.result as { error?: string }).error, 'open-browser-first');
});

test('requests browser-assisted setup first when purpose asks for a classic replacement token even if a matching saved secret exists', async () => {
  const preflight = createSecretBrowserPreflight({
    resolveBrowserHost: () => browserHost,
    createClient: () => ({ state: async () => null }),
    hasMatchingSaved: async () => true,
  });
  const outcome = await preflight(fakeTx(0), {
    ...baseInput,
    request: {
      ...baseRequest,
      purpose: 'A classic GitHub Personal Access Token (ghp_...) with public_repo scope is required',
      fields: [{ ...baseRequest.fields[0], label: 'GitHub Classic PAT (public_repo)' }],
    },
  });
  assert.equal(outcome.ok, false);
  assert.equal((outcome.result as { error?: string }).error, 'open-browser-first');
});

test('allows secrets.request when a browser session is already open', async () => {
  const preflight = createSecretBrowserPreflight({
    resolveBrowserHost: () => browserHost,
    createClient: () => ({
      state: async () => ({
        sessionId: 'sess-1',
        url: 'https://github.com/settings/tokens/new',
        title: 'New Personal Access Token',
        tabs: [],
      }),
    }),
    hasMatchingSaved: async () => false,
  });
  const outcome = await preflight(fakeTx(0), baseInput);
  assert.deepEqual(outcome, { ok: true });
});

test('allows secrets.request when browser or secrets.request already ran in this turn', async () => {
  const preflight = createSecretBrowserPreflight({
    resolveBrowserHost: () => browserHost,
    createClient: () => ({ state: async () => null }),
    hasMatchingSaved: async () => false,
  });
  const outcome = await preflight(fakeTx(1), baseInput);
  assert.deepEqual(outcome, { ok: true });
});

test('allows secrets.request when browser host is not configured', async () => {
  const preflight = createSecretBrowserPreflight({
    resolveBrowserHost: () => null,
    createClient: () => ({ state: async () => null }),
    hasMatchingSaved: async () => false,
  });
  const outcome = await preflight(fakeTx(0), baseInput);
  assert.deepEqual(outcome, { ok: true });
});
