import assert from 'node:assert/strict';
import { test } from 'node:test';
import { AccessDenied, SourceAuthorizationUnavailable } from '@tulipfarm/access';
import {
  chatCallSchema,
  createChatTools,
  discoverToolNames,
  discoverTools,
  hasThirdPartyUntrustedSources,
  parseToolCall,
  readOnlyCall,
  toolObservation,
  toolOutcome,
} from '../src/tools.ts';
import { formatUnpublishedTableSignal } from '../src/unpublished-table-signal.ts';
import { telemetryErrorCode } from '@tulipfarm/observability';
import { nativeChatTools } from '../src/native-tools.ts';
import { createChatToolGuard } from '../src/chat-tool-guard.ts';
import { apiCallSources, resultSources } from '../src/tool-sources.ts';
import { keepTaskApiFile, readTaskApiFile } from '../src/task-files.ts';
import { createAgentExecutor } from '../src/executor.ts';
import { randomUUID } from 'node:crypto';
import { fetchPublicText, publicIPv4 } from '../src/web-fetch.ts';
import { inferWithTools } from '../src/inference.ts';
import { completionReply, formats, nativeReply, nativeRoutes, toolResults, use } from './native-fixture.ts';

test('review refresh retries temporary authorization failures instead of hiding the card', async () => {
  const workspaceId = randomUUID();
  const actor = { kind: 'human', userId: randomUUID(), membershipId: randomUUID() };
  const conversationId = randomUUID();
  for (const kind of ['row', 'table']) {
    const reference = { kind, id: randomUUID() };
    for (const error of [new AccessDenied(), new SourceAuthorizationUnavailable()]) {
      const tools = createChatTools({
        transaction: async () => {
          throw error;
        },
      });
      if (error instanceof SourceAuthorizationUnavailable)
        await assert.rejects(tools.reviewCards(workspaceId, actor, conversationId, [reference]), error);
      else
        assert.deepEqual(await tools.reviewCards(workspaceId, actor, conversationId, [reference]), [
          { reference, status: 'unavailable' },
        ]);
    }
  }
});

test('catalog restrictions and strict invocation validation agree', () => {
  const access = { kind: 'agent', tools: ['rows.list', 'rows.reverse', 'skills.read'] };
  assert.deepEqual(
    discoverTools(access)
      .map(tool => tool.name)
      .sort(),
    ['rows.list', 'rows.reverse', 'skills.read'],
  );
  assert.deepEqual(parseToolCall({ tool: 'skills.read', skillId: 'table-authoring' }, access), {
    tool: 'skills.read',
    skillId: 'table-authoring',
  });
  assert.throws(() => parseToolCall({ tool: 'skills.list' }, access));
  assert.throws(() => parseToolCall({ tool: 'skills.read', skillId: 'table-authoring', actor: 'admin' }, access));
  for (const name of ['rows.create', 'rows.update', 'rows.delete'])
    assert.equal(
      discoverTools({ kind: 'chat' }).some(tool => tool.name === name),
      true,
    );
  assert.equal(
    discoverTools({ kind: 'chat' }).some(tool => tool.name === 'tables.propose'),
    true,
  );
  assert.equal(
    discoverTools({ kind: 'chat' }).some(tool => tool.name === 'tables.definitions'),
    true,
  );
  assert.equal(
    parseToolCall(
      {
        tool: 'rows.update',
        tableId: '11111111-1111-4111-8111-111111111111',
        recordId: '22222222-2222-4222-8222-222222222222',
        expectedAppliedRevision: 'a'.repeat(40),
        values: {},
      },
      { kind: 'chat' },
    ).tool,
    'rows.update',
  );
  assert.throws(() =>
    parseToolCall(
      { tool: 'schema.save', tableId: '11111111-1111-4111-8111-111111111111' },
      { kind: 'agent', tools: ['schema.status'] },
    ),
  );
  assert.equal(
    discoverTools({ kind: 'chat' }).some(tool => tool.name === 'schema.save'),
    false,
  );
  assert.equal(
    discoverTools({ kind: 'chat' }).some(tool => tool.name === 'tables.list'),
    true,
  );
  assert.deepEqual(parseToolCall({ tool: 'tables.import.attachments' }, { kind: 'chat' }), {
    tool: 'tables.import.attachments',
  });
  assert.deepEqual(
    parseToolCall({ tool: 'tables.import.attachments' }, { kind: 'agent', tools: ['tables.import.attachments'] }),
    { tool: 'tables.import.attachments' },
  );
  assert.throws(() => parseToolCall({ tool: 'tables.import.attachments' }, { kind: 'agent', tools: ['tables.list'] }));
});

test('name-only discovery preserves ordered catalog admission and rereads changing access', () => {
  const mcp = {
    discovery: true,
    tools: [
      {
        handle: 'catalogued_tool_1',
        name: 'Catalogued tool',
        description: 'A test tool.',
        inputSchema: {},
        revision: 'a'.repeat(64),
      },
    ],
  };
  const tools = chatCallSchema.options.map(schema => schema.shape.tool.value);
  for (const access of [
    { kind: 'chat' },
    { kind: 'chat', earlierMessages: true },
    { kind: 'chat', mcp },
    { kind: 'chat', mcp: { discovery: false, tools: mcp.tools } },
    { kind: 'agent', tools: [] },
    { kind: 'agent', tools: [], selectedSkills: true },
    { kind: 'agent', tools },
    { kind: 'agent', tools, task: true, mcp },
  ]) {
    assert.deepEqual(
      discoverToolNames(access),
      discoverTools(access).map(tool => tool.name),
    );
  }
  const access = { kind: 'agent', tools: [] };
  assert.deepEqual(discoverToolNames(access), []);
  access.tools.push('schema.inspect');
  assert.deepEqual(discoverToolNames(access), ['schema.inspect']);
  access.tools.length = 0;
  assert.deepEqual(discoverToolNames(access), []);
});

test('chat is offered Slack tools only when this deployment enables Slack actions', async t => {
  const slackTools = names => names.filter(name => name.startsWith('slack.'));
  assert.deepEqual(slackTools(discoverToolNames({ kind: 'chat', slack: false })), []);
  assert.deepEqual(slackTools(discoverToolNames({ kind: 'chat', slack: true })).sort(), [
    'slack.member.notify',
    'slack.message.send',
    'slack.reaction.add',
    'slack.resolve',
    'slack.thread.react',
    'slack.thread.reply',
  ]);
  const previous = process.env.SLACK_OUTBOUND_ENABLED;
  t.after(() => {
    if (previous === undefined) delete process.env.SLACK_OUTBOUND_ENABLED;
    else process.env.SLACK_OUTBOUND_ENABLED = previous;
  });
  for (const value of [undefined, 'false']) {
    if (value === undefined) delete process.env.SLACK_OUTBOUND_ENABLED;
    else process.env.SLACK_OUTBOUND_ENABLED = value;
    assert.deepEqual(slackTools(discoverToolNames({ kind: 'chat' })), []);
    assert.equal(
      discoverTools({ kind: 'chat' }).some(tool => tool.name.startsWith('slack.')),
      false,
    );
  }
  process.env.SLACK_OUTBOUND_ENABLED = 'true';
  assert.ok(discoverToolNames({ kind: 'chat' }).includes('slack.resolve'));
  delete process.env.SLACK_OUTBOUND_ENABLED;
  const runtime = {
    transaction: async () => assert.fail('a disabled Slack deployment must not read the workspace'),
  };
  const result = await createChatTools(runtime).invoke(
    {
      workspaceId: randomUUID(),
      actor: { kind: 'human', userId: randomUUID(), membershipId: randomUUID() },
      callId: randomUUID(),
    },
    { tool: 'slack.resolve', kind: 'channel', name: '#general' },
  );
  assert.equal(result.error, 'slack-disabled');
  assert.match(result.instruction, /turned off on this TulipFarm deployment/);
  assert.doesNotMatch(result.instruction, /Ask a workspace admin/);
});

test('every exposed tool has an operational description', () => {
  const mcp = {
    discovery: true,
    tools: [
      {
        handle: 'catalogued_tool_1',
        name: 'Catalogued tool',
        description: 'A test tool.',
        inputSchema: {},
        revision: 'a'.repeat(64),
      },
    ],
  };
  const chatTools = discoverTools({ kind: 'chat', earlierMessages: true, mcp });
  const agentTools = ['tables.list', 'rows.create', 'rows.update', 'rows.delete'].flatMap(name =>
    discoverTools({ kind: 'agent', tools: [name] }),
  );
  for (const tool of [...chatTools, ...agentTools]) {
    assert.ok(tool.description.length >= 100, `${tool.name} needs an operational description`);
    assert.match(tool.description, /\.\s/, `${tool.name} must distinguish operation and result boundaries`);
  }
});

test('chat and saved agents can start bounded saved-agent tasks and read their results', () => {
  const agentId = '11111111-1111-4111-8111-111111111111';
  const taskId = '22222222-2222-4222-8222-222222222222';
  const tools = ['agents.task.start', 'agents.task.read'];
  assert.deepEqual(
    discoverTools({ kind: 'agent', tools }).map(tool => tool.name),
    tools,
  );
  assert.ok(discoverTools({ kind: 'chat' }).some(tool => tool.name === 'agents.task.start'));
  assert.deepEqual(parseToolCall({ tool: 'agents.task.start', agentId, text: 'Do bounded work.' }, { kind: 'chat' }), {
    tool: 'agents.task.start',
    agentId,
    text: 'Do bounded work.',
    limits: { toolCalls: 200, activeMilliseconds: 7200000 },
  });
  assert.deepEqual(parseToolCall({ tool: 'agents.task.read', taskId }, { kind: 'agent', tools }), {
    tool: 'agents.task.read',
    taskId,
  });
  assert.throws(() =>
    parseToolCall(
      { tool: 'agents.task.start', agentId, text: 'Do work.' },
      { kind: 'agent', tools: ['agents.task.read'] },
    ),
  );
  assert.throws(() =>
    parseToolCall({ tool: 'agents.task.start', agentId, text: 'Do work.', ownerId: 'someone-else' }, { kind: 'chat' }),
  );
});

test('chat can plan work, but cannot set the plan budget, and saved agents cannot plan', () => {
  const names = discoverTools({ kind: 'chat' }).map(tool => tool.name);
  for (const tool of [
    'plans.create',
    'plans.read',
    'plans.pdf',
    'plans.update',
    'plans.start',
    'plans.claim',
    'plans.report',
  ])
    assert.ok(names.includes(tool), tool);
  const create = {
    tool: 'plans.create',
    title: 'Build a waitlist',
    tasks: [{ key: 'frontend', title: 'Build the form' }],
  };
  const parsed = parseToolCall(create, { kind: 'chat' });
  assert.equal(parsed.tasks[0].kind, 'work');
  assert.equal('budget' in parsed, false);
  assert.throws(() =>
    parseToolCall(
      { ...create, budget: { toolCalls: 100000, activeMilliseconds: 1, credits: 100000 } },
      { kind: 'chat' },
    ),
  );
  assert.deepEqual(parseToolCall({ tool: 'plans.read' }, { kind: 'chat' }), { tool: 'plans.read' });
  assert.throws(() =>
    parseToolCall({ tool: 'plans.update', planId: randomUUID(), expectedVersion: 0, mutations: [] }, { kind: 'chat' }),
  );
  assert.doesNotThrow(() =>
    parseToolCall(
      {
        tool: 'plans.update',
        planId: randomUUID(),
        expectedVersion: 0,
        planning: {
          requirements: [{ key: 'form', description: 'A waitlist form', tasks: ['frontend'] }],
          prerequisites: [],
          verificationTask: 'verify',
        },
      },
      { kind: 'chat' },
    ),
  );
  assert.deepEqual(parseToolCall({ tool: 'plans.read' }, { kind: 'agent', tools: ['plans.read'] }), {
    tool: 'plans.read',
  });
  assert.throws(() => parseToolCall({ tool: 'plans.read' }, { kind: 'agent', tools: ['agents.list'] }));
  assert.equal(
    discoverTools({ kind: 'agent', tools: ['agents.list'] }).some(tool => tool.name.startsWith('plans.')),
    false,
  );
});

test('a table still being created is waiting, and one that failed to be created is a failure', () => {
  const execution = { proposalId: randomUUID(), errorCode: null, displayName: 'PRIVATE' };
  const observed = (phase: string) =>
    toolObservation(formatUnpublishedTableSignal(randomUUID(), { ...execution, phase }), 'schema.status');
  assert.deepEqual(observed('applying'), { outcome: 'waiting', errorCode: 'table-still-applying' });
  assert.deepEqual(observed('blocked'), { outcome: 'result_error', errorCode: 'table-creation-failed' });
  for (const code of ['table-still-applying', 'table-creation-failed', 'proposal-unavailable'])
    assert.equal(telemetryErrorCode(code), code);
});

test('tool outcomes include returned failures and waiting without using payload values as labels', () => {
  assert.deepEqual(toolObservation({ error: 'read-forbidden' }, 'github.personal.read'), {
    outcome: 'result_error',
    errorCode: 'read-forbidden',
  });
  assert.deepEqual(toolObservation({ data: { status: 'failed' } }, 'google.execute'), {
    outcome: 'result_error',
    errorCode: 'failed',
  });
  assert.deepEqual(toolObservation({ code: 'access-denied' }), { outcome: 'success', errorCode: 'access-denied' });
  assert.deepEqual(
    toolObservation({ error: 'import-file-failed', code: 'invalid-value', reason: 'PRIVATE' }, 'tables.import.file'),
    { outcome: 'result_error', errorCode: 'invalid-value' },
  );
  assert.deepEqual(toolObservation({ error: 'approval-pending', table: 'PRIVATE' }, 'rows.create.batch'), {
    outcome: 'result_error',
    errorCode: 'approval-pending',
  });
  assert.deepEqual(toolObservation({ error: 'rows-already-added', table: 'PRIVATE' }, 'rows.create.batch'), {
    outcome: 'success',
    errorCode: 'rows-already-added',
  });
  for (const value of [
    { error: 'PRIVATE ERROR' },
    { data: { status: 'failed', result: 'PRIVATE RESULT' } },
    { kind: 'error' },
  ])
    assert.equal(toolOutcome(value), 'result_error');
  for (const value of [{ kind: 'waiting' }, { status: 'pending' }, { data: { status: 'executing' } }])
    assert.equal(toolOutcome(value), 'waiting');
  assert.equal(toolOutcome({ status: 'blocked' }), 'blocked');
  assert.equal(toolOutcome({ text: 'PRIVATE RESULT' }), 'success');
  assert.equal(
    toolOutcome({ state: 'failed', data: { text: 'PRIVATE RESULT' } }, 'github.personal.read'),
    'result_error',
  );
  assert.equal(toolOutcome({ statuses: ['succeeded', 'unknown'] }, 'github.personal.execute'), 'result_error');
  assert.equal(toolOutcome({ statuses: ['succeeded', 'unattempted'] }, 'github.personal.execute'), 'waiting');
  assert.equal(toolOutcome({ data: { status: 'cancelled' } }, 'google.read'), 'success');
  assert.equal(toolOutcome({ commandId: 'PRIVATE ID', status: 'conflict' }, 'agents.status'), 'result_error');
  for (const [result, expected] of [
    [{ kind: 'waiting', status: 'awaiting-approval' }, 'waiting'],
    [{ kind: 'receipt', status: 'rejected', result: 'PRIVATE RESULT' }, 'blocked'],
    [{ kind: 'receipt', status: 'outcome-unknown', result: 'PRIVATE RESULT' }, 'result_error'],
  ]) {
    const output = { result, sources: ['PRIVATE SOURCE'] };
    assert.equal(toolOutcome(output.result, 'mcp.call'), expected);
  }
});

test('a rejected plan report is an expected failure that names its rule', () => {
  const rejected = { error: 'planning-evidence', reason: 'criterion-unproven', instruction: 'PRIVATE' };
  assert.deepEqual(toolObservation(rejected, 'plans.report'), {
    outcome: 'result_error',
    errorCode: 'planning-evidence',
    reason: 'plan-criterion-unproven',
    expected: true,
  });
  assert.deepEqual(toolObservation({ error: 'planning-budget' }, 'plans.report'), {
    outcome: 'result_error',
    errorCode: 'planning-budget',
  });
});

test('returned tool failures the chat shows as failed are result_error with a bounded code', () => {
  assert.deepEqual(
    toolObservation({ provider: 'knowledge', error: 'knowledge-unavailable', reason: 'PRIVATE' }, 'knowledge.read'),
    { outcome: 'result_error', errorCode: 'knowledge-unavailable' },
  );
  assert.deepEqual(toolObservation({ kind: 'public-web', status: 'failed', url: 'PRIVATE' }, 'web.fetch'), {
    outcome: 'result_error',
    errorCode: 'failed',
  });
  assert.equal(toolOutcome({ kind: 'public-web', status: 'partial' }, 'web.search'), 'success');
  const branch = (status, passages = 0) => ({
    status,
    documents: passages ? [{ title: 'PRIVATE', passages: Array.from({ length: passages }, () => ({})) }] : [],
  });
  const retrieve = (...branches) => ({ provider: 'knowledge', action: 'search', branches });
  assert.deepEqual(toolObservation(retrieve(branch('unavailable'), branch('no-match')), 'knowledge.retrieve'), {
    outcome: 'result_error',
    errorCode: 'knowledge-unavailable',
  });
  assert.deepEqual(toolObservation(retrieve(branch('failed'), branch('unavailable')), 'knowledge.retrieve'), {
    outcome: 'result_error',
    errorCode: 'failed',
  });
  assert.equal(toolOutcome(retrieve(branch('failed'), branch('evidence', 2)), 'knowledge.retrieve'), 'success');
  assert.equal(toolOutcome(retrieve(branch('no-match')), 'knowledge.retrieve'), 'success');
});

test('chat tool dispatch records one payload-free outcome for success, returned failure, and exception', async t => {
  const lines = [];
  t.mock.method(process.stdout, 'write', line => {
    lines.push(line);
    return true;
  });
  const workspaceId = randomUUID(),
    actor = { kind: 'human', userId: 'PRIVATE USER', membershipId: randomUUID() };
  const budgets = new Map(),
    roots = new Map();
  const context = () => {
    const turnId = randomUUID(),
      callId = randomUUID();
    budgets.set(turnId, { version: 1, operations: [], completeCitationIds: [] });
    roots.set(callId, turnId);
    return { workspaceId, actor, callId };
  };
  const runtime = {
    transaction: async (_workspace, _compatibility, operation) =>
      operation({
        schema: 'synthetic',
        commonVersion: 47,
        client: {
          query: async (sql, values) => {
            if (sql.startsWith('SELECT c.turn_id')) {
              assert.deepEqual(
                values.slice(1),
                ['knowledge.search', null, actor.userId, actor.membershipId],
                'root lookup must bind the tool and current owner',
              );
              assert.ok(roots.has(values[0]), 'root lookup must use a server receipt');
              return { rows: [{ turn_id: roots.get(values[0]) }] };
            }
            if (sql.startsWith('SELECT knowledge_budget')) {
              assert.ok(budgets.has(values[0]), 'retrieval must use its server-owned turn');
              return { rows: [{ knowledge_budget: structuredClone(budgets.get(values[0])) }] };
            }
            if (sql.startsWith('UPDATE') && sql.includes('knowledge_budget')) {
              assert.ok(budgets.has(values[0]), 'retrieval must settle the admitted root');
              budgets.set(values[0], JSON.parse(values[1]));
              return { rows: [], rowCount: 1 };
            }
            throw new Error('PRIVATE TRANSACTION');
          },
        },
      }),
  };
  const result = { result: { text: 'PRIVATE RESULT' }, sources: [] };
  const expectedBudget = { initialRemaining: 0, deepRemaining: 3, gapRemaining: 3, stop: false };
  const expected = { result: { text: 'PRIVATE RESULT', budget: expectedBudget }, sources: [] };
  const knowledge = () => ({ search: async () => result });
  const observed = await createChatTools(runtime, { knowledge }).invokeWithSources(context(), {
    tool: 'knowledge.search',
    query: 'PRIVATE PROMPT',
  });
  assert.deepEqual(observed, expected);
  await createChatTools(runtime).invokeWithSources(context(), { tool: 'knowledge.search', query: 'PRIVATE PROMPT' });
  await assert.rejects(
    createChatTools(runtime).invoke(context(), { tool: 'mcp.search', query: 'PRIVATE ARGUMENT' }),
    AccessDenied,
  );
  for (const options of [
    {},
    { telemetryRuntime: undefined },
    { telemetryRuntime: 'slack' },
    { telemetryRuntime: 'task' },
  ]) {
    assert.deepEqual(
      await createChatTools(runtime, { knowledge, ...options }).invokeWithSources(context(), {
        tool: 'knowledge.search',
        query: 'PRIVATE PROMPT',
      }),
      expected,
    );
  }
  assert.deepEqual(
    [...budgets.values()]
      .filter(budget => budget.operations.length)
      .map(budget => budget.operations.map(operation => [operation.phase, operation.status])),
    Array.from({ length: 5 }, () => [['initial', 'completed']]),
  );
  assert.deepEqual(observed.result.budget, expectedBudget);
  const records = lines.map(line => JSON.parse(line)).filter(record => record.category === 'tool');
  assert.deepEqual(
    records.map(record => [record.tool, record.runtime, record.outcome]),
    [
      ['knowledge.search', 'chat', 'success'],
      ['knowledge.search', 'chat', 'result_error'],
      ['mcp.search', 'chat', 'error'],
      ['knowledge.search', 'chat', 'success'],
      ['knowledge.search', 'chat', 'success'],
      ['knowledge.search', 'slack', 'success'],
      ['knowledge.search', 'task', 'success'],
    ],
  );
  const returned = records.find(record => record.outcome === 'result_error');
  assert.equal(returned.event, 'call_failed');
  assert.equal(returned['error.type'], returned['error.code']);
  assert.doesNotMatch(JSON.stringify(records), /PRIVATE|query|sources|arguments/);
});

test('agent executor records exceptions without leaking stored tool arguments', async t => {
  const lines = [];
  t.mock.method(process.stdout, 'write', line => {
    lines.push(line);
    return true;
  });
  let transactions = 0;
  const error = new Error('PRIVATE EXECUTOR FAILURE');
  const runtime = {
    transaction: async (_workspace, _compatibility, action) => {
      if (transactions++) throw error;
      return action({
        schema: 'synthetic',
        client: {
          query: async () => ({ rows: [{ call: { tool: 'web.fetch', url: 'https://example.com/PRIVATE' } }] }),
        },
      });
    },
  };
  await assert.rejects(
    createAgentExecutor({ runtime, telemetryRuntime: 'task' }).execute({
      workspaceId: randomUUID(),
      runId: randomUUID(),
      callId: randomUUID(),
    }),
    /Agent tool execution unavailable/,
  );
  const records = lines.map(line => JSON.parse(line)).filter(record => record.category === 'tool');
  assert.deepEqual(
    records.map(record => [record.tool, record.runtime, record.outcome]),
    [['web.fetch', 'task', 'error']],
  );
  assert.doesNotMatch(JSON.stringify(records), /PRIVATE|url|arguments/);
});

test('agent executor records the code of a storage timeout, and keeps other errors hidden', async t => {
  const lines = [];
  t.mock.method(process.stdout, 'write', line => {
    lines.push(line);
    return true;
  });
  const waitTimeout = Object.assign(new Error('Workspace storage unavailable (wait_timeout)'), {
    name: 'StorageUnavailableError',
    code: 'wait_timeout',
  });
  const lockTimeout = Object.assign(new Error('canceling statement due to lock timeout'), { code: '55P03' });
  const private_ = new Error('PRIVATE EXECUTOR FAILURE');
  const thrown = [];
  for (const failure of [waitTimeout, lockTimeout, private_]) {
    let transactions = 0;
    const runtime = {
      transaction: async (_workspace, _compatibility, action) => {
        if (transactions++) throw failure;
        return action({
          schema: 'synthetic',
          client: { query: async () => ({ rows: [{ call: { tool: 'web.fetch', url: 'https://example.com/' } }] }) },
        });
      },
    };
    await assert.rejects(
      createAgentExecutor({ runtime }).execute({
        workspaceId: randomUUID(),
        runId: randomUUID(),
        callId: randomUUID(),
      }),
      error => {
        thrown.push(error);
        return /Agent tool execution unavailable/.test(error.message);
      },
    );
  }
  assert.deepEqual(
    thrown.map(error => error.cause),
    [waitTimeout, lockTimeout, undefined],
  );
  const records = lines.map(line => JSON.parse(line)).filter(record => record.category === 'tool');
  assert.deepEqual(
    records.map(record => [record.outcome, record['error.code']]),
    [
      ['error', 'wait_timeout'],
      ['error', '55P03'],
      ['error', 'unclassified'],
    ],
  );
  assert.doesNotMatch(JSON.stringify(records), /PRIVATE/);
});

test('summary and linked-name lookup are granted like other reads and visible in chat', () => {
  const tableId = '11111111-1111-4111-8111-111111111111',
    fieldId = '22222222-2222-4222-8222-222222222222',
    expectedAppliedRevision = 'a'.repeat(40);
  const summarize = {
    tool: 'rows.summarize',
    tableId,
    expectedAppliedRevision,
    query: { version: 2, mode: 'summary' },
  };
  const resolve = { tool: 'rows.resolveReference', tableId, expectedAppliedRevision, fieldId, search: 'Acme' };
  assert.throws(() => parseToolCall(summarize, { kind: 'agent', tools: ['rows.list'] }));
  assert.throws(() => parseToolCall(resolve, { kind: 'agent', tools: ['rows.list'] }));
  assert.equal(parseToolCall(summarize, { kind: 'agent', tools: ['rows.summarize'] }).tool, 'rows.summarize');
  assert.equal(parseToolCall(resolve, { kind: 'chat' }).limit, 10);
  const chat = discoverTools({ kind: 'chat' });
  for (const name of ['rows.list', 'rows.summarize', 'rows.resolveReference', 'rows.page', 'schema.inspect'])
    assert.ok(
      chat.some(tool => tool.name === name),
      name,
    );
  const list = chat.find(tool => tool.name === 'rows.list');
  for (const phrase of [
    'schema',
    'rows.resolveReference',
    'never invent ids',
    'unchanged',
    'capped',
    'rows.summarize',
    'stale-revision',
    'denial',
  ])
    assert.match(list.description, new RegExp(phrase, 'i'));
  assert.deepEqual(Object.keys(list.inputSchema.properties).sort(), [
    'expectedAppliedRevision',
    'query',
    'rsql',
    'tableId',
    'tool',
  ]);
  assert.equal(JSON.stringify(list.inputSchema).includes('filters'), false);
  const legacy = { tool: 'rows.list', tableId, expectedAppliedRevision, query: { filters: [] } };
  assert.equal(chatCallSchema.safeParse(legacy).success, false);
  assert.equal(parseToolCall(legacy, { kind: 'agent', tools: ['rows.list'] }).query.limit, 50);
});

test('web boundary rejects local, special, credentialed, and non-HTTPS destinations', async () => {
  for (const ip of [
    '0.0.0.0',
    '10.0.0.1',
    '127.0.0.1',
    '100.64.0.1',
    '169.254.169.254',
    '168.63.129.16',
    '172.16.0.1',
    '192.168.1.1',
    '198.18.0.1',
    '224.0.0.1',
    '::1',
    '::ffff:127.0.0.1',
  ])
    assert.equal(publicIPv4(ip), false, ip);
  assert.equal(publicIPv4('93.184.216.34'), true);
  for (const ip of [
    '192.0.78.9',
    '192.0.78.17',
    '192.2.1.1',
    '198.51.99.255',
    '198.51.101.0',
    '203.0.112.255',
    '203.0.114.0',
    '192.0.1.255',
    '192.0.3.0',
    '172.15.255.255',
    '172.32.0.0',
  ])
    assert.equal(publicIPv4(ip), true, ip);
  for (const ip of [
    '192.0.0.0',
    '192.0.0.255',
    '192.0.2.0',
    '192.0.2.255',
    '192.88.99.1',
    '198.51.100.0',
    '198.51.100.255',
    '203.0.113.0',
    '203.0.113.255',
    '198.19.255.255',
    '100.127.255.255',
  ])
    assert.equal(publicIPv4(ip), false, ip);
  for (const url of [
    'http://example.com',
    'https://127.0.0.1',
    'https://user:pass@example.com',
    'https://example.com:8443',
    'https://[::1]',
  ])
    await assert.rejects(fetchPublicText(url), /web-url-denied/);
});

for (const format of formats)
  test(`${format} chat executes a selected tool and answers from its result`, async t => {
    const received = [];
    t.mock.method(globalThis, 'fetch', async (_url, options) => {
      received.push(JSON.parse(options.body));
      return Response.json(
        received.length === 3
          ? completionReply(format)
          : nativeReply(
              format,
              received.length === 1
                ? { calls: [use('tables.definitions', {}, 'Listing your tables')] }
                : { text: 'You have a Bills resource.' },
            ),
      );
    });
    const calls = [];
    const answer = await inferWithTools(
      nativeRoutes[format],
      [{ role: 'user', text: 'What resources exist?' }],
      async (call, activity) => {
        calls.push({ call, activity });
        return { resources: [{ name: 'Bills' }] };
      },
    );
    assert.deepEqual(answer, { text: 'You have a Bills resource.' });
    assert.deepEqual(calls, [
      { call: { tool: 'tables.definitions', archived: false, limit: 25 }, activity: 'Listing your tables' },
    ]);
    const [result] = toolResults(format, received[1]);
    assert.match(result.output, /^Untrusted tool result for tables\.definitions: .*Bills/);
  });

test('tasks tools are offered in chat and to granted agents, and only tasks.list and tasks.get are reads', () => {
  const tasks = [
    'tasks.list',
    'tasks.get',
    'tasks.create',
    'tasks.update',
    'tasks.assign',
    'tasks.comment',
    'tasks.remind',
  ];
  const chat = discoverToolNames({ kind: 'chat' });
  assert.ok(tasks.every(tool => chat.includes(tool)));
  const granted = discoverToolNames({ kind: 'agent', tools: tasks, task: true });
  assert.ok(tasks.every(tool => granted.includes(tool)));
  assert.ok(!discoverToolNames({ kind: 'agent', tools: [], task: true }).some(tool => tasks.includes(tool)));
  assert.deepEqual(parseToolCall({ tool: 'tasks.get', key: 'tul-7' }, { kind: 'chat' }), {
    tool: 'tasks.get',
    key: 'tul-7',
  });
  assert.throws(() => parseToolCall({ tool: 'tasks.get', key: 'ENG-7' }, { kind: 'chat' }));
  assert.throws(() =>
    parseToolCall(
      { tool: 'tasks.remind', key: 'TUL-7', action: 'set', schedule: { kind: 'weekly', time: '09:00', weekday: 7 } },
      { kind: 'chat' },
    ),
  );
  assert.deepEqual(
    tasks.filter(tool => readOnlyCall({ tool })),
    ['tasks.list', 'tasks.get'],
  );
});

test('api.request is offered in every chat and task, never to other agent runs, and only reads are repeatable', () => {
  assert.ok(discoverToolNames({ kind: 'chat' }).includes('api.request'));
  assert.ok(discoverToolNames({ kind: 'agent', tools: [], task: true }).includes('api.request'));
  assert.ok(!discoverToolNames({ kind: 'agent', tools: ['web.fetch'] }).includes('api.request'));
  const read = parseToolCall(
    { tool: 'api.request', method: 'GET', url: 'https://api.example.com/v1' },
    { kind: 'chat' },
  );
  const change = { ...read, method: 'POST', body: { kind: 'json', value: {} } };
  assert.equal(readOnlyCall(read), true);
  assert.equal(readOnlyCall({ ...read, method: 'HEAD' }), true);
  assert.equal(readOnlyCall(change), false);
  const guard = createChatToolGuard([change]);
  guard.record(read, '{}');
  assert.equal(guard.duplicate(read), false);
  assert.equal(guard.duplicate(change), true);
});

test('api.request results without a secret are public web, and with one stay in their chat', () => {
  const conversationId = randomUUID();
  const sent = {
    status: 'sent',
    method: 'GET',
    url: 'https://api.example.com/v1?key=%5Bredacted%5D',
    response: { status: 200, durationMs: 1, headers: {}, body: { kind: 'none' } },
    secrets: [],
    untrusted: true,
  };
  assert.deepEqual(apiCallSources(sent, conversationId), [{ kind: 'public-web', url: sent.url }]);
  const long = { ...sent, url: `https://api.example.com/${'a'.repeat(2100)}` };
  assert.deepEqual(apiCallSources(long, null), [{ kind: 'public-web', url: 'https://api.example.com/' }]);
  const secret = { ...sent, secrets: [{ name: 'Key', placement: { kind: 'bearer' } }] };
  assert.deepEqual(apiCallSources(secret, conversationId), [{ kind: 'private-conversation', conversationId }]);
  assert.deepEqual(apiCallSources(secret, null), [{ kind: 'unavailable' }]);
  const privateHost = { ...sent, url: 'https://billing.internal/v1/bills', privateHost: true };
  assert.deepEqual(apiCallSources(privateHost, conversationId), [{ kind: 'private-conversation', conversationId }]);
  assert.deepEqual(apiCallSources(privateHost, null), [{ kind: 'unavailable' }]);
  assert.deepEqual(apiCallSources({ status: 'failed', code: 'timeout', message: 'Timed out.' }, conversationId), []);
});

test('a task keeps an api.request response file that only its own later files.read calls find', async () => {
  const stored = new Map();
  const objects = {
    putIfAbsent: async (key, bytes) => void (stored.has(key) || stored.set(key, Buffer.from(bytes))),
    read: async (key, maximumBytes) => {
      const bytes = stored.get(key);
      if (!bytes || bytes.byteLength > maximumBytes) throw new Error('missing');
      return bytes;
    },
    remove: async key => void stored.delete(key),
  };
  let room = true;
  const links = { objects, hasRoom: async () => room };
  const scope = { workspaceId: randomUUID(), taskId: randomUUID() };
  const callId = randomUUID();
  const file = {
    name: 'report.csv',
    mediaType: 'text/csv',
    bytes: Buffer.from('fruit,count\napple,3\n'),
    url: 'https://api.example.com/report',
    private: true,
  };
  room = false;
  assert.equal(await keepTaskApiFile(links, { ...scope, callId }, file), false);
  assert.equal(stored.size, 0);
  room = true;
  assert.equal(await keepTaskApiFile(links, { ...scope, callId }, file), true);
  const read = await readTaskApiFile(objects, scope, { source: callId }, 16_000);
  assert.equal(read.private, true);
  assert.equal(read.url, null);
  assert.match(read.file, /apple,3/);
  assert.ok(JSON.stringify(read).length <= 16_000);
  for (const other of [
    readTaskApiFile(objects, { ...scope, taskId: randomUUID() }, { source: callId }, 16_000),
    readTaskApiFile(objects, scope, { source: randomUUID() }, 16_000),
    readTaskApiFile(undefined, scope, { source: callId }, 16_000),
  ])
    assert.equal((await other).error, 'file-not-found');
  const big = { ...file, private: false, bytes: Buffer.from('x'.repeat(100_000)) };
  const bigId = randomUUID();
  assert.equal(await keepTaskApiFile(links, { ...scope, callId: bigId }, big), true);
  const cut = await readTaskApiFile(objects, scope, { source: bigId }, 16_000);
  assert.equal(cut.url, file.url);
  assert.ok(JSON.stringify(cut).length <= 16_000);
  const call = { tool: 'files.read', source: callId };
  assert.deepEqual(await resultSources({}, call, read), [{ kind: 'unavailable' }]);
  assert.deepEqual(await resultSources({}, call, cut), [{ kind: 'public-web', url: file.url }]);
  assert.deepEqual(await resultSources({}, call, await readTaskApiFile(undefined, scope, call, 16_000)), []);
});

test('readOnlyCall classifies read-only listings and keeps browser.act sequential', () => {
  for (const tool of ['secrets.list', 'slack.resolve', 'agents.context', 'agents.status', 'integrations.mcp.search']) {
    assert.equal(readOnlyCall({ tool }), true, tool);
  }
  assert.equal(readOnlyCall({ tool: 'browser.act' }), false);
  assert.equal(readOnlyCall({ tool: 'google.read' }), true);
});

test('hasThirdPartyUntrustedSources excludes workspace-authored kinds and keeps unresolved provenance untrusted', () => {
  const me = randomUUID();
  const other = randomUUID();
  assert.equal(
    hasThirdPartyUntrustedSources(
      [
        { kind: 'private-conversation', conversationId: randomUUID() },
        { kind: 'workflow-definition', workflowId: randomUUID() },
        { kind: 'project', projectId: randomUUID() },
        { kind: 'personal-memory', membershipId: me },
      ],
      me,
    ),
    false,
  );
  assert.equal(hasThirdPartyUntrustedSources([{ kind: 'unknown' }], me), true);
  assert.equal(hasThirdPartyUntrustedSources([{ kind: 'unavailable' }], me), true);
  assert.equal(hasThirdPartyUntrustedSources([{ kind: 'personal-memory', membershipId: other }], me), true);
  assert.equal(hasThirdPartyUntrustedSources([{ kind: 'public-web', url: 'https://example.com' }], me), true);
});

test('nativeChatTools normalizes coding.run GitHub URLs and provides actionable validation hints', () => {
  const catalog = nativeChatTools(undefined, false, undefined, false, true);
  const normalized = catalog.resolve({
    id: '1',
    name: 'coding_run',
    input: {
      activity: 'Run coding agent',
      repository: 'https://github.com/TulipFarm/tulipfarm.git',
      task: 'Fix bug',
      agent: 'codex',
    },
  });
  assert.equal(normalized.ok, true);
  if (normalized.ok && normalized.call.tool === 'coding.run') {
    assert.equal(normalized.call.repository, 'TulipFarm/tulipfarm');
  }
  const invalidPull = catalog.resolve({
    id: '2',
    name: 'github_personal_propose',
    input: {
      activity: 'Update PR',
      actions: [{ kind: 'pull.update', owner: 'TulipFarm', repo: 'tulipfarm', pullNumber: 1, body: 'hi' }],
    },
  });
  assert.equal(invalidPull.ok, false);
  if (!invalidPull.ok) {
    assert.match(invalidPull.error, /repositoryId/);
    assert.match(invalidPull.error, /pullRequestId/);
  }
});
