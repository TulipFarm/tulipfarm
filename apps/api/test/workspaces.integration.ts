import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildApp } from '../src/app.ts';
import { rustFront } from './rust-front.ts';

test('workspace routes fail closed until isolated storage is configured', async t => {
  const app = buildApp({ agentModel: null });
  try {
    const front = await rustFront(app);
    t.after(front.close);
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
