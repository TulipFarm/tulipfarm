import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { qualified } from '../../src/provisioning.ts';
import { defaultMachineSizeSettings } from '../../src/machine-sizes-contracts.ts';
import { readMachineSizeSettings, SANDBOX_LIMIT_COMMON_VERSION } from '../../src/machine-sizes.ts';
import { commonCompatibility } from '../../src/runtime.ts';
import { connect, fixture } from './fixture.ts';

test('the sandbox limit is read by the runtime role and saved only by admins', async () => {
  const db = await fixture();
  try {
    const workspace = await db.create();
    const table = (name: string) => qualified(workspace.names.schema, name);
    const runtime = await connect(db.login(workspace, 'runtime'));
    const read = (commonVersion = commonCompatibility.maximum) =>
      readMachineSizeSettings({ client: runtime, schema: workspace.names.schema, commonVersion });
    const sizes = [4096, 4096, 4096, 2000, 2000, 2000];
    const save = (user: string, member: string, revision: number, ...values: number[]) =>
      runtime
        .query(
          `SELECT ${table('tf_set_machine_sizes')}(${[user, member, revision, ...values].map((_, index) => `$${index + 1}`).join(',')}) AS saved`,
          [user, member, revision, ...values],
        )
        .then(result => result.rows[0]?.saved);
    try {
      assert.deepEqual(await read(), defaultMachineSizeSettings);
      assert.equal((await read()).sandboxLimit, 10);
      await assert.rejects(
        runtime.query(`UPDATE ${table('tf_machine_sizes')} SET sandbox_limit = 500 WHERE id = 1`),
        /permission denied/,
      );

      assert.equal(await save(workspace.userId, workspace.membershipId, 0, ...sizes, 250), true);
      assert.equal((await read()).sandboxLimit, 250);
      assert.equal(await save(workspace.userId, workspace.membershipId, 0, ...sizes, 5), false);

      assert.equal(await save(workspace.userId, workspace.membershipId, 1, 8192, ...sizes.slice(1)), true);
      assert.deepEqual(await read(), {
        ...defaultMachineSizeSettings,
        codingMemoryMiB: 8192,
        sandboxLimit: 250,
        revision: 2,
      });

      for (const invalid of [0, -1])
        await assert.rejects(
          save(workspace.userId, workspace.membershipId, 2, ...sizes, invalid),
          (error: { code?: string }) => error.code === '23514',
        );

      const member = { user: randomUUID(), id: randomUUID() };
      await db.platform.query(`INSERT INTO ${table('tf_memberships')} (id, user_id, role) VALUES ($1, $2, 'member')`, [
        member.id,
        member.user,
      ]);
      await assert.rejects(save(member.user, member.id, 2, ...sizes, 1000), /insufficient_privilege/);
      assert.equal((await read()).sandboxLimit, 250);

      await db.platform.query(`ALTER TABLE ${table('tf_machine_sizes')} DROP COLUMN sandbox_limit`);
      assert.equal((await read(SANDBOX_LIMIT_COMMON_VERSION - 1)).sandboxLimit, 10);
    } finally {
      await runtime.end();
    }
  } finally {
    await db.close();
  }
});
