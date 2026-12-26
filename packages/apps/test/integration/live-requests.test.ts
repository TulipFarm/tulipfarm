import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { requestHandleKey, resolveRequestHandle, verifyRequestHandle } from '../../src/store/index.ts';
import { closeRequestHandle, mintRequestHandle } from '../gateway-fixture.ts';
import {
  fixture,
  loadPlatformBaseline,
  registerPlatformWorkspace,
} from '../../../workspace-storage/test/integration/fixture.ts';

const key = requestHandleKey({ WORKSPACE_RUNTIME_KEY_ID: 'store', WORKSPACE_RUNTIME_KEY: 'ef'.repeat(32) });
const resolve = (platform, handle) => resolveRequestHandle(platform, verifyRequestHandle(key, handle));

async function setup(t) {
  const db = await fixture();
  t.after(() => db.close());
  await loadPlatformBaseline(db.platform);
  await db.platform.query(
    await readFile(new URL('../../../../apps/database/migrations/0016_app_live_requests.sql', import.meta.url), 'utf8'),
  );
  const request = { workspaceId: randomUUID(), appId: randomUUID(), releaseId: randomUUID() };
  await registerPlatformWorkspace(db.platform, request.workspaceId);
  const expire = (handle, offset) =>
    db.platform.query(
      `UPDATE app.app_live_requests SET expires_at = clock_timestamp() + make_interval(secs => $2)
       WHERE handle_sha256 = sha256(convert_to($1, 'UTF8'))`,
      [handle, offset],
    );
  return { platform: db.platform, request, expire };
}

test('a handle resolves to its request until the request closes', { timeout: 120000 }, async t => {
  const { platform, request } = await setup(t);
  const handle = await mintRequestHandle(platform, key, request);
  assert.match(handle, /^tfr_[A-Za-z0-9_-]{64}$/);
  assert.deepEqual(await resolve(platform, handle), request);

  const stored = await platform.query(
    `SELECT encode(handle_sha256, 'hex') AS hash, workspace_id, app_id, release_id FROM app.app_live_requests`,
  );
  assert.deepEqual(stored.rows, [
    {
      hash: createHash('sha256').update(handle).digest('hex'),
      workspace_id: request.workspaceId,
      app_id: request.appId,
      release_id: request.releaseId,
    },
  ]);

  await closeRequestHandle(platform, handle);
  assert.equal(await resolve(platform, handle), null);
});

test('an expired handle does not resolve', { timeout: 120000 }, async t => {
  const { platform, request, expire } = await setup(t);
  const handle = await mintRequestHandle(platform, key, request);
  await expire(handle, -1);
  assert.equal(await resolve(platform, handle), null);
});

test('a handle resolves only as the app it was minted for', { timeout: 120000 }, async t => {
  const { platform, request } = await setup(t);
  const handle = await mintRequestHandle(platform, key, request);
  const signed = verifyRequestHandle(key, handle);
  assert.deepEqual(await resolveRequestHandle(platform, signed), request);
  assert.equal(await resolveRequestHandle(platform, { ...signed, appId: randomUUID() }), null);
});
