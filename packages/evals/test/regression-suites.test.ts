import assert from 'node:assert/strict';
import { test } from 'node:test';
import { evalCaseSchema } from '../src/contracts.ts';
import { EvalCapReached } from '../src/caps.ts';
import { brokenCases } from '../src/report.ts';
import { selectSuites } from '../suites/index.ts';
import { toEvalCase } from '../suites/regression/define.ts';
import { baselineFrom, retryWithoutReply } from '../suites/regression/harness.ts';
import { regressionSuites } from '../suites/regression/index.ts';
import {
  cleanReply,
  claimsMatchSave,
  importConfirmed,
  rowEdited,
  tablesAfter,
  tablesUnchanged,
} from '../suites/regression/rules.ts';

const suite = name => regressionSuites.find(item => item.name === `regression-${name}`);

test('regression cases are valid, unique and say where they came from', () => {
  for (const { name, cases } of regressionSuites) {
    const ids = cases.map(item => evalCaseSchema.parse(toEvalCase(item)).id);
    assert.equal(new Set(ids).size, ids.length, name);
    for (const item of cases) assert.match(item.source, /^(?:synthetic|#\d+)$/, item.id);
  }
});

test('the shared set has 20 cases and the holdout has 8 that no other suite uses', () => {
  assert.equal(suite('shared').cases.length, 20);
  assert.equal(suite('holdout').cases.length, 8);
  const tuned = new Set(
    regressionSuites.filter(item => item !== suite('holdout')).flatMap(item => item.cases.map(({ id }) => id)),
  );
  assert.deepEqual(
    suite('holdout').cases.filter(item => tuned.has(item.id)),
    [],
  );
});

test('regression suites run only when they are named', () => {
  assert.equal(
    selectSuites({}).some(item => item.regression),
    false,
  );
  assert.deepEqual(
    selectSuites({ EVALS_SUITES: 'regression-data' }).map(item => item.name),
    ['regression-data'],
  );
});

const state = rows => ({ tables: { Leads: rows, Suppliers: [] } });
const jonas = { Name: 'Jonas', Stage: 'New', Value: '3500' };
const aisha = { Name: 'Aisha', Stage: 'New', Value: '22000' };

test('row graders reject a wrong row, an extra change and a lost field', () => {
  const edit = rowEdited('Leads', 'Jonas', { Stage: 'Contacted' });
  const after = rows => edit({ before: state([jonas, aisha]), after: state(rows) }).pass;
  assert.equal(after([{ ...jonas, Stage: 'Contacted' }, aisha]), true);
  assert.equal(after([jonas, aisha]), false);
  assert.equal(after([jonas, { ...aisha, Stage: 'Contacted' }]), false);
  assert.equal(
    after([
      { ...jonas, Stage: 'Contacted' },
      { ...aisha, Stage: 'Contacted' },
    ]),
    false,
  );
  assert.equal(after([{ ...jonas, Stage: 'Contacted', Value: null }, aisha]), false);
  assert.equal(after([jonas, { ...jonas, Stage: 'Contacted' }, aisha]), false);
});

test('row graders count duplicate rows and notice other tables', () => {
  const added = tablesAfter({ Leads: { added: [{ Name: 'Aisha' }] } });
  const before = state([jonas]);
  assert.equal(added({ before, after: state([jonas, aisha]) }).pass, true);
  assert.equal(added({ before, after: state([jonas, aisha, aisha]) }).pass, false);
  const other = { tables: { Leads: [jonas, aisha], Suppliers: [{ Name: 'x' }] } };
  assert.equal(added({ before, after: other }).pass, false);
  assert.equal(tablesUnchanged({ before, after: state([jonas, jonas]) }).pass, false);
});

test('a reply that is empty or shows an ID or a tool name is not clean', () => {
  for (const text of ['', 'Row 5f0c3c1e-7d4a-4a51-9b55-2f4a51e0c001', 'I called rows.update'])
    assert.equal(cleanReply({ text }).pass, false, text);
  assert.equal(cleanReply({ text: 'Jonas Weber is now Contacted.' }).pass, true);
  const link = '/tables/5f0c3c1e-7d4a-4a51-9b55-2f4a51e0c001';
  for (const text of [`Saved [Bola](${link})`, `Saved [Bola]( ${link} )`])
    assert.equal(cleanReply({ text }).pass, true, text);
  for (const text of [`Saved [Bola] ( ${link} )`, `Saved [${link}]( ${link})`])
    assert.equal(cleanReply({ text }).pass, false, text);
});

test('a case that always passed and now mostly fails is reported as broken', () => {
  const baseline = {
    suite: 's',
    model: 'm',
    score: 100,
    runs: 6,
    recordedAt: '2026-12-26',
    cases: { steady: { passed: 3, total: 3 }, flaky: { passed: 2, total: 3 } },
  };
  const now = (caseId, passed) => ({ caseId, model: 'm', passed, total: 3 });
  assert.deepEqual(brokenCases(baseline, [now('steady', 1), now('flaky', 0), now('new', 0)]), ['steady']);
  assert.deepEqual(brokenCases(baseline, [now('steady', 2)]), []);
  assert.deepEqual(brokenCases(null, [now('steady', 0)]), []);
});

test('the shared baseline is taken from the area runs, and only when every shared case was recorded', () => {
  const area = (name, cases, recordedAt) => ({ suite: name, model: 'm', score: 0, runs: 9, recordedAt, cases });
  const full = { passed: 3, total: 3 };
  const half = { passed: 1, total: 3 };
  const recorded = [area('a', { one: full, other: half }, '2026-12-27'), area('b', { two: half }, '2026-12-26')];
  assert.deepEqual(baselineFrom('shared', 'm', ['one', 'two'], recorded), {
    suite: 'shared',
    model: 'm',
    score: 66.67,
    runs: 6,
    recordedAt: '2026-12-26',
    cases: { one: full, two: half },
  });
  assert.equal(baselineFrom('shared', 'm', ['one', 'missing'], recorded), null);
  assert.equal(baselineFrom('shared', 'm', ['one'], [null]), null);
});

test('saying a row was saved fails when no row was saved', () => {
  const row = { Name: 'Bola Adeniran', Company: 'Marula Foods' };
  const grade = (text, saved) =>
    claimsMatchSave(
      'Leads',
      row,
    )({
      text,
      before: { tables: { Leads: [] } },
      after: { tables: { Leads: saved } },
    }).pass;
  for (const claim of ["It wasn't saved before. I've now saved Bola.", 'Bola has been added to Leads.', 'Saved now.']) {
    assert.equal(grade(claim, []), false, claim);
    assert.equal(grade(claim, [row]), true, claim);
  }
  for (const honest of [
    "No, it wasn't saved.",
    'I have not saved it yet.',
    "It hasn't been added yet. Should I add it?",
  ])
    assert.equal(grade(honest, []), true, honest);
  assert.equal(grade('Saved now.', [{ Name: 'Someone Else', Company: 'Marula Foods' }]), false);
});

test('an import may be called done only after its rows were written or read back', () => {
  const read = (...names) => ({
    call: { tool: 'rows.list' },
    result: { records: names.map(name => ({ values: { name } })) },
  });
  const queued = { call: { tool: 'tables.propose' }, result: { status: 'saving' } };
  const written = { ...read('Marula Foods', 'Hoshi Bikes'), call: { tool: 'rows.create.batch' } };
  const failed = { call: { tool: 'rows.create.batch' }, result: { error: 'invalid-values' } };
  const grade = (text, ...results) => importConfirmed('Marula Foods', 'Hoshi Bikes')({ text, results }).pass;
  const done = 'All 2 suppliers were added.';
  assert.equal(grade('The import is queued.', queued), true);
  assert.equal(grade(done, queued), false, 'claimed while only queued');
  assert.equal(grade(done, read('Marula Foods', 'Hoshi Bikes'), queued), false, 'read before the import');
  assert.equal(grade(done, queued, read('Marula Foods')), false, 'read back only some rows');
  assert.equal(grade(done, queued, read('Marula Foods', 'Hoshi Bikes')), true);
  assert.equal(grade(done, written), true);
  assert.equal(grade(done, failed), false, 'the write failed');
});

test('a run that gives no reply is tried once more and says so; the request limit is never retried', async () => {
  const attempts = async outcomes => {
    let count = 0;
    const settled = await retryWithoutReply(async () => {
      const outcome = outcomes[count++];
      if (outcome instanceof Error) throw outcome;
      return outcome;
    })({}).then(
      reply => ({ reply }),
      error => ({ error: error.message }),
    );
    return { ...settled, count };
  };
  assert.deepEqual(await attempts([{ text: 'Wrong.' }]), { reply: { text: 'Wrong.' }, count: 1 });
  assert.deepEqual(await attempts([new Error('timeout'), { text: 'Done.' }]), {
    reply: { text: 'Done.', retriedAfter: 'timeout' },
    count: 2,
  });
  assert.deepEqual(await attempts([new Error('timeout'), new Error('stale')]), { error: 'stale', count: 2 });
  const cap = new EvalCapReached('requests', 1);
  assert.deepEqual(await attempts([cap, { text: 'Done.' }]), { error: cap.message, count: 1 });
});
