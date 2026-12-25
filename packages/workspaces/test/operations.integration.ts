import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import test from 'node:test';
import { createWorkspaceRuntime, commonCompatibility } from '@tulipfarm/workspace-storage/runtime';
import { createTableService } from '@tulipfarm/tables/service';
import { operationExamples } from '@tulipfarm/workspaces/operation-contracts';
import { operationService, runOperation } from '@tulipfarm/workspaces/operation-service';
import { fixture, loadPlatformBaseline, seedPlatformUser } from '../../workspace-storage/test/integration/fixture.ts';
import { AccessDenied } from '@tulipfarm/access';
import { createTableWithRows, tableDefinition, text, textField } from '../../tables/test/fixture.ts';

test(
  'workspace runtime publishes a private operation and detects payment and reopening between scans',
  { timeout: 45000 },
  async t => {
    const db = await fixture();
    t.after(() => db.close());
    const pool = db.platform;
    await loadPlatformBaseline(pool);
    await pool.query(
      await readFile(new URL('../../../apps/database/migrations/0027_operation_drafts.sql', import.meta.url), 'utf8'),
    );
    const workspace = await db.create();
    const { id: ws, userId, membershipId } = workspace;
    const runtime = createWorkspaceRuntime({
      resolveCredential: async () => ({ workspaceId: ws, generation: 1, connectionString: db.login(workspace) }),
      replicaCount: 1,
      reservedConnections: 2,
      databaseConnectionBudget: 20,
    });
    t.after(() => runtime.close());
    const team = randomUUID();
    await pool.query(`INSERT INTO "${workspace.names.schema}".tf_teams(id,name) VALUES($1,'Finance')`, [team]);
    const label = textField('Bill');
    const due = { id: randomUUID(), label: 'Due date', kind: 'date', required: false };
    const status = textField('Status');
    const definition = tableDefinition({ owningTeamId: team, label: 'Bills', fields: [label, due, status] });
    const { revision, tableId } = await createTableWithRows({ db, workspace, runtime, definition });
    const id = randomUUID();
    await pool.query('INSERT INTO app.operation_drafts(id,workspace_id,owner_id,definition) VALUES($1,$2,$3,$4)', [
      id,
      ws,
      userId,
      { kind: 'bills', ...operationExamples.bills },
    ]);
    const api = request => operationService({ pool, runtime }, ws, userId, request);
    const other = await seedPlatformUser(pool);
    await pool.query(`INSERT INTO "${workspace.names.schema}".tf_memberships(id,user_id,role) VALUES($1,$2,'member')`, [
      randomUUID(),
      other,
    ]);
    await assert.rejects(operationService({ pool, runtime }, ws, other, { id }), AccessDenied);
    const command = input => api({ command: { id, ...input } });
    const state = () => api({ id });
    const work = async () => (await api({})).work;
    const mapping = {
      tableId,
      label: label.id,
      metric: due.id,
      status: status.id,
      filter: null,
      destination: { kind: 'member', id: membershipId },
    };
    const target = { generation: 0, draftRevision: 1, mapping };
    const inspection = await command({ ...target, action: 'inspect' });
    assert.deepEqual(inspection.proposals, []);
    assert.equal((await state()).state, 'draft');
    await command({ ...target, action: 'publish', review: inspection.review, replace: false });
    await assert.rejects(
      command({ ...target, action: 'publish', review: inspection.review, replace: false }),
      /latest settings/,
    );
    const service = createTableService(runtime, { readableFiles: async () => new Set() }, commonCompatibility);
    const recordId = randomUUID();
    const mutate = data => service.mutate(ws, userId, { recordId, tableId, revision, ...data });
    const created = await mutate({
      kind: 'create',
      values: { [label.id]: text('A-1'), [due.id]: { kind: 'date', value: '2020-01-01' }, [status.id]: text('Open') },
    });
    const mode = value =>
      pool.query(
        `UPDATE "${workspace.names.schema}".tf_action_review SET mode=$1,rule=$2,interpretation=$2,actions=$3 WHERE id=1`,
        [value, value === 'ask' ? 'Ask before creating tables' : null, value === 'ask' ? ['create-table'] : []],
      );
    await mode('ask');
    await runOperation(runtime, ws, id);
    const [pending] = await work();
    assert.equal(pending.state, 'review');
    await mode('auto');
    assert.equal((await work())[0].state, 'routed', 'Auto shows a draft as assigned work, without an approval');
    await mode('ask');
    await command({ action: 'pause', generation: (await state()).generation });
    assert.equal((await work())[0].state, 'held');
    const paid = await mutate({ kind: 'update', expectedToken: created.token, values: { [status.id]: text('Paid') } });
    await mutate({ kind: 'update', expectedToken: paid.token, values: { [status.id]: text('Open') } });
    await command({ action: 'resume', generation: (await state()).generation });
    const missed = await work();
    assert.deepEqual(
      missed.map(item => item.state),
      ['missed'],
    );
    assert.notEqual(missed[0].workId, pending.workId);
    await runOperation(runtime, ws, id);
    assert.deepEqual(await work(), missed);
    await pool.query(
      `UPDATE app.operation_drafts SET revision=2, definition=jsonb_set(definition,'{threshold}','8') WHERE id=$1`,
      [id],
    );
    assert.equal((await state()).policy.definition.threshold, 7);
    const edited = { ...target, generation: (await state()).generation, draftRevision: 2 };
    const next = await command({ ...edited, action: 'inspect' });
    await command({ ...edited, action: 'publish', review: next.review, replace: false });
    assert.equal((await state()).published, 2);
    assert.equal((await state()).policy.definition.threshold, 8);
    assert.deepEqual(
      (await work()).map(item => [item.workId, item.revision]),
      [[missed[0].workId, 1]],
    );
    await mode('auto');
    const act = async action => {
      const [item] = await work();
      await command({ generation: item.generation, workId: item.workId, workGeneration: item.workGeneration, action });
    };
    await act('include');
    assert.equal((await work())[0].state, 'routed');
    await act('complete');
    assert.deepEqual(await work(), []);
  },
);
