import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import test, { type TestContext } from 'node:test';
import { createWorkspaceRuntime } from '@tulipfarm/workspace-storage/runtime';
import { workspaceTableMigrations } from '../../workspaces/src/table-migrations.ts';
import { fixture, loadPlatformBaseline } from '../../workspace-storage/test/integration/fixture.ts';
import type { BrowserSiteState } from '../src/contracts.ts';
import { createBrowserLogins, type BrowserLoginKeyring } from '../src/logins.ts';
import {
  TASK_BROWSER_STATE_DONE_RETENTION_DAYS,
  TASK_BROWSER_STATE_INACTIVITY_DAYS,
  createTaskBrowserState,
} from '../src/task-state.ts';

const testKeyring: BrowserLoginKeyring = {
  activeKeyId: 'k1',
  keys: { k1: randomBytes(32).toString('hex') },
};

const sampleState: BrowserSiteState = {
  cookies: [
    {
      name: 'session_id',
      value: 'secret-cookie-value-123',
      domain: 'portal.example.gov',
      path: '/',
      expires: 1_900_000_000,
      httpOnly: true,
      secure: true,
      sameSite: 'Lax',
    },
  ],
  origins: [
    {
      origin: 'https://portal.example.gov',
      localStorage: [{ name: 'draft_id', value: 'visa-42' }],
    },
  ],
};

async function setup(t: TestContext) {
  const db = await fixture();
  let runtime: ReturnType<typeof createWorkspaceRuntime> | undefined;
  t.after(async () => {
    await runtime?.close();
    await db.close();
  });
  await loadPlatformBaseline(db.platform);
  const workspace = await db.create(await workspaceTableMigrations());
  const s = `"${workspace.names.schema}"`;
  runtime = createWorkspaceRuntime({
    resolveCredential: async () => ({
      workspaceId: workspace.id,
      generation: 1,
      connectionString: db.login(workspace),
    }),
    replicaCount: 1,
    reservedConnections: 2,
    databaseConnectionBudget: 30,
  });
  const query = <R extends Record<string, unknown>>(sql: string, params?: unknown[]) =>
    db.platform.query<R>(sql, params);
  const ownerUserId = randomUUID();
  const ownerMembershipId = randomUUID();
  const otherUserId = randomUUID();
  const otherMembershipId = randomUUID();
  await query(`INSERT INTO ${s}.tf_memberships(id,user_id,role) VALUES($1,$2,'admin'),($3,$4,'member')`, [
    ownerMembershipId,
    ownerUserId,
    otherMembershipId,
    otherUserId,
  ]);
  const agentA = randomUUID();
  const agentB = randomUUID();
  await query(`INSERT INTO ${s}.tf_agents(id,enabled,display_name) VALUES($1,true,'Agent A'),($2,true,'Agent B')`, [
    agentA,
    agentB,
  ]);
  const tableId = (
    await query<{ id: string }>(`SELECT core_definition->>'id' AS id FROM ${s}.tf_system_tables WHERE kind='tasks'`)
  ).rows[0]!.id;
  return {
    runtime,
    workspace,
    ownerUserId,
    ownerMembershipId,
    otherUserId,
    otherMembershipId,
    agentA,
    agentB,
    tableId,
    query,
    s,
  };
}

test('task browser state encrypts at rest, isolates from browser logins, and enforces wipe rules', async t => {
  const { runtime, workspace, ownerUserId, ownerMembershipId, otherMembershipId, agentA, agentB, tableId, query, s } =
    await setup(t);

  let now = new Date('2026-12-08T12:00:00Z');
  const store = createTaskBrowserState({ runtime, keyring: testKeyring, now: () => now });
  const logins = createBrowserLogins({ runtime, keyring: testKeyring });

  const rowId = randomUUID();
  await query(
    `INSERT INTO ${s}.tf_row_assignments(table_id,row_id,agent_id,sponsor_membership_id,generation,run_state)
     VALUES($1,$2,$3,$4,1,'waiting')`,
    [tableId, rowId, agentA, ownerMembershipId],
  );

  const saved = await store.save(workspace.id, {
    tableId,
    rowId,
    sponsorMembershipId: ownerMembershipId,
    state: sampleState,
  });
  assert.equal(saved, 'saved');

  const rawRow = (
    await query<{ state: unknown }>(`SELECT state FROM ${s}.tf_task_browser_state WHERE table_id=$1 AND row_id=$2`, [
      tableId,
      rowId,
    ])
  ).rows[0]!;
  assert.equal(JSON.stringify(rawRow.state).includes('secret-cookie-value-123'), false);

  const listedLogins = await logins.list(workspace.id, ownerUserId);
  assert.equal(listedLogins.length, 0);

  const loaded = await store.load(workspace.id, { tableId, rowId, sponsorMembershipId: ownerMembershipId });
  assert.deepEqual(loaded, sampleState);

  await query(`UPDATE ${s}.tf_row_assignments SET sponsor_membership_id=$3 WHERE table_id=$1 AND row_id=$2`, [
    tableId,
    rowId,
    otherMembershipId,
  ]);
  const afterSponsorChange = await store.load(workspace.id, {
    tableId,
    rowId,
    sponsorMembershipId: otherMembershipId,
  });
  assert.equal(afterSponsorChange, null);

  await store.save(workspace.id, {
    tableId,
    rowId,
    sponsorMembershipId: otherMembershipId,
    state: sampleState,
  });
  await query(`UPDATE ${s}.tf_row_assignments SET agent_id=$3 WHERE table_id=$1 AND row_id=$2`, [
    tableId,
    rowId,
    agentB,
  ]);
  const afterAssigneeChange = await store.load(workspace.id, {
    tableId,
    rowId,
    sponsorMembershipId: otherMembershipId,
  });
  assert.equal(afterAssigneeChange, null);

  await store.save(workspace.id, {
    tableId,
    rowId,
    sponsorMembershipId: otherMembershipId,
    state: sampleState,
  });
  await query(`UPDATE ${s}.tf_row_assignments SET run_state='done' WHERE table_id=$1 AND row_id=$2`, [tableId, rowId]);
  await query(`UPDATE ${s}.tf_task_browser_state SET done_at=$3 WHERE table_id=$1 AND row_id=$2`, [
    tableId,
    rowId,
    now,
  ]);

  now = new Date(now.getTime() + (TASK_BROWSER_STATE_DONE_RETENTION_DAYS - 1) * 86_400_000);
  const withinDoneWindow = await store.load(workspace.id, {
    tableId,
    rowId,
    sponsorMembershipId: otherMembershipId,
  });
  assert.deepEqual(withinDoneWindow, sampleState);

  now = new Date(now.getTime() + 2 * 86_400_000);
  const sweptDone = await store.sweepExpired(workspace.id, now);
  assert.equal(sweptDone, 1);
  assert.equal(await store.load(workspace.id, { tableId, rowId, sponsorMembershipId: otherMembershipId }, now), null);

  await query(`UPDATE ${s}.tf_row_assignments SET run_state='waiting' WHERE table_id=$1 AND row_id=$2`, [
    tableId,
    rowId,
  ]);
  await store.save(workspace.id, { tableId, rowId, sponsorMembershipId: otherMembershipId, state: sampleState }, now);
  const afterInactivity = new Date(now.getTime() + (TASK_BROWSER_STATE_INACTIVITY_DAYS + 1) * 86_400_000);
  const sweptInactive = await store.sweepExpired(workspace.id, afterInactivity);
  assert.equal(sweptInactive, 1);

  await store.save(workspace.id, { tableId, rowId, sponsorMembershipId: otherMembershipId, state: sampleState }, now);
  await query(`DELETE FROM ${s}.tf_row_assignments WHERE table_id=$1 AND row_id=$2`, [tableId, rowId]);
  const remaining = (await query<{ count: string }>(`SELECT count(*) AS count FROM ${s}.tf_task_browser_state`))
    .rows[0]!.count;
  assert.equal(Number(remaining), 0);
});
