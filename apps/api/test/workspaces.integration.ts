import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildApp } from '../src/app.ts';
import { rustFront } from './rust-front.ts';

test('workspace routes fail closed until isolated storage is configured', async t => {
  const app = buildApp({ agentModel: null });
  try {
    const front = await rustFront(app);
    t.after(front.close);
    for (const headers of [{}, { origin: 'https://invalid.example' }]) {
      const rejected = await front.inject({ url: '/v1/public/guide/options', headers });
      assert.equal(rejected.statusCode, 403);
      assert.deepEqual(rejected.json(), { error: 'untrusted-origin' });
    }
    const alternate = (process.env.PUBLIC_GUIDE_ORIGINS ?? 'http://localhost:5100').split(',')[0].trim();
    const guide = await front.inject({
      url: '/v1/public/guide/options',
      headers: { origin: alternate, 'x-tulipfarm-expected-session': 'stale' },
    });
    assert.equal(guide.statusCode, 200);
    assert.equal(guide.headers['access-control-allow-origin'], alternate);
    assert.equal(guide.headers['access-control-allow-credentials'], undefined);
    assert.equal(guide.json().enabled, true);
    assert.equal(
      (await front.inject({ url: '/v1/internal/guide-origin', headers: { origin: alternate } })).statusCode,
      404,
    );
    for (const url of ['/', '/v1/health/live', '/v1/auth/options', '/v1/public/guide/options']) {
      const response = await front.inject({
        url,
        headers: { origin: process.env.WEB_ORIGIN ?? 'http://localhost:5173' },
      });
      assert.equal(response.statusCode, 200, url);
      assert.equal(response.headers['cache-control'], 'no-store');
    }
    for (const url of [
      '/v1/workspaces',
      '/v1/workspaces/acme',
      '/v1/workspace-setups/00000000-0000-4000-8000-000000000001',
    ]) {
      const response = await front.inject({ url });
      assert.equal(response.statusCode, 503);
      assert.deepEqual(response.json(), { error: 'Workspace storage is unavailable' });
    }
  } finally {
    await app.close();
  }
});
