import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { fixture, loadPlatformBaseline } from '../../workspace-storage/test/integration/fixture.ts';
import { createWorkspaceRuntime, qualified, commonCompatibility } from '@tulipfarm/workspace-storage/runtime';
import { lockAuthorization } from '@tulipfarm/access';
import { workspaceTableMigrations } from '../../workspaces/dist/table-migrations.js';
import { createAtlassianKnowledge } from '../dist/index.js';

const blocked = () => new Promise(resolve => setTimeout(resolve, 5000, 'blocked').unref());
const CLOUD = '2a1c0b4e-7d8f-4e55-9f1a-0c3d5e6f7a8b';

async function setup() {
  const db = await fixture();
  let runtime: ReturnType<typeof createWorkspaceRuntime> | undefined;
  const close = async () => {
    await runtime?.close();
    await db.close();
  };
  try {
    await loadPlatformBaseline(db.platform);
    const ws = await db.create(await workspaceTableMigrations());
    const table = (name: string) => qualified(ws.names.schema, name.startsWith('tf_') ? name : `tf_knowledge_${name}`);
    runtime = createWorkspaceRuntime({
      replicaCount: 1,
      reservedConnections: 2,
      connectionsPerPool: 4,
      databaseConnectionBudget: 40,
      resolveCredential: async id => ({ workspaceId: id, generation: 1, connectionString: db.login(ws) }),
    });
    const accountId = randomUUID();
    await db.platform.query(
      `INSERT INTO ${table('tf_atlassian_accounts')} (id,protocol,ownership,owner_membership_id,state,config_hash,identity,resources,scopes,credential,expires_at)
        VALUES ($1,'atlassian-rest','personal',$2,'active','hash',$3,$4,$5,'{}',now()+interval '1 hour')`,
      [
        accountId,
        ws.membershipId,
        { id: 'owner-aaid', label: ws.userId, qualification: 'verified' },
        JSON.stringify([
          {
            id: CLOUD,
            name: 'acme',
            url: 'https://acme.atlassian.net',
            scopes: ['read:page:confluence', 'read:jira-work'],
          },
        ]),
        ['read:me', 'read:page:confluence', 'read:jira-work'],
      ],
    );
    const binding = { accountId, atlassianAccountId: 'owner-aaid', cloudId: CLOUD };
    const target = { kind: 'space' as const, id: '9001', key: 'OPS', title: 'Operations' };
    const state = {
      hold: null as Promise<void> | null,
      calls: 0,
      reached: null as Promise<void> | null,
      reach: null as (() => void) | null,
    };
    const provider = {
      sites: async () => ({ items: [{ cloudId: CLOUD, name: 'acme', url: 'https://acme.atlassian.net' }] }),
      discover: async () => ({ binding, items: [], nextCursor: null }),
      inspectSelection: async () => ({ binding, title: 'Operations', targets: [target] }),
      list: async () => {
        if (state.hold) {
          state.calls++;
          state.reach?.();
          await state.hold;
        }
        return { observations: [], nextCursor: null };
      },
      read: async () => assert.fail('no items are listed'),
      access: async () => ({
        visible: [],
        accessedAt: new Date().toISOString(),
        accountGeneration: 1,
      }),
    };
    const atlassian = createAtlassianKnowledge({ runtime, provider });
    const { sourceId } = await atlassian.configure(ws.id, ws.userId, {
      commandId: randomUUID(),
      selection: {
        product: 'confluence',
        cloudId: CLOUD,
        targets: [{ kind: 'space', id: '9001', descendants: false }],
      },
      memberIds: [],
    });
    const row = async () =>
      (
        await db.platform.query(`SELECT generation,lease_token FROM ${table('atlassian_sources')} WHERE source_id=$1`, [
          sourceId,
        ])
      ).rows[0];
    const next = async () => {
      await db.platform.query(
        `UPDATE ${table('atlassian_sources')} SET next_attempt_at=clock_timestamp() WHERE source_id=$1`,
        [sourceId],
      );
      return (await atlassian.due(ws.id)).find(w => w.sourceId === sourceId);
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
    return { db, ws, table, runtime, atlassian, sourceId, row, next, state, stalled, close };
  } catch (error) {
    await close();
    throw error;
  }
}

test(
  'an Atlassian claim and the due sweep share the workspace lock with other readers',
  { timeout: 120000 },
  async () => {
    const s = await setup();
    try {
      await s.db.platform.query(
        `UPDATE ${s.table('atlassian_sources')} SET next_attempt_at=clock_timestamp()+interval '1 hour' WHERE source_id=$1`,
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
          await Promise.race([s.atlassian.due(s.ws.id), blocked()]),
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
          Array.isArray(await Promise.race([s.atlassian.due(s.ws.id), blocked()])),
          'due is not held up by a reader',
        );
        const pass = s.atlassian.process(work);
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
  },
);

test('two Atlassian claims on one source: exactly one wins', { timeout: 120000 }, async () => {
  const s = await setup();
  try {
    const work = await s.next();
    assert.ok(work);
    const release = s.stalled();
    const first = s.atlassian.process(work);
    const second = s.atlassian.process(work);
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

test('an Atlassian worker whose lease was taken over is refused and writes nothing', { timeout: 120000 }, async () => {
  const s = await setup();
  try {
    const work = await s.next();
    assert.ok(work);
    const release = s.stalled();
    const stale = s.atlassian.process(work);
    await s.state.reached;
    await s.db.platform.query(
      `UPDATE ${s.table('atlassian_sources')} SET lease_until=clock_timestamp()-interval '1 second' WHERE source_id=$1`,
      [s.sourceId],
    );
    await s.atlassian.due(s.ws.id);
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
