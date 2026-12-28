import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { fixture } from '../../workspace-storage/test/integration/fixture.ts';
import { applyCommonMigrations, inTransaction } from '@tulipfarm/workspace-storage/provisioning';
import { lockRolloutTarget } from '../../workspace-storage/src/migrations.ts';
import { commonCompatibility, createWorkspaceRuntime } from '@tulipfarm/workspace-storage/runtime';
import {
  isAutoMode,
  readReviewPolicy,
  reviewActionSchema,
  shouldAsk,
} from '@tulipfarm/workspace-storage/action-review';
import { createActionReviewService } from '@tulipfarm/workspaces/action-review';

const all = reviewActionSchema.options;

test(
  'admins choose review actions, and a rule saved as text keeps exactly its actions',
  { timeout: 60000 },
  async t => {
    const db = await fixture();
    let runtime;
    t.after(async () => {
      await runtime?.close();
      await db.close();
    });
    const w = await db.create();
    runtime = createWorkspaceRuntime({
      resolveCredential: async () => ({ workspaceId: w.id, generation: 1, connectionString: db.login(w) }),
      replicaCount: 1,
      reservedConnections: 2,
      databaseConnectionBudget: 20,
    });
    const table = name => `"${w.names.schema}".${name}`;
    const asked = async () => {
      const policy = await runtime.transaction(w.id, commonCompatibility, readReviewPolicy);
      return all.filter(action => shouldAsk(policy, action));
    };
    const settings = createActionReviewService({ runtime });
    await db.platform.query(
      `UPDATE ${table('tf_action_review')} SET mode='ask', rule=$1, interpretation=$2, actions=$3, revision=4 WHERE id=1`,
      [
        'Ask before creating tables and deleting rows, but not before adding rows',
        'Your assistant will ask before creating a table or deleting a row. This rule will not ask before adding a row. Other review requirements still apply.',
        ['create-table', 'delete-row'],
      ],
    );
    const text = await settings.snapshot(w.id, w.userId);
    assert.deepEqual(text.actions, ['create-table', 'delete-row']);
    const converted = await settings.save(w.id, w.userId, {
      mode: 'ask',
      expectedRevision: text.revision,
      actions: text.actions,
    });
    assert.deepEqual(converted, {
      mode: 'ask',
      revision: 5,
      rule: 'Ask before creating a table or deleting a row.',
      interpretation:
        'Your assistant will ask before creating a table or deleting a row. Other review requirements still apply.',
      actions: ['create-table', 'delete-row'],
      canManage: true,
    });
    assert.deepEqual(await asked(), ['create-table', 'delete-row']);

    for (const actions of [[], ['run-code'], ['create-row', 'create-row']])
      await assert.rejects(settings.save(w.id, w.userId, { mode: 'ask', expectedRevision: 5, actions }));
    await assert.rejects(settings.save(w.id, w.userId, { mode: 'ask', expectedRevision: 4, actions: ['create-row'] }), {
      code: 'workspace-settings-revision-conflict',
    });
    const member = randomUUID();
    await db.platform.query(`INSERT INTO ${table('tf_memberships')}(id,user_id,role) VALUES($1,$2,'member')`, [
      randomUUID(),
      member,
    ]);
    await assert.rejects(settings.save(w.id, member, { mode: 'ask', expectedRevision: 5, actions: ['create-row'] }), {
      code: 'action-review-admin-required',
    });
    assert.deepEqual(await asked(), ['create-table', 'delete-row'], 'A refused save changes nothing');

    await settings.save(w.id, w.userId, { mode: 'ask', expectedRevision: 5, actions: [...all].reverse() });
    assert.deepEqual(await asked(), all);
    const auto = await settings.save(w.id, w.userId, { mode: 'auto', expectedRevision: 6 });
    assert.deepEqual([auto.mode, auto.rule, auto.actions], ['auto', null, []]);
    assert.deepEqual(await asked(), []);

    await assert.rejects(settings.save(w.id, member, { mode: 'risk', expectedRevision: 7 }), {
      code: 'action-review-admin-required',
    });
    const risk = await settings.save(w.id, w.userId, { mode: 'risk', expectedRevision: 7 });
    assert.deepEqual([risk.mode, risk.rule, risk.actions, risk.revision], ['risk', null, [], 8]);
    assert.deepEqual(await asked(), ['delete-row']);
    assert.equal(
      await runtime.transaction(w.id, commonCompatibility, tx => isAutoMode(tx)),
      false,
      'External gates must keep asking in the risk mode',
    );
  },
);

test('new workspaces ask for risky actions, and existing ones keep Auto', { timeout: 60000 }, async t => {
  const db = await fixture();
  t.after(() => db.close());
  const mode = async w =>
    (await db.platform.query(`SELECT mode, revision FROM "${w.names.schema}".tf_action_review WHERE id=1`)).rows[0];
  const change = db.baseline.findIndex(({ name }) => name === '0204_risk_review_default.sql');

  const existing = await db.create(db.baseline.slice(0, change));
  assert.deepEqual(await mode(existing), { mode: 'auto', revision: 0 });
  await inTransaction(db.platform, tx => lockRolloutTarget(tx, db.baseline, true));
  await inTransaction(db.platform, tx => applyCommonMigrations(tx, existing.id, db.baseline));
  assert.deepEqual(await mode(existing), { mode: 'auto', revision: 0 });

  assert.deepEqual(await mode(await db.create()), { mode: 'risk', revision: 0 });
});
