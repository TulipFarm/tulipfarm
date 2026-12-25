import assert from 'node:assert/strict';
import { test } from 'node:test';
import { commonCompatibility } from '@tulipfarm/workspace-storage/runtime';
import { randomUUID } from 'node:crypto';
import { namedTeamChoices, ownerTeamChoices } from '../../src/runtime.ts';
import { presentChoiceSchema } from '../../src/request-contracts.ts';
import { conversationFixture } from '../fixture.ts';

test('owner team choices list real teams, Everyone first, with no model-written names', async () => {
  const f = await conversationFixture();
  try {
    const w = f.workspace;
    const actor = { kind: 'human', userId: w.userId, membershipId: w.membershipId };
    const choices = await f.runtime.transaction(w.id, commonCompatibility, tx => ownerTeamChoices(tx, actor));
    const real = (await f.db.platform.query(`SELECT id, name FROM ${f.table('tf_teams')}`)).rows;
    assert.deepEqual(choices[0], { id: choices[0].id, label: 'Everyone', recommended: true });
    assert.equal(choices.length, real.length);
    assert.ok(choices.every(choice => real.some(team => team.id === choice.id)));
    assert.ok(choices.some(choice => choice.label === 'Admin'));
    assert.ok(!choices.some(choice => choice.label.startsWith('_')));
  } finally {
    await f.close();
  }
});

test('team options always carry the name of the team behind their id', async () => {
  const f = await conversationFixture();
  try {
    const w = f.workspace;
    const actor = { kind: 'human', userId: w.userId, membershipId: w.membershipId };
    const team = async (name, member = true) => {
      const id = randomUUID();
      await f.db.platform.query(`INSERT INTO ${f.table('tf_teams')}(id,name) VALUES($1,$2)`, [id, name]);
      if (member)
        await f.db.platform.query(`INSERT INTO ${f.table('tf_member_teams')}(membership_id,team_id) VALUES($1,$2)`, [
          w.membershipId,
          id,
        ]);
      return id;
    };
    const admin = (await f.db.platform.query(`SELECT id FROM ${f.table('tf_teams')} WHERE name='_admin'`)).rows[0].id;
    const operations = await team('Operations');
    const support = await team('Support');
    const hidden = await team('Acquisition', false);
    const named = (choices, prompt = 'Which should it be?') =>
      f.runtime.transaction(w.id, commonCompatibility, tx => namedTeamChoices(tx, actor, choices, prompt));

    assert.deepEqual(
      await named([
        { id: admin, label: 'Operations (read-only on Orders)', recommended: false },
        { id: operations, label: 'Operations team' },
        { id: 'admin', label: '_admin team (full access, agent limited to read)' },
      ]),
      [
        { id: admin, label: 'Admin', recommended: false },
        { id: operations, label: 'Operations team' },
      ],
    );
    assert.deepEqual(
      await named([
        { id: operations, label: 'Operations (read only)', recommended: true },
        { id: admin, label: '_admin (full access)' },
      ]),
      [
        { id: operations, label: 'Operations (read only)', recommended: true },
        { id: admin, label: 'Admin' },
      ],
    );
    assert.deepEqual(
      await named([
        { id: support, label: 'Operations' },
        { id: operations, label: 'Support' },
      ]),
      [
        { id: support, label: 'Support' },
        { id: operations, label: 'Operations' },
      ],
    );
    assert.deepEqual(
      await named([
        { id: operations, label: 'Operations' },
        { id: 'support', label: 'Support' },
        { id: 'neither', label: 'Neither team' },
        { id: 'both', label: 'Operations and Support' },
      ]),
      [
        { id: operations, label: 'Operations' },
        { id: support, label: 'Support' },
        { id: 'neither', label: 'Neither team' },
        { id: 'both', label: 'Operations and Support' },
      ],
    );
    assert.deepEqual(
      await named([
        { id: operations, label: 'Operations' },
        { id: hidden, label: 'Support' },
      ]),
      [
        { id: operations, label: 'Operations' },
        { id: hidden, label: 'Team (name hidden)' },
      ],
    );
    assert.deepEqual(
      await named([
        { id: operations, label: 'Support' },
        { id: 'operations', label: 'Operations' },
      ]),
      [{ id: operations, label: 'Operations' }],
      'a wrong label never comes back when one team is left',
    );
    assert.deepEqual(
      await named([
        { id: operations, label: 'Operations' },
        { id: 'new', label: 'Support - create a new team instead' },
      ]),
      [
        { id: operations, label: 'Operations' },
        { id: 'new', label: 'Support - create a new team instead' },
      ],
    );
    const levels = [
      { id: operations, label: 'Operations (read only)' },
      { id: 'ops-full', label: 'Operations (full access)' },
      { id: support, label: 'Support' },
    ];
    assert.deepEqual(await named(levels), levels, 'different access levels stay separate');
    const unrelated = [
      { id: 'support', label: 'Support' },
      { id: 'sales', label: 'Sales' },
    ];
    assert.deepEqual(await named(unrelated), unrelated);
    const access = 'Two teams can supply read access to the Orders table. Which should the agent be enrolled through?';
    const invented = [
      { id: 'operations', label: 'Operations (read-only on Orders)', recommended: true },
      { id: 'admin', label: '_admin (full access, scope limited to read)' },
    ];
    assert.deepEqual(
      await named(invented, access),
      [
        { id: operations, label: 'Operations (read-only on Orders)', recommended: true },
        { id: admin, label: 'Admin' },
      ],
      'a question about the agent’s access offers real teams even when the model made up every id',
    );
    assert.deepEqual(await named(invented, 'Which team should get the daily digest?'), invented);
    const mixed = [
      { id: 'hidden', label: 'Acquisition' },
      { id: 'new', label: 'Support - create a new team instead' },
    ];
    assert.deepEqual(await named(mixed, access), mixed, 'only a team the person is in is matched by name');
    assert.equal(
      (
        await named([
          { id: support, label: 'Operations', recommended: true },
          { id: operations, label: 'Operations', recommended: false },
        ])
      )[0].recommended,
      undefined,
      'a recommendation does not follow the wrong label to another team',
    );
  } finally {
    await f.close();
  }
});

test('a choice names either its options or the server list, never both', () => {
  const base = { tool: 'present.choice', prompt: 'Which team?' };
  const two = [
    { id: 'a', label: 'A' },
    { id: 'b', label: 'B' },
  ];
  assert.ok(presentChoiceSchema.safeParse({ ...base, from: 'owner-teams' }).success);
  assert.ok(presentChoiceSchema.safeParse({ ...base, choices: two }).success);
  assert.ok(!presentChoiceSchema.safeParse({ ...base, from: 'owner-teams', choices: two }).success);
  assert.ok(!presentChoiceSchema.safeParse(base).success);
});
