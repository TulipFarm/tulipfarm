import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { fixture } from '../../workspace-storage/test/integration/fixture.ts';
import { workspaceTableMigrations } from '../../workspaces/src/table-migrations.ts';
import { createWorkspaceRuntime } from '@tulipfarm/workspace-storage/runtime';
import { createWorkflows } from '../src/service.ts';
import { activate } from './commands.fixture.ts';

test('declining a request ends the run unless a later condition handles it', { timeout: 120000 }, async t => {
  const db = await fixture();
  const cleanup = [];
  t.after(async () => {
    for (const close of cleanup.reverse()) await close();
    await db.close();
  });
  await db.platform.query(`SET search_path TO app; DROP TABLE IF EXISTS app.accounts;
${await readFile(new URL('../../../apps/database/migrations/0001_baseline.sql', import.meta.url), 'utf8')}`);
  const w = await db.create(await workspaceTableMigrations());
  const runtime = createWorkspaceRuntime({
    replicaCount: 1,
    reservedConnections: 2,
    databaseConnectionBudget: 20,
    resolveCredential: async id => ({ workspaceId: id, generation: 1, connectionString: db.login(w) }),
  });
  cleanup.push(() => runtime.close());
  const service = createWorkflows(runtime);
  const literal = value => ({ kind: 'literal', value });
  const from = (step, ...path) => ({ kind: 'step', step, path });
  const ask = { id: 'confirm', kind: 'human', prompt: 'Add this row?', timeoutSeconds: 60 };
  const note = id => ({ id, kind: 'transform', fields: { note: literal(id) } });
  const choose = (id, left, extra = {}) => ({
    id,
    kind: 'condition',
    when: { left, op: 'eq', right: literal(true) },
    ifMet: ['add_row'],
    otherwise: ['skip_row'],
    ...extra,
  });
  const create = async steps => {
    const id = randomUUID(),
      revision = randomUUID();
    const definition = { version: 1, name: 'Confirm', triggers: [], steps };
    await service.save(w.id, w.userId, id, { revision, expectedRevision: null, definition });
    await activate(service, w.id, w.userId, id, revision, true);
    return id;
  };
  const drive = async runId => {
    for (let step = 0; step < 20; step++) {
      const progress = await service.advance({ workspaceId: w.id, runId });
      if (progress.kind !== 'continue') return progress;
    }
    assert.fail('run did not settle');
  };
  const answer = async (id, output) => {
    const { runId } = await service.start(w.id, w.userId, id, { requestId: randomUUID(), input: {} });
    assert.equal((await drive(runId)).kind, 'wait');
    await service.respond(w.id, w.userId, id, runId, { stepId: 'confirm', responseId: randomUUID(), output });
    assert.deepEqual(await drive(runId), { kind: 'done' });
    return (await service.runDetail(w.id, w.userId, id, runId)).run;
  };
  const steps = run => run.steps.map(step => step.stepId);
  const approved = { approved: true, comment: '' },
    declined = { approved: false, comment: 'Not this one' };

  await t.test('without a condition, nothing after the declined step runs', async () => {
    const id = await create([ask, note('add_row')]);
    const yes = await answer(id, approved);
    assert.deepEqual([yes.status, steps(yes)], ['completed', ['confirm', 'add_row']]);
    const no = await answer(id, declined);
    assert.deepEqual([no.status, no.error, steps(no)], ['declined', null, ['confirm']]);
    assert.ok(no.startedAt && no.finishedAt, 'a declined run is finished');
    assert.equal(no.steps[0].respondedBy?.userId, w.userId, 'the run records who declined');
    const comment = await answer(id, { response: 'Looks fine' });
    assert.equal(comment.status, 'completed', 'a plain comment is not a decline');
    const page = await service.history(w.id, w.userId, id, { status: 'declined' });
    assert.deepEqual(
      page.runs.map(run => run.id),
      [no.id],
    );
    assert.ok((await service.history(w.id, w.userId, id)).runs.some(run => run.id === no.id));
  });

  const branches = [note('add_row'), note('skip_row')];
  for (const [name, middle] of [
    ['directly', [choose('decide', from('confirm', 'approved'))]],
    [
      'through a transform',
      [
        { id: 'shape', kind: 'transform', fields: { review: from('confirm') } },
        choose('decide', from('shape', 'review', 'approved')),
      ],
    ],
  ])
    await t.test(`a condition reading the answer ${name} takes its otherwise path`, async () => {
      const id = await create([ask, ...middle, ...branches]);
      assert.equal(steps(await answer(id, approved)).at(-1), 'add_row');
      const no = await answer(id, declined);
      assert.deepEqual([no.status, steps(no).at(-1)], ['completed', 'skip_row']);
    });

  await t.test('conditions that do not read the decision, or that may not run, do not handle it', async () => {
    const comment = await create([ask, choose('decide', from('confirm', 'comment')), ...branches]);
    const unread = await answer(comment, declined);
    assert.deepEqual([unread.status, steps(unread)], ['declined', ['confirm']]);
    const skipped = await create([
      ask,
      { ...choose('gate', literal(false)), ifMet: ['decide'], otherwise: [] },
      choose('decide', from('confirm', 'approved')),
      ...branches,
      note('always'),
    ]);
    const unreached = await answer(skipped, declined);
    assert.deepEqual([unreached.status, steps(unreached)], ['declined', ['confirm', 'gate']]);
  });

  await t.test('a condition inside an undecided branch still handles the decline', async () => {
    const id = await create([
      ask,
      { ...choose('gate', literal(true)), ifMet: ['decide'], otherwise: [] },
      choose('decide', from('confirm', 'approved')),
      ...branches,
    ]);
    const no = await answer(id, declined);
    assert.deepEqual([no.status, steps(no)], ['completed', ['confirm', 'gate', 'decide', 'skip_row']]);
  });

  await t.test('a decline is a normal ending, so it breaks a streak of failures', async () => {
    const id = await create([ask, { id: 'pause', kind: 'wait-until', at: from('confirm', 'comment') }]);
    const outcomes = [];
    for (const approved of [true, false, true, true])
      outcomes.push((await answer(id, { approved, comment: 'not a date' })).status);
    assert.deepEqual(outcomes, ['failed', 'declined', 'failed', 'failed']);
    const enabled = async () =>
      (await db.platform.query(`SELECT enabled FROM "${w.names.schema}".tf_workflows WHERE id=$1`, [id])).rows[0]
        .enabled;
    assert.equal(await enabled(), true);
    await answer(id, { approved: true, comment: 'not a date' });
    assert.equal(await enabled(), false, 'three failures in a row still turn it off');
  });
});
