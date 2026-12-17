import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { canAccessTable } from '@tulipfarm/access';
import { commonCompatibility } from '@tulipfarm/workspace-storage/runtime';
import { conversationFixture } from '../../conversations/test/fixture.ts';
import { createTableWithRows, tableDefinition } from '../../tables/test/fixture.ts';
import { readEffectiveCapabilities } from '../src/data-scope.ts';
import { readWorkspaceInventory } from '../src/workspace-inventory.ts';
import { createAgentRecordTools } from '../src/record-tools.ts';

test(
  'upfront capabilities reflect direct, inherited and assignable team access and revocations',
  { timeout: 55000 },
  async t => {
    const f = await conversationFixture();
    t.after(() => f.close());
    const w = f.workspace;
    const actor = { kind: 'human' as const, userId: randomUUID(), membershipId: randomUUID() };
    await f.db.platform.query(`INSERT INTO ${f.table('tf_memberships')}(id,user_id,role) VALUES($1,$2,'member')`, [
      actor.membershipId,
      actor.userId,
    ]);
    const grantingTeam = randomUUID();
    const readerTeam = randomUUID();
    await f.db.platform.query(`INSERT INTO ${f.table('tf_teams')}(id,name) VALUES($1,'Editors'),($2,'Readers')`, [
      grantingTeam,
      readerTeam,
    ]);
    await f.db.platform.query(
      `INSERT INTO ${f.table('tf_member_teams')}(membership_id,team_id,role) VALUES($1,$2,'manager'),($1,$3,'member')`,
      [actor.membershipId, grantingTeam, readerTeam],
    );
    const ownerTeam = (await f.db.platform.query(`SELECT id FROM ${f.table('tf_teams')} WHERE name='_admin'`)).rows[0]
      .id;
    const create = (label: string, owningTeamId = ownerTeam) =>
      createTableWithRows({
        db: f.db,
        workspace: w,
        runtime: f.runtime,
        definition: tableDefinition({ owningTeamId, label }),
      });
    const [shared, direct, hidden, deleteOnly] = [
      await create('Customers', grantingTeam),
      await create('Direct records'),
      await create('Hidden'),
      await create('Delete-only records'),
    ];
    await f.db.platform.query(
      `INSERT INTO ${f.table('tf_grants')}(team_id,asset_id,permission) VALUES($1,$1,'table.row.read'),($2,$3,'table.row.update')`,
      [grantingTeam, readerTeam, shared.tableId],
    );
    await f.db.platform.query(
      `INSERT INTO ${f.table('tf_table_person_grants')}(membership_id,asset_id,permission) VALUES($1,$2,'table.row.read')`,
      [actor.membershipId, direct.tableId],
    );
    await f.db.platform.query(
      `INSERT INTO ${f.table('tf_table_person_grants')}(membership_id,asset_id,permission) VALUES($1,$2,'table.row.delete')`,
      [actor.membershipId, deleteOnly.tableId],
    );
    const read = () => f.runtime.transaction(w.id, commonCompatibility, tx => readEffectiveCapabilities(tx, actor));
    const capabilities = await read();
    const sharedView = capabilities.tables.find(table => table.id === shared.tableId);
    assert.deepEqual(sharedView, {
      id: shared.tableId,
      name: 'Customers',
      permissions: ['table.row.read', 'table.row.update'],
      teams: [{ id: grantingTeam, name: 'Editors', permissions: ['table.row.read'] }],
    });
    assert.deepEqual(
      capabilities.tables.find(table => table.id === direct.tableId),
      {
        id: direct.tableId,
        name: 'Direct records',
        permissions: ['table.row.read'],
        teams: [],
      },
    );
    assert.equal(
      capabilities.tables.some(table => table.id === hidden.tableId),
      false,
    );
    assert.deepEqual(
      capabilities.tables.find(table => table.id === deleteOnly.tableId),
      { id: deleteOnly.tableId, name: null, permissions: ['table.row.delete'], teams: [] },
    );
    assert.equal(
      capabilities.teams.some(team => team.id === readerTeam),
      false,
    );
    assert.ok(capabilities.teams.some(team => team.id === grantingTeam));
    assert.equal(capabilities.complete, true);
    assert.deepEqual((await readWorkspaceInventory(f.runtime, w.id, actor)).inventory.capabilities, capabilities);
    const page = await createAgentRecordTools(f.runtime).list(w.id, actor, { ids: [shared.tableId] });
    assert.deepEqual(page.capabilities?.tables, [sharedView]);
    await f.db.platform.query(
      `INSERT INTO ${f.table('tf_grants')}(team_id,asset_id,permission) VALUES($1,$2,'table.row.read')`,
      [grantingTeam, direct.tableId],
    );
    await f.db.platform.query(
      `INSERT INTO ${f.table('tf_table_person_grants')}(membership_id,asset_id,permission) VALUES($1,$2,'table.row.update')`,
      [actor.membershipId, direct.tableId],
    );
    assert.deepEqual(
      (await read()).tables.find(table => table.id === direct.tableId),
      {
        id: direct.tableId,
        name: 'Direct records',
        permissions: ['table.row.read', 'table.row.update'],
        teams: [{ id: grantingTeam, name: 'Editors', permissions: ['table.row.read'] }],
      },
    );
    await f.runtime.transaction(w.id, commonCompatibility, async tx => {
      assert.equal(await canAccessTable(tx, actor, shared.tableId, 'table.row.update'), true);
      assert.equal(await canAccessTable(tx, actor, shared.tableId, 'table.row.delete'), false);
    });
    await f.db.platform.query(
      `DELETE FROM ${f.table('tf_grants')} WHERE team_id=$1 AND asset_id=$2 AND permission='table.row.read'`,
      [grantingTeam, grantingTeam],
    );
    assert.equal(
      (await read()).tables.some(table => table.id === shared.tableId),
      false,
    );
    const admin = { kind: 'human' as const, userId: w.userId, membershipId: w.membershipId };
    const adminCapabilities = await f.runtime.transaction(w.id, commonCompatibility, tx =>
      readEffectiveCapabilities(tx, admin),
    );
    assert.ok(
      adminCapabilities.tables.find(table => table.id === hidden.tableId)?.permissions.includes('table.row.delete'),
    );
    await f.db.platform.query(
      `INSERT INTO ${f.table('tf_table_catalog')}(id,owning_team_id,physical_table,display_name,target_revision)
       SELECT gen_random_uuid(),$1,'capability_'||i,'Extra table '||i,'fixture' FROM generate_series(1,101) i`,
      [ownerTeam],
    );
    const started = performance.now();
    const bounded = await f.runtime.transaction(w.id, commonCompatibility, tx => readEffectiveCapabilities(tx, admin));
    t.diagnostic(`Bounded capability discovery: ${(performance.now() - started).toFixed(2)} ms`);
    assert.equal(bounded.complete, false);
    assert.equal(bounded.tables.length, 100);
    const selected = await f.runtime.transaction(w.id, commonCompatibility, tx =>
      readEffectiveCapabilities(tx, admin, [hidden.tableId]),
    );
    assert.equal(selected.complete, true);
    assert.deepEqual(
      selected.tables.map(table => table.id),
      [hidden.tableId],
    );
    await f.db.platform.query(
      `INSERT INTO ${f.table('tf_teams')}(id,name) SELECT gen_random_uuid(),'Capability team '||i FROM generate_series(1,101) i`,
    );
    await f.db.platform.query(
      `INSERT INTO ${f.table('tf_member_teams')}(membership_id,team_id,role)
       SELECT $1,id,'manager' FROM ${f.table('tf_teams')} WHERE name LIKE 'Capability team %'`,
      [admin.membershipId],
    );
    await f.db.platform.query(
      `INSERT INTO ${f.table('tf_grants')}(team_id,asset_id,permission)
       SELECT t.id,asset.id,'table.row.read' FROM ${f.table('tf_teams')} t
       CROSS JOIN unnest($1::uuid[]) AS asset(id) WHERE t.name LIKE 'Capability team %'`,
      [[hidden.tableId, direct.tableId]],
    );
    const manyTeams = await f.runtime.transaction(w.id, commonCompatibility, tx =>
      readEffectiveCapabilities(tx, admin, [hidden.tableId, direct.tableId]),
    );
    assert.equal(manyTeams.complete, false);
    assert.equal(manyTeams.teams.length, 100);
    assert.equal(manyTeams.tables.flatMap(table => table.teams).length, 100);
  },
);
