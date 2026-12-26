import assert from 'node:assert/strict';
import { test } from 'node:test';
import { z } from 'zod';
import { AccessDenied, ToolExecutionError, SourceAuthorizationUnavailable, parseToolInput } from '@tulipfarm/access';
import { StorageUnavailableError } from '@tulipfarm/workspace-storage/runtime';
import { repairableToolFailure, retryToolRead } from '../src/tool-errors.ts';
import { enrollmentRepair, turnToolRecovery } from '../src/tool-recovery.ts';

test('restored team answers reopen only their matching non-writing draft', async () => {
  const draft = { tool: 'agents.draft', input: { setup: { enrollment: ['ops'] } } };
  const choice = {
    tool: 'present.choice',
    prompt: "Which team should provide the agent's table access?",
    choices: [
      { id: 'ops', label: 'Operations' },
      { id: 'admin', label: 'Admin' },
    ],
  };
  const blocked = {
    error: 'agent-table-access-unavailable',
    repairable: true,
    details: { reason: 'enrolled-team-grant-incompatible', compatibleTeams: [{ id: 'ops' }, { id: 'admin' }] },
  };
  const steps = [
    { call: draft, output: blocked },
    { call: choice, output: { status: 'answered', answer: { kind: 'choices', choiceIds: ['ops'] } } },
  ];
  assert.equal(enrollmentRepair(steps), 0);
  assert.equal(enrollmentRepair([...steps, ...steps]), -1);
  assert.equal(enrollmentRepair([{ call: draft, output: { status: 'saving' } }, steps[1]]), -1);
  assert.equal(enrollmentRepair([steps[0], { ...steps[1], call: { ...choice, prompt: 'Other?' } }]), -1);
  const guard = turnToolRecovery();
  const index = enrollmentRepair(steps);
  for (const [i, step] of steps.entries())
    if (i !== index) guard.restore(step.call.tool, 'completed', step.call, { result: step.output });
  let count = 0;
  for (let i = 0; i < 2; i++)
    await guard.run(draft.tool, false, draft, async stop => {
      if (stop) return stop;
      count++;
      return { result: blocked };
    });
  assert.equal(count, 1);
});

test('validation keeps the field path and stops after one changed submission', async () => {
  const recovery = turnToolRecovery();
  let attempts = 0;
  const submit = name =>
    recovery.run('agents.draft', false, { name }, async stop => {
      if (stop) return stop;
      attempts++;
      try {
        parseToolInput(z.object({ name: z.string().min(3) }), { name });
      } catch (error) {
        return { result: repairableToolFailure(error) };
      }
      return { result: { status: 'review-required' } };
    });
  assert.deepEqual((await submit('')).result.issues[0].path, ['name']);
  assert.equal((await submit('')).executed, false);
  assert.equal((await submit('x')).result.category, 'Validation');
  assert.equal((await submit('New name')).executed, false);
  assert.equal(attempts, 2);
});

test('recovery coalesces equivalent misses without replaying discovery data and leaves publication checks live', async () => {
  const guard = turnToolRecovery();
  let runs = 0;
  const inspect = call =>
    guard.run('schema.inspect', false, call, async stop => {
      if (stop) return stop;
      runs++;
      return { result: { error: 'table-not-found', tables: ['private-name'] }, sources: [] };
    });
  const results = await Promise.all(
    Array.from({ length: 5 }, (_, i) =>
      inspect(i % 2 ? { tool: 'schema.inspect', tableId: 'missing' } : { tableId: 'missing', tool: 'schema.inspect' }),
    ),
  );
  assert.equal(runs, 1);
  for (const result of results.slice(1)) {
    assert.equal(result.executed, false);
    assert.equal(result.status, 'skipped');
    assert.doesNotMatch(JSON.stringify(result), /private-name/);
  }
  const call = { tool: 'schema.status', tableId: 'pending' };
  guard.restore(call.tool, 'completed', call, { result: { error: 'table-still-applying' } });
  assert.equal(await guard.run(call.tool, false, call, async stop => stop ?? 'published'), 'published');
});

test('restored receipts distinguish terminal actions from unresolved external effects', async () => {
  for (const tool of [
    'tables.import.file',
    'agents.task.start',
    'agents.delegate',
    'workflows.retry',
    'workflows.start',
    'workflows.cancel',
    'workflows.archive',
    'workflows.restore',
  ]) {
    const guard = turnToolRecovery();
    guard.restore(tool, 'completed', undefined, null);
    assert.equal((await guard.run(tool, false, { tool }, async stop => stop)).error, 'operation-recorded');
    assert.equal(
      await guard.run('rows.create', false, { tool: 'rows.create' }, async stop => stop ?? 'allowed'),
      'allowed',
    );
  }
  const guard = turnToolRecovery();
  guard.restore(
    'agents.delegate',
    'completed',
    { tool: 'agents.delegate' },
    { result: { data: { status: 'outcome-unknown' } } },
  );
  assert.equal(
    (await guard.run('agents.delegate', true, { task: 'changed' }, async stop => stop)).error,
    'outcome-unconfirmed',
  );
  assert.equal(await guard.run('tables.list', false, {}, async stop => stop ?? 'read'), 'read');
});

test('repairable failures expose safe guidance, never validation messages or unknown diagnostics', () => {
  let validation;
  assert.throws(
    () =>
      parseToolInput(z.object({ fields: z.array(z.string().refine(() => false, 'private-value')) }), {
        fields: ['value'],
      }),
    error => {
      validation = repairableToolFailure(error);
      return true;
    },
  );
  assert.equal(validation.category, 'Validation');
  assert.deepEqual(validation.issues, [{ path: ['fields', 0], code: 'custom' }]);
  assert.doesNotMatch(JSON.stringify(validation), /private-value/);
  for (const error of [
    new Error('private-value'),
    Object.assign(new Error('private-value'), { code: '42P01' }),
    Object.assign(new Error('private-value'), { code: '42703' }),
    Object.assign(new Error('private-value'), { code: '42883' }),
    new AccessDenied(),
    new SourceAuthorizationUnavailable(),
    new z.ZodError([{ code: 'custom', path: ['stored_field'], message: 'private-value' }]),
  ])
    assert.equal(repairableToolFailure(error), undefined);
  const denied = repairableToolFailure(new ToolExecutionError('Denied', 'scope-denied', 'private-value'));
  assert.equal(denied.repairable, false);
  assert.equal(denied.retryable, false);
  assert.match(denied.instruction, /Do not retry/);
  assert.doesNotMatch(JSON.stringify(denied), /private-value/);
});

test('only explicit request validation is repairable, while preserving Zod error compatibility', () => {
  const schema = z.object({ limit: z.number().int().positive() });
  assert.deepEqual(parseToolInput(schema, { limit: 3 }), { limit: 3 });
  assert.throws(
    () => parseToolInput(schema, { limit: -1 }),
    error => {
      assert.ok(error instanceof z.ZodError);
      assert.equal(repairableToolFailure(error).category, 'Validation');
      return true;
    },
  );
  assert.equal(repairableToolFailure(schema.safeParse({ limit: -1 }).error), undefined);
});

test('known reads retry temporary failures with a bound; writes, denials, and defects never retry', async () => {
  for (const name of ['tables.definitions', 'rows.list', 'workflows.read', 'files.read']) {
    let attempts = 0;
    assert.equal(
      await retryToolRead(name, async () => {
        if (++attempts < 3) throw new StorageUnavailableError('wait_timeout');
        return 'read';
      }),
      'read',
    );
    assert.equal(attempts, 3);
  }
  for (const [name, error, expected] of [
    ['files.read', new ToolExecutionError('Retryable', 'file-busy'), 3],
    ['files.create', new StorageUnavailableError('wait_timeout'), 1],
    ['tables.propose', new ToolExecutionError('Retryable', 'proposal-storage-unavailable'), 1],
    ['workflows.start', new StorageUnavailableError('wait_timeout'), 1],
    ['files.read', new AccessDenied(), 1],
    ['files.read', new SourceAuthorizationUnavailable(), 1],
    ['files.read', Object.assign(new Error('private-value'), { code: '42P01' }), 1],
    ['rows.list', new ToolExecutionError('Conflict', 'table-stale-record'), 1],
    ['rows.list', Object.assign(new Error('private-value'), { code: '40001' }), 1],
    ['rows.list', new Error('conflict', { cause: { code: '40P01' } }), 1],
  ]) {
    let attempts = 0;
    await assert.rejects(
      retryToolRead(name, async () => {
        attempts++;
        throw error;
      }),
      thrown => thrown === error,
    );
    assert.equal(attempts, expected);
  }
});

for (const restored of [false, true])
  test(`a refusal for a missing plan claim is lifted by the claim, ${restored ? 'after a restart' : 'in one run'}`, async () => {
    const claim = { tool: 'plans.claim', task: 'first' };
    const archive = id => ({ tool: 'agents.archive', agentIds: [id] });
    const refused = { result: { error: 'plan-claim-required', category: 'Conflict' } };
    let guard = turnToolRecovery();
    const steps = [];
    const submit = async (call, output) => {
      let ran = false;
      await guard.run(call.tool, false, call, async stop => {
        if (stop) return stop;
        ran = true;
        steps.push([call, output]);
        return output;
      });
      if (restored) {
        guard = turnToolRecovery();
        for (const [done, result] of steps) guard.restore(done.tool, 'completed', done, result);
      }
      return ran;
    };
    for (const id of ['a', 'b', 'c']) assert.equal(await submit(archive(id), refused), true, id);
    assert.equal(await submit(archive('a'), refused), false, 'nothing changed yet');
    assert.equal(await submit(claim, { result: { attemptId: 'attempt' } }), true);
    assert.equal(await submit(archive('a'), { result: { status: 'applied' } }), true);
    assert.equal(await submit(archive('a'), { result: { status: 'applied' } }), false);
    assert.equal(await submit({ ...claim, task: 'second' }, { result: { attemptId: 'next' } }), true);
    assert.equal(await submit(archive('a'), { result: { status: 'applied' } }), false, 'it already ran');
  });
