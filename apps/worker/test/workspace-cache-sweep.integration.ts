import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { z } from 'zod';
import { fixture } from '../../../packages/workspace-storage/test/integration/fixture.ts';
import { createWorkspaceCacheSweep } from '../src/workspace-cache-sweep.ts';

test(
  'only removed workspaces lose their cache, and a cache still in use is tried again',
  { timeout: 60000 },
  async t => {
    const db = await fixture();
    t.after(() => db.close());
    await db.platform.query(`SET search_path TO app; DROP TABLE IF EXISTS app.accounts;
${await readFile(new URL('../../database/migrations/0001_baseline.sql', import.meta.url), 'utf8')}`);
    const userId = randomUUID();
    await db.platform.query(
      `INSERT INTO app.users (id, name, email, email_verified) VALUES ($1, 'Owner', 'owner@example.com', true)`,
      [userId],
    );
    const create = async (slug: string) => {
      const id = z
        .uuid()
        .parse(
          (
            await db.platform.query(
              `INSERT INTO app.workspaces (request_id, created_by, name, slug) VALUES ($1, $2, $3, $3) RETURNING id`,
              [randomUUID(), userId, slug],
            )
          ).rows[0]?.id,
        );
      await db.platform.query(
        `INSERT INTO app.workspace_storage (workspace_id, stage, runtime_credential, migration_credential, confirmation_credential)
       VALUES ($1, 'ready', '{}', '{}', '{}')`,
        [id],
      );
      return id;
    };
    const live = await create('live');
    const removed = await create('removed');
    const inUse = await create('in-use');
    const longGone = await create('long-gone');
    const remove = (id: string, age = '0 seconds') =>
      db.platform.query(
        `UPDATE app.workspace_storage SET stage = 'unavailable', disabled_at = clock_timestamp(),
         disabled_operation_id = gen_random_uuid(), updated_at = clock_timestamp() - $2::interval
       WHERE workspace_id = $1`,
        [id, age],
      );
    await remove(removed);
    await remove(inUse);
    await remove(longGone, '8 days');

    let held = true;
    const asked: string[] = [];
    const failures: string[] = [];
    const sweep = createWorkspaceCacheSweep(db.platform, {
      deleteCache: async ({ key }) => {
        asked.push(key);
        if (held && key === `workspace:${inUse}`) throw new Error('volume in use');
      },
    });
    const run = async () => {
      asked.length = 0;
      failures.length = 0;
      await sweep(workspaceId => failures.push(workspaceId));
      return asked.toSorted();
    };

    assert.deepEqual(await run(), [`workspace:${removed}`, `workspace:${inUse}`].toSorted());
    assert.deepEqual(failures, [inUse]);
    held = false;
    assert.deepEqual(await run(), [`workspace:${inUse}`]);
    assert.deepEqual(failures, []);
    assert.deepEqual(await run(), []);
    await remove(live);
    assert.deepEqual(await run(), [`workspace:${live}`]);
  },
);
