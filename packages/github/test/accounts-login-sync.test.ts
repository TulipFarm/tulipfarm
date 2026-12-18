import assert from 'node:assert/strict';
import { test } from 'node:test';
import { createGitHubAccounts, type AccountRuntime } from '../src/accounts.ts';
import { credentialCipher } from '../src/credentials.ts';
import { configurationHash } from '../src/provider.ts';

const workspaceId = '11111111-1111-4111-8111-111111111111';
const accountId = '22222222-2222-4222-8222-222222222222';
const membershipId = '33333333-3333-4333-8333-333333333333';
const userId = '44444444-4444-4444-8444-444444444444';
const actor = { kind: 'human' as const, userId, membershipId };
const keyring = { activeKeyId: 'test', keys: { test: 'ab'.repeat(32) } };
const configuration = {
  clientId: 'fixture-client',
  clientSecret: 'fixture-secret',
  redirectUri: 'http://127.0.0.1:5218/github/callback',
};
const cipher = credentialCipher(keyring);

type StoredAccount = {
  id: string;
  owner_membership_id: string;
  generation: number;
  state: 'active';
  config_hash: string;
  identity: { id: string; login: string };
  scopes: string[];
  credential: unknown;
  expires_at: Date | null;
  refresh_credential: unknown;
  access_expires_at: Date | null;
  use_for_chat: boolean;
  use_for_coding: boolean;
  primary_for_knowledge: boolean;
  created_at: Date;
};

function makeAccount(overrides: Partial<StoredAccount> = {}): StoredAccount {
  const binding = (purpose: 'token' | 'refresh') => ({
    workspaceId,
    accountId,
    membershipId,
    generation: 1,
    purpose,
  });
  return {
    id: accountId,
    owner_membership_id: membershipId,
    generation: 1,
    state: 'active',
    config_hash: configurationHash(configuration),
    identity: { id: '4242', login: 'octo-old' },
    scopes: ['repo'],
    credential: cipher.encrypt(binding('token'), 'access-0'),
    expires_at: null,
    refresh_credential: null,
    access_expires_at: null,
    use_for_chat: true,
    use_for_coding: true,
    primary_for_knowledge: false,
    created_at: new Date('2026-01-01T00:00:00.000Z'),
    ...overrides,
  };
}

function makeRuntime(row: StoredAccount) {
  let inTransaction = false;
  const observedHandles: Array<{ externalId: string; handle: string; current: boolean }> = [];
  const runtime: AccountRuntime = {
    async transaction(_workspaceId, _compatibility, fn) {
      inTransaction = true;
      try {
        const tx = {
          schema: 'ws_test',
          commonVersion: 123,
          client: {
            async query(sql: string, params: unknown[] = []) {
              if (sql.includes('tf_authorization_lock')) {
                return { rows: [{ id: 1 }], rowCount: 1 };
              }
              if (sql.includes('tf_memberships')) {
                return { rows: [{ id: membershipId, user_id: userId, role: 'member' }], rowCount: 1 };
              }
              if (sql.includes('SELECT * FROM') && sql.includes('tf_github_accounts')) {
                return { rows: [{ ...row }], rowCount: 1 };
              }
              if (sql.includes('UPDATE') && sql.includes('tf_github_accounts') && sql.includes('refresh_credential=')) {
                row.credential = params[1];
                row.refresh_credential = params[2];
                row.access_expires_at = new Date(Date.now() + Number(params[3]) * 1000);
                row.expires_at = new Date(Date.now() + Number(params[4]) * 1000);
                return { rows: [], rowCount: 1 };
              }
              if (sql.includes('UPDATE') && sql.includes('tf_github_accounts') && sql.includes('SET identity=$2')) {
                row.identity = params[1] as { id: string; login: string };
                return { rows: [], rowCount: 1 };
              }
              if (sql.includes('tf_member_verified_links')) {
                return { rows: [{ original: row.identity.login, renamed: false }], rowCount: 1 };
              }
              if (sql.includes('SELECT handle, current') && sql.includes('tf_member_external_handle_observations')) {
                return { rows: [], rowCount: 0 };
              }
              if (sql.includes('INSERT INTO') && sql.includes('tf_member_external_handle_observations')) {
                observedHandles.push({
                  externalId: String(params[2]),
                  handle: String(params[3]),
                  current: Boolean(params[6]),
                });
                return { rows: [], rowCount: 1 };
              }
              return { rows: [], rowCount: 0 };
            },
          },
        };
        return await fn(tx as never);
      } finally {
        inTransaction = false;
      }
    },
  };
  return {
    runtime,
    observedHandles,
    isInTransaction: () => inTransaction,
  };
}

test('renew syncs the stored login and member identity observations outside database transactions', async () => {
  const binding = { workspaceId, accountId, membershipId, generation: 1, purpose: 'refresh' as const };
  const row = makeAccount({
    refresh_credential: cipher.encrypt(binding, 'refresh-0'),
    access_expires_at: new Date(Date.now() - 60_000),
    expires_at: new Date(Date.now() + 86_400_000),
  });
  const harness = makeRuntime(row);
  let calledInsideTx = false;
  const service = createGitHubAccounts({
    runtime: harness.runtime,
    configuration,
    keyring,
    fetcher: async url => {
      if (String(url).endsWith('/access_token')) {
        return Response.json({
          access_token: 'access-1',
          token_type: 'bearer',
          expires_in: 28800,
          refresh_token: 'refresh-1',
          refresh_token_expires_in: 15811200,
        });
      }
      if (harness.isInTransaction()) calledInsideTx = true;
      return Response.json({ id: 4242, login: 'octo-new' });
    },
  });

  const seen = await service.withCredential(workspaceId, actor, accountId, async credential => ({
    token: credential.accessToken,
    identity: credential.identity,
  }));

  assert.deepEqual(seen, { token: 'access-1', identity: { id: '4242', login: 'octo-new' } });
  assert.equal(calledInsideTx, false);
  assert.deepEqual(row.identity, { id: '4242', login: 'octo-new' });
  assert.deepEqual(harness.observedHandles, [
    { externalId: '4242', handle: 'octo-old', current: false },
    { externalId: '4242', handle: 'octo-new', current: true },
  ]);
});

test('renew still succeeds with existing identity when /user transiently errors', async () => {
  const binding = { workspaceId, accountId, membershipId, generation: 1, purpose: 'refresh' as const };
  const row = makeAccount({
    refresh_credential: cipher.encrypt(binding, 'refresh-0'),
    access_expires_at: new Date(Date.now() - 60_000),
    expires_at: new Date(Date.now() + 86_400_000),
  });
  const harness = makeRuntime(row);
  const service = createGitHubAccounts({
    runtime: harness.runtime,
    configuration,
    keyring,
    fetcher: async url => {
      if (String(url).endsWith('/access_token')) {
        return Response.json({
          access_token: 'access-1',
          token_type: 'bearer',
          expires_in: 28800,
          refresh_token: 'refresh-1',
          refresh_token_expires_in: 15811200,
        });
      }
      return new Response('bad gateway', { status: 502 });
    },
  });

  const seen = await service.withCredential(workspaceId, actor, accountId, async credential => ({
    token: credential.accessToken,
    identity: credential.identity,
  }));

  assert.deepEqual(seen, { token: 'access-1', identity: { id: '4242', login: 'octo-old' } });
  assert.deepEqual(row.identity, { id: '4242', login: 'octo-old' });
  assert.deepEqual(harness.observedHandles, []);
});

test('non-expiring OAuth token syncs renamed login outside DB transaction and throttles for 6 hours', async () => {
  let currentTime = new Date('2026-01-01T12:00:00.000Z').getTime();
  const row = makeAccount({ created_at: new Date('2026-01-01T00:00:00.000Z') });
  const harness = makeRuntime(row);
  let userCalls = 0;
  let remoteLogin = 'octo-renamed';
  let calledInsideTx = false;
  const service = createGitHubAccounts({
    runtime: harness.runtime,
    configuration,
    keyring,
    now: () => currentTime,
    fetcher: async url => {
      assert.equal(String(url), 'https://api.github.com/user');
      userCalls++;
      if (harness.isInTransaction()) calledInsideTx = true;
      return Response.json({ id: 4242, login: remoteLogin });
    },
  });

  const first = await service.withCredential(workspaceId, actor, accountId, async c => c.identity);
  assert.deepEqual(first, { id: '4242', login: 'octo-renamed' });
  assert.equal(calledInsideTx, false);
  assert.equal(userCalls, 1);
  assert.deepEqual(row.identity, { id: '4242', login: 'octo-renamed' });
  assert.deepEqual(harness.observedHandles, [
    { externalId: '4242', handle: 'octo-old', current: false },
    { externalId: '4242', handle: 'octo-renamed', current: true },
  ]);

  remoteLogin = 'octo-later';
  currentTime += 5 * 60 * 60 * 1000;
  const second = await service.withCredential(workspaceId, actor, accountId, async c => c.identity);
  assert.deepEqual(second, { id: '4242', login: 'octo-renamed' });
  assert.equal(userCalls, 1);

  currentTime += 60 * 60 * 1000;
  const third = await service.withCredential(workspaceId, actor, accountId, async c => c.identity);
  assert.deepEqual(third, { id: '4242', login: 'octo-later' });
  assert.equal(userCalls, 2);
});

test('non-expiring OAuth token ignores transient /user error and ignores mismatched numeric id', async () => {
  const currentTime = new Date('2026-01-01T12:00:00.000Z').getTime();
  const row = makeAccount({ created_at: new Date('2026-01-01T00:00:00.000Z') });
  const harness = makeRuntime(row);
  let mode: 'error' | 'mismatch' = 'error';
  const service = createGitHubAccounts({
    runtime: harness.runtime,
    configuration,
    keyring,
    now: () => currentTime,
    fetcher: async () =>
      mode === 'error'
        ? new Response('service unavailable', { status: 503 })
        : Response.json({ id: 9999, login: 'different-user' }),
  });

  const afterError = await service.withCredential(workspaceId, actor, accountId, async c => c.identity);
  assert.deepEqual(afterError, { id: '4242', login: 'octo-old' });
  assert.deepEqual(row.identity, { id: '4242', login: 'octo-old' });

  mode = 'mismatch';
  const afterMismatch = await service.withCredential(workspaceId, actor, accountId, async c => c.identity);
  assert.deepEqual(afterMismatch, { id: '4242', login: 'octo-old' });
  assert.deepEqual(row.identity, { id: '4242', login: 'octo-old' });
  assert.deepEqual(harness.observedHandles, []);
});
