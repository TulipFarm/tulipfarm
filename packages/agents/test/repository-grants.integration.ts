import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AccessDenied } from '@tulipfarm/access';
import { createWorkspaceRuntime } from '@tulipfarm/workspace-storage/runtime';
import { workspaceTableMigrations } from '@tulipfarm/workspaces/table-migrations';
import { fixture, loadPlatformBaseline } from '../../workspace-storage/test/integration/fixture.ts';
import { savedTaskAgent } from './task-fixture.ts';
import { repositoryGrants } from '../src/repository-grants.ts';

test('unattended actions require explicit live member, agent revision, account, repository and action consent', async t => {
  const db = await fixture();
  let runtime;
  t.after(async () => {
    await runtime?.close();
    await db.close();
  });
  await loadPlatformBaseline(db.platform);
  const w = await db.create(await workspaceTableMigrations());
  runtime = createWorkspaceRuntime({
    replicaCount: 1,
    reservedConnections: 2,
    databaseConnectionBudget: 20,
    resolveCredential: async id => ({ workspaceId: id, generation: 1, connectionString: db.login(w) }),
  });
  const agent = await savedTaskAgent(db, w, runtime, w.userId, w.membershipId, [], ['coding.run']);
  const grants = repositoryGrants(runtime);
  const target = { agentId: agent.agentId, revision: agent.revision, repositoryId: '42', identityId: '81' };
  const allowed = (action, scope = target) => grants.allowed(w.id, w.userId, scope, action);
  assert.equal(await allowed('repair'), false);
  await grants.replace(w.id, w.userId, target, ['repair']);
  assert.equal(await allowed('repair'), true);
  assert.equal(await allowed('merge'), false);
  assert.equal(await allowed('repair', { ...target, repositoryId: '43' }), false);
  assert.equal(await allowed('repair', { ...target, identityId: '82' }), false);
  await grants.replace(w.id, w.userId, target, []);
  assert.equal(await allowed('repair'), false);
  await grants.replace(w.id, w.userId, target, ['repair']);
  await agent.activate();
  assert.equal(await allowed('repair'), false);
  await assert.rejects(grants.replace(w.id, w.userId, target, ['merge']), AccessDenied);
});
