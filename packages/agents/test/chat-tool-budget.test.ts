import assert from 'node:assert/strict';
import { test } from 'node:test';
import { inferWithTools } from '../src/inference.ts';
import { createChatToolGuard } from '../src/chat-tool-guard.ts';
import { chatToolCallLimit } from '../../conversations/src/contracts.ts';
import {
  formats,
  nativeRoutes,
  nativeReply,
  completionReply,
  isCompletionRequest,
  toolResults,
  use,
  useCall,
  azureStreamReply,
} from './native-fixture.ts';
import { ownServiceRefusal } from '../src/own-service.ts';

const apiCall = page => ({ tool: 'api.request', method: 'GET', url: `https://api.example.com/projects?page=${page}` });
const failedApiReply =
  "I couldn't finish this request because the API calls kept failing, so I stopped instead of repeating them. Ask me to try a different way.";
const refusedApiReply =
  'Nothing was sent. This same call was already refused. Use a different allowed address or the built-in tools instead.';

for (const model of ['grok-4.3', 'Kimi-K2.6', 'DeepSeek-V4-Pro'])
  for (const streaming of [false, true])
    for (const repeated of [false, true])
      test(`${model} stops refused API calls with ${repeated ? 'identical' : 'changing'} addresses (${streaming ? 'SSE' : 'JSON'})`, async t => {
        let calls = 0,
          requests = 0;
        t.mock.method(globalThis, 'fetch', async (_url, init) => {
          const body = JSON.parse(init.body);
          assert.ok(body.tools, 'no final model summary is needed after refusals');
          assert.ok(++requests <= 3, 'refusals must not start another long model loop');
          const reply = nativeReply('azure', {
            calls: [useCall(apiCall(repeated ? 0 : requests))],
          });
          return streaming ? azureStreamReply(reply) : Response.json(reply);
        });
        const result = await inferWithTools(
          { ...nativeRoutes.azure, model },
          [{ role: 'user', text: 'List my projects.' }],
          async () => {
            calls++;
            return ownServiceRefusal;
          },
        );
        assert.equal(result.text, repeated ? refusedApiReply : failedApiReply);
        assert.equal(calls, repeated ? 1 : 3);
      });

test('API call batches continue beyond fifty calls without stopping', async t => {
  let calls = 0;
  let round = 0;
  t.mock.method(globalThis, 'fetch', async () =>
    Response.json(
      round++ === 0
        ? nativeReply('anthropic', { calls: Array.from({ length: 5 }, (_, i) => useCall(apiCall(i))) })
        : nativeReply('anthropic', { text: 'done' }),
    ),
  );
  const result = await inferWithTools(
    nativeRoutes.anthropic,
    [],
    async () => {
      calls++;
      return { status: 'sent', response: { status: 200 } };
    },
    undefined,
    false,
    null,
    { priorCalls: 48, priorToolCalls: Array.from({ length: 48 }, (_, i) => apiCall(i + 10)) },
  );
  assert.equal(calls, 5);
  assert.equal(result.text, 'done');
});

test('refusal counts and denied call fingerprints survive an automatic retry', async t => {
  const prior = apiCall(0);
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () => Response.json(nativeReply('anthropic', { calls: [useCall(prior)] })));
  const result = await inferWithTools(
    nativeRoutes.anthropic,
    [],
    async () => {
      calls++;
      return ownServiceRefusal;
    },
    undefined,
    false,
    null,
    {
      priorCalls: 2,
      priorToolCalls: [prior, apiCall(1)],
      priorToolResults: [prior, apiCall(1)].map(call => ({ call, output: ownServiceRefusal })),
    },
  );
  assert.equal(calls, 0);
  assert.equal(result.text, refusedApiReply);
});

test('successful API pagination resets earlier timeout failures', async t => {
  let page = 0,
    calls = 0;
  const timedOut = new Set();
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    const body = JSON.parse(init.body);
    if (isCompletionRequest(body)) return Response.json(completionReply('anthropic'));
    assert.ok(calls <= 23, 'three isolated timeouts may each recover');
    return Response.json(
      nativeReply('anthropic', page === 20 ? { text: 'Read all 20 pages.' } : { calls: [useCall(apiCall(page))] }),
    );
  });
  const result = await inferWithTools(nativeRoutes.anthropic, [], async () => {
    calls++;
    if ([3, 9, 15].includes(page) && !timedOut.has(page)) {
      timedOut.add(page);
      return { status: 'failed', code: 'timeout', message: 'No complete response.' };
    }
    return { status: 'sent', response: { status: 200, page: page++ } };
  });
  assert.equal(calls, 23);
  assert.equal(result.text, 'Read all 20 pages.');
});

test('successful external reads do not reopen the own-address refusal allowance', t => {
  const previous = process.env.WEB_ORIGIN;
  process.env.WEB_ORIGIN = 'https://app.example.com';
  t.after(() => {
    if (previous === undefined) delete process.env.WEB_ORIGIN;
    else process.env.WEB_ORIGIN = previous;
  });
  const guard = createChatToolGuard();
  for (let i = 0; i < 3; i++) {
    guard.record(apiCall(i), JSON.stringify(ownServiceRefusal));
    if (i < 2)
      guard.record(
        { tool: 'api.request', method: 'GET', url: `https://external.test/page/${i}` },
        JSON.stringify({ status: 'sent', response: { status: 200 } }),
      );
  }
  assert.equal(guard.apiFailuresSpent, true);
});

test('an app can be built again after a file changes, but not twice in a row', () => {
  // eslint-disable-next-line tulipfarm/product-copy -- A tool name, not user-facing copy.
  const build = { tool: 'apps.preview.build' };
  const guard = createChatToolGuard([build]);
  assert.equal(guard.duplicate(build), true);
  guard.record({ tool: 'apps.files.write', path: 'src/server.js', content: 'fixed' }, '{"status":"written"}');
  assert.equal(guard.duplicate(build), false);
  guard.record(build, '{"status":"failed"}');
  assert.equal(guard.duplicate(build), true);
  const write = { tool: 'apps.files.write', path: 'index.html', content: 'fixed' };
  assert.equal(createChatToolGuard([build, write]).duplicate(build), false);
  assert.equal(createChatToolGuard([write, build]).duplicate(build), true);
});

test('only a matching team answer reopens a blocked agent draft once', () => {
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
  const resume = (id, output = blocked, calls = [draft, choice]) =>
    createChatToolGuard(calls, [
      { call: draft, output },
      { call: choice, output: { status: 'answered', answer: { kind: 'choices', choiceIds: [id] } } },
    ]);
  assert.equal(resume('admin').duplicate(draft), true);
  assert.equal(resume('ops', { status: 'saving' }).duplicate(draft), true);
  assert.equal(resume('ops', { error: 'unknown' }).duplicate(draft), true);
  assert.equal(resume('ops', blocked, [draft, choice, draft]).duplicate(draft), true);
  const guard = resume('ops');
  assert.equal(guard.duplicate(draft), false);
  guard.record(draft, JSON.stringify(blocked));
  assert.equal(guard.duplicate(draft), true);
});

test('a resumed turn keeps the write failures it already had', () => {
  const save = name => ({ tool: 'schema.save', tableId: 'leads', name });
  const guard = createChatToolGuard([save('A')], [{ call: save('A'), output: { error: 'invalid-arguments' } }]);
  assert.equal(guard.writeFailuresSpent, false);
  guard.record(save('B'), '{"status":"failed"}');
  assert.equal(guard.writeFailuresSpent, true);
});

const skipped = { status: 'skipped', executed: false, error: 'repeated-tool-failure' };
const saveTable = name => ({ tool: 'schema.save', tableId: 'leads', name });

test('a skipped write is neither a failure nor progress, and can still be requested', () => {
  const guard = createChatToolGuard();
  for (let i = 0; i < 3; i++) {
    guard.round();
    guard.record(saveTable('A'), `Untrusted tool result for schema.save: ${JSON.stringify(skipped)}`);
  }
  assert.equal(guard.writeFailuresSpent, false);
  assert.equal(guard.duplicate(saveTable('A')), false);
  assert.equal(guard.stalled, true, 'a loop of skipped writes still stops');
  const resumed = createChatToolGuard(
    [saveTable('A'), saveTable('B')],
    [
      { call: saveTable('A'), output: skipped },
      { call: saveTable('B'), output: skipped },
    ],
  );
  assert.equal(resumed.writeFailuresSpent, false);
  assert.equal(resumed.duplicate(saveTable('A')), false);
});

test('a write that ran before an identical skipped one keeps its receipt', () => {
  const guard = createChatToolGuard(
    [saveTable('A'), saveTable('A')],
    [
      { call: saveTable('A'), output: { status: 'saved' } },
      { call: saveTable('A'), output: skipped },
    ],
  );
  assert.equal(guard.duplicate(saveTable('A')), true);
});

test('a successful write clears the earlier failures of that tool only', () => {
  const guard = createChatToolGuard();
  guard.record(saveTable('A'), '{"error":"invalid-arguments"}');
  guard.record({ tool: 'rows.create', tableId: 'leads' }, '{"error":"invalid-values"}');
  guard.record(saveTable('B'), '{"status":"saved"}');
  guard.record(saveTable('C'), '{"error":"invalid-arguments"}');
  assert.equal(guard.writeFailuresSpent, false);
  guard.record({ tool: 'rows.create', tableId: 'people' }, '{"error":"invalid-values"}');
  assert.equal(guard.writeFailuresSpent, true);
});

test('Retry forgets earlier failures but not the writes that ran', () => {
  const failed = name => ({ call: saveTable(name), output: { error: 'invalid-arguments' }, beforeRetry: true });
  const guard = createChatToolGuard([saveTable('A'), saveTable('B')], [failed('A'), failed('B')]);
  assert.equal(guard.writeFailuresSpent, false);
  assert.equal(guard.duplicate(saveTable('A')), true);
  guard.record(saveTable('C'), '{"error":"invalid-arguments"}');
  guard.record(saveTable('D'), '{"error":"invalid-arguments"}');
  assert.equal(guard.writeFailuresSpent, true);
});

test('a write that fails twice stops the turn, and a failure is not progress', () => {
  const guard = createChatToolGuard();
  const save = name => ({ tool: 'schema.save', tableId: 'leads', name });
  guard.round();
  guard.round();
  guard.record(save('A'), 'Untrusted tool result for schema.save: {"error":"invalid-arguments"}');
  guard.round();
  assert.equal(guard.stalled, true);
  assert.equal(guard.duplicate(save('A')), true);
  assert.equal(guard.writeFailuresSpent, false);
  guard.record(save('B'), '{"error":"approval-pending"}');
  assert.equal(guard.writeFailuresSpent, false);
  guard.record(save('C'), '{"status":"failed"}');
  assert.equal(guard.writeFailuresSpent, true);
  const build = createChatToolGuard();
  for (let i = 0; i < 3; i++)
    // eslint-disable-next-line tulipfarm/product-copy -- A tool name, not user-facing copy.
    build.record({ tool: 'apps.preview.build' }, '{"status":"failed"}');
  assert.equal(build.writeFailuresSpent, false);
});

test('a successfully sent API change gets a duplicate receipt, never a failure reply', async t => {
  const call = { ...apiCall(0), method: 'POST' };
  let requests = 0;
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    const body = JSON.parse(init.body);
    if (isCompletionRequest(body)) return Response.json(completionReply('anthropic'));
    if (++requests === 1) return Response.json(nativeReply('anthropic', { calls: [useCall(call)] }));
    assert.match(toolResults('anthropic', body).at(-1).output, /already has a receipt/);
    return Response.json(nativeReply('anthropic', { text: 'The earlier request was sent once.' }));
  });
  const result = await inferWithTools(
    nativeRoutes.anthropic,
    [],
    () => assert.fail('A sent change must not be repeated'),
    undefined,
    false,
    null,
    {
      priorCalls: 1,
      priorToolCalls: [call],
      priorToolResults: [{ call, output: { status: 'sent', response: { status: 201 } } }],
    },
  );
  assert.equal(result.text, 'The earlier request was sent once.');
});

test('a batch stops after three same-code API failures even when every address differs', async t => {
  let calls = 0;
  t.mock.method(globalThis, 'fetch', async () =>
    Response.json(nativeReply('anthropic', { calls: Array.from({ length: 10 }, (_, i) => useCall(apiCall(i))) })),
  );
  const result = await inferWithTools(nativeRoutes.anthropic, [], async () => {
    calls++;
    return { status: 'failed', code: 'address-denied', message: 'Address not allowed.' };
  });
  assert.equal(calls, 3);
  assert.equal(result.text, failedApiReply);
});

test('a resumed turn with three refused receipts completes without asking the model again', async t => {
  const priorToolCalls = Array.from({ length: 3 }, (_, i) => apiCall(i));
  t.mock.method(globalThis, 'fetch', () => assert.fail('Exhausted refusals must not restart model inference'));
  const result = await inferWithTools(
    nativeRoutes.anthropic,
    [],
    () => assert.fail('Exhausted refusals must not dispatch another call'),
    undefined,
    false,
    null,
    {
      priorCalls: 3,
      priorToolCalls,
      priorToolResults: priorToolCalls.map(call => ({ call, output: ownServiceRefusal })),
    },
  );
  assert.equal(result.text, failedApiReply);
});

test('a resumed turn counts new failures with the same code despite different arguments', async t => {
  let calls = 0;
  const priorToolCalls = [apiCall(0), apiCall(1)];
  t.mock.method(globalThis, 'fetch', async () =>
    Response.json(nativeReply('anthropic', { calls: [useCall(apiCall(2))] })),
  );
  const result = await inferWithTools(
    nativeRoutes.anthropic,
    [],
    async () => {
      calls++;
      return ownServiceRefusal;
    },
    undefined,
    false,
    null,
    {
      priorCalls: 2,
      priorToolCalls,
      priorToolResults: priorToolCalls.map(call => ({ call, output: ownServiceRefusal })),
    },
  );
  assert.equal(calls, 1);
  assert.equal(result.text, failedApiReply);
});

test('successful repeated API reads remain refreshable and ordinary tools keep their own budget', () => {
  const guard = createChatToolGuard();
  for (let i = 0; i < 10; i++) {
    guard.round();
    assert.equal(guard.duplicate(apiCall(0)), false);
    guard.record(apiCall(0), JSON.stringify({ status: 'sent', response: { status: 200, page: i } }));
    assert.equal(guard.stalled, false);
  }
});

const openAgent = id => ({ tool: 'agents.context', agentId: id });
const agentPage = (id, round) => JSON.stringify({ id, round, text: 'x'.repeat(80_000) });

test('reopening the same large items stops even when one answer differs each time', () => {
  const guard = createChatToolGuard();
  let rounds = 0;
  while (!guard.stalled && rounds < 40) {
    guard.round();
    for (let id = 0; id < 14; id++) guard.record(openAgent(id), agentPage(id, id ? 0 : rounds));
    rounds++;
  }
  assert.equal(rounds, 5);
});

test('a restarted reply remembers what it already read again', () => {
  const calls = Array.from({ length: 28 }, (_, index) => openAgent(index % 14));
  const guard = createChatToolGuard(
    calls,
    calls.map((call, index) => ({ call, output: agentPage(call.agentId, index) })),
  );
  for (let round = 0; round < 3; round++) {
    guard.round();
    guard.record(openAgent(0), agentPage(0, `again ${round}`));
  }
  assert.equal(guard.stalled, true);
});

test('waiting on a small status, new reads and reads after a write still count as progress', () => {
  const guard = createChatToolGuard();
  for (let round = 0; round < 200; round++) {
    guard.round();
    guard.record({ tool: 'workflows.runs', workflowId: 'a' }, JSON.stringify({ status: 'running', round }));
    assert.equal(guard.stalled, false);
  }
  for (let id = 0; id < 60; id++) {
    guard.round();
    guard.record(openAgent(id), agentPage(id, 0));
    assert.equal(guard.stalled, false);
  }
  for (let round = 0; round < 60; round++) {
    guard.round();
    guard.record(openAgent(0), agentPage(0, round));
    guard.record({ tool: 'schema.save', tableId: 'leads', name: `v${round}` }, '{"status":"saved"}');
    assert.equal(guard.stalled, false);
  }
});

const write = {
  tool: 'rows.create',
  tableId: '11111111-1111-4111-8111-111111111111',
  expectedAppliedRevision: 'a'.repeat(40),
  values: {},
};

test('a productive turn executes exactly 1000 calls, not eight, then gets a tool-free summary', async t => {
  assert.equal(chatToolCallLimit, 1000);
  let calls = 0,
    rounds = 0,
    summaries = 0;
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    const body = JSON.parse(init.body);
    if (isCompletionRequest(body)) return Response.json(completionReply('anthropic'));
    rounds++;
    if (calls === 1000) {
      summaries++;
      assert.equal(body.tools, undefined);
      return Response.json(nativeReply('anthropic', { text: 'Read 1000 pages.' }));
    }
    assert.ok(calls < 1000);
    return Response.json(
      nativeReply('anthropic', {
        calls: Array.from({ length: 25 }, (_, i) => use('web.fetch', { url: `https://example.com/${calls + i}` })),
      }),
    );
  });
  const result = await inferWithTools(nativeRoutes.anthropic, [], async () => {
    calls++;
    return { text: 'Page' };
  });
  assert.equal(result.text, 'Read 1000 pages.');
  assert.equal(calls, 1000);
  assert.equal(rounds, 41);
  assert.equal(summaries, 1);
});

for (const format of formats)
  test(`${format} shrinks an oversized batch and executes the 1000th call only`, async t => {
    let calls = 0,
      rounds = 0;
    t.mock.method(globalThis, 'fetch', async (_url, init) => {
      const body = JSON.parse(init.body);
      if (isCompletionRequest(body)) return Response.json(completionReply(format));
      rounds++;
      if (rounds === 1)
        return Response.json(
          nativeReply(format, {
            calls: [
              use('web.fetch', { url: 'https://example.com/a' }),
              use('web.fetch', { url: 'https://example.com/b' }),
            ],
          }),
        );
      if (rounds === 2) {
        assert.equal(calls, 0);
        assert.ok(toolResults(format, body).every(result => result.output.includes('Only 1 tool calls remain')));
        return Response.json(nativeReply(format, { calls: [use('web.fetch', { url: 'https://example.com/a' })] }));
      }
      assert.equal(rounds, 3);
      assert.equal(body.tools, undefined);
      return Response.json(nativeReply(format, { text: 'One page read; the other remains.' }));
    });
    await inferWithTools(
      nativeRoutes[format],
      [],
      async () => {
        calls++;
        return {};
      },
      undefined,
      false,
      null,
      { priorCalls: 999 },
    );
    assert.equal(calls, 1);
  });

for (const format of formats)
  test(`${format} blocks duplicate writes despite changed activity, call ID, and object key order`, async t => {
    let rounds = 0,
      effects = 0;
    t.mock.method(globalThis, 'fetch', async (_url, init) => {
      const body = JSON.parse(init.body);
      if (isCompletionRequest(body)) return Response.json(completionReply(format));
      rounds++;
      if (rounds <= 2)
        return Response.json(
          nativeReply(format, {
            calls: [
              useCall(
                rounds === 1
                  ? write
                  : {
                      values: write.values,
                      expectedAppliedRevision: write.expectedAppliedRevision,
                      tableId: write.tableId,
                      tool: write.tool,
                    },
                `Activity ${rounds}`,
                { id: `call_${rounds}` },
              ),
            ],
          }),
        );
      assert.equal(rounds, 3);
      assert.match(toolResults(format, body)[0].output, /Not run.*already has a receipt/);
      return Response.json(nativeReply(format, { text: 'Created one record, not two.' }));
    });
    await inferWithTools(nativeRoutes[format], [], async () => {
      effects++;
      return { id: 'saved' };
    });
    assert.equal(effects, 1);
  });

test('resumed turns block previously receipted writes without replaying their result as fresh success', async t => {
  let rounds = 0;
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    const body = JSON.parse(init.body);
    if (isCompletionRequest(body)) return Response.json(completionReply('anthropic'));
    if (++rounds === 1) return Response.json(nativeReply('anthropic', { calls: [useCall(write)] }));
    assert.match(toolResults('anthropic', body)[0].output, /receipt is not proof of success/);
    return Response.json(nativeReply('anthropic', { text: 'The earlier action was not repeated.' }));
  });
  await inferWithTools(
    nativeRoutes.anthropic,
    [],
    () => assert.fail('Repeated a persisted write'),
    undefined,
    false,
    null,
    { priorCalls: 1, priorToolCalls: [write] },
  );
});

for (const mode of ['discovery', 'reads', 'writes'])
  test(`${mode} loops stop after three rounds without progress`, async t => {
    let rounds = 0,
      calls = 0;
    t.mock.method(globalThis, 'fetch', async (_url, init) => {
      const body = JSON.parse(init.body);
      if (isCompletionRequest(body)) return Response.json(completionReply('anthropic', 'blocked'));
      rounds++;
      assert.ok(rounds <= 5, 'loop is bounded');
      if (!body.tools)
        return Response.json(nativeReply('anthropic', { text: 'Stopped because repeated requests made no progress.' }));
      return Response.json(
        nativeReply('anthropic', {
          calls: [
            mode === 'discovery'
              ? use('tools.search', { query: 'zzzzzzzzzz' })
              : mode === 'reads'
                ? use('web.fetch', { url: 'https://example.com/same' })
                : useCall(write),
          ],
        }),
      );
    });
    const result = await inferWithTools(nativeRoutes.anthropic, [], async () => {
      calls++;
      return {};
    });
    assert.match(result.text, /no progress/);
    assert.equal(rounds, mode === 'discovery' ? 4 : 5);
    assert.equal(calls, mode === 'discovery' ? 0 : mode === 'writes' ? 1 : 4);
  });

test('fresh read results and different writes make progress; completed writes remain blocked after reads', () => {
  const guard = createChatToolGuard();
  const read = { tool: 'agents.context' };
  for (let i = 0; i < 20; i++) {
    guard.round();
    assert.equal(guard.duplicate(read), false);
    guard.record(read, JSON.stringify({ revision: i }));
    assert.equal(guard.stalled, false);
  }
  guard.record(write, '{"status":"outcome-unknown"}');
  guard.record(read, '{}');
  assert.equal(guard.duplicate(write), true);
  assert.equal(guard.duplicate({ ...write, values: { title: 'A different record' } }), false);
  guard.record({ ...write, values: { title: 'A different record' } }, '{}');
  guard.round();
  guard.record(read, '{}');
  assert.equal(guard.stalled, false, 'a write allows a fresh read of the same result');
});

for (const priorCalls of [-1, 0.5, 1001, Infinity])
  test(`invalid prior count ${priorCalls} cannot open a new budget`, async t => {
    t.mock.method(globalThis, 'fetch', () => assert.fail('Invalid count dispatched a provider request'));
    await assert.rejects(
      inferWithTools(nativeRoutes.anthropic, [], () => assert.fail(), undefined, false, null, { priorCalls }),
    );
  });

test('credit or cancellation admission still stops a long productive turn before another tool', async t => {
  let calls = 0,
    requests = 0,
    admissions = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    requests++;
    return Response.json(
      nativeReply('anthropic', { calls: [use('web.fetch', { url: `https://example.com/${requests}` })] }),
    );
  });
  await assert.rejects(
    inferWithTools(
      nativeRoutes.anthropic,
      [],
      async () => {
        calls++;
        return {};
      },
      async () => {
        if (++admissions === 13) throw new Error('credits-exhausted');
        return async () => {};
      },
    ),
    /credits-exhausted/,
  );
  assert.equal(calls, 12);
  assert.equal(requests, 12);
});

test('an action refused before its plan step was claimed can run once after the claim', () => {
  const archive = id => ({ tool: 'agents.archive', agentIds: [id] });
  const claim = { tool: 'plans.claim', planId: 'plan', task: 'first', expectedVersion: 0 };
  const refused = { error: 'plan-claim-required', category: 'Conflict', repairable: true };
  const claimed = { attemptId: 'attempt' };
  const conflict = { error: 'version-conflict' };
  const applied = { status: 'applied' };

  const live = createChatToolGuard();
  live.record(archive('a'), JSON.stringify(refused));
  assert.equal(live.duplicate(archive('a')), true, 'nothing changed yet');
  live.record(claim, JSON.stringify(conflict));
  assert.equal(live.duplicate(archive('a')), true, 'the claim did not succeed');
  live.record({ ...claim, expectedVersion: 1 }, JSON.stringify(claimed));
  assert.equal(live.duplicate(archive('a')), false);
  live.record(archive('a'), JSON.stringify(applied));
  assert.equal(live.duplicate(archive('a')), true, 'an action that ran stays blocked');
  live.record({ ...claim, task: 'second' }, JSON.stringify(claimed));
  assert.equal(live.duplicate(archive('a')), true, 'a later claim does not reopen an action that ran');

  const budget = createChatToolGuard();
  for (const id of ['a', 'b', 'c']) budget.record(archive(id), JSON.stringify(refused));
  assert.equal(budget.writeFailuresSpent, false, 'a refusal that ran nothing is not a failed write');

  const resume = (...steps) =>
    createChatToolGuard(
      steps.map(([call]) => call),
      steps.filter(([, output]) => output).map(([call, output]) => ({ call, output })),
    );
  assert.equal(resume([archive('a'), refused]).duplicate(archive('a')), true);
  assert.equal(resume([archive('a'), refused], [claim, claimed]).duplicate(archive('a')), false);
  const restored = resume([archive('a'), refused]);
  restored.record(claim, JSON.stringify(claimed));
  assert.equal(restored.duplicate(archive('a')), false);
  for (const ran of [applied, undefined]) {
    const guard = resume([archive('a'), refused], [claim, claimed], [archive('a'), ran]);
    assert.equal(guard.duplicate(archive('a')), true, 'a call that ran, or may have run, stays blocked');
    guard.record({ ...claim, task: 'second' }, JSON.stringify(claimed));
    assert.equal(guard.duplicate(archive('a')), true);
  }
});
