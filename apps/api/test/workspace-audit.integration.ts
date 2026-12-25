import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import Fastify from 'fastify';
import { createWorkspaceRuntime, qualified } from '@tulipfarm/workspace-storage/runtime';
import { fixture } from '../../../packages/workspace-storage/test/integration/fixture.ts';
import { origin } from './audit-fixture.ts';
import { registerWorkspaceAudit } from '../src/workspace-audit.ts';

test('audit access is scoped, revocable, and irreversible expiry survives retention increases', async () => {
  const db = await fixture();
  const app = Fastify();
  let runtime;
  try {
    const w = await db.create();
    const other = await db.create();
    const member = randomUUID();
    const user = randomUUID();
    const memberships = qualified(w.names.schema, 'tf_memberships');
    await db.platform.query(`INSERT INTO ${memberships} (id,user_id,role) VALUES ($1,$2,'member')`, [member, user]);
    runtime = createWorkspaceRuntime({
      replicaCount: 1,
      reservedConnections: 2,
      databaseConnectionBudget: 30,
      connectionsPerPool: 3,
      resolveCredential: async id => ({
        workspaceId: id,
        generation: 1,
        connectionString: db.login(id === w.id ? w : other),
      }),
    });
    let viewer = w.userId;
    registerWorkspaceAudit(app, { runtime, auth: { api: { getSession: async () => ({ user: { id: viewer } }) } } });
    const call = (path = '', method = 'GET', payload = undefined, id = w.id, headers = { origin }) =>
      app.inject({ url: `/workspaces/${id}/audit${path}`, method, payload, headers });
    const grant = `/auditors/${member}`;
    for (const headers of [{}, { origin: 'https://other.example.test' }])
      assert.equal((await call(grant, 'PUT', undefined, w.id, headers)).statusCode, 403);
    assert.deepEqual((await call('/settings')).json().auditors, []);
    assert.equal((await call('/settings')).json().retentionDays, 90);
    viewer = user;
    assert.equal((await call(grant, 'PUT')).statusCode, 404);
    assert.equal((await call('/export')).statusCode, 404);
    viewer = w.userId;
    assert.equal((await call(grant, 'PUT')).statusCode, 200);
    viewer = user;
    assert.equal((await call('/settings')).statusCode, 404);
    assert.equal((await call('', 'GET', undefined, other.id)).statusCode, 404);
    assert.equal((await call(grant, 'DELETE')).statusCode, 404);
    const download = await call('/export?action=audit.auditor.grant');
    assert.equal(download.statusCode, 200, download.body);
    assert.equal(JSON.parse(download.body).targetId, member);
    const filters = `?q=${member.slice(0, 12).toUpperCase()}&outcome=completed&action=audit.auditor.grant`;
    const matches = (await call(filters)).json().events;
    assert.equal(matches.length, 1);
    assert.deepEqual(JSON.parse((await call(`/export${filters}`)).body), matches[0]);
    assert.deepEqual((await call('?q=does-not-match')).json().events, []);
    assert.equal((await call('?action=audit.export')).json().events.length, 2);
    viewer = w.userId;
    const history = qualified(w.names.schema, 'tf_audit_history');
    await db.platform.query(`UPDATE ${history} SET occurred_at=now()-interval '5 days' WHERE target_id=$1`, [member]);
    const preview = await call('/retention', 'PUT', { days: 2 });
    assert.equal(preview.statusCode, 409, preview.body);
    assert.equal(preview.json().affected, 1);
    assert.equal((await call('/retention', 'PUT', { days: 2, confirm: preview.json().confirmation })).statusCode, 200);
    assert.equal((await call('/retention', 'PUT', { days: 90 })).statusCode, 200);
    assert.deepEqual((await call('?action=audit.auditor.grant')).json().events, []);
    assert.equal((await call(grant, 'DELETE')).statusCode, 200);
    viewer = user;
    assert.equal((await call('/export')).statusCode, 404);
    viewer = w.userId;
    assert.equal((await call(grant, 'PUT')).statusCode, 200);
    await db.platform.query(`UPDATE ${memberships} SET removed_at=now() WHERE id=$1`, [member]);
    await db.platform.query(`INSERT INTO ${memberships} (id,user_id,role) VALUES (gen_random_uuid(),$1,'member')`, [
      user,
    ]);
    assert.deepEqual((await call('/settings')).json().auditors, []);
    viewer = user;
    assert.equal((await call()).statusCode, 404);
  } finally {
    await app.close();
    await runtime?.close();
    await db.close();
  }
});
