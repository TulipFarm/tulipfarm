import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { qualified } from '../../src/provisioning.ts';
import { connect, denied, fixture } from './fixture.ts';

test('audit coverage follows committed changes and cannot silently skip a write', async () => {
  const db = await fixture();
  try {
    const workspace = await db.create();
    const table = (name: string) => qualified(workspace.names.schema, name);
    const runtime = await connect(db.login(workspace));
    try {
      const history = table('tf_audit_history');
      const internal = table('tf_audit_events');
      const id = randomUUID();
      const target = randomUUID();
      const write = () =>
        runtime.query(
          `INSERT INTO ${internal}(id, actor_id, operation, subject_id) VALUES ($1,$2,'invitation.create',$3)`,
          [id, workspace.membershipId, target],
        );
      const read = async () => (await runtime.query(`SELECT * FROM ${history} WHERE correlation_id=$1`, [id])).rows;
      await runtime.query('BEGIN');
      await write();
      await runtime.query('ROLLBACK');
      assert.deepEqual(await read(), []);
      await write();
      const [row] = await read();
      assert.equal(row.actor_id, workspace.membershipId);
      assert.equal(row.action, 'invitation.create');
      assert.equal(row.target_id, target);
      assert.equal(row.outcome, 'completed');
      const policy = (await runtime.query(`SELECT * FROM ${table('tf_audit_policy')}`)).rows[0];
      assert.equal(policy.retention_days, 90);
      assert.ok(row.occurred_at >= policy.activated_at);
      const operations = [
        'table.transfer',
        'agent.activate',
        'agent.configure',
        'agent.activation.revoke',
        'agent.policy.update',
        'agent.definition.accepted',
        'agent.archive',
        'agent.restore',
        'agent.delete',
      ];
      await runtime.query(
        `INSERT INTO ${internal}(id,actor_id,operation,subject_id)
         SELECT gen_random_uuid(),$1,operation,$2 FROM unnest($3::text[]) operation`,
        [workspace.membershipId, target, [...operations, 'agent.configure:private-note', 'table.transfer.private']],
      );
      const captured = await runtime.query(
        `SELECT h.action FROM ${history} h JOIN ${internal} e ON e.id=h.correlation_id
         WHERE h.actor_id=$1 AND h.target_id=$2 AND h.outcome='completed' AND e.operation=h.action AND e.id<>$3`,
        [workspace.membershipId, target, id],
      );
      assert.deepEqual(captured.rows.map(item => item.action).sort(), operations.sort());
      await denied(runtime, `DELETE FROM ${history}`);
      await denied(runtime, `TRUNCATE ${history}`);
      await denied(runtime, `UPDATE ${history} SET outcome='failed'`);
      await denied(runtime, `UPDATE ${table('tf_audit_policy')} SET retention_days=1`);
      await db.platform.query(`ALTER TABLE ${history} ADD CONSTRAINT reject_capture CHECK (false) NOT VALID`);
      const blocked = randomUUID();
      await assert.rejects(
        runtime.query(`INSERT INTO ${internal}(id,actor_id,operation,subject_id) VALUES ($1,$2,'member.remove',$3)`, [
          blocked,
          workspace.membershipId,
          target,
        ]),
        { code: '23514' },
      );
      assert.equal((await runtime.query(`SELECT 1 FROM ${internal} WHERE id=$1`, [blocked])).rowCount, 0);
    } finally {
      await runtime.end();
    }
  } finally {
    await db.close();
  }
});
