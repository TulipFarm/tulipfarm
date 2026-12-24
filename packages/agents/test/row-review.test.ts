import assert from 'node:assert/strict';
import { test } from 'node:test';
import { inferWithTools } from '../src/inference.ts';
import {
  azureStreamReply,
  isCompletionRequest,
  nativeReply,
  nativeRoutes,
  selectReply,
  use,
} from './native-fixture.ts';

const tableId = '00000000-0000-4000-8000-000000000001';
const fieldId = '00000000-0000-4000-8000-000000000002';
const revision = 'a'.repeat(40);
const request = 'Add 9 rows to Orders, named Order 1 through Order 9, for review before writing anything.';
const summary = 'A review card for 9 rows in "Orders" is ready in this chat. No rows from this card have been written.';
const schema = { id: tableId, name: 'Orders', savedRevision: revision };
const batch = () =>
  use('rows.create.batch', {
    tableId,
    expectedAppliedRevision: revision,
    rows: Array.from({ length: 9 }, (_, i) => ({
      values: { [fieldId]: { kind: 'text', value: `Order ${i + 1}` } },
    })),
  });
const receipt = { draftId: 'review', status: 'review-required' };
const context = {
  preloadedTools: ['schema.inspect', 'rows.create.batch'],
  reviewCards: async refs => refs.map(reference => ({ reference, status: 'pending', summary })),
};
const stopped = "I couldn't prepare the review card, so no rows were changed. Ask me to try again.";
const requestsForReview = [
  request,
  'Create 9 rows in the Orders table for review before writing anything.',
  'Add 9 new rows to the Orders table for review before writing anything.',
  'Prepare 9 rows in Orders for approval before writing anything.',
  'Draft 9 rows in Orders.',
];

function provider(t, responses, { stream = false, completion = 'completed', rowReviewRequested = true } = {}) {
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    const body = JSON.parse(init.body);
    if (isCompletionRequest(body))
      return Response.json(
        selectReply('azure', {
          status: completion,
          reason: 'Fixture verdict.',
          ...(rowReviewRequested !== null && { rowReviewRequested }),
        }),
      );
    requests.push(body);
    const response = responses.shift();
    assert.ok(response, 'recovery must be bounded');
    const reply = nativeReply('azure', response);
    return stream ? azureStreamReply(reply) : Response.json(reply);
  });
  return requests;
}

for (const model of ['grok-4.3', 'Kimi-K2.6', 'DeepSeek-V4-Pro']) {
  for (const [run, text] of [
    'The 9 rows are ready for you to review.',
    'Here you go.',
    'Done.',
    'All set.',
    'Take a look below.',
  ].entries())
    test(`${model} row review run ${run + 1} needs a receipt regardless of reply wording`, async t => {
      const responses = [
        { text },
        { calls: [use('schema.inspect', { tableId })] },
        { calls: [batch()] },
        { text: 'All set.' },
      ];
      const requests = provider(t, responses, { stream: run % 2 === 0 });
      const calls = [];
      const previews = [];
      const result = await inferWithTools(
        { ...nativeRoutes.azure, model },
        [{ role: 'user', text: requestsForReview[run] }],
        async call => {
          calls.push(call.tool);
          return call.tool === 'schema.inspect' ? schema : receipt;
        },
        undefined,
        false,
        null,
        { ...context, answerText: update => previews.push(update.text) },
      );
      assert.equal(result.text, summary);
      assert.deepEqual(calls, ['schema.inspect', 'rows.create.batch']);
      assert.deepEqual(
        requests.map(body => body.tool_choice?.function?.name),
        [undefined, 'schema_inspect', 'rows_create_batch', undefined],
      );
      assert.ok(!previews.includes(text), 'an unchecked claim must not stream as a ready card');
      assert.equal(responses.length, 0);
    });

  test(`${model} an explicit card retry reads the schema without asking permission`, async t => {
    const responses = [
      { text: 'May I read the table schema first?' },
      { calls: [use('schema.inspect', { tableId })] },
      { calls: [batch()] },
      { text: 'All set.' },
    ];
    const requests = provider(t, responses);
    const calls = [];
    const result = await inferWithTools(
      { ...nativeRoutes.azure, model },
      [
        { role: 'user', text: request },
        { role: 'assistant', text: 'The 9 rows are ready for you to review.' },
        { role: 'user', text: 'Please create the review card.' },
      ],
      async call => {
        calls.push(call.tool);
        return call.tool === 'schema.inspect' ? schema : receipt;
      },
      undefined,
      false,
      null,
      context,
    );
    assert.equal(result.text, summary);
    assert.equal(requests[1].tool_choice?.function?.name, 'schema_inspect');
    assert.deepEqual(calls, ['schema.inspect', 'rows.create.batch']);
  });
}

test('a failed row review cannot be accepted by a permissive completion check', async t => {
  provider(t, [
    { calls: [use('schema.inspect', { tableId })] },
    { calls: [batch()] },
    { text: 'The 9 rows are ready for you to review.' },
    { text: 'Here you go.' },
    { text: 'Done.' },
  ]);
  const result = await inferWithTools(
    nativeRoutes.azure,
    [{ role: 'user', text: request }],
    async call => (call.tool === 'schema.inspect' ? schema : { error: 'record-invalid' }),
    undefined,
    false,
    null,
    context,
  );
  assert.equal(result.text, stopped);
});

test('a successful schema read is reused when the reply asks permission instead of preparing rows', async t => {
  const requests = provider(t, [
    { calls: [use('schema.inspect', { tableId })] },
    { text: 'May I read the table schema first?' },
    { calls: [batch()] },
    { text: 'All set.' },
  ]);
  const calls = [];
  const result = await inferWithTools(
    nativeRoutes.azure,
    [{ role: 'user', text: request }],
    async call => {
      calls.push(call.tool);
      return call.tool === 'schema.inspect' ? schema : receipt;
    },
    undefined,
    false,
    null,
    context,
  );
  assert.equal(result.text, summary);
  assert.equal(requests[2].tool_choice?.function?.name, 'rows_create_batch');
  assert.deepEqual(calls, ['schema.inspect', 'rows.create.batch']);
});

test('a row receipt that is no longer readable cannot substantiate a ready card', async t => {
  provider(t, [{ calls: [batch()] }, { text: 'All set.' }, { text: 'All set.' }, { text: 'All set.' }]);
  const result = await inferWithTools(
    nativeRoutes.azure,
    [{ role: 'user', text: request }],
    async () => receipt,
    undefined,
    false,
    null,
    {
      ...context,
      reviewCards: async refs => refs.map(reference => ({ reference, status: 'unavailable' })),
    },
  );
  assert.equal(result.text, stopped);
});

test('a row tool receipt without a saved-card read cannot substantiate a ready card', async t => {
  provider(t, [{ calls: [batch()] }, { text: 'All set.' }, { text: 'All set.' }, { text: 'All set.' }]);
  const result = await inferWithTools(
    nativeRoutes.azure,
    [{ role: 'user', text: request }],
    async () => receipt,
    undefined,
    false,
    null,
    { preloadedTools: context.preloadedTools },
  );
  assert.equal(result.text, stopped);
});

test('a direct write is reported truthfully instead of claiming no rows changed', async t => {
  provider(t, [
    { calls: [use('schema.inspect', { tableId })] },
    { calls: [batch()] },
    { text: 'All set.' },
    { text: 'All set.' },
    { text: 'All set.' },
  ]);
  const result = await inferWithTools(
    nativeRoutes.azure,
    [{ role: 'user', text: request }],
    async call =>
      call.tool === 'schema.inspect'
        ? schema
        : {
            records: [{ id: 'written-row', values: { [fieldId]: { kind: 'text', value: 'Order 1' } } }],
          },
    undefined,
    false,
    null,
    context,
  );
  assert.match(result.text, /^Order 1 was added to "Orders"\. No approval card was made/);
  assert.ok(!result.text.includes('no rows were changed'));
});

test('a structure-only card cannot replace row review but a records proposal can', async t => {
  for (const kind of ['schema', 'records']) {
    provider(t, [
      { calls: [use('schema.inspect', { tableId })] },
      {
        calls: [
          use('tables.propose', {
            input: JSON.stringify({
              plans: [{ kind, tableId, ...(kind === 'records' && { changes: batch().input.rows }) }],
            }),
          }),
        ],
      },
      { text: 'All set.' },
      { text: 'All set.' },
      { text: 'All set.' },
    ]);
    const result = await inferWithTools(
      nativeRoutes.azure,
      [{ role: 'user', text: request }],
      async call => (call.tool === 'schema.inspect' ? schema : { id: 'review', status: 'pending' }),
      undefined,
      false,
      null,
      context,
    );
    assert.equal(result.text, kind === 'records' ? summary : stopped);
    t.mock.restoreAll();
  }
});

test('an unrelated saved card is not a receipt for the requested row review', async t => {
  provider(t, [
    {
      calls: [
        use('integrations.mcp.connect', {
          name: 'External tools',
          endpoint: 'https://tools.example.com/mcp',
          authentication: 'none',
        }),
      ],
    },
    { text: 'The 9 rows are ready for you to review.' },
    { text: 'Here you go.' },
    { text: 'Done.' },
  ]);
  const result = await inferWithTools(
    nativeRoutes.azure,
    [{ role: 'user', text: request }],
    async () => ({
      status: 'mcp-connect-card',
      name: 'External tools',
      endpoint: 'https://tools.example.com/mcp',
      authentication: 'none',
    }),
    undefined,
    false,
    null,
    { ...context, preloadedTools: [...context.preloadedTools, 'integrations.mcp.connect'] },
  );
  assert.equal(
    result.text,
    "I couldn't prepare the review card for the rows, so no rows were changed. Ask me to try again. The other card in this chat is not affected.",
  );
});

test('repeated schema-permission questions end truthfully, not as permission requests', async t => {
  const requests = provider(
    t,
    Array.from({ length: 3 }, () => ({ text: 'May I read the table schema first?' })),
  );
  const result = await inferWithTools(
    nativeRoutes.azure,
    [
      { role: 'user', text: request },
      { role: 'assistant', text: 'The 9 rows are ready for you to review.' },
      { role: 'user', text: 'Please create the review card.' },
    ],
    () => assert.fail('The model ignored the required tools'),
    undefined,
    false,
    null,
    context,
  );
  assert.equal(result.text, stopped);
  assert.equal(requests.length, 3);
});

test('row review recovery leaves read-only turns and evidence-backed table questions alone', async t => {
  provider(t, [{ text: 'All set.' }, { text: 'All set.' }, { text: 'All set.' }]);
  const missing = await inferWithTools(
    nativeRoutes.azure,
    [{ role: 'user', text: request }],
    () => assert.fail(),
    undefined,
    false,
    null,
    context,
  );
  assert.equal(missing.text, stopped);
  t.mock.restoreAll();
  for (const messages of [
    [{ role: 'user', text: 'Show the rows in Orders for review.' }],
    [
      { role: 'user', text: request },
      { role: 'user', text: 'What is a review card?' },
    ],
    [
      { role: 'user', text: request },
      { role: 'user', text: 'Create a skill draft for writing reports.' },
      { role: 'user', text: 'Please create the review card.' },
    ],
  ]) {
    const requests = provider(t, [{ text: 'Which details would you like?' }], { rowReviewRequested: false });
    const result = await inferWithTools(
      nativeRoutes.azure,
      messages,
      () => assert.fail('No row mutation belongs to this turn'),
      undefined,
      false,
      null,
      context,
    );
    assert.equal(result.text, 'Which details would you like?');
    assert.equal(requests.length, 1);
    t.mock.restoreAll();
  }
  const question = 'Which Orders table should I use: Sales or Support?';
  provider(t, [{ calls: [use('tables.definitions', { name: 'Orders' })] }, { text: question }], {
    completion: 'waiting',
  });
  const result = await inferWithTools(
    nativeRoutes.azure,
    [{ role: 'user', text: request }],
    async call => {
      assert.equal(call.tool, 'tables.definitions');
      return {
        tables: [
          { id: tableId, label: 'Orders', team: 'Sales' },
          { id: fieldId, label: 'Orders', team: 'Support' },
        ],
      };
    },
    undefined,
    false,
    null,
    context,
  );
  assert.equal(result.text, question);
});

test('the checker recognizes review intent outside imperative row wording', async t => {
  for (const text of [
    'The nine Orders entries need my approval before any are saved.',
    'Let me check the new Orders entries before you save them.',
    'I want a look at those Orders entries before they go in.',
  ]) {
    provider(t, [
      { text: 'All set.' },
      { calls: [use('schema.inspect', { tableId })] },
      { calls: [batch()] },
      { text: 'Done.' },
    ]);
    const calls = [];
    const result = await inferWithTools(
      nativeRoutes.azure,
      [{ role: 'user', text }],
      async call => {
        calls.push(call.tool);
        return call.tool === 'schema.inspect' ? schema : receipt;
      },
      undefined,
      false,
      null,
      context,
    );
    assert.equal(result.text, summary);
    assert.deepEqual(calls, ['schema.inspect', 'rows.create.batch']);
    t.mock.restoreAll();
  }
});

test('a broad review prefilter does not override false or missing checker intent', async t => {
  for (const rowReviewRequested of [false, null]) {
    provider(t, [{ text: 'The rows can be reviewed without changing them.' }], { rowReviewRequested });
    const result = await inferWithTools(
      nativeRoutes.azure,
      [{ role: 'user', text: 'Review the rows in Orders, but do not change them.' }],
      () => assert.fail('Read-only requests must not force writes'),
      undefined,
      false,
      null,
      context,
    );
    assert.equal(result.text, 'The rows can be reviewed without changing them.');
    t.mock.restoreAll();
  }
});

test('an unavailable checker keeps an informational answer instead of forcing row review', async t => {
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    const body = JSON.parse(init.body);
    return isCompletionRequest(body)
      ? new Response('unavailable', { status: 400 })
      : Response.json(nativeReply('azure', { text: 'Review means checking the rows before a change.' }));
  });
  const result = await inferWithTools(
    nativeRoutes.azure,
    [{ role: 'user', text: 'What does review before writing mean?' }],
    () => assert.fail('An unavailable checker must not establish intent'),
    undefined,
    false,
    null,
    context,
  );
  assert.equal(result.text, 'Review means checking the rows before a change.');
});

test('ordinary review words stream without a row-intent check', async t => {
  for (const text of ['Review my quarterly plan.', 'Draft an email.', 'Look up the weather.', 'Check my calendar.']) {
    let checks = 0;
    const streamed = [];
    t.mock.method(globalThis, 'fetch', async (_url, init) => {
      const body = JSON.parse(init.body);
      if (isCompletionRequest(body)) {
        checks++;
        return Response.json(selectReply('azure', { status: 'completed', reason: 'Done.' }));
      }
      return azureStreamReply(nativeReply('azure', { text: 'Here is the answer.' }));
    });
    const result = await inferWithTools(
      nativeRoutes.azure,
      [{ role: 'user', text }],
      () => assert.fail(),
      undefined,
      false,
      null,
      { answerText: update => streamed.push(update.text) },
    );
    assert.equal(result.text, 'Here is the answer.');
    assert.ok(streamed.includes(result.text), text);
    assert.equal(checks, 0, text);
    t.mock.restoreAll();
  }
});

for (const retry of ['Where is the card?', 'Show me the card.', 'I still do not see the card.'])
  test(`an unbacked preceding proposal holds streaming on "${retry}"`, async t => {
    const claim = 'Your review card for the rows is ready below.';
    provider(t, [{ text: claim }, { text: claim }, { text: claim }], { stream: true });
    const streamed = [];
    const result = await inferWithTools(
      nativeRoutes.azure,
      [
        { role: 'user', text: request },
        { role: 'assistant', text: claim },
        { role: 'user', text: retry },
      ],
      () => assert.fail(),
      undefined,
      false,
      null,
      {
        ...context,
        answerText: update => streamed.push(update.text),
      },
    );
    assert.equal(result.text, stopped);
    assert.ok(!streamed.includes(claim), 'a fabricated card must never stream');
  });

for (const summary of [
  'A review card for 3 rows in "Tasks" is ready in this chat.',
  'A review card for 9 rows in "Orders" is ready in this chat.',
])
  test(`an earlier pending card cannot satisfy a new review request: ${summary}`, async t => {
    provider(
      t,
      Array.from({ length: 3 }, () => ({ text: 'All set.' })),
    );
    const result = await inferWithTools(
      nativeRoutes.azure,
      [{ role: 'user', text: request }],
      () => assert.fail(),
      undefined,
      false,
      null,
      {
        ...context,
        priorReviewCards: [{ kind: 'row', id: 'old-card' }],
        reviewCards: async refs => refs.map(reference => ({ reference, status: 'pending', summary })),
      },
    );
    assert.equal(result.text, stopped);
  });

test('a current card with the wrong row count does not satisfy the request', async t => {
  provider(t, [
    {
      calls: [
        use('rows.create.batch', {
          ...batch().input,
          tableId,
          expectedAppliedRevision: revision,
          rows: [{ values: { [fieldId]: { kind: 'text', value: 'Wrong' } } }],
        }),
      ],
    },
    { text: 'All set.' },
    { text: 'All set.' },
    { text: 'All set.' },
  ]);
  const result = await inferWithTools(
    nativeRoutes.azure,
    [{ role: 'user', text: request }],
    async () => receipt,
    undefined,
    false,
    null,
    context,
  );
  assert.equal(result.text, stopped);
});

test('a current card for a different table cannot replace the requested review', async t => {
  const otherTable = '00000000-0000-4000-8000-000000000003';
  provider(t, [
    { calls: [use('schema.inspect', { tableId })] },
    { calls: [use('rows.create.batch', { ...batch().input, tableId: otherTable })] },
    { text: 'All set.' },
    { text: 'All set.' },
    { text: 'All set.' },
  ]);
  const result = await inferWithTools(
    nativeRoutes.azure,
    [{ role: 'user', text: request }],
    async call => (call.tool === 'schema.inspect' ? schema : receipt),
    undefined,
    false,
    null,
    context,
  );
  assert.equal(result.text, stopped);
});

test('a resumed receipt from the current turn must still match the requested table and row count', async t => {
  const call = { tool: 'rows.create.batch', ...batch().input };
  provider(t, [{ text: 'All set.' }]);
  const result = await inferWithTools(
    nativeRoutes.azure,
    [{ role: 'user', text: request }],
    () => assert.fail('A saved current-turn call must not repeat'),
    undefined,
    false,
    null,
    {
      ...context,
      priorCalls: 1,
      priorToolCalls: [call],
      priorToolResults: [{ call, output: { result: receipt } }],
      priorReviewCards: [{ kind: 'row', id: receipt.draftId }],
      readWorkspaceInventory: async () => ({
        tables: [schema],
        agents: [],
        workflows: [],
        skills: [],
        visibility: 'requester-readable',
        complete: true,
      }),
    },
  );
  assert.equal(result.text, summary);
});

for (const permissionMode of ['auto', 'ask'])
  test(`a card is kept when the person never named its table, in ${permissionMode}`, async t => {
    provider(t, [
      { calls: [use('schema.inspect', { tableId })] },
      { calls: [use('rows.create.batch', { ...batch().input, rows: [batch().input.rows[0]] })] },
      { text: 'All set.' },
    ]);
    const result = await inferWithTools(
      nativeRoutes.azure,
      [{ role: 'user', text: 'Add a row for Ravi Nair. Show me the draft first.' }],
      async call => (call.tool === 'schema.inspect' ? schema : receipt),
      undefined,
      false,
      null,
      { ...context, permissionMode },
    );
    assert.equal(result.text, summary);
  });

for (const [kind, answer] of [
  ['picked', { kind: 'choices', choiceIds: ['orders'] }],
  ['typed', { kind: 'text', text: 'Orders' }],
])
  test(`a card for the table ${kind} in the question form is kept`, async t => {
    const other = { ...schema, id: '00000000-0000-4000-8000-000000000003', name: 'Contacts' };
    const question = { tool: 'present.choice', prompt: 'Which table?' };
    provider(t, [
      { calls: [use('schema.inspect', { tableId })] },
      { calls: [use('rows.create.batch', { ...batch().input, rows: [batch().input.rows[0]] })] },
      { text: 'All set.' },
    ]);
    const result = await inferWithTools(
      nativeRoutes.azure,
      [
        {
          role: 'user',
          text: 'Add a row for Ravi Nair from my contacts. Show me the draft first. Ask me which table before you do anything.',
        },
      ],
      async call => (call.tool === 'schema.inspect' ? schema : receipt),
      undefined,
      false,
      null,
      {
        ...context,
        permissionMode: 'auto',
        priorCalls: 1,
        priorToolCalls: [question],
        priorToolResults: [
          {
            call: question,
            output: {
              prompt: 'Which table?',
              status: 'answered',
              answer,
              answer_schema: {
                kind: 'choices',
                multiple: false,
                choices: [
                  { id: 'contacts', label: 'Contacts' },
                  { id: 'orders', label: 'Orders' },
                ],
              },
            },
          },
        ],
        readWorkspaceInventory: async () => ({
          tables: [schema, other],
          agents: [],
          workflows: [],
          skills: [],
          visibility: 'requester-readable',
          complete: true,
        }),
      },
    );
    assert.equal(result.text, summary);
  });

const held = /makes a review card and writes nothing until the person approves/;
const sent = body => JSON.stringify(body.messages);

test('a held row change says the row call only makes a card, before and after a text draft', async t => {
  for (const permissionMode of ['auto', 'ask']) {
    const requests = provider(t, [
      { text: 'Here is the draft: Order 1 to Order 9. Shall I save it?' },
      { calls: [use('schema.inspect', { tableId })] },
      { calls: [batch()] },
      { text: 'All set.' },
    ]);
    const result = await inferWithTools(
      nativeRoutes.azure,
      [{ role: 'user', text: 'Add 9 rows to Orders, Order 1 to Order 9. Show me the draft first.' }],
      async call => (call.tool === 'schema.inspect' ? schema : receipt),
      undefined,
      false,
      null,
      { ...context, permissionMode },
    );
    assert.equal(result.text, summary);
    assert.match(sent(requests[0]), held);
    const correction = sent({ messages: requests[1].messages.slice(-1) });
    assert.match(correction, held);
    assert.match(correction, /schema_inspect, rows_create_batch/);
    t.mock.restoreAll();
  }
});

test('a row change that nothing holds is never described as held', async t => {
  const requests = provider(t, [{ calls: [batch()] }, { text: 'Added.' }], { rowReviewRequested: false });
  await inferWithTools(
    nativeRoutes.azure,
    [{ role: 'user', text: 'Add 9 rows to Orders, Order 1 to Order 9.' }],
    async () => ({ records: [{ id: 'row', values: { [fieldId]: { kind: 'text', value: 'Order 1' } } }] }),
    undefined,
    false,
    null,
    { ...context, permissionMode: 'auto' },
  );
  for (const body of requests) assert.doesNotMatch(sent(body), held);
});

const customers = { ...schema, name: 'Customers' };
const customersInventory = {
  readWorkspaceInventory: async () => ({
    tables: [customers],
    agents: [],
    workflows: [],
    skills: [],
    visibility: 'requester-readable',
    complete: true,
  }),
};
const fieldChange = 'Make Name unique in the Customers table. Show me the change for review first.';
const fieldCard = use('tables.propose', { input: JSON.stringify({ plans: [{ kind: 'schema', tableId }] }) });
const fieldSummary = 'A review card for the "Customers" table is ready in this chat.';
const asksForRowCard = /no saved readable row-review receipt/;

async function reviewInCustomers(t, messages, responses, { permissionMode, intent = true, onRows = receipt }) {
  const requests = provider(t, [...responses, { text: 'All set.' }, { text: 'All set.' }]);
  const calls = [];
  const result = await inferWithTools(
    nativeRoutes.azure,
    messages,
    async call => {
      calls.push(call.tool);
      if (call.tool === 'schema.inspect') return customers;
      return call.tool === 'tables.propose' ? { id: 'field-review', status: 'pending' } : onRows;
    },
    undefined,
    false,
    null,
    {
      ...customersInventory,
      preloadedTools: ['schema.inspect', 'tables.propose', 'rows.create.batch', 'rows.update.batch', 'rows.list'],
      reviewCards: async refs =>
        refs.map(reference => ({
          reference,
          status: 'pending',
          summary: reference.kind === 'table' ? fieldSummary : summary,
        })),
      decisions: { rowReviewIntent: async () => intent },
      permissionMode,
    },
  );
  t.mock.restoreAll();
  return { text: result.text, calls, sent: requests.map(sent).join('\n') };
}

for (const permissionMode of ['auto', 'ask'])
  for (const intent of [true, undefined]) {
    const checks = `${permissionMode} mode, ${intent ? 'both row checks' : 'the reply check'} answering yes`;
    test(`a field change for review ends with its own card or a reply about it (${checks})`, async t => {
      const options = { permissionMode, intent };
      const user = text => ({ role: 'user', text });
      const card = await reviewInCustomers(
        t,
        [user(fieldChange)],
        [{ calls: [use('schema.inspect', { tableId })] }, { calls: [fieldCard] }, { text: 'All set.' }],
        options,
      );
      assert.equal(card.text, fieldSummary);
      assert.deepEqual(card.calls, ['schema.inspect', 'tables.propose']);
      assert.doesNotMatch(card.sent, asksForRowCard);

      const answer = 'Name is already unique in Customers, so there is nothing to change.';
      const reply = await reviewInCustomers(
        t,
        [user(fieldChange)],
        [{ calls: [use('schema.inspect', { tableId })] }, { text: answer }],
        options,
      );
      assert.equal(reply.text, answer);
      assert.deepEqual(reply.calls, ['schema.inspect']);

      const retry = await reviewInCustomers(
        t,
        [user(fieldChange), { role: 'assistant', text: stopped }, user('Try again.')],
        [{ calls: [fieldCard] }, { text: 'All set.' }],
        options,
      );
      assert.equal(retry.text, fieldSummary);

      const answered = await reviewInCustomers(
        t,
        [
          user('Make a field unique in Customers. Show me the change for review first.'),
          { role: 'assistant', text: 'Which field should be unique?' },
          user('Name'),
        ],
        [{ calls: [fieldCard] }, { text: 'All set.' }],
        options,
      );
      assert.equal(answered.text, fieldSummary);
    });

    test(`a field change together with rows still needs the row card (${checks})`, async t => {
      const both = await reviewInCustomers(
        t,
        [{ role: 'user', text: 'Make Name unique in Customers, then draft three rows for me to review.' }],
        [{ calls: [fieldCard] }, { text: 'All set.' }, { text: 'All set.' }, { text: 'All set.' }],
        { permissionMode, intent },
      );
      assert.match(both.sent, asksForRowCard);
      assert.match(both.text, /^I couldn't prepare the review card for the rows, so no rows were changed\./);
    });
  }

test('drafting rows for me to review needs a row card even after Bud says it cannot make one', async t => {
  const rows = ['Harbour Foods', 'Pine Bakery', 'Lake Tools'].map(value => ({
    values: { [fieldId]: { kind: 'text', value } },
  }));
  for (const permissionMode of ['auto', 'ask']) {
    const drafted = await reviewInCustomers(
      t,
      [
        {
          role: 'user',
          text: 'Draft three rows for me to review in Customers: Harbour Foods, Leeds; Pine Bakery, York; Lake Tools, Hull.',
        },
      ],
      [
        { text: 'I can’t create a review card in the current mode without adding the rows.' },
        { calls: [use('schema.inspect', { tableId })] },
        { calls: [use('rows.create.batch', { tableId, expectedAppliedRevision: revision, rows })] },
        { text: 'All set.' },
      ],
      { permissionMode },
    );
    assert.equal(drafted.text, summary);
    assert.deepEqual(drafted.calls, ['schema.inspect', 'rows.create.batch']);
    assert.match(drafted.sent, held);
  }
});
