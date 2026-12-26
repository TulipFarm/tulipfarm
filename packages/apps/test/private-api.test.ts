import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  isAllowedPrivateAppApiPath,
  livePreviewKeyOf,
  normalizePrivateAppApiSubpath,
  verifyPrivateAppViewer,
  type AppId,
  type MembershipId,
} from '../src/index.ts';
import { signPrivateAppViewer } from './gateway-fixture.ts';

test('livePreviewKeyOf derives a distinct valid key for published private apps', () => {
  const draftKey = 'abcdefghijklmnopqrstuvwxyz';
  const liveKey = livePreviewKeyOf(draftKey);
  assert.match(liveKey, /^[a-z2-7]{26}$/);
  assert.notEqual(liveKey, draftKey);
  assert.equal(livePreviewKeyOf(draftKey), liveKey);
});

test('curated private-app API allowlist permits workspace data surfaces and rejects admin/billing/secrets', () => {
  assert.equal(isAllowedPrivateAppApiPath('GET', '/me'), true);
  assert.equal(isAllowedPrivateAppApiPath('POST', '/me'), false);
  assert.equal(isAllowedPrivateAppApiPath('GET', '/tables/orders/rows'), true);
  assert.equal(isAllowedPrivateAppApiPath('POST', '/tables/orders/rows'), true);
  assert.equal(isAllowedPrivateAppApiPath('GET', '/files/report.pdf'), true);
  assert.equal(isAllowedPrivateAppApiPath('POST', '/workflows/wf-1/runs'), true);
  assert.equal(isAllowedPrivateAppApiPath('DELETE', '/workflows/wf-1'), false);
  assert.equal(isAllowedPrivateAppApiPath('POST', '/agents/ag-1/runs'), true);

  for (const denied of [
    '/members',
    '/roles',
    '/billing',
    '/credits',
    '/secrets',
    '/connections',
    '/integrations',
    '/apps',
    '/settings',
    '/admin',
    '/tables/../secrets',
    '/me/extra',
  ]) {
    assert.equal(isAllowedPrivateAppApiPath('GET', denied), false, denied);
    assert.equal(isAllowedPrivateAppApiPath('POST', denied), false, denied);
  }
  assert.equal(normalizePrivateAppApiSubpath('/_tulipfarm/v1/tables/orders'), '/tables/orders');
  assert.equal(normalizePrivateAppApiSubpath('/_tulipfarm/v1/%2e%2e/secrets'), null);
});

test('private-app viewer HMAC claims round-trip and reject tampering or expiry', () => {
  const secret = Buffer.from('test-secret-key-32-bytes-minimum');
  const claim = {
    workspaceId: '11111111-1111-4111-8111-111111111111',
    appId: '22222222-2222-4222-8222-222222222222' as AppId,
    membershipId: '33333333-3333-4333-8333-333333333333' as MembershipId,
    mode: 'live' as const,
    mintedAt: 1_700_000_000,
  };
  const token = signPrivateAppViewer(secret, claim);
  assert.deepEqual(verifyPrivateAppViewer(secret, token, 1_700_000_010), claim);
  assert.equal(verifyPrivateAppViewer(secret, token, 1_700_000_120), null);
  assert.equal(verifyPrivateAppViewer(secret, `${token}x`, 1_700_000_010), null);
  assert.equal(verifyPrivateAppViewer(Buffer.from('wrong-secret'), token, 1_700_000_010), null);
});
