import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { AccessDenied } from '@tulipfarm/access';
import { createWorkspaceRuntime } from '@tulipfarm/workspace-storage/runtime';
import { workspaceTableMigrations } from '@tulipfarm/workspaces/table-migrations';
import { connect, fixture } from '../../workspace-storage/test/integration/fixture.ts';
import { createSavedAgentService } from '../src/saved-service.ts';
import { savedTaskAgent } from './task-fixture.ts';

test(
  'sidebar preferences stay per member and follow agent access, and the list says which agents are active',
  { timeout: 60000 },
  async t => {
    const db = await fixture();
    let runtime;
    let holder;
    t.after(async () => {
      await holder?.end();
      await runtime?.close();
      await db.close();
    });
    const w = await db.create(await workspaceTableMigrations());
    const table = name => `"${w.names.schema}".${name}`;
    runtime = createWorkspaceRuntime({
      replicaCount: 1,
      reservedConnections: 2,
      databaseConnectionBudget: 20,
      resolveCredential: async workspaceId => ({ workspaceId, generation: 1, connectionString: db.login(w) }),
    });
    const [memberId, member, outsiderId, outsider] = Array.from({ length: 4 }, () => randomUUID());
    await db.platform.query(
      `INSERT INTO ${table('tf_memberships')}(id,user_id,role) VALUES($1,$2,'member'),($3,$4,'member')`,
      [memberId, member, outsiderId, outsider],
    );
    const { agentId } = await savedTaskAgent(db, w, runtime, member, memberId);
    const service = createSavedAgentService(runtime);
    const shown = async user => {
      const agent = (await service.list(w.id, user)).agents.find(({ id }) => id === agentId);
      return { pinned: agent.pinned, hidden: agent.hidden };
    };

    assert.deepEqual(await shown(member), { pinned: false, hidden: false });
    await service.setSidebarPreference(w.id, member, agentId, { pinned: true });
    await service.setSidebarPreference(w.id, member, agentId, { hidden: true });
    assert.deepEqual(await shown(member), { pinned: true, hidden: true });
    assert.deepEqual(await shown(w.userId), { pinned: false, hidden: false });
    await assert.rejects(service.setSidebarPreference(w.id, outsider, agentId, { pinned: true }), AccessDenied);

    const active = async () =>
      (await service.list(w.id, member, { about: true })).agents.find(({ id }) => id === agentId).active;
    assert.equal(await active(), true);
    await db.platform.query(`UPDATE ${table('tf_agent_activations')} SET revoked_at=now() WHERE agent_id=$1`, [
      agentId,
    ]);
    assert.equal(await active(), false);

    holder = await connect(db.login(w));
    await holder.query('BEGIN');
    await holder.query(`SELECT id FROM ${table('tf_authorization_lock')} WHERE id = 1 FOR SHARE`);
    const saves = await Promise.all([
      service.setSidebarPreference(w.id, member, agentId, { hidden: false }),
      service.setSidebarPreference(w.id, w.userId, agentId, { pinned: true }),
    ]);
    assert.deepEqual(saves, [
      { pinned: true, hidden: false },
      { pinned: true, hidden: false },
    ]);
    await holder.query('ROLLBACK');

    await db.platform.query(
      `INSERT INTO ${table('tf_agent_person_grants')} (agent_id,membership_id,permission) VALUES ($1,$2,'delete')`,
      [agentId, w.membershipId],
    );
    await service.remove(w.id, w.userId, agentId);
    const left = await db.platform.query(`SELECT 1 FROM ${table('tf_agent_sidebar_preferences')}`);
    assert.equal(left.rowCount, 0);
  },
);
