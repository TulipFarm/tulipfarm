import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import Fastify from 'fastify';
import { escapeIdentifier, escapeLiteral } from 'pg';
import { qualified } from '@tulipfarm/workspace-storage/runtime';
import { encryptCredential } from '../../../packages/workspaces/src/credentials.ts';
import {
  fixture,
  loadPlatformBaseline,
  markWorkspaceReady,
  connect,
  denied,
} from '../../../packages/workspace-storage/test/integration/fixture.ts';
import { rustFront } from './rust-front.ts';

for (const count of [8, 200])
  test(`Rust discovery with ${count} workspaces checks live membership without blocking writers or returning partial lists`, async t => {
    const db = await fixture();
    const app = Fastify();
    const role = `discovery_${randomUUID().replaceAll('-', '')}`;
    const password = randomBytes(32).toString('hex');
    const key = randomBytes(32);
    const users = [randomUUID(), randomUUID()];
    app.get('/v1/internal/workspace-policy', request => ({ user: request.headers['x-test-user'] }));
    t.after(async () => {
      await app.close();
      await db.close();
      const admin = await connect(process.env.TEST_ADMIN_DATABASE_URL);
      try {
        await admin.query(`DROP ROLE IF EXISTS ${escapeIdentifier(role)}`);
      } finally {
        await admin.end();
      }
    });
    await loadPlatformBaseline(db.platform);
    const url = new URL(db.connectionString);
    await db.platform.query(`
    CREATE ROLE ${escapeIdentifier(role)} LOGIN PASSWORD ${escapeLiteral(password)};
    GRANT CONNECT ON DATABASE ${escapeIdentifier(url.pathname.slice(1))} TO ${escapeIdentifier(role)};
    GRANT USAGE ON SCHEMA app TO ${escapeIdentifier(role)};
    GRANT SELECT ON app.workspaces, app.workspace_storage TO ${escapeIdentifier(role)}`);
    url.username = role;
    url.password = password;
    for (const id of users)
      await db.platform.query(
        "INSERT INTO app.users(id,name,email,email_verified) VALUES($1::uuid,'Test',$1::text || '@example.test',true)",
        [id],
      );
    const original = { ...process.env };
    Object.assign(process.env, {
      BETTER_AUTH_SECRET: randomUUID(),
      WORKSPACE_STORAGE_CAPABILITY: 'isolated-v1',
      WORKSPACE_RUNTIME_KEY_ID: 'test',
      WORKSPACE_RUNTIME_KEY: key.toString('hex'),
      WEB_ORIGIN: 'http://localhost:5173',
    });
    let front;
    try {
      front = await rustFront(app, url.href);
    } finally {
      process.env = original;
    }
    const list = async (user = users[0], expected = 200) => {
      const response = await front.inject({ url: '/v1/workspaces', headers: { 'x-test-user': user } });
      assert.equal(response.statusCode, expected, response.body);
      return response.json();
    };
    const credential = (item, generation) =>
      encryptCredential(
        db.login(item),
        { workspaceId: item.id, generation, capability: 'runtime' },
        { key, keyId: 'test' },
      );
    try {
      for (let index = 0; index < count; index++) {
        const item = await db.create();
        const member = users[index % 2];
        await db.platform.query(
          `INSERT INTO ${qualified(item.names.schema, 'tf_memberships')} (id,user_id,role) VALUES ($1,$2,'member')`,
          [randomUUID(), member],
        );
        await markWorkspaceReady(db.platform, item.id);
        await db.platform.query('UPDATE app.workspace_storage SET runtime_credential=$2 WHERE workspace_id=$1', [
          item.id,
          credential(item, 1),
        ]);
        await db.platform.query(
          `UPDATE app.workspaces SET name=$2,slug=$3,created_by=$4,soul_commit=$5,soul_bucket='b',soul_key='k',ready_at=now() WHERE id=$1`,
          [item.id, `Workspace ${Math.floor(index / 4)}`, `workspace-${index}`, member, 'a'.repeat(40)],
        );
        if (index === 1) {
          await db.platform.query('BEGIN');
          try {
            await db.platform.query(
              `SELECT id FROM ${qualified(item.names.schema, 'tf_authorization_lock')} WHERE id=1 FOR UPDATE`,
            );
            const start = performance.now();
            assert.deepEqual(
              (await list()).map(row => row.id),
              [db.workspaces[0].id],
            );
            assert.ok(performance.now() - start < 1000);
          } finally {
            await db.platform.query('ROLLBACK');
          }
        }
        if (index === 101 || index === count - 1) {
          for (const user of users) {
            const expected = await db.platform.query(
              'SELECT id FROM app.workspaces WHERE created_by=$1 ORDER BY name,id',
              [user],
            );
            assert.deepEqual(
              (await list(user)).map(row => row.id),
              expected.rows.map(row => row.id),
            );
          }
        }
      }
      assert.deepEqual(await list(randomUUID()), []);
      const user = users[0];
      const revoked = db.workspaces[(count * 3) / 4];
      const table = qualified(revoked.names.schema, 'tf_memberships');
      const registry = await connect(url.href);
      try {
        await denied(registry, `SELECT * FROM ${table}`);
      } finally {
        await registry.end();
      }
      await db.platform.query(`UPDATE ${table} SET removed_at=now() WHERE user_id=$1`, [user]);
      const visible = await list();
      assert.equal(visible.length, count / 2 - 1);
      assert.ok(!visible.some(row => row.id === revoked.id));
      const runtime = escapeIdentifier(revoked.names.runtime);
      await db.platform.query(`REVOKE SELECT ON ${table} FROM ${runtime}`);
      await list(user, 503);
      await db.platform.query(`GRANT SELECT ON ${table} TO ${runtime}`);
      await db.platform.query(
        "UPDATE app.workspace_storage SET generation=2,runtime_credential='{}' WHERE workspace_id=$1",
        [revoked.id],
      );
      await list(user, 503);
      await db.platform.query(
        'UPDATE app.workspace_storage SET generation=3,runtime_credential=$2 WHERE workspace_id=$1',
        [revoked.id, credential(revoked, 3)],
      );
      assert.deepEqual(await list(), visible);
      const disabled = visible[0].id;
      await db.platform.query(
        "UPDATE app.workspace_storage SET stage='unavailable', disabled_at=now(), disabled_operation_id=$2 WHERE workspace_id=$1",
        [disabled, randomUUID()],
      );
      assert.deepEqual(await list(), visible.slice(1));
      await db.platform.query(`REVOKE SELECT ON app.workspaces FROM ${escapeIdentifier(role)}`);
      assert.deepEqual(await list(user, 500), { error: 'internal-server-error' });
      await db.platform.query(`GRANT SELECT ON app.workspaces TO ${escapeIdentifier(role)}`);
      assert.deepEqual(await list(), visible.slice(1));
    } finally {
      await front.close();
    }
  });
