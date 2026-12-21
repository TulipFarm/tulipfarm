import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { escapeIdentifier, escapeLiteral } from 'pg';
import { qualified } from '@tulipfarm/workspace-storage/runtime';
import {
  fixture,
  markWorkspaceReady,
  denied,
  connect,
} from '../../../packages/workspace-storage/test/integration/fixture.ts';
import { encryptCredential } from '../../../packages/workspaces/src/credentials.ts';
import { readMigrations } from '../../database/src/migrations.ts';
import { rustFront } from './rust-front.ts';

test('workspace entry through the public listener checks live membership and remembers only accessible workspaces', async t => {
  const db = await fixture();
  const old = { ...process.env };
  const url = new URL(db.connectionString);
  url.username = `entry_${randomUUID().replaceAll('-', '')}`;
  url.password = randomBytes(32).toString('hex');
  const role = escapeIdentifier(url.username);
  const cleanup = async () => {
    process.env = old;
    await db.close();
    const admin = await connect(old.TEST_ADMIN_DATABASE_URL);
    try {
      await admin.query(`DROP ROLE IF EXISTS ${role}`);
    } finally {
      await admin.end();
    }
  };
  let app, front;
  t.after(async () => {
    try {
      await front?.close();
      await app?.close();
    } finally {
      await cleanup();
    }
  });
  await db.platform.query('SET search_path TO app; DROP TABLE app.accounts');
  for (const migration of await readMigrations(fileURLToPath(new URL('../../database/migrations', import.meta.url))))
    await db.platform.query(migration.sql);
  await db.databaseAdmin.query(`CREATE ROLE ${role} LOGIN PASSWORD ${escapeLiteral(url.password)};
 GRANT CONNECT ON DATABASE ${escapeIdentifier(url.pathname.slice(1))} TO ${role};
 GRANT USAGE ON SCHEMA app TO ${role};
 GRANT SELECT,INSERT,UPDATE ON app.users,app.sessions TO ${role};
 GRANT DELETE ON app.sessions TO ${role};
 GRANT SELECT,INSERT,UPDATE,DELETE ON app.verifications,app.accounts TO ${role};
 GRANT SELECT,INSERT,UPDATE,DELETE ON app.api_rate_limits TO ${role};
 GRANT SELECT ON app.workspaces,app.workspace_storage TO ${role}`);
  const key = randomBytes(32);
  const origin = 'http://localhost:5173';
  Object.assign(process.env, {
    NODE_ENV: 'test',
    API_RATE_LIMIT_PER_MINUTE: '32',
    DATABASE_URL: url.href,
    BETTER_AUTH_SECRET: randomUUID(),
    WORKSPACE_STORAGE_CAPABILITY: 'isolated-v1',
    WORKSPACE_RUNTIME_KEY_ID: 'test',
    WORKSPACE_RUNTIME_KEY: key.toString('hex'),
    WEB_ORIGIN: origin,
    BETTER_AUTH_URL: 'http://localhost:3001',
    DEV_AUTO_SIGN_IN: 'false',
    HOST: '127.0.0.1',
    TULIPFARM_EXTENSIONS: '',
    EMAIL_PROVIDER: '',
    SMTP_HOST: '',
    ACS_CONNECTION_STRING: '',
  });
  Object.assign(process.env, {
    INTEGRATION_CREDENTIAL_KEY_ID: 'test',
    INTEGRATION_CREDENTIAL_KEY: randomBytes(32).toString('hex'),
    TULIPFARM_APP_KEY_ROOT: randomBytes(32).toString('hex'),
  });
  Object.assign(process.env, {
    WORKSPACE_CONFIRMATION_KEY_ID: 'test',
    WORKSPACE_CONFIRMATION_KEY: randomBytes(32).toString('hex'),
    EMAIL_DELIVERY_KEY_ID: 'test',
    EMAIL_DELIVERY_KEY: randomBytes(32).toString('hex'),
  });
  const item = await db.create();
  process.env.TULIPFARM_API_ROLE = 'requests';
  process.env.TEMPORAL_ADDRESS = '127.0.0.1:1';
  process.env.WORKSPACE_CONFIRMATION_REGISTRY_DATABASE_URL = db.login(item, 'confirmation');
  t.mock.module('../src/workspace-mcp-catalog.ts', {
    namedExports: { workspaceMcpCatalog: () => undefined, registerWorkspaceMcpCatalogRefresh: () => {} },
  });
  const { buildApp } = await import('../src/app.ts');
  app = buildApp({ agentModel: null });
  let hits = 0;
  app.server.on('request', () => hits++);
  let revokeAfterAdmission = false;
  let forwarded = false;
  app.addHook('onSend', async (request, reply, payload) => {
    if (request.url.endsWith('/governance/directory')) {
      forwarded = !request.headers['x-workspace-adapter'];
    }
    if (revokeAfterAdmission && request.url.endsWith('/governance/me') && reply.statusCode === 200) {
      revokeAfterAdmission = false;
      await db.platform.query(`UPDATE ${memberships} SET removed_at=now() WHERE id=$1`, [membershipId]);
    }
    return payload;
  });
  front = await rustFront(app);
  async function login(email: string) {
    const response = await fetch(`${front.address}/v1/dev/session?email=${email}`, { redirect: 'manual' });
    assert.equal(response.status, 302, await response.text());
    const cookie = response.headers
      .getSetCookie()
      .map(c => c.split(';')[0])
      .join('; ');
    assert.ok(cookie);
    const {
      rows: [{ id }],
    } = await db.platform.query('SELECT id FROM app.users WHERE email=$1', [email]);
    return { cookie, id };
  }
  const member = await login('entry@example.test');
  const other = await login('other@example.test');
  const memberships = qualified(item.names.schema, 'tf_memberships');
  const registry = await connect(url.href);
  try {
    await denied(registry, `SELECT * FROM ${memberships}`);
  } finally {
    await registry.end();
  }
  const membershipId = randomUUID();
  await db.platform.query(`INSERT INTO ${memberships}(id,user_id,role) VALUES($1,$2,'member')`, [
    membershipId,
    member.id,
  ]);
  await markWorkspaceReady(db.platform, item.id);
  await db.platform.query('UPDATE app.workspace_storage SET runtime_credential=$2 WHERE workspace_id=$1', [
    item.id,
    encryptCredential(
      db.login(item),
      { workspaceId: item.id, generation: 1, capability: 'runtime' },
      { key, keyId: 'test' },
    ),
  ]);
  await db.platform.query(
    `UPDATE app.workspaces SET slug='entry',soul_commit=$2,soul_bucket='b',soul_key='k',ready_at=now() WHERE id=$1`,
    [item.id, 'a'.repeat(40)],
  );
  const chat = randomUUID();
  const detail = `/v1/workspaces/${item.id}/conversations/${chat}`;
  await db.platform.query(
    `INSERT INTO ${qualified(item.names.schema, 'tf_conversations')}(id,owner_user_id,owner_membership_id,next_message_sequence) VALUES($1,$2,$3,1)`,
    [chat, member.id, membershipId],
  );
  async function read(url: string, status: number, cookie: string, method: 'GET' | 'HEAD' = 'GET', extra = {}) {
    const headers = { origin, cookie, ...extra };
    const expected = await app.inject({ url, method, headers });
    assert.equal(expected.statusCode, status);
    const before = hits;
    const actual = await front.inject({ url, method, headers });
    assert.equal(hits, before, 'conversation read contacted Fastify');
    assert.equal(actual.statusCode, status);
    assert.ok(actual.headers['x-request-id']);
    for (const name of [
      'content-type',
      'cache-control',
      'access-control-allow-origin',
      'access-control-allow-credentials',
      'set-cookie',
      'retry-after',
    ])
      assert.equal(actual.headers[name], expected.headers[name], name);
    if (method === 'HEAD') assert.equal(actual.body, '');
    else assert.deepEqual(actual.json(), expected.json());
  }
  await read(detail, 200, member.cookie);
  await read(detail, 200, member.cookie, 'HEAD', { origin: 'null' });
  await read(detail, 401, '');
  await read(detail, 401, member.cookie, 'GET', { 'x-tulipfarm-expected-session': randomUUID() });
  await read(detail, 404, other.cookie);
  await read(detail.replace(chat, 'invalid'), 400, member.cookie);
  for (const suffix of ['/plans', '/messages', '/plans/']) {
    const before = hits;
    await front.inject({ url: detail + suffix, headers: { origin, cookie: member.cookie } });
    assert.equal(hits, before + 1);
  }
  const limited = await login('budget@example.test');
  const reverse = await login('reverse@example.test');
  const control = await login('control@example.test');
  const directoryUrl = `/v1/workspaces/${item.id}/governance/directory`;
  const controlHeaders = { origin, cookie: control.cookie };
  for (let i = 0; i < 32; i++) {
    const response = await app.inject({ url: detail, method: i % 2 ? 'HEAD' : 'GET', headers: controlHeaders });
    assert.equal(response.statusCode, 404);
  }
  assert.equal((await app.inject({ url: directoryUrl, headers: controlHeaders })).statusCode, 429);
  const limitedHeaders = { origin, cookie: limited.cookie };
  const reverseHeaders = { origin, cookie: reverse.cookie, 'x-workspace-adapter': '0'.repeat(64) };
  const start = hits;
  for (let i = 0; i < 32; i++) {
    const response = await front.inject({ url: directoryUrl, method: i % 2 ? 'HEAD' : 'GET', headers: reverseHeaders });
    assert.equal(response.statusCode, 404);
  }
  assert.equal(hits, start + 32);
  const deniedDetail = await front.inject({ url: detail, headers: reverseHeaders });
  assert.equal(hits, start + 32);
  assert.equal(deniedDetail.statusCode, 429);
  assert.deepEqual(deniedDetail.json(), { error: 'rate-limit-exceeded' });
  assert.ok(Number(deniedDetail.headers['retry-after']) > 0);
  for (let i = 0; i < 32; i++) {
    const response = await front.inject({ url: detail, method: i % 2 ? 'HEAD' : 'GET', headers: limitedHeaders });
    assert.equal(response.statusCode, 404);
  }
  const nextRead = await front.inject({
    url: `/v1/workspaces/${item.id}/governance/directory`,
    headers: limitedHeaders,
  });
  assert.equal(nextRead.statusCode, 429, 'workspace reads must share one allowance across owners');
  assert.ok(Number(nextRead.headers['retry-after']) > 0);
  assert.equal(hits, start + 33);
  for (let i = 0; i < 31; i++) {
    const url = (i % 2 ? directoryUrl : detail).replace(item.id, randomUUID());
    assert.equal((await front.inject({ url, headers: limitedHeaders })).statusCode, 404);
  }
  const exhausted = await front.inject({ url: detail.replace(item.id, randomUUID()), headers: limitedHeaders });
  assert.equal(exhausted.statusCode, 429);
  const racing = await login('racing@example.test');
  const beforeRace = hits;
  const results = await Promise.all(
    Array.from({ length: 40 }, (_, i) =>
      front.inject({
        url: i % 2 ? directoryUrl.replace(item.id, item.id.toUpperCase()) : detail,
        method: i % 4 < 2 ? 'HEAD' : 'GET',
        headers: { origin, cookie: racing.cookie },
      }),
    ),
  );
  assert.equal(hits, beforeRace + 20);
  assert.equal(results.filter(response => response.statusCode === 404).length, 32);
  assert.equal(results.filter(response => response.statusCode === 429).length, 8);
  const request = async (cookie: string, path: string, status: number, body?: unknown) => {
    const method = path.endsWith('/last-used') ? 'PUT' : 'GET';
    const res = await front.inject({ url: `/v1/workspaces/${path}`, method, headers: { origin, cookie } });
    assert.equal(res.statusCode, status, `${method} ${path}: ${res.body}`);
    if (status === 204) assert.equal(res.body, '');
    else assert.deepEqual(res.json(), body, path);
  };
  async function last(user: string) {
    const {
      rows: [row],
    } = await db.platform.query('SELECT last_workspace_id FROM app.users WHERE id=$1', [user]);
    return row.last_workspace_id;
  }
  const me = `${item.id}/governance/me`;
  for (const path of ['entry', me, 'entry/last-used']) {
    for (const headers of [{}, { 'x-workspace-adapter': '0'.repeat(64) }]) {
      const response = await app.inject({
        method: path.endsWith('/last-used') ? 'PUT' : 'GET',
        url: `/v1/workspaces/${path}`,
        headers: { cookie: member.cookie, origin, ...headers },
      });
      assert.equal(response.statusCode, 404, path);
      assert.equal(response.body, '');
    }
  }
  assert.equal(await last(member.id), null);
  const {
    rows: [workspace],
  } = await db.platform.query('SELECT created_at FROM app.workspaces WHERE id=$1', [item.id]);
  await request(member.cookie, 'entry', 200, {
    id: item.id,
    name: 'Test',
    slug: 'entry',
    icon: null,
    createdAt: workspace.created_at.toISOString(),
    status: 'ready',
    soulCommit: 'a'.repeat(40),
  });
  await request(member.cookie, me, 200, {
    membershipId,
    role: 'member',
    teams: [],
    capabilities: { manageGovernance: false, canLeave: true },
    adminTeamId: null,
  });
  assert.equal(await last(member.id), null);
  const directory = await front.inject({
    url: `/v1/workspaces/${item.id}/governance/directory`,
    method: 'GET',
    headers: { origin, cookie: member.cookie },
  });
  assert.equal(directory.statusCode, 200);
  assert.equal(forwarded, true);
  await request(member.cookie, 'entry/last-used', 204);
  assert.equal(await last(member.id), item.id);
  for (const cookie of ['', 'unrelated=1']) {
    await request(cookie, 'entry', 401, { error: 'Sign in to open a workspace' });
    await request(cookie, me, 401, { error: 'sign-in-required' });
    await request(cookie, 'entry/last-used', 401, { error: 'Sign in to remember a workspace' });
  }
  async function missing(cookie: string, slug = 'entry', id = item.id) {
    await request(cookie, slug, 404, { error: 'Workspace not found' });
    await request(cookie, `${id}/governance/me`, 404, { error: 'not-found' });
    await request(cookie, `${slug}/last-used`, 404, { error: 'Workspace not found' });
  }
  await missing(other.cookie);
  assert.equal(await last(other.id), null);
  await missing(member.cookie, 'unknown', randomUUID());
  await missing(member.cookie, 'Bad%20Slug', 'bad');
  assert.equal(await last(member.id), item.id);
  await db.platform.query('UPDATE app.users SET last_workspace_id=NULL WHERE id=$1', [member.id]);
  revokeAfterAdmission = true;
  await request(member.cookie, me, 404, { error: 'not-found' });
  assert.equal(revokeAfterAdmission, false);
  await read(detail, 404, member.cookie);
  await missing(member.cookie);
  assert.equal(await last(member.id), null);
  await db.platform.query(`UPDATE app.api_rate_limits SET expires_at=now()-interval '1 second'`);
  const anonymous = { origin };
  for (let i = 0; i < 32; i++) {
    const response = await front.inject({ url: i % 2 ? directoryUrl : detail, headers: anonymous });
    assert.equal(response.statusCode, 401);
  }
  assert.equal((await front.inject({ url: detail, headers: anonymous })).statusCode, 429);
  assert.equal((await front.inject({ url: directoryUrl, headers: anonymous })).statusCode, 429);
  const changed = { ...limitedHeaders, 'x-tulipfarm-expected-session': randomUUID() };
  for (let i = 34; i < 320; i++) {
    const response = await front.inject({
      url: i % 2 ? directoryUrl : detail,
      headers: { ...changed, 'x-forwarded-for': `192.0.2.${i % 250}` },
    });
    assert.equal(response.statusCode, 401);
  }
  for (const url of [detail, directoryUrl])
    assert.equal((await front.inject({ url, headers: changed })).statusCode, 429);
  await db.databaseAdmin.query(`REVOKE UPDATE ON app.api_rate_limits FROM ${role}`);
  for (const url of [detail, directoryUrl]) {
    const before = hits;
    const response = await front.inject({ url, headers: limitedHeaders });
    assert.equal(hits, before + Number(url === directoryUrl));
    assert.equal(response.statusCode, 500);
    assert.deepEqual(response.json(), { error: 'internal-server-error' });
  }
  await db.databaseAdmin.query(`GRANT UPDATE ON app.api_rate_limits TO ${role}`);
  await db.platform.query(`UPDATE app.api_rate_limits SET expires_at=now()-interval '1 second'`);
  await db.platform.query(`UPDATE ${memberships} SET removed_at=NULL WHERE id=$1`, [membershipId]);
  await db.platform.query(
    "UPDATE app.workspace_storage SET stage='unavailable',disabled_at=now(),disabled_operation_id=gen_random_uuid() WHERE workspace_id=$1",
    [item.id],
  );
  await missing(member.cookie);
  assert.equal(await last(member.id), null);
  await read(detail, 404, member.cookie);
});
