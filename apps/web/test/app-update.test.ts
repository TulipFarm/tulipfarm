import assert from 'node:assert/strict';
import test from 'node:test';
import { developmentBuild, type BuildInfo } from '@tulipfarm/build-info';
import { createAppUpdateMonitor, fetchRemoteBuild, isNewerBuild } from '../src/lib/app-update.ts';

const releaseV1: BuildInfo = { app: 'web', version: '2026.12.9.1', commit: 'a'.repeat(40) };
const releaseV2: BuildInfo = { app: 'web', version: '2026.12.9.2', commit: 'b'.repeat(40) };

test('isNewerBuild ignores development builds and detects version or commit changes', () => {
  assert.equal(isNewerBuild(developmentBuild('web'), releaseV2), false);
  assert.equal(isNewerBuild(releaseV1, releaseV1), false);
  assert.equal(isNewerBuild(releaseV1, releaseV2), true);
  assert.equal(isNewerBuild(releaseV1, { ...releaseV1, commit: 'c'.repeat(40) }), true);
  assert.equal(isNewerBuild(releaseV1, { ...releaseV2, app: 'api' }), false);
});

test('fetchRemoteBuild returns parsed web build info and null on error or invalid payload', async () => {
  const okFetch = (async () =>
    new Response(JSON.stringify(releaseV2), {
      status: 200,
      headers: { 'content-type': 'application/json' },
    })) as unknown as typeof fetch;
  assert.deepEqual(await fetchRemoteBuild(okFetch), releaseV2);

  const badStatus = (async () => new Response('nope', { status: 500 })) as unknown as typeof fetch;
  assert.equal(await fetchRemoteBuild(badStatus), null);

  const badJson = (async () => new Response('<html></html>', { status: 200 })) as unknown as typeof fetch;
  assert.equal(await fetchRemoteBuild(badJson), null);

  const networkError = (async () => {
    throw new Error('offline');
  }) as unknown as typeof fetch;
  assert.equal(await fetchRemoteBuild(networkError), null);
});

test('createAppUpdateMonitor throttles checks, skips offline/hidden, and notifies once on newer build', async () => {
  let clock = 100_000;
  let visible = true;
  let online = true;
  let remote: BuildInfo | null = releaseV1;
  let fetches = 0;
  let swNotified = 0;
  let listenerCalls = 0;

  const monitor = createAppUpdateMonitor({
    currentBuild: releaseV1,
    throttleMs: 60_000,
    now: () => clock,
    isVisible: () => visible,
    isOnline: () => online,
    notifyServiceWorker: () => {
      swNotified += 1;
    },
    fetchBuild: async () => {
      fetches += 1;
      return remote;
    },
  });
  const unsubscribe = monitor.subscribe(() => {
    listenerCalls += 1;
  });

  visible = false;
  assert.equal(await monitor.check(), false);
  assert.equal(fetches, 0);

  visible = true;
  online = false;
  assert.equal(await monitor.check(), false);
  assert.equal(fetches, 0);

  online = true;
  assert.equal(await monitor.check(), false);
  assert.equal(fetches, 1);

  clock += 30_000;
  assert.equal(await monitor.check(), false);
  assert.equal(fetches, 1);

  remote = releaseV2;
  clock += 30_000;
  assert.equal(await monitor.check(), true);
  assert.equal(fetches, 2);
  assert.equal(swNotified, 1);
  assert.equal(listenerCalls, 1);
  assert.deepEqual(monitor.getSnapshot(), { available: true, nextBuild: releaseV2 });

  clock += 120_000;
  assert.equal(await monitor.check({ force: true }), true);
  assert.equal(fetches, 2);

  unsubscribe();
});

test('createAppUpdateMonitor is a no-op for development builds', async () => {
  let fetches = 0;
  const monitor = createAppUpdateMonitor({
    currentBuild: developmentBuild('web'),
    fetchBuild: async () => {
      fetches += 1;
      return releaseV2;
    },
    isVisible: () => true,
    isOnline: () => true,
  });
  assert.equal(await monitor.check({ force: true }), false);
  assert.equal(fetches, 0);
});
