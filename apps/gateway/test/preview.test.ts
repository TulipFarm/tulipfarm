/* oxlint-disable tulipfarm/product-copy -- Hostnames and protocol paths, not application copy. */
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { buildGateway } from '../src/gateway.ts';
import { buildPreviewGateway, previewFilePath, previewKeyOf } from '../src/preview.ts';

const key = 'abcdefghijklmnopqrstuvwxyz';
const host = `${key}.preview.tulipfarm.test`;
const shellOrigin = 'https://app.tulipfarm.test';
const session = { workspaceId: '11111111-1111-4111-8111-111111111111', appId: 'a', membershipId: 'm' };
const html = '<!doctype html><h1>Draft</h1>';
const sha = 'a'.repeat(64);
const manifest = JSON.stringify([
  { path: 'index.html', sha256: sha, bytes: Buffer.byteLength(html), contentType: 'text/html' },
]);

function fakes() {
  const state = { tickets: new Set(['ticket-1']), role: 'edit', builds: 0 };
  return {
    state,
    dependencies: {
      domain: 'preview.tulipfarm.test',
      shellOrigin,
      async redeem(previewKey, ticket) {
        if (previewKey !== key || !state.tickets.delete(ticket)) return null;
        return { token: 'token-1' };
      },
      session: async (previewKey, token) => (previewKey === key && token === 'token-1' ? session : null),
      async target() {
        state.builds += 1;
        if (state.role !== 'edit')
          return { ok: false, failure: { code: 'forbidden', message: 'App edit is required' } };
        return { ok: true, target: { kind: 'files', build: { buildId: 'b1', manifestKey: 'manifests/b1.json' } } };
      },
      connectHost: async () => {
        throw new Error('A draft that builds files has no server');
      },
      object: async objectKey =>
        objectKey === 'manifests/b1.json'
          ? Readable.from([manifest])
          : objectKey === `blobs/${sha}`
            ? Readable.from([html])
            : null,
    },
  };
}

const enter = ticket => ({
  method: 'POST',
  url: '/__tulipfarm/preview/enter',
  headers: { host, 'content-type': 'application/x-www-form-urlencoded' },
  payload: `ticket=${ticket}`,
});
const asset = (url = '/', headers = {}) => ({
  url,
  headers: { host, cookie: '__Host-tf_preview=token-1', ...headers },
});

test('preview hosts are recognised by their key alone', () => {
  assert.equal(previewKeyOf(`${key.toUpperCase()}.Preview.TulipFarm.test:443`, 'preview.tulipfarm.test'), key);
  assert.equal(previewKeyOf(`${key}.preview.tulipfarm.test.`, 'preview.tulipfarm.test'), key);
  assert.equal(previewKeyOf(`${key}.preview.tulipfarm.test.:443`, 'preview.tulipfarm.test'), key);
  assert.equal(previewKeyOf('api.tulipfarm.test', 'preview.tulipfarm.test'), undefined);
  assert.equal(previewKeyOf('preview.tulipfarm.test', 'preview.tulipfarm.test'), undefined);
  assert.equal(previewKeyOf('www.preview.tulipfarm.test', 'preview.tulipfarm.test'), null);
  assert.equal(previewKeyOf(`x.${key}.preview.tulipfarm.test`, 'preview.tulipfarm.test'), null);
});

test('previews that share the public apps domain are told apart by their prefix', () => {
  assert.equal(previewKeyOf(`pv-${key}.apps.tulipfarm.test`, 'apps.tulipfarm.test', 'pv-'), key);
  assert.equal(previewKeyOf('pv-nope.apps.tulipfarm.test', 'apps.tulipfarm.test', 'pv-'), null);
  assert.equal(previewKeyOf('acme-api.apps.tulipfarm.test', 'apps.tulipfarm.test', 'pv-'), undefined);
  assert.equal(previewKeyOf(`${key}.apps.tulipfarm.test`, 'apps.tulipfarm.test', 'pv-'), undefined);
});

test('preview paths match the public edge', () => {
  assert.equal(previewFilePath('/'), 'index.html');
  assert.equal(previewFilePath('/docs/'), 'docs/index.html');
  assert.equal(previewFilePath('/a%20b.css'), 'a b.css');
  assert.equal(previewFilePath('/docs'), 'docs');
  assert.equal(previewFilePath('/%2e%2e/secret'), null);
  assert.equal(previewFilePath('/a//b'), null);
  assert.equal(previewFilePath('/%E0%A4%A'), null);
});

test('a ticket opens one preview session and cannot be used again', async t => {
  const { dependencies } = fakes();
  const { http: gateway } = buildPreviewGateway(dependencies, {});
  t.after(() => gateway.close());

  const first = await gateway.inject(enter('ticket-1'));
  assert.equal(first.statusCode, 200);
  assert.equal(
    first.headers['set-cookie'],
    '__Host-tf_preview=token-1; Path=/; Max-Age=43200; Secure; HttpOnly; SameSite=None; Partitioned',
  );
  assert.equal(first.headers['cache-control'], 'no-store');
  assert.match(first.headers['content-security-policy'], /frame-ancestors https:\/\/app\.tulipfarm\.test$/);
  assert.match(first.body, /fetch\("\/__tulipfarm\/preview\/check"/);
  assert.match(first.body, /"preview-blocked" }, "https:\/\/app\.tulipfarm\.test"/);

  const second = await gateway.inject(enter('ticket-1'));
  assert.equal(second.statusCode, 404);
  assert.equal(second.headers['set-cookie'], undefined);
  assert.match(second.body, /"preview-expired" }, "https:\/\/app\.tulipfarm\.test"/);
});

test('the preview serves the draft build without caching and stops when edit access is revoked', async t => {
  const { dependencies, state } = fakes();
  const { http: gateway } = buildPreviewGateway(dependencies, {});
  t.after(() => gateway.close());

  const page = await gateway.inject(asset('/'));
  assert.equal(page.statusCode, 200);
  assert.equal(page.body, html);
  assert.equal(page.headers['content-type'], 'text/html');
  assert.equal(page.headers['content-length'], '29');
  assert.equal(page.headers['cache-control'], 'no-store');
  assert.equal(page.headers['content-security-policy'], `frame-ancestors ${shellOrigin}`);
  assert.equal(page.headers['x-content-type-options'], 'nosniff');
  assert.equal(page.headers['set-cookie'], undefined);

  assert.equal((await gateway.inject(asset('/missing.js'))).statusCode, 404);
  assert.equal((await gateway.inject({ url: '/', headers: { host } })).statusCode, 404);
  assert.equal((await gateway.inject(asset('/', { cookie: '__Host-tf_preview=other' }))).statusCode, 404);
  assert.equal((await gateway.inject(asset('/', { 'sec-fetch-dest': 'document' }))).statusCode, 404);

  state.role = 'use';
  const revoked = await gateway.inject(asset('/'));
  assert.equal(revoked.statusCode, 403);
  assert.equal(revoked.headers['cache-control'], 'no-store');
  assert.equal(state.builds, 3);
});

test('private-app API proxy enforces the curated capability allowlist and forwards viewer session', async t => {
  const seen: Record<string, string | undefined>[] = [];
  const { dependencies } = fakes();
  const { http: gateway } = buildPreviewGateway(
    {
      ...dependencies,
      privateApi: async input => {
        seen.push({
          method: input.method,
          subpath: input.subpath,
          query: input.query,
          idempotencyKey: input.idempotencyKey,
          membershipId: input.session.membershipId,
        });
        return {
          status: 200,
          headers: { 'content-type': 'application/json', 'content-security-policy': 'sandbox', 'set-cookie': 'evil=1' },
          body: JSON.stringify({ ok: true, subpath: input.subpath }),
        };
      },
    },
    {},
  );
  t.after(() => gateway.close());

  const me = await gateway.inject(asset('/_tulipfarm/v1/me'));
  assert.equal(me.statusCode, 200);
  assert.equal(me.headers['set-cookie'], undefined);
  assert.deepEqual(JSON.parse(me.body), { ok: true, subpath: '/me' });

  const tables = await gateway.inject(asset('/_tulipfarm/v1/tables/t1/rows'));
  assert.equal(tables.statusCode, 200);
  assert.deepEqual(seen, [
    { method: 'GET', subpath: '/me', query: '', idempotencyKey: undefined, membershipId: 'm' },
    { method: 'GET', subpath: '/tables/t1/rows', query: '', idempotencyKey: undefined, membershipId: 'm' },
  ]);

  const write = await gateway.inject({
    ...asset('/_tulipfarm/v1/tables/t1/rows?limit=1'),
    method: 'POST',
    headers: {
      ...asset('/').headers,
      origin: `http://${host}`,
      'content-type': 'application/json',
      'idempotency-key': 'add-1',
    },
    payload: '{}',
  });
  assert.equal(write.statusCode, 200);
  assert.deepEqual(seen.at(-1), {
    method: 'POST',
    subpath: '/tables/t1/rows',
    query: '?limit=1',
    idempotencyKey: 'add-1',
    membershipId: 'm',
  });
  assert.deepEqual(write.headers['content-security-policy'], ['sandbox', `frame-ancestors ${shellOrigin}`]);

  for (const forbidden of [
    '/_tulipfarm/v1/members',
    '/_tulipfarm/v1/billing/credits',
    '/_tulipfarm/v1/secrets',
    '/_tulipfarm/v1/apps',
    '/_tulipfarm/v1/tables/../secrets',
  ]) {
    const blocked = await gateway.inject(asset(forbidden));
    assert.equal(blocked.statusCode, 403, forbidden);
  }
});

test('a draft that builds files answers only GET and HEAD', async t => {
  const { dependencies } = fakes();
  const { http: gateway } = buildPreviewGateway(dependencies, {});
  t.after(() => gateway.close());

  const response = await gateway.inject({
    ...asset('/'),
    method: 'POST',
    headers: { ...asset('/').headers, origin: `http://${host}` },
    payload: 'a=1',
  });
  assert.equal(response.statusCode, 404);
});

test('the gateway process serves previews on preview hosts and only liveness elsewhere', async t => {
  const { dependencies } = fakes();
  const gateway = buildGateway({
    preview: dependencies,
    apps: null,
    serverOptions: {},
    identity: { version: 'development', commit: 'development' },
  });
  t.after(() => gateway.close());

  const live = await gateway.inject({ url: '/health/live', headers: { host: '10.0.0.5:3002' } });
  assert.equal(live.statusCode, 200);
  assert.deepEqual(live.json(), { status: 'ok', version: 'development', commit: 'development' });
  assert.equal(live.headers['cache-control'], 'no-store');

  const preview = await gateway.inject(asset('/'));
  assert.equal(preview.statusCode, 200);
  assert.equal(preview.body, html);

  const previewHealth = await gateway.inject({ url: '/health/live', headers: { host } });
  assert.equal(previewHealth.statusCode, 404);
  assert.equal(previewHealth.headers['content-type'], 'text/html; charset=utf-8');

  const stray = await gateway.inject({ url: '/', headers: { host: 'www.preview.tulipfarm.test' } });
  assert.equal(stray.statusCode, 404);
  assert.equal(stray.headers['content-type'], 'text/html; charset=utf-8');

  const other = await gateway.inject({ url: '/', headers: { host: 'api.tulipfarm.test' } });
  assert.equal(other.statusCode, 404);
  assert.deepEqual(other.json(), { error: 'not-found' });
});

test('one client is limited to 1,200 preview requests a minute', async t => {
  const { http: gateway } = buildPreviewGateway(fakes().dependencies, {});
  t.after(() => gateway.close());
  for (let sent = 0; sent < 1_200; sent += 1) assert.equal((await gateway.inject(asset('/'))).statusCode, 200);
  const limited = await gateway.inject(asset('/'));
  assert.equal(limited.statusCode, 429);
  assert.deepEqual(limited.json(), { error: 'rate-limit-exceeded' });
});
