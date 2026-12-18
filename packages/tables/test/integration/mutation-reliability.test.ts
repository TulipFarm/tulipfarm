import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { z } from 'zod';
import { AccessDenied, isToolInputValidationError } from '@tulipfarm/access';
import { TableProposalError } from '@tulipfarm/tables/proposal-contracts';
import { tableDefinition, textField, textValues } from '../fixture.ts';
import { creationAccessFixture } from './creation-access-fixture.ts';

test(
  'non-admin creation and schema repair preserve existing rows and reject stale edits',
  { timeout: 60000 },
  async () => {
    const { db, workspace, s, team, creator, teammate, propose, approve, finish, service } =
      await creationAccessFixture();
    const field = textField('Name'),
      definition = tableDefinition({ owningTeamId: team, fields: [field] });
    for (const target of [
      { ...definition, owningTeamId: undefined },
      { ...definition, fields: [{ ...field, kind: 'unknown' }] },
      { ...definition, fields: [field, field] },
    ])
      await assert.rejects(propose(target), isToolInputValidationError);
    assert.equal(
      (await db.platform.query(`SELECT count(*)::int AS count FROM ${s}.tf_table_proposals`)).rows[0].count,
      0,
    );
    await assert.rejects(propose({ ...definition, owningTeamId: randomUUID() }), AccessDenied);
    const proposal = await propose(definition);
    await approve(proposal);
    await finish(proposal);
    const before = await service.describe(workspace.id, creator, { tableId: definition.id });
    const row = await service.mutate(workspace.id, teammate, {
      kind: 'create',
      tableId: definition.id,
      revision: before.revision,
      recordId: randomUUID(),
      values: textValues(field, 'Preserved'),
    });
    const required = { ...textField('Notes'), required: true };
    await assert.rejects(
      propose({ ...definition, fields: [field, required] }, before.revision),
      error => error instanceof TableProposalError && error.code === 'invalid-transform',
    );
    const repaired = { ...definition, fields: [field, { ...required, required: false }] };
    const edit = await propose(repaired, before.revision);
    await approve(edit);
    await finish(edit);
    for (const actor of [workspace.userId, creator, teammate]) {
      const current = await service.describe(workspace.id, actor, { tableId: definition.id });
      assert.deepEqual(current.definition, repaired);
      assert.notEqual(current.revision, before.revision);
      const read = await service.read(workspace.id, actor, {
        tableId: definition.id,
        revision: current.revision,
        recordId: row.id,
      });
      assert.deepEqual(read.values, { ...row.values, [required.id]: null });
    }
    await assert.rejects(propose(repaired, before.revision), error => error.code === 'proposal-stale');
    await assert.rejects(propose({ ...definition, fields: [{ ...field, maxLength: 0 }] }), z.ZodError);
  },
);

test(
  'duplicate display names stay distinct while duplicate unique values block apply safely',
  { timeout: 60000 },
  async () => {
    const { db, workspace, s, team, creator, propose, approve, finish, advance, publish, service } =
      await creationAccessFixture();
    const field = textField('Name'),
      definition = tableDefinition({ owningTeamId: team, label: 'Duplicate titles', fields: [field] });
    const first = await propose(definition);
    await approve(first);
    await finish(first);
    const secondDefinition = { ...definition, id: randomUUID() },
      second = await propose(secondDefinition);
    await approve(second);
    await finish(second);
    const identities = (
      await db.platform.query(`SELECT name FROM ${s}.tf_table_names WHERE table_id=ANY($1::uuid[]) ORDER BY name`, [
        [definition.id, secondDefinition.id],
      ])
    ).rows;
    assert.deepEqual(identities, [{ name: 'duplicate_titles' }, { name: 'duplicate_titles_2' }]);
    const current = await service.describe(workspace.id, creator, { tableId: definition.id });
    for (let i = 0; i < 2; i++)
      await service.mutate(workspace.id, creator, {
        kind: 'create',
        tableId: definition.id,
        revision: current.revision,
        recordId: randomUUID(),
        values: textValues(field, 'Repeated'),
      });
    const unique = await propose(
      {
        ...definition,
        uniqueKeys: [{ id: randomUUID(), fieldIds: [field.id], nulls: 'distinct' }],
      },
      current.revision,
    );
    await approve(unique);
    let state;
    for (let i = 0; i < 30; i++) {
      state = await advance(workspace.id, unique.id);
      if (state === 'publish') await publish(workspace.id, unique.id);
      if (state === 'blocked') break;
    }
    assert.equal(state, 'blocked');
    const receipt = (
      await db.platform.query(
        `SELECT receipt FROM ${s}.tf_table_proposal_receipts WHERE proposal_id=$1 ORDER BY attempt DESC LIMIT 1`,
        [unique.id],
      )
    ).rows[0].receipt;
    assert.equal(receipt.code, 'duplicate-key');
    assert.equal(
      (await service.describe(workspace.id, creator, { tableId: definition.id })).revision,
      current.revision,
    );
    assert.equal(
      (await service.list(workspace.id, creator, { tableId: definition.id, revision: current.revision })).length,
      2,
    );
  },
);
