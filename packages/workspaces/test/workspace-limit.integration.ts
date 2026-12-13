import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { reserveWorkspace, WorkspaceLimitReached, type CreateWorkspaceOptions } from '../src/store.ts';
import { fixture, loadPlatformBaseline } from '../../workspace-storage/test/integration/fixture.ts';

test('reserveWorkspace enforces maxWorkspacesPerUser while preserving idempotent request replay', async () => {
  const db = await fixture();
  const userA = randomUUID();
  const userB = randomUUID();
  try {
    await loadPlatformBaseline(db.platform);
    for (const id of [userA, userB]) {
      await db.platform.query(
        "INSERT INTO app.users (id, name, email, email_verified) VALUES ($1::uuid, 'Test', $1::text || '@example.test', true)",
        [id],
      );
    }

    const noop = async () => {};
    const reserve = async (
      userId: string,
      name: string,
      slug: string,
      requestId: string,
      options: CreateWorkspaceOptions = { maxWorkspacesPerUser: 2 },
    ) => {
      await db.platform.query('BEGIN');
      try {
        const result = await reserveWorkspace(db.platform, userId, { name, slug, requestId }, noop, options);
        await db.platform.query('COMMIT');
        return result;
      } catch (error) {
        await db.platform.query('ROLLBACK');
        throw error;
      }
    };

    const req1 = randomUUID();
    const first = await reserve(userA, 'One', 'one', req1);
    assert.equal(first.inserted, true);

    const second = await reserve(userA, 'Two', 'two', randomUUID());
    assert.equal(second.inserted, true);

    await assert.rejects(
      reserve(userA, 'Three', 'three', randomUUID()),
      error => error instanceof WorkspaceLimitReached,
    );

    const replayed = await reserve(userA, 'One', 'one', req1);
    assert.equal(replayed.inserted, false);
    assert.equal(replayed.workspace.id, first.workspace.id);

    const otherUser = await reserve(userB, 'Other', 'other', randomUUID());
    assert.equal(otherUser.inserted, true);

    const migration = await readFile(
      new URL('../../../apps/database/migrations/0023_user_max_workspaces.sql', import.meta.url),
      'utf8',
    );
    await db.platform.query(migration);

    await db.platform.query('UPDATE app.users SET max_workspaces = 3 WHERE id = $1::uuid', [userA]);
    const third = await reserve(userA, 'Three', 'three', randomUUID());
    assert.equal(third.inserted, true);
    await assert.rejects(reserve(userA, 'Four', 'four', randomUUID()), error => error instanceof WorkspaceLimitReached);

    await db.platform.query('UPDATE app.users SET max_workspaces = 0 WHERE id = $1::uuid', [userA]);
    const fourth = await reserve(userA, 'Four', 'four', randomUUID());
    assert.equal(fourth.inserted, true);

    await db.platform.query('UPDATE app.users SET max_workspaces = 1 WHERE id = $1::uuid', [userB]);
    await assert.rejects(
      reserve(userB, 'Other Two', 'other-two', randomUUID(), { maxWorkspacesPerUser: 5 }),
      error => error instanceof WorkspaceLimitReached,
    );
    const bypassed = await reserve(userB, 'Other Two', 'other-two', randomUUID(), {
      maxWorkspacesPerUser: 0,
      bypassUserLimit: true,
    });
    assert.equal(bypassed.inserted, true);
  } finally {
    await db.close();
  }
});
