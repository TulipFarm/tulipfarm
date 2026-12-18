import assert from 'node:assert/strict';
import { test } from 'node:test';
import { browserSessionId } from '@tulipfarm/browser';
import {
  autoLoadBrowserLogins,
  endRunBrowser,
  saveBackBrowserLogins,
  savePersonalBrowserProfile,
} from '../dist/browser-logins.js';

const workspaceId = '6f1e2d3c-4b5a-4968-8776-655443322110';
const conversationId = '1a2b3c4d-5e6f-4a7b-8c9d-0e1f2a3b4c5d';
const actor = { kind: 'human', userId: 'user-1' };
const fresh = '9c8b7a6d-5e4f-4321-8fed-cba987654321';
const signedOut = '8b7a6d5e-4f3c-4210-9edc-ba9876543210';
const failing = '7a6d5e4f-3c2b-4109-8dcb-a98765432109';

function fakes({ logins = [], enabled = true, state } = {}) {
  const saves = [];
  const reads = [];
  const client = {
    state: async sessionId => {
      reads.push(['state', sessionId]);
      if (state instanceof Error) throw state;
      return state ?? { logins };
    },
    siteState: async (sessionId, site) => {
      reads.push(['site', sessionId, site]);
      return { cookies: [{ name: 'sid', domain: site }], origins: [] };
    },
  };
  const service = {
    capabilities: () => ({ enabled }),
    saveBack: async (workspace, who, input) => {
      saves.push({ workspace, who, input });
      if (input.id === failing) throw new Error('storage unavailable');
      return 'saved';
    },
  };
  return { client, service, saves, reads };
}

const run = ({ client, service }) =>
  saveBackBrowserLogins({
    client,
    logins: service,
    workspaceId,
    sessionId: browserSessionId(workspaceId, { conversationId }),
    actor,
  });

test('saves each loaded login back as the requester and marks signed-out ones', async () => {
  const f = fakes({
    logins: [
      { id: fresh, site: 'shop.example', signedOut: false },
      { id: failing, site: 'mail.example', signedOut: false },
      { id: signedOut, site: 'bank.example', signedOut: true },
    ],
  });
  await run(f);
  const sessionId = browserSessionId(workspaceId, { conversationId });
  assert.deepEqual(f.reads, [
    ['state', sessionId],
    ['site', sessionId, 'shop.example'],
    ['site', sessionId, 'mail.example'],
  ]);
  assert.deepEqual(
    f.saves.map(({ workspace, who, input }) => [workspace, who, input]),
    [
      [
        workspaceId,
        actor,
        { id: fresh, signedOut: false, state: { cookies: [{ name: 'sid', domain: 'shop.example' }], origins: [] } },
      ],
      [
        workspaceId,
        actor,
        { id: failing, signedOut: false, state: { cookies: [{ name: 'sid', domain: 'mail.example' }], origins: [] } },
      ],
      [workspaceId, actor, { id: signedOut, signedOut: true }],
    ],
    'one failing login does not stop the others',
  );
});

test('does nothing when logins are off, and never throws when the browser is unreachable', async () => {
  const off = fakes({ enabled: false, logins: [{ id: fresh, site: 'shop.example', signedOut: false }] });
  await run(off);
  assert.deepEqual(off.reads, []);
  const gone = fakes({ state: new Error('browser host unreachable') });
  await run(gone);
  assert.deepEqual(gone.saves, []);
});

test('a finished run’s browser closes only after the host confirms; an unreachable host is retried, not skipped', async () => {
  const sessionId = browserSessionId(workspaceId, { runId: conversationId });
  const end = client =>
    endRunBrowser({ client, logins: fakes().service, workspaceId, sessionId, owner: async () => 'owner-1' });
  const closed = [];
  const host = (state, close = async id => closed.push(id)) => ({ state, siteState: async () => ({}), close });
  await assert.rejects(end(host(async () => Promise.reject(new Error('host unreachable')))));
  await assert.rejects(
    end(
      host(
        async () => ({ logins: [] }),
        async () => Promise.reject(new Error('close failed')),
      ),
    ),
  );
  assert.deepEqual(closed, []);
  await end(host(async () => null));
  assert.deepEqual(closed, []);
  await end(host(async () => ({ logins: [] })));
  assert.deepEqual(closed, [sessionId]);
});

test('savePersonalBrowserProfile saves snapshot and excludes unmanageable shared logins', async () => {
  const sessionId = browserSessionId(workspaceId, { conversationId });
  const saved = [];
  const snapshot = { cookies: [{ name: 'sid', domain: 'github.com' }], origins: [] };
  const client = {
    state: async () => ({
      logins: [
        { id: fresh, site: 'own.example', signedOut: false },
        { id: signedOut, site: 'shared.example', signedOut: false },
      ],
    }),
    storageState: async () => snapshot,
  };
  const logins = {
    capabilities: () => ({ enabled: true }),
    list: async () => [
      { id: fresh, canManage: true },
      { id: signedOut, canManage: false },
    ],
  };
  const profiles = {
    enabled: () => true,
    save: async (ws, who, state, opts) => {
      saved.push({ ws, who, state, opts });
      return 'saved';
    },
  };
  await savePersonalBrowserProfile({ client, logins, profiles, workspaceId, sessionId, actor, expectedVersion: 2 });
  assert.deepEqual(saved, [
    { ws: workspaceId, who: actor, state: snapshot, opts: { excludeSites: ['shared.example'], expectedVersion: 2 } },
  ]);
});

test('savePersonalBrowserProfile skips when disabled, skipped after load failure, or session closed', async () => {
  const sessionId = browserSessionId(workspaceId, { conversationId });
  let called = 0;
  await savePersonalBrowserProfile({
    client: { state: async () => ({ logins: [] }), storageState: async () => ({ cookies: [], origins: [] }) },
    logins: { capabilities: () => ({ enabled: false }), list: async () => [] },
    profiles: { enabled: () => false, save: async () => (called++, 'saved') },
    workspaceId,
    sessionId,
    actor,
  });
  await savePersonalBrowserProfile({
    client: { state: async () => ({ logins: [] }), storageState: async () => ({ cookies: [], origins: [] }) },
    logins: { capabilities: () => ({ enabled: false }), list: async () => [] },
    profiles: { enabled: () => true, save: async () => (called++, 'saved') },
    workspaceId,
    sessionId,
    actor,
    skip: true,
  });
  await savePersonalBrowserProfile({
    client: { state: async () => null, storageState: async () => ({ cookies: [], origins: [] }) },
    logins: { capabilities: () => ({ enabled: false }), list: async () => [] },
    profiles: { enabled: () => true, save: async () => (called++, 'saved') },
    workspaceId,
    sessionId,
    actor,
  });
  assert.equal(called, 0);
});

test('autoLoadBrowserLogins loads usable shared logins, honors skipSites and allowedSites, and tolerates failures', async () => {
  const sessionId = browserSessionId(workspaceId, { conversationId });
  const loaded = [];
  const list = [
    {
      id: '1',
      name: 'GitHub',
      site: 'github.com',
      status: 'active',
      canUse: true,
      savedAt: '2026-12-16T10:00:00.000Z',
      lastUsedAt: null,
    },
    {
      id: '2',
      name: 'Linear',
      site: 'linear.app',
      status: 'active',
      canUse: true,
      savedAt: '2026-12-16T09:00:00.000Z',
      lastUsedAt: null,
    },
    {
      id: '3',
      name: 'Broken',
      site: 'broken.example',
      status: 'active',
      canUse: true,
      savedAt: '2026-12-16T08:00:00.000Z',
      lastUsedAt: null,
    },
    {
      id: '4',
      name: 'Expired',
      site: 'expired.example',
      status: 'needs-sign-in',
      canUse: true,
      savedAt: '2026-12-16T07:00:00.000Z',
      lastUsedAt: null,
    },
    {
      id: '5',
      name: 'NoAccess',
      site: 'private.example',
      status: 'active',
      canUse: false,
      savedAt: '2026-12-16T06:00:00.000Z',
      lastUsedAt: null,
    },
  ];
  const service = {
    capabilities: () => ({ enabled: true }),
    list: async () => list,
    use: async (_workspace, _who, id) => {
      if (id === '3') throw new Error('decrypt failed');
      const login = list.find(item => item.id === id);
      return { id: login.id, name: login.name, site: login.site, state: { cookies: [], origins: [] } };
    },
  };
  const client = {
    loadLogin: async (sid, payload) => {
      loaded.push([sid, payload.id, payload.site]);
    },
  };

  await autoLoadBrowserLogins({
    client,
    logins: service,
    workspaceId,
    sessionId,
    actor,
    skipSites: ['linear.app'],
  });
  assert.deepEqual(loaded, [[sessionId, '1', 'github.com']]);

  loaded.length = 0;
  await autoLoadBrowserLogins({
    client,
    logins: service,
    workspaceId,
    sessionId,
    actor,
    allowedSites: ['linear.app'],
  });
  assert.deepEqual(loaded, [[sessionId, '2', 'linear.app']]);

  loaded.length = 0;
  await autoLoadBrowserLogins({
    client,
    logins: { ...service, capabilities: () => ({ enabled: false }) },
    workspaceId,
    sessionId,
    actor,
  });
  assert.deepEqual(loaded, []);
});
