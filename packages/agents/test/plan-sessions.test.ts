import assert from 'node:assert/strict';
import { test } from 'node:test';
import { copilotPlanEndpoint } from '@tulipfarm/config';
import { inferText, inferWithTools } from '../src/inference.ts';
import { readModelResponse } from '../src/inference-stream.ts';
import { PlanSessionError, planSessionFetch, planSessionsForTest } from '../src/plan-sessions.ts';

const usage = { input: 10, output: 5, cacheRead: 2, cacheWrite: 0 };
const tool = { name: 'tables.definitions', description: 'Lists tables', parameters: { type: 'object' } };

function scripted(t, steps, { setTools = false } = {}) {
  const log = [];
  planSessionsForTest.useVendors(async (provider, _token, model, _system, tools) => {
    log.push({ open: provider, model, tools: tools.map(item => item.name) });
    const next = async (kind, value, onText) => {
      log.push({ [kind]: value });
      const step = steps.shift();
      assert.ok(step, 'script exhausted');
      if (step instanceof Error) throw step;
      for (const words of step.words ?? []) onText?.(words);
      if (step.failAfterWords) throw step.failAfterWords;
      return { usage, text: (step.words ?? []).join(''), ...step };
    };
    return {
      send: (prompt, onText) => next('send', prompt, onText),
      resume: (results, onText) => next('resume', results, onText),
      ...(setTools && { setTools: async tools => log.push({ setTools: tools.map(item => item.name) }) }),
      close: () => log.push({ close: true }),
    };
  });
  t.after(() => {
    planSessionsForTest.useVendors();
    planSessionsForTest.sessions.clear();
  });
  return log;
}

async function read(response, format) {
  const shown = [];
  const result = await readModelResponse(response, format, { onText: text => shown.push(text) });
  return { ...result, shown };
}

const claudeBody = (messages, stream = true) =>
  JSON.stringify({
    model: 'claude-haiku-4-5',
    system: 'Be brief.',
    stream,
    tools: [{ name: tool.name, description: tool.description, input_schema: tool.parameters }],
    messages,
  });

const copilotBody = (messages, tools = [tool]) =>
  JSON.stringify({
    model: 'gpt-sol',
    stream: true,
    tools: tools.map(item => ({ type: 'function', function: item })),
    messages: [{ role: 'system', content: 'Be brief.' }, ...messages],
  });

test('a streamed Claude plan answer arrives word by word and assembles into one Anthropic message', async t => {
  scripted(t, [{ kind: 'answer', words: ['Once ', 'upon ', 'a time.'] }]);
  const response = await planSessionFetch('claude', 'token', claudeBody([{ role: 'user', content: 'Tell a story' }]));
  assert.match(response.headers.get('content-type'), /text\/event-stream/);
  const { body, error, shown } = await read(response, 'anthropic');
  assert.equal(error, null);
  assert.deepEqual(shown, ['Once ', 'Once upon ', 'Once upon a time.']);
  assert.equal(body.stop_reason, 'end_turn');
  assert.deepEqual(body.content, [{ type: 'text', text: 'Once upon a time.' }]);
  assert.equal(body.usage.input_tokens, usage.input);
  assert.equal(body.usage.output_tokens, usage.output);
});

test('a streamed Copilot tool call resumes the same session with its result instead of sending a new message', async t => {
  const log = scripted(t, [
    { kind: 'calls', words: ['Checking. '], calls: [{ id: 'c1', name: tool.name, input: { limit: 2 } }] },
    { kind: 'answer', words: ['You have ', 'two tables.'] },
  ]);
  const first = [{ role: 'user', content: 'Which tables do I have?' }];
  const calls = await read(await planSessionFetch('copilot', 'token', copilotBody(first)), 'chat-completions');
  const message = calls.body.choices[0].message;
  assert.equal(calls.body.choices[0].finish_reason, 'tool_calls');
  assert.equal(message.content, 'Checking. ');
  assert.deepEqual(
    message.tool_calls.map(call => [call.id, call.function.name, JSON.parse(call.function.arguments)]),
    [['c1', tool.name, { limit: 2 }]],
  );

  const second = [
    ...first,
    { role: 'assistant', content: message.content, tool_calls: message.tool_calls },
    { role: 'tool', tool_call_id: 'c1', content: '["Leads","Orders"]' },
  ];
  const answer = await read(await planSessionFetch('copilot', 'token', copilotBody(second)), 'chat-completions');
  assert.equal(answer.body.choices[0].message.content, 'You have two tables.');
  assert.deepEqual(answer.shown, ['You have ', 'You have two tables.']);
  assert.deepEqual(
    log.map(entry => Object.keys(entry)[0]),
    ['open', 'send', 'resume'],
  );
  assert.deepEqual(log[2].resume, [{ id: 'c1', output: '["Leads","Orders"]', error: false }]);
});

test('Copilot usage counts each cached token once, though its input count already includes them', () => {
  const step = planSessionsForTest.copilotUsage({
    inputTokens: 28284,
    outputTokens: 354,
    cacheReadTokens: 25897,
    cacheWriteTokens: 2383,
  });
  assert.deepEqual(step, { input: 4, output: 354, cacheRead: 25897, cacheWrite: 2383 });
});

test('a plan failure before any words answers with its HTTP status so the loop can fall back', async t => {
  scripted(t, [new PlanSessionError(429, 'plan_usage_limit', 'Limit reached', 60)]);
  const response = await planSessionFetch('claude', 'token', claudeBody([{ role: 'user', content: 'Hi' }]));
  assert.equal(response.status, 429);
  assert.equal(response.headers.get('retry-after'), '60');
  assert.equal((await response.json()).error.code, 'plan_usage_limit');
});

for (const [provider, format, body] of [
  ['claude', 'anthropic', claudeBody([{ role: 'user', content: 'Hi' }])],
  ['copilot', 'chat-completions', copilotBody([{ role: 'user', content: 'Hi' }])],
])
  test(`a ${provider} plan failure after words ends the stream with the provider's error event`, async t => {
    scripted(t, [
      { kind: 'answer', words: ['Partial '], failAfterWords: new PlanSessionError(502, 'plan_unavailable', 'Lost') },
    ]);
    const response = await planSessionFetch(provider, 'token', body);
    assert.equal(response.status, 200);
    const { error, shown } = await read(response, format);
    assert.deepEqual(shown, ['Partial ']);
    assert.equal(error.error.message, 'Lost');
  });

test('a non-streamed request still answers with one JSON message', async t => {
  scripted(t, [{ kind: 'answer', words: ['Hi there.'] }]);
  const response = await planSessionFetch('claude', 'token', claudeBody([{ role: 'user', content: 'Hi' }], false));
  const body = await response.json();
  assert.deepEqual(body.content, [{ type: 'text', text: 'Hi there.' }]);
});

test('Copilot tool aliases use only allowed characters, stay unique and map back to the real names', () => {
  const names = ['tables.definitions', 'web_fetch', 'a.b', 'a_b', 'a-b'];
  const { aliases, original } = planSessionsForTest.toolAliases(names);
  for (const alias of aliases) assert.match(alias, /^[A-Za-z0-9_-]+$/);
  assert.equal(new Set(aliases).size, names.length);
  assert.deepEqual(
    aliases.map(alias => original.get(alias)),
    names,
  );
  assert.equal(aliases[1], 'web_fetch');
  assert.equal(aliases[3], 'a_b', 'A name that is already safe keeps it');
});

test('tool results followed by an image turn open a new session instead of failing the round', async t => {
  const log = scripted(t, [
    { kind: 'calls', calls: [{ id: 'c1', name: tool.name, input: {} }] },
    { kind: 'answer', words: ['It shows a chart.'] },
  ]);
  const first = [{ role: 'user', content: 'Describe the chart' }];
  const calls = await read(await planSessionFetch('copilot', 'token', copilotBody(first)), 'chat-completions');
  const message = calls.body.choices[0].message;
  const second = [
    ...first,
    { role: 'assistant', content: message.content, tool_calls: message.tool_calls },
    { role: 'tool', tool_call_id: 'c1', content: '{"file":"chart.png"}' },
    { role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,AA==' } }] },
  ];
  const answer = await read(await planSessionFetch('copilot', 'token', copilotBody(second)), 'chat-completions');
  assert.equal(answer.error, null);
  assert.equal(answer.body.choices[0].message.content, 'It shows a chart.');
  assert.deepEqual(
    log.map(entry => Object.keys(entry)[0]),
    ['open', 'send', 'open', 'send'],
  );
});

test('a context overflow never reads as a sign-out, so the member keeps their token', () => {
  const { claudeError, copilotError } = planSessionsForTest;
  for (const message of [
    'prompt is too long: 215000 tokens > 200000 maximum',
    'input length and max_tokens exceed context limit',
    'Request too large: exceeds the maximum token count',
  ]) {
    assert.equal(claudeError(message).code, 'context_length_exceeded', message);
    assert.equal(copilotError({ message }).code, 'context_length_exceeded', message);
  }
  assert.equal(
    copilotError({ errorType: 'context_limit', message: 'too many tokens' }).code,
    'context_length_exceeded',
  );
  assert.equal(claudeError('OAuth token has expired').code, 'plan_reconnect');
  assert.equal(claudeError('Invalid API key · Please run /login').code, 'plan_reconnect');
  assert.equal(copilotError({ message: 'Bad credentials' }).code, 'plan_reconnect');
  assert.equal(copilotError({ statusCode: 401, message: 'Unauthorized' }).code, 'plan_reconnect');
  assert.equal(claudeError('Claude AI usage limit reached|1760000000').code, 'plan_usage_limit');
  const githubQuota = copilotError({
    message:
      'Request session.create failed with message: Standalone managed telemetry preparation failed: Failed to fetch ' +
      'Copilot user info: 403 Forbidden: {"message":"API rate limit exceeded for user ID 1."}',
  });
  assert.equal(githubQuota.code, 'plan_usage_limit');
  assert.equal(githubQuota.retryAfterSeconds, 60);
});

function fakeClaude(t, scripts) {
  planSessionsForTest.useClaudeQuery(({ prompt, options }) => {
    const queue = [];
    let wake;
    let done = false;
    const emit = message => {
      queue.push(message);
      wake?.();
    };
    const client = (async () => {
      const [{ Client }, { InMemoryTransport }] = await Promise.all([
        import('@modelcontextprotocol/sdk/client/index.js'),
        import('@modelcontextprotocol/sdk/inMemory.js'),
      ]);
      const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
      await options.mcpServers.tulipfarm.instance.connect(serverSide);
      const connected = new Client({ name: 'claude-code', version: '1.0.0' });
      await connected.connect(clientSide);
      return connected;
    })();
    const claude = {
      stream: type => emit({ type: 'stream_event', parent_tool_use_id: null, event: { type } }),
      use(id, table) {
        emit({
          type: 'assistant',
          parent_tool_use_id: null,
          message: {
            id: 'msg_1',
            content: [{ type: 'tool_use', id, name: `mcp__tulipfarm__${tool.name}`, input: { table } }],
            usage: { input_tokens: 10, output_tokens: 5 },
          },
        });
        return client.then(connected => connected.callTool({ name: tool.name, arguments: { table } }));
      },
      answer(words) {
        emit({
          type: 'assistant',
          parent_tool_use_id: null,
          message: { id: 'msg_2', content: [{ type: 'text', text: words }] },
        });
        emit({ type: 'result', subtype: 'success', result: words });
      },
    };
    void (async () => {
      for await (const _ of prompt) await scripts.shift()(claude);
      done = true;
      wake?.();
    })();
    options.abortController.signal.addEventListener('abort', () => {
      done = true;
      wake?.();
    });
    return (async function* () {
      while (true) {
        while (queue.length) yield queue.shift();
        if (done) return;
        await new Promise(resolve => (wake = resolve));
      }
    })();
  });
  t.after(() => {
    planSessionsForTest.useClaudeQuery();
    for (const pool of planSessionsForTest.sessions.values()) for (const session of pool) session.close();
    planSessionsForTest.sessions.clear();
  });
}

const pause = ms => new Promise(resolve => setTimeout(resolve, ms));
async function claudeStep(messages) {
  const response = await planSessionFetch('claude', 'token', claudeBody(messages, false), AbortSignal.timeout(3000));
  return response.json();
}
const toolUses = body => body.content.filter(block => block.type === 'tool_use');
const resultsFor = uses => ({
  role: 'user',
  content: uses.map(use => ({ type: 'tool_result', tool_use_id: use.id, content: `rows of ${use.input.table}` })),
});

test('a Claude plan step waits for the whole message when Claude Code starts one tool before the next streams', async t => {
  const seen = [];
  fakeClaude(t, [
    async claude => {
      claude.stream('message_start');
      const first = claude.use('toolu_a', 'deals');
      await pause(300);
      const second = claude.use('toolu_b', 'people');
      claude.stream('message_delta');
      claude.stream('message_stop');
      for (const result of await Promise.all([first, second])) seen.push(result.content[0].text);
      claude.answer('Two tables.');
    },
  ]);
  const ask = [{ role: 'user', content: 'Which tables?' }];
  const calls = await claudeStep(ask);
  assert.equal(calls.stop_reason, 'tool_use');
  const uses = toolUses(calls);
  assert.deepEqual(
    uses.map(use => use.id),
    ['toolu_a', 'toolu_b'],
  );
  const answer = await claudeStep([...ask, { role: 'assistant', content: calls.content }, resultsFor(uses)]);
  assert.equal(answer.stop_reason, 'end_turn');
  assert.deepEqual(seen, ['rows of deals', 'rows of people']);
});

test('a Claude plan tool call that arrives after its step settled is the next step instead of a hang', async t => {
  fakeClaude(t, [
    async claude => {
      const first = claude.use('toolu_a', 'deals');
      await pause(200);
      const second = claude.use('toolu_b', 'people');
      await Promise.all([first, second]);
      claude.answer('Two tables.');
    },
  ]);
  const ask = [{ role: 'user', content: 'Which tables?' }];
  const firstStep = await claudeStep(ask);
  assert.deepEqual(
    toolUses(firstStep).map(use => use.id),
    ['toolu_a'],
  );
  await pause(400);
  const asked = [...ask, { role: 'assistant', content: firstStep.content }, resultsFor(toolUses(firstStep))];
  const secondStep = await claudeStep(asked);
  assert.deepEqual(
    toolUses(secondStep).map(use => use.id),
    ['toolu_b'],
  );
  const answer = await claudeStep([
    ...asked,
    { role: 'assistant', content: secondStep.content },
    resultsFor(toolUses(secondStep)),
  ]);
  assert.equal(answer.stop_reason, 'end_turn');
  assert.deepEqual(answer.content, [{ type: 'text', text: 'Two tables.' }]);
});

test('idle plan sessions close so a worker keeps only a few Claude Code processes open', async t => {
  const asks = 5;
  const log = scripted(
    t,
    Array.from({ length: asks }, (_, index) => ({ kind: 'answer', words: [`Reply ${index}`] })),
  );
  for (let index = 0; index < asks; index++) {
    const response = await planSessionFetch('claude', 'token', claudeBody([{ role: 'user', content: `Ask ${index}` }]));
    assert.equal((await read(response, 'anthropic')).error, null);
  }
  const open = [...planSessionsForTest.sessions.values()].reduce((sum, set) => sum + set.size, 0);
  assert.equal(open, planSessionsForTest.maxSessions);
  assert.equal(log.filter(entry => entry.close).length, asks - planSessionsForTest.maxSessions);
});

test('a session waiting for tool results outlives answered ones when room is needed', async t => {
  const log = scripted(t, [
    { kind: 'calls', calls: [{ id: 'c1', name: tool.name, input: {} }] },
    { kind: 'answer', words: ['One'] },
    { kind: 'answer', words: ['Two'] },
    { kind: 'answer', words: ['Done'] },
  ]);
  const first = [{ role: 'user', content: 'List tables' }];
  const calls = await read(await planSessionFetch('claude', 'token', claudeBody(first)), 'anthropic');
  for (const ask of ['Other one', 'Other two'])
    await read(await planSessionFetch('claude', 'token', claudeBody([{ role: 'user', content: ask }])), 'anthropic');
  const resumed = [
    ...first,
    { role: 'assistant', content: calls.body.content },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'c1', content: '[]' }] },
  ];
  const answer = await read(await planSessionFetch('claude', 'token', claudeBody(resumed)), 'anthropic');
  assert.equal(answer.error, null);
  assert.ok(
    log.some(entry => entry.resume),
    'the paused session resumed instead of reopening',
  );
});

const rowsTool = { name: 'rows.list', description: 'Lists rows', parameters: { type: 'object' } };
const asked = reply => ({ role: 'assistant', ...reply.body.choices[0].message });
const reminder = time => ({ role: 'user', content: `<system-reminder>\nclock ${time}\n</system-reminder>` });

test('a Copilot chat keeps one session when it loads more tools and its runtime context changes', async t => {
  const log = scripted(
    t,
    [
      { kind: 'calls', calls: [{ id: 'c1', name: tool.name, input: {} }] },
      { kind: 'calls', calls: [{ id: 'c2', name: rowsTool.name, input: {} }] },
      { kind: 'answer', words: ['Two rows.'] },
    ],
    { setTools: true },
  );
  const first = [reminder('10:00'), { role: 'user', content: 'Show my leads' }];
  const one = await read(await planSessionFetch('copilot', 'token', copilotBody(first)), 'chat-completions');
  const second = [...first, asked(one), { role: 'tool', tool_call_id: 'c1', content: '["Leads"]' }];
  second[0] = reminder('10:01');
  const two = await read(
    await planSessionFetch('copilot', 'token', copilotBody(second, [tool, rowsTool])),
    'chat-completions',
  );
  const third = [...second, asked(two), { role: 'tool', tool_call_id: 'c2', content: '[1,2]' }];
  const answer = await read(
    await planSessionFetch('copilot', 'token', copilotBody(third, [tool, rowsTool])),
    'chat-completions',
  );
  assert.equal(answer.body.choices[0].message.content, 'Two rows.');
  assert.deepEqual(
    log.map(entry => Object.keys(entry)[0]),
    ['open', 'send', 'setTools', 'resume', 'resume'],
  );
  assert.deepEqual(log[2].setTools, [tool.name, rowsTool.name]);
  assert.match(log[3].resume.at(-1).output, /^\["Leads"\]\n\nUpdated runtime context:\n<system-reminder>\nclock 10:01/);
  assert.equal(log[4].resume.at(-1).output, '[1,2]', 'an unchanged reminder sends no update');
});

test('a plan vendor that cannot swap tools opens a new session when the tools change', async t => {
  const log = scripted(t, [
    { kind: 'calls', calls: [{ id: 'c1', name: tool.name, input: {} }] },
    { kind: 'answer', words: ['Done.'] },
  ]);
  const first = [{ role: 'user', content: 'Show my leads' }];
  const one = await read(await planSessionFetch('copilot', 'token', copilotBody(first)), 'chat-completions');
  const second = [...first, asked(one), { role: 'tool', tool_call_id: 'c1', content: '[]' }];
  await read(await planSessionFetch('copilot', 'token', copilotBody(second, [tool, rowsTool])), 'chat-completions');
  assert.deepEqual(
    log.map(entry => Object.keys(entry)[0]),
    ['open', 'send', 'open', 'send'],
  );
});

test('a Copilot chat keeps its session as tools load, and opens a new one when the reply style changes', async t => {
  const log = scripted(t, [
    { kind: 'answer', words: ['Hello.'] },
    { kind: 'answer', words: ['Sure.'] },
    { kind: 'answer', words: ['Hey!'] },
  ]);
  const body = (system, messages) =>
    JSON.stringify({
      model: 'gpt-sol',
      stream: true,
      tools: [{ type: 'function', function: tool }],
      messages: [{ role: 'system', content: system }, ...messages],
    });
  const first = [{ role: 'user', content: 'hi' }];
  await read(
    await planSessionFetch('copilot', 'token', body('Be brief.\n\n# Deferred tools\nplans_create, api_request', first)),
    'chat-completions',
  );
  const second = [...first, { role: 'assistant', content: 'Hello.' }, { role: 'user', content: 'more' }];
  await read(
    await planSessionFetch('copilot', 'token', body('Be brief.\n\n# Deferred tools\napi_request', second)),
    'chat-completions',
  );
  const third = [...second, { role: 'assistant', content: 'Sure.' }, { role: 'user', content: 'again' }];
  await read(
    await planSessionFetch('copilot', 'token', body('Be brief.\n\n# Output style\nWarm', third)),
    'chat-completions',
  );
  assert.deepEqual(
    log.map(entry => Object.keys(entry)[0]),
    ['open', 'send', 'send', 'open', 'send'],
  );
});

test('a github-copilot route runs through the Copilot SDK with its server token and maps errors', async t => {
  const seen = [];
  const steps = [
    { kind: 'answer', words: ['Hello ', 'from server Copilot.'] },
    new PlanSessionError(429, 'plan_usage_limit', 'Limit reached', 30),
    new PlanSessionError(401, 'plan_reconnect', 'Bad credentials'),
  ];
  planSessionsForTest.useVendors(async (provider, token, model) => {
    seen.push({ provider, token, model });
    return {
      send: async (_prompt, onText) => {
        const step = steps.shift();
        if (step instanceof Error) throw step;
        for (const words of step.words ?? []) onText?.(words);
        return { usage, text: (step.words ?? []).join(''), ...step };
      },
      resume: async () => {
        throw new Error('unexpected resume');
      },
      close: () => {},
    };
  });
  t.after(() => {
    planSessionsForTest.useVendors();
    for (const pool of planSessionsForTest.sessions.values()) for (const session of pool) session.close();
    planSessionsForTest.sessions.clear();
  });
  const route = {
    provider: 'github-copilot',
    endpoint: copilotPlanEndpoint,
    model: 'claude-sonnet-4.6',
    apiKey: 'gho-server-token',
    timeoutMs: 5000,
  };
  const reply = await inferText(route, [{ role: 'user', text: 'Hi' }]);
  assert.equal(reply, 'Hello from server Copilot.');
  assert.deepEqual(seen[0], {
    provider: 'copilot',
    token: 'gho-server-token',
    model: 'claude-sonnet-4.6',
  });
  await assert.rejects(
    () => inferText(route, [{ role: 'user', text: 'Quota' }]),
    error => error.reason === 'quota',
  );
  await assert.rejects(
    () => inferText(route, [{ role: 'user', text: 'Auth' }]),
    error => error.reason === 'authentication',
  );
});

test('a connected plan reply trims old results without reopening its session or cutting unread ones', async t => {
  const rounds = 30;
  const opened = [];
  const delivered = [];
  const sizes = [];
  let round = 0;
  const nextStep = () =>
    round++ < rounds
      ? {
          kind: 'calls',
          usage,
          text: '',
          calls: [
            { id: `c${round}`, name: 'web_fetch', input: { activity: 'Reading', url: `https://example.com/${round}` } },
          ],
        }
      : { kind: 'answer', usage, text: 'Read every page.' };
  planSessionsForTest.useVendors(async () => {
    opened.push(round);
    return {
      send: async () => nextStep(),
      resume: async results => {
        delivered.push(...results);
        return nextStep();
      },
      setTools: async () => {},
      close: () => {},
    };
  });
  t.after(() => {
    planSessionsForTest.useVendors();
    planSessionsForTest.sessions.clear();
  });
  const serialize = JSON.stringify;
  t.mock.method(JSON, 'stringify', (...args) => {
    const text = serialize(...args);
    if (args[0]?.messages && args[0]?.model) sizes.push(Buffer.byteLength(text));
    return text;
  });
  let summaries = 0;
  const result = await inferWithTools(
    {
      provider: 'github-copilot',
      endpoint: copilotPlanEndpoint,
      model: 'claude-sonnet-4.6',
      apiKey: 'gho-server-token',
      timeoutMs: 5000,
    },
    [{ role: 'user', text: 'Read every page.' }],
    async call => ({ text: `${call.url} ${'lorem ipsum '.repeat(3000)}` }),
    undefined,
    false,
    null,
    {
      context: { window: 60_000, triggerPercent: 70, targetPercent: 30 },
      compactToolResults: async () => {
        summaries++;
        return '{}';
      },
    },
  );
  assert.equal(result.text, 'Read every page.');
  assert.deepEqual(
    opened.filter(at => at <= rounds),
    [0],
    'only the later completion check opens another session',
  );
  assert.equal(summaries, 0);
  assert.equal(delivered.length, rounds);
  for (const [index, entry] of delivered.entries()) {
    assert.match(entry.output, new RegExp(`example.com/${index + 1} `));
    assert.ok(entry.output.length > 20_000, `result ${index + 1} reached the model whole`);
  }
  assert.ok(Math.max(...sizes) < 400_000, `largest request was ${Math.max(...sizes)} bytes`);
});

const copilotServerRoute = {
  provider: 'github-copilot',
  endpoint: copilotPlanEndpoint,
  model: 'gpt-6.1-sol',
  apiKey: 'gho-server-token',
  timeoutMs: 5000,
};

function toolReplies(t) {
  const steps = { opened: 0, resumed: [] };
  planSessionsForTest.useVendors(async () => {
    steps.opened++;
    let ask;
    return {
      send: async prompt => {
        ask = prompt.match(/Fetch page \d/)?.[0];
        return ask && !prompt.includes('Result of your call')
          ? {
              kind: 'calls',
              usage,
              text: '',
              calls: [{ id: `call-${ask.at(-1)}`, name: 'web_fetch', input: page(ask) }],
            }
          : { kind: 'answer', usage, text: 'Reopened.' };
      },
      resume: async () => {
        steps.resumed.push(ask);
        return { kind: 'answer', usage, text: `${ask} is ready.` };
      },
      setTools: async () => undefined,
      close: () => undefined,
    };
  });
  t.after(() => {
    planSessionsForTest.useVendors();
    planSessionsForTest.sessions.clear();
  });
  return steps;
}

const page = ask => ({ activity: 'Reading the page', url: `https://example.com/${ask.at(-1)}` });
const openSessions = () => [...planSessionsForTest.sessions.values()].flatMap(set => [...set]);
const fetchPage = (number, execute) =>
  inferWithTools(copilotServerRoute, [{ role: 'user', text: `Fetch page ${number}` }], execute);

test('replies running at once each keep their session while a tool runs, even past the session limit', async t => {
  const steps = toolReplies(t);
  const replies = planSessionsForTest.maxSessions + 2;
  let waiting = 0;
  let start;
  const together = new Promise(resolve => (start = resolve));
  await Promise.all(
    Array.from({ length: replies }, (_, index) =>
      fetchPage(index, async () => {
        if (++waiting === replies) start();
        await together;
        return { text: 'page' };
      }),
    ),
  );
  assert.deepEqual(
    steps.resumed.sort(),
    Array.from({ length: replies }, (_, index) => `Fetch page ${index}`),
  );
  assert.ok(openSessions().length <= planSessionsForTest.maxSessions, 'finished sessions close to make room');
});

test('a reply waiting on a slow tool keeps its session while other replies start and finish', async t => {
  const steps = toolReplies(t);
  let finish;
  let started;
  const running = new Promise(resolve => (started = resolve));
  const slow = fetchPage(0, () => {
    started();
    return new Promise(resolve => (finish = () => resolve({ text: 'page' })));
  });
  await running;
  for (const number of [1, 2, 3]) await fetchPage(number, async () => ({ text: 'page' }));
  assert.ok(openSessions().length <= planSessionsForTest.maxSessions);
  finish();
  await slow;
  assert.equal(steps.resumed.at(-1), 'Fetch page 0');
});

test('a reply that stops before its tool answers no longer holds its session open', async t => {
  toolReplies(t);
  const replies = planSessionsForTest.maxSessions + 2;
  let waiting = 0;
  let stopAll;
  const together = new Promise(resolve => (stopAll = resolve));
  const controllers = Array.from({ length: replies }, () => new AbortController());
  const stopped = await Promise.allSettled(
    controllers.map((controller, index) =>
      inferWithTools(
        copilotServerRoute,
        [{ role: 'user', text: `Fetch page ${index}` }],
        async () => {
          if (++waiting === replies) stopAll();
          await together;
          controller.abort(new Error('stopped'));
          throw controller.signal.reason;
        },
        undefined,
        false,
        null,
        { signal: controller.signal },
      ),
    ),
  );
  assert.deepEqual(
    stopped.map(reply => reply.status),
    controllers.map(() => 'rejected'),
  );
  assert.ok(openSessions().length <= planSessionsForTest.maxSessions);
});
