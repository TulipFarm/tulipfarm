import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { fixture, loadPlatformBaseline } from '../../workspace-storage/test/integration/fixture.ts';
import { createWorkspaceRuntime, qualified, commonCompatibility } from '@tulipfarm/workspace-storage/runtime';
import { lockAuthorization } from '@tulipfarm/access';
import { workspaceTableMigrations } from '../../workspaces/dist/table-migrations.js';
import { createGoogleKnowledge } from '../dist/index.js';

const blocked = () => new Promise(resolve => setTimeout(resolve, 5000, 'blocked').unref());

async function setup() {
  const db = await fixture();
  await loadPlatformBaseline(db.platform);
  const ws = await db.create(await workspaceTableMigrations());
  const table = (name: string) => qualified(ws.names.schema, name.startsWith('tf_') ? name : `tf_knowledge_${name}`);
  const runtime = createWorkspaceRuntime({
    replicaCount: 1,
    reservedConnections: 2,
    connectionsPerPool: 4,
    databaseConnectionBudget: 40,
    resolveCredential: async id => ({ workspaceId: id, generation: 1, connectionString: db.login(ws) }),
  });
  const binding = {
    integrationId: randomUUID(),
    accountId: 'owner-account',
    generation: 1,
    requiredScopes: ['https://www.googleapis.com/auth/drive.readonly'],
  };
  await db.platform.query(
    `INSERT INTO ${table('tf_google_integrations')} (id,user_id,membership_id,generation,status,account_id,email,scopes,credential) VALUES ($1,$2,$3,$4,'connected',$5,'owner@example.test',$6,'{}')`,
    [binding.integrationId, ws.userId, ws.membershipId, binding.generation, binding.accountId, binding.requiredScopes],
  );
  const selection = { kind: 'drive-folder' as const, folderId: 'root' };
  const state = {
    hold: null as Promise<void> | null,
    calls: 0,
    permissionCalls: 0,
    reached: null as Promise<void> | null,
    reach: null as (() => void) | null,
    observations: [] as Array<{
      nativeId: string;
      title: string;
      canonicalURL: string;
      sourceRevision: string;
      accessedAt: string;
      kind: 'file';
      mediaType: string;
      parentIds: string[];
      coverage: 'supported';
    }>,
  };
  const provider = {
    discover: async () => ({ binding, items: [], nextCursor: null }),
    inspectSelection: async () => ({ binding, selection, title: 'Selected folder' }),
    list: async () => {
      if (state.hold) {
        state.calls++;
        state.reach?.();
        await state.hold;
      }
      return { observations: state.observations, nextCursor: null };
    },
    check: async (_w: string, _u: string, _b: unknown, _s: unknown, nativeId: string) => {
      state.permissionCalls++;
      return {
        nativeId,
        title: `Google ${nativeId}`,
        canonicalURL: `https://drive.google.com/file/d/${nativeId}`,
        sourceRevision: '1',
        accessedAt: new Date().toISOString(),
        kind: 'file' as const,
        mediaType: 'text/plain',
        parentIds: ['root'],
        coverage: 'supported' as const,
      };
    },
    read: async (_w: string, _u: string, _b: unknown, _s: unknown, nativeId: string) => ({
      nativeId,
      title: `Google ${nativeId}`,
      canonicalURL: `https://drive.google.com/file/d/${nativeId}`,
      sourceRevision: '1',
      accessedAt: new Date().toISOString(),
      kind: 'file' as const,
      mediaType: 'text/plain',
      parentIds: ['root'],
      coverage: 'supported' as const,
      filename: `${nativeId}.txt`,
      bytes: Buffer.from(`content ${nativeId}`),
      normalizedContent: `content ${nativeId}`,
    }),
  };
  const google = createGoogleKnowledge({ runtime, provider });
  const close = async () => {
    await runtime.close();
    await db.close();
  };
  let sourceId: string;
  try {
    ({ sourceId } = await google.configure(ws.id, ws.userId, {
      commandId: randomUUID(),
      selection,
      memberIds: [],
    }));
  } catch (error) {
    await close();
    throw error;
  }
  const row = async () =>
    (
      await db.platform.query(`SELECT generation,lease_token FROM ${table('google_sources')} WHERE source_id=$1`, [
        sourceId,
      ])
    ).rows[0];
  const next = async () => {
    await db.platform.query(
      `UPDATE ${table('google_sources')} SET next_attempt_at=clock_timestamp() WHERE source_id=$1`,
      [sourceId],
    );
    return (await google.due(ws.id)).find(w => w.sourceId === sourceId);
  };
  const stalled = () => {
    let release!: () => void;
    state.hold = new Promise(resolve => (release = resolve));
    state.reached = new Promise(resolve => (state.reach = resolve));
    return () => {
      state.hold = null;
      release();
    };
  };
  return { db, ws, table, runtime, google, sourceId, row, next, state, stalled, close };
}

test('a Google claim and the due sweep share the workspace lock with other readers', { timeout: 120000 }, async () => {
  const s = await setup();
  try {
    await s.db.platform.query(
      `UPDATE ${s.table('google_sources')} SET next_attempt_at=clock_timestamp()+interval '1 hour' WHERE source_id=$1`,
      [s.sourceId],
    );
    let freeWriter!: () => void, heldWriter!: () => void;
    const writerLocked = new Promise<void>(resolve => (heldWriter = resolve));
    const writerDone = new Promise<void>(resolve => (freeWriter = resolve));
    const writer = s.runtime.transaction(s.ws.id, commonCompatibility, async tx => {
      await lockAuthorization(tx, 'write');
      heldWriter();
      await writerDone;
    });
    await writerLocked;
    try {
      assert.deepEqual(
        await Promise.race([s.google.due(s.ws.id), blocked()]),
        [],
        'idle due skips locking and does not wait on a writer',
      );
    } finally {
      freeWriter();
      await writer;
    }

    const work = await s.next();
    assert.ok(work);
    const release = s.stalled();
    let free!: () => void, held!: () => void;
    const locked = new Promise<void>(resolve => (held = resolve));
    const done = new Promise<void>(resolve => (free = resolve));
    const reader = s.runtime.transaction(s.ws.id, commonCompatibility, async tx => {
      await lockAuthorization(tx, 'read');
      held();
      await done;
    });
    await locked;
    try {
      assert.ok(
        Array.isArray(await Promise.race([s.google.due(s.ws.id), blocked()])),
        'due is not held up by a reader',
      );
      const pass = s.google.process(work);
      const leased = async () => {
        while (!(await s.row()).lease_token) await new Promise(resolve => setTimeout(resolve, 50));
        return 'claimed';
      };
      assert.equal(await Promise.race([leased(), blocked()]), 'claimed', 'the claim is not held up by a reader');
      free();
      await reader;
      release();
      await pass;
    } finally {
      release();
      free();
      await reader;
    }
  } finally {
    await s.close();
  }
});

test('two Google claims on one source: exactly one wins', { timeout: 120000 }, async () => {
  const s = await setup();
  try {
    const work = await s.next();
    assert.ok(work);
    const release = s.stalled();
    const first = s.google.process(work);
    const second = s.google.process(work);
    assert.deepEqual(await Promise.race([first, second, blocked()]), { disposition: 'busy' });
    await s.state.reached;
    assert.equal(s.state.calls, 1, 'only the winning claim listed');
    release();
    const settled = await Promise.all([first, second]);
    assert.equal(settled.filter(r => r.disposition === 'busy').length, 1);
  } finally {
    await s.close();
  }
});

test('a Google worker whose lease was taken over is refused and writes nothing', { timeout: 120000 }, async () => {
  const s = await setup();
  try {
    const work = await s.next();
    assert.ok(work);
    const release = s.stalled();
    const stale = s.google.process(work);
    await s.state.reached;
    await s.db.platform.query(
      `UPDATE ${s.table('google_sources')} SET lease_until=clock_timestamp()-interval '1 second' WHERE source_id=$1`,
      [s.sourceId],
    );
    await s.google.due(s.ws.id);
    const taken = await s.row();
    assert.equal(taken.lease_token, null);
    assert.equal(taken.generation, work.generation + 1);
    release();
    assert.deepEqual(await stale, { disposition: 'stale' });
    assert.deepEqual(await s.row(), taken, 'the refused worker wrote nothing');
  } finally {
    await s.close();
  }
});

test(
  'Google process only refreshes expiring proofs while explicit refresh renews all docs',
  { timeout: 120000 },
  async () => {
    const s = await setup();
    try {
      s.state.observations = [
        {
          nativeId: 'doc-1',
          title: 'Google doc-1',
          canonicalURL: 'https://drive.google.com/file/d/doc-1',
          sourceRevision: '1',
          accessedAt: new Date().toISOString(),
          kind: 'file',
          mediaType: 'text/plain',
          parentIds: ['root'],
          coverage: 'supported',
        },
      ];
      for (let i = 0; i < 4; i++) {
        const work = await s.next();
        if (!work) break;
        const result = await s.google.process(work);
        if (result.disposition === 'ready') break;
      }
      s.state.observations = [];
      s.state.permissionCalls = 0;
      const freshWork = await s.next();
      assert.ok(freshWork);
      await s.google.process(freshWork);
      assert.equal(s.state.permissionCalls, 0, 'fresh proofs are not re-checked during background process');

      const explicit = await s.google.refresh(s.ws.id, s.ws.userId, s.sourceId);
      assert.equal(explicit.refreshed, 1);
      assert.equal(s.state.permissionCalls, 1, 'explicit refresh still re-checks fresh proofs');

      const finishSweep = await s.next();
      assert.ok(finishSweep);
      await s.google.process(finishSweep);

      await s.db.platform.query(
        `UPDATE ${s.table('access_proofs')} SET expires_at=clock_timestamp()+interval '1 minute'`,
      );
      s.state.permissionCalls = 0;
      const expiringWork = await s.next();
      assert.ok(expiringWork);
      await s.google.process(expiringWork);
      assert.equal(s.state.permissionCalls, 1, 'expiring proofs are renewed during background process');
    } finally {
      await s.close();
    }
  },
);
