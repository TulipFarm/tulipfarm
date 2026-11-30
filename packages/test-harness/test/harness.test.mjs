import assert from 'node:assert/strict';
import { test } from 'node:test';
import { buildSessionCookieHeader, signSessionCookieValue } from '../dist/auth.js';
import { findFreePort } from '../dist/api-server.js';
import { startTurnstileStub } from '../dist/turnstile.js';

test('auth cookie signing encodes token and HMAC signature', () => {
  const signed = signSessionCookieValue('tok_123', 'test-secret');
  const decoded = decodeURIComponent(signed);
  assert.ok(decoded.startsWith('tok_123.'));
  assert.equal(buildSessionCookieHeader('tok_123', 'test-secret', false), `better-auth.session_token=${signed}`);
  assert.equal(
    buildSessionCookieHeader('tok_123', 'test-secret', true),
    `__Secure-better-auth.session_token=${signed}`,
  );
});

test('turnstile stub serves siteverify responses and records requests', async t => {
  const stub = await startTurnstileStub();
  t.after(() => stub.close());
  const body = new URLSearchParams({ secret: 'sec', response: 'XXXX.DUMMY.TOKEN.XXXX' });
  const response = await fetch(stub.url, { method: 'POST', body });
  assert.equal(response.status, 200);
  const data = await response.json();
  assert.equal(data.success, true);
  assert.deepEqual(stub.requests, [{ secret: 'sec', response: 'XXXX.DUMMY.TOKEN.XXXX' }]);
});

test('findFreePort returns a valid ephemeral TCP port', async () => {
  const port = await findFreePort();
  assert.ok(Number.isInteger(port) && port > 0 && port <= 65535);
});
