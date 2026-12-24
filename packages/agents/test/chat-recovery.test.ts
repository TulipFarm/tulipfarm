import assert from 'node:assert/strict';
import { test } from 'node:test';
import { inferWithTools } from '../src/inference.ts';
import { completionReply, isCompletionRequest, nativeReply, selectReply, toolResults, use } from './native-fixture.ts';
import { containsToolEnvelope } from '../src/tool-text.ts';

const route = { provider: 'anthropic', endpoint: 'https://api.anthropic.com/', model: 'fixture', apiKey: 'synthetic' };
const tableId = '11111111-1111-4111-8111-111111111111';
const call = { tool: 'rows.create', tableId, expectedAppliedRevision: 'a'.repeat(40), values: {} };

test('text tool detection covers native, wrapped, truncated and multi-call shapes without rejecting ordinary JSON', () => {
  for (const text of [
    JSON.stringify(call),
    JSON.stringify({ decision: JSON.stringify({ kind: 'tool', call }) }),
    JSON.stringify({ kind: 'parallel', calls: [call] }),
    JSON.stringify({ type: 'tool_use', name: 'rows_create', input: {} }),
    '{"kind":"tool","call":{',
    `I will do this:\n\`\`\`json\n${JSON.stringify({ kind: 'tool', call })}\n\`\`\``,
  ])
    assert.equal(containsToolEnvelope(text), true, text);
  for (const text of [
    '<function_calls>\n<invoke name="slack_render">\n<parameter name="blocks">[]</parameter>\n</invoke>\n</function_calls>',
    '<function call>\n<invoke name="slack_render">\n<parameter name="title">Plan</parameter>',
  ])
    assert.equal(containsToolEnvelope(text), true, text);
  for (const text of [
    'Created five tickets.',
    '{"tickets":5}',
    '{"kind":"tool","name":"hammer"}',
    'Use `<invoke>` in the XML config to start a job.',
  ])
    assert.equal(containsToolEnvelope(text), false, text);
});

test('tool-shaped text is corrected without executing it or repeating completed writes', async t => {
  const replies = [
    nativeReply('anthropic', {
      calls: [use('rows.create', { tableId, expectedAppliedRevision: 'a'.repeat(40), values: {} })],
    }),
    nativeReply('anthropic', { text: JSON.stringify({ kind: 'tool', call }) }),
    nativeReply('anthropic', { text: 'Created one ticket. Four remain.' }),
    selectReply('anthropic', { status: 'blocked', reason: 'The reply states the completed work and remaining work.' }),
  ];
  const executed = [],
    requests = [];
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    requests.push(JSON.parse(options.body));
    return Response.json(replies[requests.length - 1]);
  });
  const result = await inferWithTools(route, [{ role: 'user', text: 'Add five fake tickets.' }], async call => {
    executed.push(call);
    return { id: tableId };
  });
  assert.equal(result.text, 'Created one ticket. Four remain.');
  assert.equal(executed.length, 1);
  assert.match(JSON.stringify(requests[2]), /Do not repeat tools that already completed/);
});

test('repeated text tool envelopes fail closed while ordinary JSON answers still work', async t => {
  let requests = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    requests++;
    return Response.json(
      nativeReply('anthropic', { text: `\`\`\`json\n${JSON.stringify({ kind: 'tool', call })}\n\`\`\`` }),
    );
  });
  await assert.rejects(
    inferWithTools(route, [{ role: 'user', text: 'Create tickets' }], () => assert.fail('Text is never executed')),
    /model-invalid-decision/,
  );
  assert.equal(requests, 3);
  t.mock.restoreAll();
  let answered = false;
  t.mock.method(globalThis, 'fetch', async () => {
    const reply = answered
      ? selectReply('anthropic', { status: 'completed', reason: 'A direct JSON answer.' })
      : nativeReply('anthropic', { text: '{"tickets":5}' });
    answered = true;
    return Response.json(reply);
  });
  assert.deepEqual(await inferWithTools(route, [{ role: 'user', text: 'Answer as JSON.' }], () => assert.fail()), {
    text: '{"tickets":5}',
  });
});

test('discovery does not consume the work budget and the last call gets a no-tool answer round', async t => {
  const requests = [],
    executed = [];
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    const body = JSON.parse(options.body);
    requests.push(body);
    const number = requests.length;
    if (number === 4)
      return Response.json(
        selectReply('anthropic', { status: 'blocked', reason: 'The completed reads exhausted the work budget.' }),
      );
    return Response.json(
      nativeReply(
        'anthropic',
        number === 1
          ? { calls: [use('tools_search', { query: 'web fetch' })] }
          : number === 2
            ? { calls: [use('web.fetch', { url: 'https://example.com/last' })] }
            : { text: 'Read the last page. The remaining work did not run.' },
      ),
    );
  });
  const result = await inferWithTools(
    route,
    [{ role: 'user', text: 'Read the pages.' }],
    async call => {
      executed.push(call);
      return { text: 'Page' };
    },
    undefined,
    false,
    null,
    { priorCalls: 999 },
  );
  assert.equal(result.text, 'Read the last page. The remaining work did not run.');
  assert.equal(executed.length, 1);
  assert.equal(requests.length, 4);
  assert.equal(requests[2].tools, undefined);
  assert.deepEqual(
    requests[3].tools.map(tool => tool.name),
    ['select_action'],
  );
});

test('the reserved answer round cannot execute an extra write', async t => {
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    assert.equal(JSON.parse(options.body).tools, undefined);
    return Response.json(
      nativeReply('anthropic', {
        calls: [use('rows.create', { tableId, expectedAppliedRevision: 'a'.repeat(40), values: {} })],
      }),
    );
  });
  const result = await inferWithTools(
    route,
    [{ role: 'user', text: 'Continue.' }],
    () => assert.fail('The mutation budget is exhausted'),
    undefined,
    false,
    null,
    { priorCalls: 1000 },
  );
  assert.match(result.text, /tool limit was reached/);
});

test('a text tool request after the budget ends the reply gracefully with one warning', async t => {
  const lines = [];
  const write = process.stdout.write.bind(process.stdout);
  t.mock.method(process.stdout, 'write', (line, ...rest) => {
    if (String(line).includes('"call_failed"')) lines.push(JSON.parse(line));
    return write(line, ...rest);
  });
  t.mock.method(globalThis, 'fetch', async () =>
    Response.json(nativeReply('anthropic', { text: JSON.stringify({ kind: 'tool', call }) })),
  );
  const result = await inferWithTools(
    route,
    [{ role: 'user', text: 'Import the remaining rows.' }],
    () => assert.fail('The budget is exhausted'),
    undefined,
    false,
    null,
    { priorCalls: 1000 },
  );
  t.mock.restoreAll();
  assert.match(result.text, /tool limit was reached/);
  assert.deepEqual(
    lines.filter(line => line.category === 'activity').map(line => [line.level, line.operation, line['error.type']]),
    [['warn', 'chat.tool-budget', 'tool-limit']],
  );
});

test('each rejected tool request is logged, and after three the reply ends in plain text', async t => {
  const lines = [];
  const write = process.stdout.write.bind(process.stdout);
  t.mock.method(process.stdout, 'write', (line, ...rest) => {
    if (String(line).includes('"chat.tool-rejected"')) lines.push(JSON.parse(line));
    return write(line, ...rest);
  });
  const replies = [
    nativeReply('anthropic', { calls: [use('rows.create', { tableId: 'not a table' })] }),
    nativeReply('anthropic', { calls: [{ ...use('rows.create', {}), name: 'secret_customer_tool' }] }),
    nativeReply('anthropic', { calls: [use('rows.delete', { tableId: 'not a table' })] }),
    nativeReply('anthropic', { text: 'I could not add the ticket.' }),
  ];
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    requests.push(JSON.parse(options.body));
    return Response.json(replies.shift());
  });
  const reply = await inferWithTools(route, [{ role: 'user', text: 'Add a ticket.' }], () =>
    assert.fail('Rejected calls never run'),
  );
  t.mock.restoreAll();
  assert.equal(reply.text, 'I could not add the ticket.');
  assert.match(JSON.stringify(requests.at(-1).messages.at(-1)), /rejected three times/);
  assert.deepEqual(
    lines.map(line => [line.level, line.category, line['error.type'], line.tool, line.attempt]),
    [
      ['warn', 'activity', 'invalid-arguments', 'rows_create', 1],
      ['warn', 'activity', 'unknown-tool', 'unknown', 2],
      ['warn', 'activity', 'invalid-arguments', 'rows_delete', 3],
    ],
  );
  assert.ok(Array.isArray(lines[0]['error.issues']) && lines[0]['error.issues'].length > 0);
  assert.ok(lines[0]['error.issues'].some(issue => issue.startsWith('tableId:')));
  assert.equal(lines[1]['error.issues'], undefined);
  assert.doesNotMatch(JSON.stringify(lines), /secret_customer_tool|not a table/);
});

test('apps.list batches with read tools and app draft file edits batch sequentially', async t => {
  const executed = [];
  const active = [];
  const rejections = [];
  const write = process.stdout.write.bind(process.stdout);
  t.mock.method(process.stdout, 'write', (line, ...rest) => {
    if (String(line).includes('"chat.tool-rejected"')) rejections.push(JSON.parse(line));
    return write(line, ...rest);
  });
  const replies = [
    nativeReply('anthropic', {
      calls: [use('apps.list', {}), use('schema.inspect', { tableId })],
    }),
    nativeReply('anthropic', {
      calls: [
        use('apps.files.write', { appId: tableId, path: 'app.json', content: '{}' }),
        use('apps.files.write', { appId: tableId, path: 'index.html', content: '<main />' }),
        use('apps.files.delete', { appId: tableId, path: 'old.js' }),
      ],
    }),
    nativeReply('anthropic', {
      calls: [
        use('apps.files.write', { appId: tableId, path: 'style.css', content: 'body{}' }),
        use('apps.create', { title: 'Status', kind: 'public' }),
      ],
    }),
    nativeReply('anthropic', { text: 'Updated the draft files.' }),
  ];
  t.mock.method(globalThis, 'fetch', async () => Response.json(replies.shift()));
  const reply = await inferWithTools(
    route,
    [{ role: 'user', text: 'Update my app.' }],
    async call => {
      active.push(call.tool);
      assert.equal(
        call.tool.startsWith('apps.files.') ? active.filter(name => name.startsWith('apps.files.')).length : 1,
        1,
      );
      await new Promise(resolve => setTimeout(resolve, 1));
      executed.push(
        call.tool === 'apps.files.write' || call.tool === 'apps.files.delete' ? `${call.tool}:${call.path}` : call.tool,
      );
      active.pop();
      return { ok: true };
    },
    undefined,
    false,
    null,
    {
      workspaceApps: 'all',
      preloadedTools: ['apps.list', 'apps.create', 'apps.files.write', 'apps.files.delete'],
    },
  );
  t.mock.restoreAll();
  assert.equal(reply.text, 'Updated the draft files.');
  assert.deepEqual(executed, [
    'apps.list',
    'schema.inspect',
    'apps.files.write:app.json',
    'apps.files.write:index.html',
    'apps.files.delete:old.js',
    'apps.files.write:style.css',
    'apps.create',
  ]);
  assert.deepEqual(rejections, []);
});

const nameField = '20000000-0000-4000-8000-000000000002';
const row = name =>
  use('rows.create', {
    tableId,
    expectedAppliedRevision: 'a'.repeat(40),
    values: { [nameField]: { kind: 'text', value: name } },
  });

async function runBatch(t, calls, outcome) {
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (_url, options) => {
    const body = JSON.parse(options.body);
    if (isCompletionRequest(body)) return Response.json(completionReply('anthropic'));
    requests.push(body);
    return Response.json(nativeReply('anthropic', requests.length === 1 ? { calls } : { text: 'Stopped there.' }));
  });
  const ran = [];
  await inferWithTools(
    route,
    [{ role: 'user', text: 'Add these rows.' }],
    async call => {
      ran.push(call.values?.[nameField]?.value ?? call.tool);
      return outcome(call);
    },
    undefined,
    false,
    null,
    { preloadedTools: ['rows.create'] },
  );
  return { ran, results: toolResults('anthropic', requests[1]).map(result => result.output) };
}

for (const [name, output] of [
  ['fails', { error: 'invalid-values' }],
  ['waits for approval', { status: 'waiting-approval' }],
  ['has an unknown outcome', { status: 'outcome-unknown' }],
  ['is skipped', { status: 'skipped', executed: false }],
])
  test(`a batch stops at the first write that ${name}`, async t => {
    const { ran, results } = await runBatch(
      t,
      [use('schema.inspect', { tableId }), row('Ada'), row('Grace'), row('Alan')],
      call => (call.values?.[nameField]?.value === 'Grace' ? output : { status: 'created' }),
    );
    assert.deepEqual(ran, ['schema.inspect', 'Ada', 'Grace']);
    assert.equal(results.length, 4);
    assert.doesNotMatch(results.slice(0, 3).join(), /Not run/);
    assert.match(results[3], /^Not run, because an earlier call in this response did not complete/);
  });

test('a batch never runs the same write twice', async t => {
  const { ran, results } = await runBatch(t, [row('Ada'), row('Ada'), row('Grace')], () => ({ status: 'created' }));
  assert.deepEqual(ran, ['Ada', 'Grace']);
  assert.match(results[1], /already has a receipt/);
});

test('a write waits when an earlier call in its response was not loaded yet', async t => {
  const { ran, results } = await runBatch(
    t,
    [use('tools.search', { query: 'apps' }), use('apps.create', { title: 'Status', kind: 'public' }), row('Ada')].map(
      (call, index) => (index ? call : { ...call, name: 'tools_search', input: { query: 'apps' } }),
    ),
    () => ({ status: 'created' }),
  );
  assert.deepEqual(ran, []);
  assert.match(results[2], /^Not run, because an earlier call in this response did not complete/);
});

test('aborting the reply stops its pending model request and rejects with the abort reason', async t => {
  const controller = new AbortController();
  const lost = Object.assign(new Error('lease renewal timed out'), { code: 'wait_timeout' });
  let requests = 0;
  t.mock.method(globalThis, 'fetch', (_url, options) => {
    requests++;
    return new Promise((_, reject) => {
      options.signal.addEventListener('abort', () => reject(options.signal.reason), { once: true });
      setTimeout(() => controller.abort(lost), 5);
    });
  });
  await assert.rejects(
    inferWithTools(
      route,
      [{ role: 'user', text: 'Summarise the tickets.' }],
      () => assert.fail('No tool runs'),
      undefined,
      false,
      null,
      {
        signal: controller.signal,
        fallback: { route: { ...route, model: 'fixture-fallback' }, label: 'fallback' },
      },
    ),
    error => error === lost,
  );
  t.mock.restoreAll();
  assert.equal(requests, 1);
});
