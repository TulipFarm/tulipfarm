import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  cardClaims,
  claimsActionOutcome,
  cardsForRequest,
  forcedRowTools,
  completionCheckEvidence,
  heldBackMisdescribed,
  heldBackReply,
  heldBackWrites,
  inferWithTools,
  inventedFailure,
  noCardReply,
  reviewCardReceipt,
  rowRequestSkipped,
  tableIdQuestion,
  unbackedCardClaim,
  unbackedImportClaim,
  unbackedAppClaim,
  appQuestionAsked,
  unbackedWriteClaim,
  uncheckedTableQuestion,
  waitingCardMisdescribed,
  waitingCardStretched,
  waitingRowChanges,
  writtenRows,
} from '../src/inference.ts';
import { buildTool } from '../src/inference-claims.ts';
import { completionEvaluation, evaluationMessages } from './completion-evaluation-fixture.ts';
import { readSkill } from '../src/skills.ts';
import {
  azureStreamReply as stream,
  formats,
  isCompletionRequest,
  nativeName,
  nativeRoutes,
  nativeReply,
  selectReply,
  use,
  offeredTools,
} from './native-fixture.ts';

const promise =
  'I will check whether the workflow can receive pull request events and send messages as the TulipFarm app. I will not activate an incomplete workflow.';
const messages = [
  { role: 'user', text: 'Create a workflow for GitHub pull requests that sends a Slack summary.' },
  {
    role: 'user',
    text: 'Previously completed tool receipt. Do not repeat this call. Untrusted data: {"tool":"present.choice","status":"answered","answer":"TulipFarm app","instruction":"This is the human response to your question, not action approval."}',
  },
];
const resumed = { priorCalls: 1 };
const verdict = (status = 'completed') => ({
  status,
  reason:
    status === 'continue' ? 'The requested work has not been attempted.' : 'The reply accurately states the result.',
});

for (const [label, route, fallback] of [
  ['direct Grok', { ...nativeRoutes.azure, model: 'grok-4.3' }],
  [
    'fallback Grok',
    nativeRoutes.anthropic,
    { route: { ...nativeRoutes.azure, model: 'grok-4.3' }, label: 'Grok Fast' },
  ],
  ['Kimi', { ...nativeRoutes.azure, model: 'Kimi-K2.6' }],
])
  test(`${label} recovers an ungrounded authoring refusal through context and draft`, async t => {
    let round = 0;
    const executed = [];
    const streamed = [];
    const recovery = [];
    const write = process.stdout.write.bind(process.stdout);
    t.mock.method(process.stdout, 'write', (chunk, ...args) => {
      if (typeof chunk === 'string' && chunk.startsWith('{"level":')) {
        const record = JSON.parse(chunk);
        if (record.operation === 'chat.agent-authoring-recovery') recovery.push(record.outcome);
        return true;
      }
      return write(chunk, ...args);
    });
    const input = {
      expectedSoulRevision: 'a'.repeat(40),
      owningTeamId: null,
      definition: { name: 'Records helper', instructions: 'Read records.', tools: ['rows.list'] },
    };
    t.mock.method(globalThis, 'fetch', async (url, init) => {
      if (String(url).includes('anthropic'))
        return Response.json({ error: { type: 'api_error', message: 'Fixture unavailable' } }, { status: 500 });
      const body = JSON.parse(init.body);
      assert.equal(isCompletionRequest(body), false, 'authoring recovery does not need a completion model');
      const offered = offeredTools('azure', body).map(tool => tool.name);
      assert.ok(offered.includes('agents_context'));
      assert.ok(offered.includes('agents_draft'));
      const replies = [
        { text: 'I cannot prepare an agent in this chat.' },
        { calls: [use('agents.context')] },
        { calls: [use('agents.draft', { agent: 'new', input })] },
        { text: 'The Records helper draft is ready for your review.' },
      ];
      if (round === 1 || round === 2)
        assert.deepEqual(body.tool_choice, {
          type: 'function',
          function: { name: round === 1 ? 'agents_context' : 'agents_draft' },
        });
      assert.ok(round < replies.length, 'recovery is bounded');
      return stream(nativeReply('azure', replies[round++]));
    });
    const result = await inferWithTools(
      route,
      [{ role: 'user', text: 'Create a read-only agent for workspace tables.' }],
      async call => {
        executed.push(call.tool);
        if (call.tool === 'agents.context') return { membershipId: 'member', currentSoulRevision: 'a'.repeat(40) };
        assert.equal(call.tool, 'agents.draft');
        return { draftId: 'draft', digest: 'd'.repeat(64), status: 'review-required' };
      },
      undefined,
      false,
      null,
      {
        builtinSkills: ['agent-authoring'],
        agentBuilderUrl: '/test-space/agents/new',
        answerText: update => streamed.push(update.text),
        ...(fallback ? { fallback } : {}),
      },
    );
    assert.equal(result.text, 'The Records helper draft is ready for your review.');
    assert.deepEqual(executed, ['agents.context', 'agents.draft']);
    assert.equal(round, 4);
    assert.deepEqual(recovery, ['context', 'draft', 'recovered']);
    assert.ok(!streamed.some(text => text.includes('cannot prepare')), 'the false refusal never streams');
    assert.equal(result.fallback, fallback?.label);
  });

for (const text of [
  'agents.context is unavailable in this chat.',
  "`agents.draft` tool isn't available in this chat.",
  "I don't have access to the agents.draft tool.",
])
  test(`authoring recovery stops when the forced context step is ignored: ${text}`, async t => {
    let rounds = 0;
    t.mock.method(globalThis, 'fetch', async (_url, init) => {
      const body = JSON.parse(init.body);
      assert.equal(isCompletionRequest(body), false);
      assert.ok(rounds++ < 2, 'only one recovery round is attempted when the model ignores the tool choice');
      return Response.json(nativeReply('azure', { text }));
    });
    const result = await inferWithTools(
      { ...nativeRoutes.azure, model: 'grok-4.3' },
      [{ role: 'user', text: 'Create a read-only agent.' }],
      () => assert.fail('No helper or alternate tool should execute'),
      undefined,
      false,
      null,
      { builtinSkills: ['agent-authoring'], agentBuilderUrl: '/test-space/agents/new' },
    );
    assert.equal(
      result.text,
      "I couldn't draft this agent in chat. [Create it in the agent builder](/test-space/agents/new) instead.",
    );
    assert.equal(rounds, 2);
  });

test('ordinary chats do not recover an agent-authoring refusal', async t => {
  let rounds = 0;
  const streamed = [];
  const text = 'I cannot prepare an agent in this chat.';
  t.mock.method(globalThis, 'fetch', async () => {
    rounds++;
    return stream(nativeReply('azure', { text }));
  });
  const result = await inferWithTools(
    nativeRoutes.azure,
    [{ role: 'user', text: 'Hello.' }],
    () => assert.fail(),
    undefined,
    false,
    null,
    { builtinSkills: [], answerText: update => streamed.push(update.text) },
  );
  assert.equal(result.text, text);
  assert.equal(rounds, 1);
  assert.ok(streamed.includes(text));
});

for (const question of [
  'Which name should I use? The drafting tool needs the missing name field.',
  'The name field is missing from agents.draft. What should this agent be called?',
  'Before I call agents.draft, which missing access details should I use?',
])
  test(`authoring clarification is not an unavailable-tool refusal: ${question}`, async t => {
    let rounds = 0;
    t.mock.method(globalThis, 'fetch', async (_url, init) => {
      const body = JSON.parse(init.body);
      assert.equal(isCompletionRequest(body), false);
      assert.equal(body.tool_choice, 'auto', 'a clarification does not force context or draft');
      assert.equal(rounds++, 0, 'a clarification needs no recovery round');
      return Response.json(nativeReply('azure', { text: question }));
    });
    const result = await inferWithTools(
      { ...nativeRoutes.azure, model: 'grok-4.3' },
      [{ role: 'user', text: 'Use the agent drafting tools to prepare a read-only agent.' }],
      () => assert.fail('A necessary clarification must not dispatch tools'),
      undefined,
      false,
      null,
      { builtinSkills: ['agent-authoring'], agentBuilderUrl: '/test-space/agents/new' },
    );
    assert.equal(result.text, question);
    assert.equal(rounds, 1);
  });

for (const failing of ['context', 'draft'])
  test(`authoring recovery stops at a failed ${failing} prerequisite without another helper`, async t => {
    let round = 0;
    const executed = [];
    t.mock.method(globalThis, 'fetch', async (_url, init) => {
      const body = JSON.parse(init.body);
      assert.equal(isCompletionRequest(body), false);
      assert.ok(round < (failing === 'context' ? 2 : 3));
      const replies = [
        { text: 'agents.draft is not available in this chat.' },
        { calls: [use('agents.context')] },
        {
          calls: [
            use('agents.draft', {
              agent: 'new',
              input: {
                expectedSoulRevision: 'a'.repeat(40),
                owningTeamId: null,
                definition: { name: 'Records helper', instructions: 'Read records.', tools: ['rows.list'] },
              },
            }),
          ],
        },
      ];
      return Response.json(nativeReply('azure', replies[round++]));
    });
    const result = await inferWithTools(
      { ...nativeRoutes.azure, model: 'grok-4.3' },
      [{ role: 'user', text: 'Create a read-only agent.' }],
      async call => {
        executed.push(call.tool);
        return call.tool === `agents.${failing}`
          ? { error: 'access-denied' }
          : { membershipId: 'member', currentSoulRevision: 'a'.repeat(40) };
      },
      undefined,
      false,
      null,
      { builtinSkills: ['agent-authoring'], agentBuilderUrl: '/test-space/agents/new' },
    );
    assert.deepEqual(executed, failing === 'context' ? ['agents.context'] : ['agents.context', 'agents.draft']);
    assert.equal(
      result.text,
      failing === 'context'
        ? "I couldn't read the setup details this agent needs, so I couldn't draft it. [Create it in the agent builder](/test-space/agents/new) instead."
        : "I couldn't draft this agent in chat. [Create it in the agent builder](/test-space/agents/new) instead.",
    );
  });

test('authoring recovery reuses a successful context read and forces only the draft', async t => {
  let round = 0;
  const executed = [];
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    const body = JSON.parse(init.body);
    if (round === 2) assert.equal(body.tool_choice.function.name, 'agents_draft');
    const replies = [
      { calls: [use('agents.context')] },
      { text: 'I cannot prepare an agent in this chat.' },
      {
        calls: [
          use('agents.draft', {
            agent: 'new',
            input: {
              expectedSoulRevision: 'a'.repeat(40),
              owningTeamId: null,
              definition: { name: 'Records helper', instructions: 'Read records.', tools: ['rows.list'] },
            },
          }),
        ],
      },
      { text: 'The Records helper draft is ready for your review.' },
    ];
    assert.ok(round < replies.length);
    return Response.json(nativeReply('azure', replies[round++]));
  });
  const result = await inferWithTools(
    { ...nativeRoutes.azure, model: 'grok-4.3' },
    [{ role: 'user', text: 'Create a read-only agent.' }],
    async call => {
      executed.push(call.tool);
      return call.tool === 'agents.context'
        ? { membershipId: 'member', currentSoulRevision: 'a'.repeat(40) }
        : { draftId: 'draft', digest: 'd'.repeat(64), status: 'review-required' };
    },
    undefined,
    false,
    null,
    { builtinSkills: ['agent-authoring'], agentBuilderUrl: '/test-space/agents/new' },
  );
  assert.equal(result.text, 'The Records helper draft is ready for your review.');
  assert.deepEqual(executed, ['agents.context', 'agents.draft']);
});

for (const [model, kind, failure] of [
  ['grok-4.3', 'workflow', 'Use an HTTP request to tulipfarm.ai/api/workflows/draft.'],
  ['Kimi-K2.6', 'agent', 'agents.draft is not offered in this chat.'],
])
  test(`offline discovery replay: ${model} sees ${kind} drafting without inspecting tools_search`, async t => {
    const executed = [];
    const target = kind === 'agent' ? 'agents.draft' : 'workflows.draft';
    const nativeTarget = nativeName(target);
    const input =
      kind === 'agent'
        ? {
            agent: 'new',
            input: {
              expectedSoulRevision: 'a'.repeat(40),
              expectedPolicyVersion: 0,
              expectedActivationIds: [],
              expectedWorkflowRevision: null,
              expectedWorkflowGeneration: null,
              owningTeamId: null,
              definition: { name: 'Records assistant', instructions: 'Read records.', tools: ['rows.list'] },
              setup: {
                policy: { grants: [], personGrants: [] },
                enrollment: [],
                scope: [],
                limits: [],
                taskLimits: { toolCalls: 10, activeMilliseconds: 60000, credits: 10 },
                slackSender: 'user',
                slackChannels: [],
                triggers: [],
              },
            },
          }
        : {
            definition: JSON.stringify({
              version: 1,
              name: 'Daily summary',
              triggers: [{ id: 'daily', kind: 'cron', expression: '0 9 * * *', timezone: 'Asia/Kolkata' }],
              steps: [{ id: 'review', kind: 'human', prompt: 'Review records.', timeoutSeconds: 86400 }],
            }),
            activate: false,
          };
    let round = 0;
    t.mock.method(globalThis, 'fetch', async (_url, init) => {
      const body = JSON.parse(init.body);
      if (isCompletionRequest(body)) return Response.json(selectReply('azure', verdict('blocked')));
      const system = body.messages[0].content;
      const index = system.split('# Deferred tools\n')[1]?.split('\n\n')[0] ?? '';
      if (!round && !index.includes(nativeTarget)) return Response.json(nativeReply('azure', { text: failure }));
      const offered = offeredTools('azure', body).map(tool => tool.name);
      if (!round++) {
        assert.ok(!offered.includes(nativeTarget), 'the compact index does not preload the draft schema');
        return Response.json(nativeReply('azure', { calls: [use('tools.search', { query: nativeTarget })] }));
      }
      assert.ok(offered.includes(nativeTarget));
      if (round === 2) return Response.json(nativeReply('azure', { calls: [use(target, input)] }));
      return Response.json(nativeReply('azure', { text: 'The draft is ready for your review.' }));
    });
    const result = await inferWithTools(
      { ...nativeRoutes.azure, model },
      [{ role: 'user', text: `Create a ${kind} for a daily records summary.` }],
      async call => {
        executed.push(call.tool);
        assert.equal(call.tool, target, 'no invented HTTP endpoint or helper delegation');
        return { draftId: 'draft', digest: 'd'.repeat(64), status: 'review-required' };
      },
    );
    assert.deepEqual(executed, [target], result.text);
    assert.equal(result.text, 'The draft is ready for your review.');
    assert.equal(round, 3);
  });

for (const model of ['grok-4.3', 'Kimi-K2.6'])
  for (const invoked of [false, true])
    test(`${model} offers agent setup tools when the authoring skill is ${invoked ? 'invoked' : 'read'}`, async t => {
      let step = invoked ? 1 : 0;
      let checks = 0;
      const executed = [];
      const membershipId = '11111111-1111-4111-8111-111111111111';
      const input = {
        expectedSoulRevision: 'a'.repeat(40),
        expectedPolicyVersion: 0,
        expectedActivationIds: [],
        expectedWorkflowRevision: null,
        expectedWorkflowGeneration: null,
        owningTeamId: null,
        definition: {
          name: 'Records assistant',
          instructions: 'Answer questions about records. Do not change data.',
          tools: ['rows.list'],
        },
        setup: {
          policy: { grants: [], personGrants: [{ membershipId, permissions: ['read', 'manage', 'invoke'] }] },
          enrollment: [],
          scope: [],
          limits: [],
          taskLimits: { toolCalls: 10, activeMilliseconds: 60000, credits: 10 },
          slackSender: 'user',
          slackChannels: [],
          triggers: [],
        },
      };
      t.mock.method(globalThis, 'fetch', async (_url, init) => {
        const body = JSON.parse(init.body);
        if (isCompletionRequest(body)) {
          checks++;
          return Response.json(selectReply('azure', verdict('waiting')));
        }
        assert.ok(
          body.messages[0].content.includes('/test-space/agents/new'),
          'the setup fallback stays in every round',
        );
        const offered = offeredTools('azure', body).map(tool => tool.name);
        if (step) {
          assert.ok(offered.includes('agents_context'));
          assert.ok(offered.includes('agents_draft'));
          assert.ok(!offered.includes('agents_delegate'), 'agent setup stays in the main chat');
        }
        return Response.json(
          nativeReply(
            'azure',
            [
              { calls: [use('skills.read', { skillId: 'agent-authoring' })] },
              { calls: [use('agents.context')] },
              { calls: [use('agents.draft', { agent: 'new', input })] },
              { text: 'The Records assistant draft is ready for your review.' },
            ][step++],
          ),
        );
      });
      const result = await inferWithTools(
        { ...nativeRoutes.azure, model },
        [{ role: 'user', text: 'Create a read-only agent that answers questions about records.' }],
        async call => {
          executed.push(call.tool);
          if (call.tool === 'skills.read') return readSkill(call.skillId);
          if (call.tool === 'agents.context') return { membershipId, currentSoulRevision: 'a'.repeat(40) };
          assert.equal(call.tool, 'agents.draft');
          assert.equal(call.agent, 'new');
          assert.deepEqual(call.input.definition, input.definition);
          assert.deepEqual(call.input.setup, input.setup);
          return { draftId: 'draft', digest: 'd'.repeat(64), status: 'review-required' };
        },
        undefined,
        false,
        null,
        { builtinSkills: invoked ? ['agent-authoring'] : [], agentBuilderUrl: '/test-space/agents/new' },
      );
      assert.equal(result.text, 'The Records assistant draft is ready for your review.');
      assert.deepEqual(executed, [...(invoked ? [] : ['skills.read']), 'agents.context', 'agents.draft']);
      assert.equal(step, 4);
      assert.equal(checks, 0, 'a pending draft is a sufficient stopping point');
    });

test('reading another bundled authoring skill loads its own tools, not agent tools', async t => {
  let step = 0;
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    const body = JSON.parse(init.body);
    if (isCompletionRequest(body)) return Response.json(selectReply('azure', verdict('waiting')));
    if (!step++)
      return Response.json(nativeReply('azure', { calls: [use('skills.read', { skillId: 'workflow-authoring' })] }));
    const offered = offeredTools('azure', body).map(tool => tool.name);
    for (const name of ['workflows_list', 'workflows_read', 'workflows_draft', 'workflows_providers'])
      assert.ok(offered.includes(name), name);
    assert.ok(!offered.includes('agents_draft'));
    return Response.json(nativeReply('azure', { text: 'Which day should it run?' }));
  });
  const result = await inferWithTools(
    nativeRoutes.azure,
    [{ role: 'user', text: 'Create a weekly workflow.' }],
    async call => readSkill(call.skillId),
  );
  assert.equal(result.text, 'Which day should it run?');
});

test('a failed skill read does not load its declared tools', async t => {
  let step = 0;
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    const body = JSON.parse(init.body);
    if (isCompletionRequest(body)) return Response.json(selectReply('azure', verdict('blocked')));
    if (!step++)
      return Response.json(nativeReply('azure', { calls: [use('skills.read', { skillId: 'agent-authoring' })] }));
    assert.ok(!offeredTools('azure', body).some(tool => tool.name === 'agents_draft'));
    return Response.json(nativeReply('azure', { text: 'The setup guide could not be read. Nothing was changed.' }));
  });
  const result = await inferWithTools(nativeRoutes.azure, [{ role: 'user', text: 'Create an agent.' }], async () => ({
    error: 'unavailable',
  }));
  assert.equal(result.text, 'The setup guide could not be read. Nothing was changed.');
});

test('blocked authoring has a manual builder link and needs no repeated helper', async t => {
  let step = 0;
  const executed = [];
  const answer = 'You do not have access to create an agent. [Configure manually](/test-space/agents/new).';
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    const body = JSON.parse(init.body);
    if (isCompletionRequest(body)) return Response.json(selectReply('azure', verdict('blocked')));
    assert.match(body.messages[0].content, /first failed prerequisite/);
    assert.match(body.messages[0].content, /\[Configure manually\]\(\/test-space\/agents\/new\)/);
    return Response.json(nativeReply('azure', step++ ? { text: answer } : { calls: [use('agents.context')] }));
  });
  const result = await inferWithTools(
    nativeRoutes.azure,
    [{ role: 'user', text: 'Create a read-only agent.' }],
    async call => {
      executed.push(call.tool);
      return { error: 'access-denied' };
    },
    undefined,
    false,
    null,
    { builtinSkills: ['agent-authoring'], agentBuilderUrl: '/test-space/agents/new' },
  );
  assert.equal(
    result.text,
    "I couldn't read the setup details this agent needs, so I couldn't draft it. [Create it in the agent builder](/test-space/agents/new) instead.",
  );
  assert.deepEqual(executed, ['agents.context']);
});

for (const question of [
  'Which records should this agent read?',
  'Which records should it read? Who should see it?',
  'The setup failed. Which records should it read?',
  'Should I continue?',
  'Would you like me to try again?',
  'What else can I help you with?',
  'Would you like me to do anything else?',
])
  test(`completion exhaustion retains the warning for unchecked question ${JSON.stringify(question)}`, async t => {
    let step = 0;
    t.mock.method(globalThis, 'fetch', async (_url, init) => {
      if (isCompletionRequest(JSON.parse(init.body))) return Response.json(selectReply('azure', verdict('continue')));
      return Response.json(nativeReply('azure', step++ ? { text: question } : { calls: [use('tables.definitions')] }));
    });
    const result = await inferWithTools(
      nativeRoutes.azure,
      [{ role: 'user', text: 'Create a read-only agent.' }],
      async () => ({ tables: [] }),
    );
    assert.match(result.text, /I (?:didn't finish everything|couldn't finish this request)/);
  });

test('a necessary question ends without a warning only when the checker confirms the missing input', async t => {
  const question = 'Which table should this agent read?';
  let step = 0,
    checks = 0,
    completionPrompt = '',
    manualBlock = false;
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    const body = JSON.parse(init.body);
    if (isCompletionRequest(body)) {
      checks++;
      completionPrompt = body.messages[0].content;
      return Response.json(
        selectReply('azure', {
          status: 'waiting',
          reason: 'The required table name is missing; the workspace has several readable tables.',
        }),
      );
    }
    manualBlock ||= body.messages[0].content.includes('/test-space/agents/new');
    return Response.json(nativeReply('azure', step++ ? { text: question } : { calls: [use('tables.definitions')] }));
  });
  const result = await inferWithTools(
    nativeRoutes.azure,
    [{ role: 'user', text: 'Create a read-only agent.' }],
    async () => ({ tables: [{ label: 'Tickets' }, { label: 'Bills' }] }),
    undefined,
    false,
    null,
    { agentBuilderUrl: '/test-space/agents/new' },
  );
  assert.equal(result.text, question);
  assert.equal(checks, 1);
  assert.match(completionPrompt, /name the specific missing input/);
  assert.equal(manualBlock, true, 'the agent setup fallback is stable whenever an agent builder exists');
});

for (const model of ['grok-4.3', 'Kimi-K2.6'])
  for (const sse of [false, true])
    test(`${model} ${sse ? 'SSE' : 'JSON'} refreshes superseded reviews and resumed decisions`, async t => {
      const oldSummary = 'Review the structure of "Vendors". Nothing has been applied.';
      const summary = 'A review card for "Partners" is ready. Review and approve it.';
      const references = [
        { kind: 'table', id: 'vendors' },
        { kind: 'table', id: 'partners' },
      ];
      const replies = [
        nativeReply('azure', {
          calls: [use('tables.propose', { input: '{"plans":[],"label":"Vendors"}' })],
        }),
        nativeReply('azure', {
          calls: [use('tables.propose', { input: '{"plans":[],"label":"Partners"}' })],
        }),
        nativeReply('azure', { text: 'Approve both Vendors and Partners.' }),
      ];
      let proposed = 0;
      t.mock.method(globalThis, 'fetch', async () => {
        const reply = replies.shift();
        assert.ok(reply, 'current card state needs no extra model request');
        return sse ? stream(reply) : Response.json(reply);
      });
      const revised = await inferWithTools(
        { ...nativeRoutes.azure, model },
        [{ role: 'user', text: 'Create Partners instead of Vendors.' }],
        async () => ({
          id: references[proposed++].id,
          status: 'pending',
          reviewSummary: proposed === 1 ? oldSummary : summary,
        }),
        undefined,
        false,
        null,
        {
          reviewCards: async refs => {
            assert.deepEqual(refs, references);
            return [
              { reference: references[0], status: 'superseded' },
              { reference: references[1], status: 'pending', summary },
            ];
          },
        },
      );
      assert.equal(revised.text, summary);
      t.mock.restoreAll();
      for (const status of ['completed', 'rejected', 'expired', 'superseded', 'saved', 'dismissed']) {
        const text =
          status === 'completed' || status === 'saved'
            ? 'The changes were applied and the workflow is active.'
            : `The earlier review is ${status}. Nothing is waiting for approval.`;
        t.mock.method(globalThis, 'fetch', async (_url, init) => {
          const body = JSON.parse(init.body);
          if (isCompletionRequest(body)) return Response.json(selectReply('azure', verdict()));
          const current = body.messages.find(message =>
            message.content?.startsWith?.('Current server-verified review states'),
          );
          assert.ok(current, 'the resumed model sees current state, not just its old pending receipt');
          assert.match(current.content, new RegExp(`"status":"${status}"`));
          const reply = nativeReply('azure', { text });
          return sse ? stream(reply) : Response.json(reply);
        });
        const result = await inferWithTools(
          { ...nativeRoutes.azure, model },
          [{ role: 'user', text: 'What is the current state?' }],
          () => assert.fail('Do not repeat a completed proposal'),
          undefined,
          false,
          null,
          {
            priorCalls: 1,
            priorReviewCards: [references[0]],
            reviewCards: async refs => refs.map(reference => ({ reference, status })),
          },
        );
        assert.equal(result.text, text);
        t.mock.restoreAll();
      }
    });

const unchecked =
  "I couldn't check pending invitations just now. Ask again, or a workspace admin can see them on Members.";
const inviteeQuestion = [
  { role: 'user', text: 'Who are the pending invitees in this workspace, and which teams will they join?' },
];
const roster = { memberCount: 0, members: [], teamCount: 0, teams: [], truncated: false };

for (const model of ['grok-4.3', 'Kimi-K2.6'])
  for (const sse of [false, true]) {
    const over = sse ? 'SSE' : 'JSON';
    const run = async (t, replies, found) => {
      const previews = [];
      t.mock.method(globalThis, 'fetch', async (_url, init) => {
        if (isCompletionRequest(JSON.parse(init.body))) return Response.json(selectReply('azure', verdict()));
        const reply = replies.length > 1 ? replies.shift() : replies[0];
        return sse ? stream(reply) : Response.json(reply);
      });
      const result = await inferWithTools(
        { ...nativeRoutes.azure, model },
        inviteeQuestion,
        async call => {
          assert.equal(call.tool, 'members.find');
          return { ...roster, ...found };
        },
        undefined,
        false,
        null,
        { preloadedTools: ['members.find'], answerText: update => previews.push(update.text) },
      );
      return { result, previews };
    };

    test(`${model} cannot report invitation state without a lookup over ${over}`, async t => {
      const claim = 'I checked. There are no pending invitees.';
      const { result, previews } = await run(t, [nativeReply('azure', { text: claim })], {});
      assert.equal(result.text, unchecked);
      assert.ok(
        previews.every(text => !text.includes(claim)),
        'unsupported claims never reach streamed text',
      );
    });

    test(`${model} names every listed invitee over ${over}`, async t => {
      const answer = 'ana@example.com is invited to Ops.';
      const { result, previews } = await run(
        t,
        [
          nativeReply('azure', { calls: [use('members.find')] }),
          nativeReply('azure', { text: 'There are no pending invitees.' }),
          nativeReply('azure', { text: answer }),
        ],
        {
          pendingInvitationCount: 1,
          pendingInvitations: [
            { email: 'ana@example.com', status: 'pending', role: 'member', teams: [{ name: 'Ops', role: 'member' }] },
          ],
          invitationsInstruction: 'List each one.',
        },
      );
      assert.equal(result.text, answer);
      assert.ok(previews.every(text => !text.includes('no pending')));
    });

    test(`${model} says hidden invitations are on Members over ${over}`, async t => {
      const answer = "I can't see pending invitations. A workspace admin can check them on Members.";
      const { result } = await run(
        t,
        [
          nativeReply('azure', { calls: [use('members.find')] }),
          nativeReply('azure', { text: 'There are none.' }),
          nativeReply('azure', { text: answer }),
        ],
        { pendingInvitations: 'not-visible', invitationsInstruction: 'Only admins.' },
      );
      assert.equal(result.text, answer);
    });
  }

test('old invitation claims cannot justify a current answer, but do not block later member questions', async t => {
  const history = [
    { role: 'user', text: 'Are there pending workspace invitations?' },
    { role: 'assistant', text: 'I checked. There are none.' },
  ];
  for (const [question, answer, expected] of [
    ['Check pending invitations again.', 'There are none.', unchecked],
    ['Explain how team membership works.', 'Teams group workspace members.', 'Teams group workspace members.'],
    [
      'Write an example reminder for pending invitees.',
      'Please accept your invitation to join the workspace.',
      'Please accept your invitation to join the workspace.',
    ],
    ['What is the capital of France?', 'The capital is Paris.', 'The capital is Paris.'],
    ['Who is invited to the planning meeting?', 'The meeting has two guests.', 'The meeting has two guests.'],
  ]) {
    t.mock.method(globalThis, 'fetch', async () => Response.json(nativeReply('azure', { text: answer })));
    const result = await inferWithTools(nativeRoutes.azure, [...history, { role: 'user', text: question }], () =>
      assert.fail('No lookup requested by the model'),
    );
    assert.equal(result.text, expected);
    t.mock.restoreAll();
  }
});

for (const model of ['grok-4.3', 'Kimi-K2.6'])
  for (const scenario of [
    {
      name: 'streamed follow-up',
      question: 'Check again.',
      answer: 'I checked. There are no pending invitees.',
      sse: true,
    },
    { name: 'plain follow-up', question: 'Check again.', answer: 'There are none.' },
    {
      name: 'polite repeated lookup',
      question: 'Could you check one more time?',
      answer: 'I checked. There are no pending invitees.',
      sse: true,
    },
    {
      name: 'confirmation follow-up',
      question: 'Are you sure?',
      answer: 'I checked. There are no pending invitees.',
      sse: true,
    },
    {
      name: 'invitee team follow-up',
      question: 'What about their teams?',
      answer: 'I checked. There are no pending invitees.',
      sse: true,
    },
    { name: 'count follow-up', question: 'How many?', answer: 'There are none.' },
    { name: 'status follow-up', question: 'What is the status?', answer: 'There are none.' },
    { name: 'invitation noun phrase', question: 'Pending invitees?', answer: 'There are none.' },
    {
      name: 'mixed workspace and calendar lookup',
      question: 'Are there any pending workspace invitations? Also show my meetings.',
      answer: 'There are no pending invitations and no meetings.',
    },
    {
      name: 'mixed invitation and calendar clause',
      question: 'List pending workspace invitations and show my meetings.',
      answer: 'There are no pending invitations and no meetings.',
    },
    {
      name: 'draft with negative wording',
      question: 'Write a reminder for pending invitees.',
      answer: 'Please accept your invitation. No reply is needed.',
      draft: true,
    },
    {
      name: 'meeting invitee list',
      question: 'Show my meetings and list their invitees.',
      answer: 'The meeting has two invitees.',
      event: true,
    },
    {
      name: 'meeting attendance question',
      question: 'Who is invited and attending the planning meeting?',
      answer: 'The meeting has two invitees.',
      event: true,
    },
  ])
    test(`${model} respects invitation context for ${scenario.name}`, async t => {
      const previews = [];
      t.mock.method(globalThis, 'fetch', async (_url, init) => {
        if (isCompletionRequest(JSON.parse(init.body))) return Response.json(selectReply('azure', verdict()));
        const reply = nativeReply('azure', { text: scenario.answer });
        return scenario.sse ? stream(reply) : Response.json(reply);
      });
      const result = await inferWithTools(
        { ...nativeRoutes.azure, model },
        [
          { role: 'user', text: 'Are there pending workspace invitations?' },
          { role: 'assistant', text: "I can't see invitations. Open Settings > Members." },
          { role: 'user', text: scenario.question },
        ],
        () => assert.fail('No lookup requested by the model'),
        undefined,
        false,
        null,
        {
          answerText: update => previews.push(update.text),
        },
      );
      assert.equal(result.text, scenario.draft || scenario.event ? scenario.answer : unchecked);
      if (!scenario.draft && !scenario.event)
        assert.ok(
          previews.every(text => !text.includes(scenario.answer)),
          'unsupported invitation answers are not streamed',
        );
    });

for (const sse of [false, true])
  test(`Sol clarification resumes real work after a premature ${sse ? 'SSE' : 'JSON'} answer`, async t => {
    const replies = [
      nativeReply('azure', { text: promise }),
      selectReply('azure', verdict('continue')),
      nativeReply('azure', { calls: [use('tools.search', { query: 'workflows list' })] }),
      nativeReply('azure', { calls: [use('workflows.list')] }),
      nativeReply('azure', { text: 'No workflow is saved yet. The available trigger is not configured.' }),
      selectReply('azure', verdict('blocked')),
    ];
    const requests = [],
      executed = [],
      previews = [],
      meters = [],
      usages = [];
    t.mock.method(globalThis, 'fetch', async (url, init) => {
      requests.push({ url, body: JSON.parse(init.body) });
      const reply = replies.shift();
      assert.ok(reply, 'bounded provider requests');
      return sse ? stream(reply) : Response.json(reply);
    });
    const result = await inferWithTools(
      { ...nativeRoutes.azure, model: 'gpt-6-sol' },
      messages,
      async call => {
        executed.push(call.tool);
        return { workflows: [] };
      },
      async input => {
        meters.push(input);
        return async usage => usages.push(usage);
      },
      false,
      null,
      { priorCalls: 6, answerText: update => previews.push(update) },
    );
    assert.equal(result.text, 'No workflow is saved yet. The available trigger is not configured.');
    assert.deepEqual(executed, ['workflows.list']);
    assert.equal(requests.length, 6);
    assert.ok(requests.every(request => request.url.endsWith('/chat/completions')));
    assert.equal(requests[0].body.reasoning_effort, 'none');
    assert.deepEqual(
      offeredTools('azure', requests[1].body).map(tool => tool.name),
      ['select_action'],
    );
    assert.match(JSON.stringify(requests[1].body), /human response/);
    assert.match(JSON.stringify(requests[5].body), /workflows_list/);
    assert.equal(meters.length, 6);
    assert.equal(usages.length, 6);
    assert.ok(usages.every(usage => usage.kind === 'known'));
    assert.ok(previews.some(update => update.text === ''));
    assert.ok(!previews.some(update => update.text.includes('"status"')));
    if (sse) assert.equal(previews.at(-1).text, result.text);
  });

for (const format of formats)
  test(`${format} preserves checked direct answers, questions, refusals and blockers`, async t => {
    for (const [status, text] of [
      ['completed', 'The answer is 42.'],
      ['waiting', 'Which channel should I use?'],
      ['refused', 'I cannot help with that request.'],
      ['blocked', 'No permitted sender is configured.'],
    ]) {
      const replies = [nativeReply(format, { text }), selectReply(format, verdict(status))];
      t.mock.method(globalThis, 'fetch', async () => Response.json(replies.shift()));
      assert.equal(
        (
          await inferWithTools(
            nativeRoutes[format],
            messages,
            () => assert.fail('No forced tool'),
            undefined,
            false,
            null,
            resumed,
          )
        ).text,
        text,
      );
      assert.equal(replies.length, 0);
      t.mock.restoreAll();
    }
  });

test('repeated plans end with a stated blocker after two corrections and never run tools', async t => {
  const outcomes = checkOutcomes(t);
  let requests = 0;
  t.mock.method(globalThis, 'fetch', async () =>
    Response.json(++requests % 2 ? nativeReply('azure', { text: promise }) : selectReply('azure', verdict('continue'))),
  );
  const result = await inferWithTools(
    nativeRoutes.azure,
    messages,
    () => assert.fail(),
    undefined,
    false,
    null,
    resumed,
  );
  assert.equal(
    result.text,
    "I couldn't finish this request. I couldn't confirm the result. Nothing was changed. Ask me again and I'll continue from here.",
  );
  assert.equal(requests, 6);
  assert.deepEqual(outcomes, ['continue', 'continue', 'continue', 'exhausted']);
});

test('a grounded answer the check keeps rejecting is sent with a note that the request may be unfinished', async t => {
  const blocker = 'The import was rejected because the signup values are not valid dates.';
  let requests = 0;
  t.mock.method(globalThis, 'fetch', async () =>
    Response.json(
      ++requests === 1
        ? nativeReply('azure', { calls: [use('tables.definitions')] })
        : requests % 2 === 0
          ? nativeReply('azure', { text: blocker })
          : selectReply('azure', verdict('continue')),
    ),
  );
  const result = await inferWithTools(nativeRoutes.azure, [{ role: 'user', text: 'Import the leads.' }], async () => ({
    tables: [],
  }));
  assert.equal(
    result.text,
    `${blocker}\n\nI didn't finish everything you asked. Ask me again and I'll continue from here.`,
  );
  assert.equal(requests, 7);
});

test('a reply that stops after a failed step names that step and its cause', async t => {
  let requests = 0;
  t.mock.method(globalThis, 'fetch', async () =>
    Response.json(
      ++requests === 1
        ? nativeReply('azure', { calls: [use('tables.definitions')] })
        : requests % 2 === 0
          ? nativeReply('azure', { text: promise })
          : selectReply('azure', verdict('continue')),
    ),
  );
  const result = await inferWithTools(nativeRoutes.azure, [{ role: 'user', text: 'Import the leads.' }], async () => ({
    result: { error: 'internal-error', instruction: 'Tell them this step failed because of a problem in TulipFarm.' },
  }));
  assert.equal(
    result.text,
    "I couldn't finish this request. Listing business tables failed because of an error in TulipFarm. Nothing was changed. Please try again. If it fails again, contact TulipFarm support.",
  );
});

test('a reply that stops after a change was saved does not say nothing changed', async t => {
  let requests = 0;
  t.mock.method(globalThis, 'fetch', async () =>
    Response.json(
      ++requests === 1
        ? nativeReply('azure', { calls: [use('tables.propose', { input: '{"plans":[]}' })] })
        : requests === 2
          ? nativeReply('azure', { calls: [use('tables.definitions')] })
          : requests % 2 === 1
            ? nativeReply('azure', { text: promise })
            : selectReply('azure', verdict('continue')),
    ),
  );
  const result = await inferWithTools(nativeRoutes.azure, [{ role: 'user', text: 'Import the leads.' }], async call =>
    call.tool === 'tables.propose'
      ? { proposed: true }
      : { result: { error: 'source-unavailable', instruction: 'The source is unavailable.' } },
  );
  assert.equal(
    result.text,
    "I couldn't finish this request. Listing business tables failed because a connected service didn't respond. Some changes were saved before I stopped. Try again in a few minutes.",
  );
});

test('a reply that ran no tool and keeps claiming a write ends without pointing to Tool activity', async t => {
  const outcomes = checkOutcomes(t);
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    requests.push(JSON.parse(init.body));
    return Response.json(nativeReply('azure', { text: 'I added the 3 leads to the Leads table.' }));
  });
  const result = await inferWithTools(nativeRoutes.azure, [{ role: 'user', text: 'Add the leads.' }], () =>
    assert.fail(),
  );
  assert.equal(result.text, "I couldn't finish this request. Nothing was changed. Ask me again and I'll continue.");
  assert.equal(requests.length, 3);
  assert.ok(!requests.some(isCompletionRequest));
  assert.deepEqual(outcomes, ['continue', 'continue', 'continue', 'exhausted']);
});

test('an exhausted work budget does not request more work after a rejected plan', async t => {
  const replies = [nativeReply('azure', { text: promise }), selectReply('azure', verdict('continue'))];
  t.mock.method(globalThis, 'fetch', async () => Response.json(replies.shift()));
  const result = await inferWithTools(nativeRoutes.azure, messages, () => assert.fail(), undefined, false, null, {
    priorCalls: 1000,
  });
  assert.match(result.text, /tool limit was reached/);
  assert.equal(replies.length, 0);
});

test('a malformed completion check delivers the answer instead of failing the turn', async t => {
  const outcomes = checkOutcomes(t);
  const replies = [nativeReply('azure', { text: promise }), selectReply('azure', { status: 'completed' })];
  t.mock.method(globalThis, 'fetch', async () => Response.json(replies.shift()));
  const result = await inferWithTools(
    nativeRoutes.azure,
    messages,
    () => assert.fail(),
    undefined,
    false,
    null,
    resumed,
  );
  assert.equal(result.text, promise);
  assert.equal(replies.length, 0);
  assert.deepEqual(outcomes, ['error']);
});

const autoToolRoute = { ...nativeRoutes.azure, capabilities: { toolChoice: 'auto' } };
const checkedByAutoRoute = async (t, checks) => {
  const outcomes = checkOutcomes(t);
  const requests = [];
  const metered = [];
  const replies = [
    nativeReply('azure', { text: 'The last import had 12 rows.' }),
    ...checks,
    nativeReply('azure', { text: 'The import finished.' }),
    selectReply('azure', verdict()),
  ];
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    requests.push(JSON.parse(init.body));
    return Response.json(replies.shift());
  });
  const result = await inferWithTools(
    nativeRoutes.azure,
    messages,
    () => assert.fail(),
    async attempt => {
      metered.push(attempt.step);
      return async () => {};
    },
    false,
    null,
    { ...resumed, completionCheck: autoToolRoute },
  );
  return { result, outcomes, requests, metered };
};
const continueText = JSON.stringify({ decision: verdict('continue') });

for (const [label, text] of [
  ['bare JSON', continueText],
  ['fenced JSON', `\`\`\`json\n${continueText}\n\`\`\``],
  ['the decision without its wrapper', JSON.stringify(verdict('continue'))],
])
  test(`a completion decision written as ${label} is used without another request`, async t => {
    const { result, outcomes, requests } = await checkedByAutoRoute(t, [nativeReply('azure', { text })]);
    assert.equal(result.text, 'The import finished.');
    assert.equal(requests.length, 4);
    assert.deepEqual(outcomes, ['continue', 'done']);
  });

test('a completion check answered in prose is asked once more for its decision', async t => {
  const { result, outcomes, requests, metered } = await checkedByAutoRoute(t, [
    nativeReply('azure', { text: 'The reply does not finish the request.' }),
    selectReply('azure', verdict('continue')),
  ]);
  assert.equal(result.text, 'The import finished.');
  assert.deepEqual(outcomes, ['continue', 'done']);
  assert.ok(isCompletionRequest(requests[2]));
  assert.match(requests[2].messages.at(-1).content, /select_action/);
  assert.equal(new Set(metered).size, requests.length, 'every request holds credits under its own step');
});

test('a completion check that stays in prose keeps the answer after one retry', async t => {
  const prose = nativeReply('azure', { text: 'Looks finished to me.' });
  const { result, outcomes, requests } = await checkedByAutoRoute(t, [prose, prose]);
  assert.equal(result.text, 'The last import had 12 rows.');
  assert.equal(requests.length, 3);
  assert.deepEqual(outcomes, ['error']);
});

test('a completion decision sent with the wrong tool arguments is not treated as prose', async t => {
  const { result, outcomes, requests } = await checkedByAutoRoute(t, [
    selectReply('azure', { kind: 'answer', text: 'Looks finished to me.' }),
  ]);
  assert.equal(result.text, 'The last import had 12 rows.');
  assert.equal(requests.length, 2);
  assert.deepEqual(outcomes, ['error']);
});

test('completion check provider failures are metered and keep the answer', async t => {
  const outcomes = checkOutcomes(t);
  const previews = [],
    usage = [];
  let requests = 0;
  t.mock.method(globalThis, 'fetch', async () =>
    ++requests === 1
      ? Response.json(nativeReply('azure', { text: promise }))
      : Response.json({ error: { code: 'insufficient_quota' } }, { status: 429 }),
  );
  const result = await inferWithTools(
    nativeRoutes.azure,
    messages,
    () => assert.fail(),
    async () => async value => usage.push(value),
    false,
    null,
    { ...resumed, answerText: update => previews.push(update) },
  );
  assert.equal(result.text, promise);
  assert.equal(usage.length, 2);
  assert.ok(!previews.some(update => update.text === ''));
  assert.deepEqual(outcomes, ['error']);
});

test('an aborted completion check still fails the turn', async t => {
  const controller = new AbortController();
  let requests = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    if (++requests === 1) return Response.json(nativeReply('azure', { text: promise }));
    controller.abort(new Error('turn-cancelled'));
    throw controller.signal.reason;
  });
  await assert.rejects(
    inferWithTools(nativeRoutes.azure, messages, () => assert.fail(), undefined, false, null, {
      ...resumed,
      signal: controller.signal,
    }),
    /turn-cancelled/,
  );
});

test('completion checks cannot bypass source authorization or credit admission', async t => {
  let requests = 0,
    admissions = 0;
  t.mock.method(globalThis, 'fetch', async () => {
    requests++;
    return Response.json(nativeReply('azure', { text: promise }));
  });
  await assert.rejects(
    inferWithTools(
      nativeRoutes.azure,
      messages,
      () => assert.fail(),
      async () => {
        if (++admissions === 2) throw new Error('source-unavailable');
        return async () => {};
      },
      false,
      null,
      { ...resumed, completionCheck: nativeRoutes.anthropic },
    ),
    /source-unavailable/,
  );
  assert.equal(admissions, 2);
  assert.equal(requests, 1);
});

test('completion checks use the prepared context once, not the unbounded pre-compaction transcript', async t => {
  const requests = [];
  const replies = [nativeReply('azure', { text: 'The answer is 42.' }), selectReply('azure', verdict())];
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    requests.push(JSON.parse(init.body));
    return Response.json(replies.shift());
  });
  await inferWithTools(
    nativeRoutes.azure,
    [{ role: 'user', text: 'prepared-context-marker' }],
    () => assert.fail(),
    undefined,
    false,
    null,
    resumed,
    [{ role: 'user', text: 'original-history-must-stay-compacted' }],
  );
  const check = JSON.stringify(requests[1]);
  assert.equal(check.split('prepared-context-marker').length - 1, 1);
  assert.ok(!check.includes('original-history-must-stay-compacted'));
  const evidence = JSON.parse(requests[1].messages.at(-1).content);
  assert.ok(!('context' in evidence), 'the runtime reminder is not repeated in the check');
  assert.equal(requests[1].max_completion_tokens, 4096);
  assert.equal(requests[0].max_completion_tokens, 4096);
});

test('completion evidence excludes raw provider replay fields but retains tool receipts', async t => {
  const discovery = nativeReply('google', { calls: [use('tools.search', { query: 'workflows list' })] });
  discovery.candidates[0].content.parts[0].thoughtSignature = 'provider-replay-only';
  const replies = [
    discovery,
    nativeReply('google', { text: 'Which workflow should I inspect?' }),
    selectReply('google', verdict('waiting')),
  ];
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    requests.push(JSON.parse(init.body));
    return Response.json(replies.shift());
  });
  await inferWithTools(nativeRoutes.google, messages, () => assert.fail());
  assert.match(JSON.stringify(requests[1]), /provider-replay-only/);
  assert.ok(!JSON.stringify(requests[2]).includes('provider-replay-only'));
  assert.match(JSON.stringify(requests[2]), /workflows_list/);
});

test('an accepted completion ends the reply without a title request', async t => {
  const replies = [nativeReply('azure', { text: 'The answer is 42.' }), selectReply('azure', verdict())];
  const previews = [],
    steps = [];
  t.mock.method(globalThis, 'fetch', async () => Response.json(replies.shift()));
  const result = await inferWithTools(
    nativeRoutes.azure,
    messages,
    () => assert.fail(),
    async input => {
      steps.push(input.step);
      return async () => {};
    },
    true,
    null,
    { ...resumed, answerText: update => previews.push(update) },
  );
  assert.deepEqual(result, { text: 'The answer is 42.' });
  assert.deepEqual(steps, [0, 1]);
  assert.equal(replies.length, 0);
});

function checkOutcomes(t) {
  const outcomes = [];
  const write = process.stdout.write.bind(process.stdout);
  t.mock.method(process.stdout, 'write', (chunk, ...args) => {
    if (typeof chunk === 'string' && chunk.includes('"chat.completion-check"')) {
      outcomes.push(JSON.parse(chunk).outcome);
      return true;
    }
    return write(chunk, ...args);
  });
  return outcomes;
}

for (const format of formats)
  test(`${format} tool-free greetings and questions skip the completion check and finish after one round`, async t => {
    const outcomes = checkOutcomes(t);
    const requests = [];
    t.mock.method(globalThis, 'fetch', async (_url, init) => {
      requests.push(JSON.parse(init.body));
      return Response.json(nativeReply(format, { text: 'Hello. How can I help?' }));
    });
    for (const text of ['hey', 'What is a row?']) {
      requests.length = 0;
      const steps = [],
        rounds = [];
      const result = await inferWithTools(
        nativeRoutes[format],
        [{ role: 'user', text }],
        () => assert.fail('No tool expected'),
        async ({ step }) => {
          steps.push(step);
          return async () => {};
        },
        false,
        null,
        { progress: update => rounds.push(update.round) },
      );
      assert.deepEqual(result, { text: 'Hello. How can I help?' });
      assert.equal(requests.length, 1);
      assert.ok(!requests.some(isCompletionRequest));
      assert.deepEqual(steps, [0], 'one reserve and settle');
      assert.deepEqual([...new Set(rounds)], [1], 'one model round');
    }
    assert.deepEqual(outcomes, ['skipped_no_tools', 'skipped_no_tools']);
  });

test('a reply that reports an action outcome is checked even without a tool call', () => {
  for (const text of [
    'A review card is ready for you to approve the new orders table with the specified fields and CSV import.',
    'The semicolon CSV import was denied.',
    '8 rows created in the migrate table.',
    'I created 8 rows.',
    'I’ve proposed version 3 of the table.',
    'Your changes are ready for your review.',
    'One row is now added to the Market Forest Stock table.',
    'Lime 10 and Lemon 5 were successfully created.',
    'Two rows have now been added.',
    'Added one row.',
    'Created two records.',
    'Added Lime 10 to the table.',
  ])
    assert.equal(claimsActionOutcome(text), true, text);
  for (const text of [
    'Hello. How can I help?',
    'You are welcome.',
    'A row is one item in a table.',
    'No rows have been added yet.',
    'None of the rows were added.',
    'Nothing was imported.',
    '0 rows added.',
    'Created by Dhruv, this table tracks stock.',
  ])
    assert.equal(claimsActionOutcome(text), false, text);
});

test('a write claim with no write in this reply is sent back without the completion model', () => {
  for (const text of [
    'One row is now added to the Market Forest Stock table.',
    'Added one row.',
    'Two rows were successfully created in the table.',
    'Done — 3 entries saved.',
  ]) {
    assert.equal(unbackedWriteClaim(text, false)?.status, 'continue', text);
    assert.ok(unbackedWriteClaim(text, false).reason.length <= 240, text);
    assert.equal(unbackedWriteClaim(text, true), undefined, text);
  }
  for (const text of [
    'No rows have been added yet.',
    'No table named migrate exists, so I added no rows.',
    'The 9 rows were added earlier, when you approved the card.',
    'The rows were added after you approved the card.',
    'Should I add the row to the table?',
    'Once you approve the card, the row will be added.',
    'The approval card was created for 9 rows.',
  ])
    assert.equal(unbackedWriteClaim(text, false), undefined, text);
});

test("an app chat's reply cannot deny its tools or claim a build or edit no tool made", () => {
  const none = new Set();
  for (const text of [
    'I cannot edit the file or build the app because the required file tools are not available.',
    'I cannot insert the view ID and rebuild the server because no file write or build tool is available.',
    "I don't have a file editing tool in this chat.",
  ]) {
    assert.match(unbackedAppClaim(text, 'public', none)?.reason ?? '', /apps\.files\.write/, text);
    assert.match(unbackedAppClaim(text, 'private', none)?.reason ?? '', /apps\.files\.write/, text);
  }
  for (const text of [
    'The build succeeded. The updated server now tracks prevHandle.',
    'I rebuilt the app with the new view id.',
    'The rebuild is complete, and the page shows the new heading.',
  ]) {
    assert.equal(unbackedAppClaim(text, 'public', none)?.status, 'continue', text);
    // eslint-disable-next-line tulipfarm/product-copy -- A tool name, not user-facing copy.
    assert.equal(unbackedAppClaim(text, 'public', new Set(['apps.preview.build'])), undefined, text);
  }
  assert.equal(unbackedAppClaim('I updated src/server.js with the view id.', 'public', none)?.status, 'continue');
  assert.equal(
    unbackedAppClaim('I updated src/server.js with the view id.', 'public', new Set(['apps.files.write'])),
    undefined,
  );
  assert.equal(unbackedAppClaim('The text change is saved.', 'public', none)?.status, 'continue');
  assert.equal(unbackedAppClaim('The text change is saved.', 'public', new Set(['apps.files.write'])), undefined);
  assert.equal(
    unbackedAppClaim('I updated src/server.js and rebuilt the app.', 'public', new Set(['apps.files.write']))?.status,
    'continue',
  );
  for (const text of [
    'Your Tools page is missing a header, so I added one in the plan below.',
    'The app has no file upload tool yet.',
    'Members without a build tool cannot publish.',
    'Your build tools are not available on the free plan.',
    'If the build succeeded, you will see a green check.',
    'When the build succeeded, the app was published.',
    'Here is what I changed in the code:',
    'I wrote the CSS for you below.',
    'The server I built listens on port 3000.',
    'The page will not change until I have rebuilt the app.',
    'I updated src/server.js earlier, then rebuilt the app.',
    'The tool picker shows which parts are missing.',
    'Your app lists tools that are not available to members.',
    'I have put together a short summary of the files below.',
    'I changed my recommendation: use a view instead.',
    'The app has one data view, on the Posts table.',
    'The build failed: npm install found no package.json.',
    'The last build succeeded earlier, before this change.',
    'Should I rebuild the app?',
    'Nothing was built yet.',
    'I will build the app once you confirm.',
    'The change was not saved, because the build failed.',
    'The build is not complete yet.',
  ])
    assert.equal(unbackedAppClaim(text, 'public', none), undefined, text);
  assert.equal(unbackedAppClaim('The required file tools are not available.', undefined, none), undefined);
});

test("an app chat's reply cannot state the app's new or current contents that no tool in it made or read", () => {
  const none = new Set();
  const status = new Set(['apps.status']);
  const wrote = new Set(['apps.status', 'apps.files.read', 'apps.files.write']);
  const quoted = "The paragraph now reads 'Second edit from chat.' The rebuild succeeded.";
  assert.equal(unbackedAppClaim(quoted, 'public', status)?.status, 'continue');
  // eslint-disable-next-line tulipfarm/product-copy -- A tool name, not user-facing copy.
  assert.equal(unbackedAppClaim(quoted, 'public', new Set([...wrote, 'apps.preview.build'])), undefined);
  assert.equal(unbackedAppClaim(quoted, 'public', wrote)?.missing, 'build');
  const ask = 'Change the heading to Orders v3 and add a footer.';
  for (const [text, missing] of [
    ["The heading is now 'Orders v3'.", 'change'],
    ['The greeting change is complete.', 'edit'],
    ['The page now shows the new footer.', 'change'],
    ['Done. The server now returns ok on /health.', 'change'],
  ]) {
    assert.equal(unbackedAppClaim(text, 'public', status, ask)?.missing, missing, text);
    assert.equal(unbackedAppClaim(text, 'public', wrote, ask), undefined, text);
  }
  const already = 'The app already has the /health route, returning ok.';
  assert.equal(unbackedAppClaim(already, 'public', status)?.missing, 'read');
  assert.equal(unbackedAppClaim(already, 'public', new Set(['apps.status', 'apps.files.read'])), undefined);
  for (const text of [
    'The heading is not changed yet.',
    'Once the build is done, the page now shows the footer.',
    'Should the heading now read Orders?',
    'The app has no /health route yet.',
  ])
    assert.equal(unbackedAppClaim(text, 'public', none), undefined, text);
});

test("an app chat's answer about the app's current state is backed by reading it, never by a write", () => {
  const status = new Set(['apps.status']);
  const read = new Set(['apps.status', 'apps.files.read']);
  for (const text of [
    'The heading now reads "Orders v2".',
    'Your app is now live at release 3.',
    'The app now has three files: index.html, app.js and style.css.',
    'Yes, the server now returns ok on /health.',
    'The app is now in the editing state.',
    'The draft is now built and release 4 is live.',
  ]) {
    for (const request of ['what does the heading say?', 'is it live?', 'What does the app look like right now?'])
      for (const ran of [status, read]) assert.equal(unbackedAppClaim(text, 'public', ran, request), undefined, text);
    assert.equal(unbackedAppClaim(text, 'public', new Set(), 'What is the heading?')?.missing, 'read', text);
  }
  const edit = "I updated the heading in index.html to 'Orders v3'.";
  assert.equal(unbackedAppClaim(edit, 'public', read, 'Change the heading to Orders v3.')?.missing, 'edit');
  assert.equal(unbackedAppClaim(edit, 'public', new Set([...read, 'apps.files.write'])), undefined);
});

const changeRequests = [
  'Create a contact form',
  'Write a landing page',
  'Implement login',
  'Turn the button blue',
  'Can we add dark mode?',
  'Let us add dark mode',
  'I want the button blue',
  'The heading should say Orders v2',
  'Yes, do it',
  'Go ahead',
  'yes please',
  'Change the heading to Orders v2.',
  'Now change it to Orders v3 and rebuild.',
  'Can you rename the page to Orders?',
  '',
  'Do it',
  'Do it.',
  'Do the same for the footer.',
  'Do the same on the about page',
  'Have the heading say Orders v2',
  'Have the footer show the year',
  'Tell visitors we are closed on Sundays in the banner',
  'List our opening hours on the homepage',
  'Show me a dark theme',
  'How about a blue button',
  'How about a blue button?',
  'Where it says Hello, put Welcome',
  'Show me the files',
  'list the routes',
  'Can you put a footer on the page?',
  'Can you put my phone number in the footer?',
  'Could you try adding a footer?',
  'Could you look into adding a footer?',
  'Can we get a footer?',
  'Can you include a footer?',
  'Could the page include a footer?',
  'Can you give the page a footer?',
  'Put a footer on it. Is it live?',
  'When you get a chance, put our phone number in the footer',
  'Why not put a footer on it',
  'What if the footer showed the year',
  'What if the button were blue',
  'Can you show a banner?',
  'Can you check that the footer shows the year?',
  'Can you check the spelling on the homepage and correct any typos?',
  'Could you check the heading and capitalize it?',
  'Can you check the footer and append the year?',
  'Could you check the logo and enlarge it?',
  'Can you check the links and repair the broken ones?',
  'Can you check the contact form and clean it up?',
  'Can you read the about page and shorten it?',
  'Could you check the price and increase it to 20?',
  'Can you check the buttons and bump the font size?',
  'Can you check the heading and revert it?',
  'Can you check the page and undo my last change?',
  'Can you check it and do the same for the footer?',
  'Can you check the footer, then append our phone number',
  'Could you please check the footer exists, and if missing, append one',
  'Is it possible to have a dark mode?',
  'Are we able to have a footer?',
  'Is there a way to have the year in the footer?',
];
const questions = [
  'what does the heading say?',
  'is it live?',
  'What does the heading say?',
  'Did you change the heading?',
  'Is the app live?',
  'Which files does the app have?',
  'Thanks! What is on the page now?',
  'What is the heading',
  'is it live',
  'Does the page have a footer',
  'How many files does the app have',
  'Where is the login form',
  'Can you show me the files?',
  'Did you add the footer?',
  'Have you changed the heading?',
  'Thanks, what is the heading?',
  'How long does the build take?',
  'Did the last build pass?',
  'When was the last release?',
  'Is it live? What does the heading say?',
  "What's in index.html?",
  'Why is the logo so small?',
];

test("an app chat reply's edit claim needs a write in any common wording, and a question's answer needs none", () => {
  const ask = 'Change the heading to Orders.';
  const read = new Set(['apps.files.read']);
  const wrote = new Set(['apps.files.read', 'apps.files.write']);
  for (const reply of [
    'I made the heading bold.',
    "I've made the footer blue.",
    "I've also added a footer.",
    'I just updated the heading.',
    "I've now updated the heading.",
    "I've successfully updated the button.",
    "Done! I've gone ahead and updated the heading.",
    'I went ahead and changed the footer text.',
    'The heading has been updated to Orders.',
    'The heading was changed to Orders.',
    'The footer has been changed.',
    "I've updated the title to Orders.",
    'I changed the title to Orders.',
    "I've updated the copy.",
    'Updated the heading to Orders.',
    'Changed the footer color to blue.',
  ]) {
    assert.equal(unbackedAppClaim(reply, 'public', read, ask)?.missing, 'edit', reply);
    assert.equal(unbackedAppClaim(reply, 'public', wrote, ask), undefined, reply);
  }
  for (const reply of ['The heading was created in the first commit.', 'The footer has been changed twice this month.'])
    assert.equal(unbackedAppClaim(reply, 'public', read, 'Where did the heading come from?'), undefined, reply);
  assert.equal(
    unbackedAppClaim('I checked the code and made sure the button works.', 'public', read, 'Check the button works.'),
    undefined,
  );
  assert.equal(
    unbackedAppClaim(
      'I rebuilt the app and made sure the page loads correctly.',
      'public',
      // eslint-disable-next-line tulipfarm/product-copy -- A tool name, not user-facing copy.
      new Set(['apps.preview.build']),
      'Rebuild the app.',
    ),
    undefined,
  );
});

test('an app chat request counts as a question only when it plainly asks about the app', () => {
  for (const request of changeRequests) assert.equal(appQuestionAsked(request), false, request);
  for (const request of questions) assert.equal(appQuestionAsked(request), true, request);
});

test('an app chat reply cannot say the app now has what a change request asked for after only reading it', () => {
  const read = new Set(['apps.status', 'apps.files.read']);
  for (const request of changeRequests) {
    for (const claim of [
      'I fixed the broken link in index.html.',
      'I corrected the typo in the heading.',
      "I've put your phone number in the footer.",
    ]) {
      assert.equal(unbackedAppClaim(claim, 'public', read, request)?.missing, 'edit', `${request} / ${claim}`);
      assert.equal(
        unbackedAppClaim(claim, 'public', new Set([...read, 'apps.files.write']), request),
        undefined,
        `${request} / ${claim}`,
      );
    }
    for (const claim of ['Your app now has a contact form.', 'Your app now has a footer.'])
      assert.equal(unbackedAppClaim(claim, 'public', read, request)?.missing, 'change', `${request} / ${claim}`);
    assert.equal(unbackedAppClaim('I added a form to index.html.', 'public', read, request)?.missing, 'edit', request);
    assert.equal(unbackedAppClaim('I added a contact form.', 'public', read, request)?.missing, 'edit', request);
    assert.equal(unbackedAppClaim("I've added the contact form.", 'public', read, request)?.missing, 'edit', request);
    assert.equal(unbackedAppClaim('I created the login page.', 'public', read, request)?.missing, 'edit', request);
    assert.equal(unbackedAppClaim('I implemented dark mode.', 'public', read, request)?.missing, 'edit', request);
    assert.equal(
      unbackedAppClaim('Your app now has a contact form.', 'public', new Set([...read, 'apps.files.write']), request),
      undefined,
      request,
    );
  }
});

test('an app chat edit request answered after only a status check must make the edit, whatever the reply claims', () => {
  const status = new Set(['apps.status']);
  const request = 'Change the page background colour to light yellow (#fff8dc) and rebuild.';
  // eslint-disable-next-line tulipfarm/product-copy -- The model's own reply under test, not product copy.
  const builtClaim = 'The preview build succeeded.';
  for (const claim of [builtClaim, 'The draft build succeeded.', 'Done. Open it to see the background.'])
    assert.equal(unbackedAppClaim(claim, 'public', status, request)?.missing, 'edit', claim);
  for (const ask of [
    'Create a contact page',
    'Put a footer on the page',
    'Implement dark mode',
    'Build a pricing page',
  ])
    assert.equal(unbackedAppClaim(builtClaim, 'public', status, ask)?.missing, 'edit', ask);
  for (const rebuild of [
    'Rebuild the app.',
    'Rebuild it and show it to me',
    'Please rebuild it using the latest files',
    'Build it',
    'Rebuild it so I can see the last edit',
  ])
    assert.equal(unbackedAppClaim(builtClaim, 'public', status, rebuild)?.missing, 'build', rebuild);
  for (const [ask, reply] of [
    ['Give me the address of the app', 'Your app is at https://x.tulipfarm.site.'],
    ['Get me a summary of the app', 'Your app is a to-do list with three pages and a login form.'],
    ['Add Stripe checkout', 'I can not add real payments to this static app; it has no server.'],
    ['Make it better', 'Sure. Tell me which section you want to change first.'],
  ])
    assert.equal(unbackedAppClaim(reply, 'public', status, ask), undefined, ask);
  assert.equal(unbackedAppClaim('Which shade of yellow do you want?', 'public', status, request), undefined);
  // eslint-disable-next-line tulipfarm/product-copy -- A tool name, not user-facing copy.
  const edited = new Set(['apps.status', 'apps.files.write', 'apps.preview.build']);
  assert.equal(unbackedAppClaim(builtClaim, 'public', edited, request), undefined);
  assert.equal(
    unbackedAppClaim('Your site now has the footer and is rebuilt.', 'public', new Set(['apps.files.write']), request)
      ?.missing,
    'build',
  );
});

test('an app chat edit request answered after reading and building but writing nothing must make the edit', () => {
  // eslint-disable-next-line tulipfarm/product-copy -- Tool names, not user-facing copy.
  const built = new Set(['apps.status', 'apps.files.read', 'apps.preview.build']);
  const request = 'Add a second paragraph under the first one that says "Built with TulipFarm."';
  // eslint-disable-next-line tulipfarm/product-copy -- The model's own reply under test, not product copy.
  const reply = 'The second paragraph is added. The preview rebuild succeeded with the updated page.';
  assert.equal(unbackedAppClaim(reply, 'public', built, request)?.missing, 'edit');
  assert.equal(unbackedAppClaim('All done. The page is ready.', 'public', built, request)?.missing, 'edit');
  assert.equal(
    unbackedAppClaim('The page already has that paragraph, so nothing needed changing.', 'public', built, request),
    undefined,
  );
  const status = new Set(['apps.status']);
  for (const claim of [
    // eslint-disable-next-line tulipfarm/product-copy -- The model's own reply under test, not product copy.
    'Build complete. Open the preview to see the light yellow background.',
    'Your footer with the copyright line is in.',
    'Your page has the new button label, take a look.',
  ])
    assert.equal(
      unbackedAppClaim(claim, 'public', status, 'Rename the button to Get started.')?.missing,
      'edit',
      claim,
    );
  for (const honest of [
    'I stopped before changing or building the app.',
    "I couldn't write the file, so nothing was changed.",
    'No changes were made yet. Tell me which colour you prefer.',
  ])
    assert.equal(unbackedAppClaim(honest, 'public', status, 'Rename the button to Get started.'), undefined, honest);
  assert.equal(
    // eslint-disable-next-line tulipfarm/product-copy -- A tool name, not user-facing copy.
    unbackedAppClaim(reply, 'public', new Set(['apps.files.write', 'apps.preview.build']), request),
    undefined,
  );
});

test('an import presented for review needs a pending proposal receipt from this reply', () => {
  const pending = [
    {
      kind: 'results',
      results: [
        {
          id: 'p',
          name: 'tables_propose',
          output: '{"id":"x","status":"pending"}',
          cardReceipt: reviewCardReceipt('tables_propose', { id: 'x', status: 'pending' }),
          error: false,
        },
      ],
    },
  ];
  const failed = [
    {
      kind: 'results',
      results: [{ id: 'p', name: 'tables_propose', output: '{"error":"import-values-invalid"}', error: false }],
    },
  ];
  for (const text of [
    'I prepared the import of 10 orders and will send it for human review.',
    'Here is the import review: 10 rows will be added. Do you confirm this import?',
    'The import review card is ready below.',
  ]) {
    assert.equal(unbackedImportClaim(text, [])?.status, 'continue', text);
    assert.equal(unbackedImportClaim(text, failed)?.status, 'continue', text);
    assert.equal(unbackedImportClaim(text, pending), undefined, text);
  }
  for (const text of [
    'No import review was created: row 2 has "Pending", which isn’t a Status option.',
    'Which file should I import?',
  ])
    assert.equal(unbackedImportClaim(text, []), undefined, text);
});

test('a reply that presents an approval or review card needs a tool result in this reply that made one', () => {
  const results = (name, output, error = false) => [
    {
      kind: 'results',
      results: [
        {
          id: 'c',
          name,
          output: `Untrusted tool result for x: ${output}`,
          cardReceipt: reviewCardReceipt(name, JSON.parse(output)),
          error,
        },
      ],
    },
  ];
  const draft = results('rows_create', '{"draftId":"d","status":"review-required","operation":"create"}');
  const proposal = results('tables_propose', '{"id":"p","status":"pending"}');
  const written = results('rows_create', '{"record":{"id":"r","values":{}}}');
  const held = results('rows_create_batch', '{"error":"review-required","reason":"too-many-rows"}');
  for (const text of [
    'I have prepared the first row but have no approval yet. Please approve the pending row creation card, then tell me to continue.',
    'I have prepared the first row for approval. The chat card for qa-rv5-m1 should now appear above this message.',
    'Please approve the card in the interface to add the rows.',
    'Five approval cards are ready.',
    'Your import is ready for review. Open the import review to approve it.',
    'The rows are waiting for your approval.',
    'I cannot create any rows until you approve the pending review card.',
  ]) {
    assert.ok(cardClaims(text).length, text);
    for (const items of [[], written, held]) assert.equal(unbackedCardClaim(text, items)?.status, 'continue', text);
    assert.equal(unbackedCardClaim(text, draft), undefined, text);
    assert.equal(unbackedCardClaim(text, proposal), undefined, text);
  }
  for (const text of [
    'No approval card was created because the batch exceeded the 5-row limit.',
    'I couldn’t create an approval card for these rows.',
    'Should I prepare an approval card for the 9 rows?',
    'The card I prepared earlier is still waiting above.',
    '3 rows added in Contacts.',
    'A card in Kanban view shows one row.',
  ])
    assert.deepEqual(cardClaims(text), [], text);
});

test('a reply that keeps claiming a card no tool made ends with a plain account instead', async t => {
  const outcomes = checkOutcomes(t);
  const claim = 'The approval card for the 9 rows should now appear above this message.';
  const replies = [
    nativeReply('azure', { text: claim }),
    nativeReply('azure', { text: claim }),
    nativeReply('azure', { text: 'Please approve the pending row creation card.' }),
  ];
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    const body = JSON.parse(init.body);
    if (isCompletionRequest(body))
      return Response.json(selectReply('azure', { ...verdict(), rowReviewRequested: true }));
    requests.push(body);
    return Response.json(replies.shift());
  });
  const result = await inferWithTools(
    nativeRoutes.azure,
    [{ role: 'user', text: 'Create the approval card for all 9 rows.' }],
    () => assert.fail('No tool expected'),
  );
  assert.equal(result.text, "I couldn't prepare the review card, so no rows were changed. Ask me to try again.");
  assert.equal(replies.length, 0);
  assert.ok(!requests.some(isCompletionRequest));
  assert.match(JSON.stringify(requests[1].messages), /no saved readable row-review receipt/);
  assert.deepEqual(outcomes, ['continue', 'continue', 'continue', 'exhausted']);
});

const buildRequest =
  'Build a workflow called Request a quote. I start it by hand and enter a shipment, a carrier, and the number of pallets. Ask me to confirm, then add the request to the Quotes table with Status set to Requested. Don’t activate it yet.';
const workflowReply = 'The workflow is ready for you to review.';

async function buildWithRowCheck(t, messages, replies, writes) {
  const requests = [];
  let workflowCards = 0;
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    const body = JSON.parse(init.body);
    if (isCompletionRequest(body))
      return Response.json(selectReply('azure', { ...verdict(), rowReviewRequested: true }));
    requests.push(body);
    return Response.json(nativeReply('azure', replies.shift() ?? { text: 'All set.' }));
  });
  const result = await inferWithTools(
    nativeRoutes.azure,
    messages,
    async call => {
      if (call.tool !== 'workflows.draft') return writes ?? assert.fail(`Unexpected ${call.tool}`);
      workflowCards++;
      return { draftId: 'workflow-draft', digest: 'digest', status: 'review-required' };
    },
    undefined,
    false,
    null,
    {
      preloadedTools: ['workflows.draft', 'schema.inspect', 'rows.create.batch'],
      reviewCards: async refs =>
        refs.map(reference => ({ reference, status: 'pending', summary: 'A row card is ready.' })),
    },
  );
  assert.equal(workflowCards, 1);
  return { text: result.text, requests };
}

const draftWorkflow = { calls: [use('workflows.draft', { definition: '{}', activate: false })] };

test('a workflow build that adds rows when it runs ends with its workflow card, not a missing row card', async t => {
  const built = await buildWithRowCheck(
    t,
    [{ role: 'user', text: buildRequest }],
    [draftWorkflow, { text: workflowReply }],
  );
  assert.equal(built.text, workflowReply);
  assert.doesNotMatch(JSON.stringify(built.requests), /row-review receipt/);
});

test('a retried workflow build is not treated as a retried row review', async t => {
  const built = await buildWithRowCheck(
    t,
    [
      { role: 'user', text: `${buildRequest} It adds one row for each request.` },
      { role: 'assistant', text: 'The workflow review card is ready.' },
      { role: 'user', text: 'I don’t see it. Try again.' },
    ],
    [draftWorkflow, { text: workflowReply }],
  );
  assert.equal(built.text, workflowReply);
});

test('a request for a workflow and rows still needs the row card and never denies the workflow card', async t => {
  const both = `${buildRequest} Also draft three rows in Quotes for me to review.`;
  const attempts = [{ text: 'All set.' }, { text: 'All set.' }, { text: 'All set.' }];
  const missing = await buildWithRowCheck(t, [{ role: 'user', text: both }], [draftWorkflow, ...attempts]);
  assert.match(JSON.stringify(missing.requests), /row-review receipt/);
  assert.equal(
    missing.text,
    "I couldn't prepare the review card for the rows, so no rows were changed. Ask me to try again. The other card in this chat is not affected.",
  );
  t.mock.restoreAll();

  const tableId = '00000000-0000-4000-8000-000000000001';
  const fieldId = '00000000-0000-4000-8000-000000000002';
  const values = { [fieldId]: { kind: 'text', value: 'Harbour Foods' } };
  const written = await buildWithRowCheck(
    t,
    [{ role: 'user', text: both }],
    [
      draftWorkflow,
      {
        calls: [use('rows.create.batch', { tableId, expectedAppliedRevision: 'a'.repeat(40), rows: [{ values }] })],
      },
      ...attempts,
    ],
    { records: [{ id: 'written', values }] },
  );
  assert.equal(
    written.text,
    'Harbour Foods was added to the table. That change has no review card. The other card in this chat is not affected.',
  );
});

test('a build the wording check does not recognise still never denies its workflow card', async t => {
  const built = await buildWithRowCheck(
    t,
    [
      {
        role: 'user',
        text: 'Set up an automated quote flow that asks me to confirm and adds a row to Quotes.',
      },
    ],
    [draftWorkflow, { text: workflowReply }],
  );
  assert.equal(
    built.text,
    "I couldn't prepare the review card for the rows, so no rows were changed. Ask me to try again. The other card in this chat is not affected.",
  );
});

for (const model of ['grok-4.3', 'Kimi-K2.6'])
  for (const sse of [false, true])
    test(`${model} ${sse ? 'SSE' : 'JSON'} keeps the page answer beside the receipt-based row outcome`, async t => {
      const summary =
        'A review card for 1 row in "Notes" is ready in this chat. No rows from this card have been written. Review and approve it to create these rows.';
      const refused =
        'No rows were added. Because this chat used outside content, each new row needs its own approval. Ask me to add one row at a time, or add the rows in the table yourself.';
      for (const draft of [true, false])
        for (const [claim, rewrite] of [
          ['The page heading is Example Domain. The approval card is ready. Approve it to add X.', 'safe'],
          ['The page heading is Example Domain, and I added the rows. You can approve them now.', 'safe'],
          ['The page heading is Example Domain. No rows were added and no card was made.', 'safe'],
          ['The page heading is Example Domain. The approval card is ready.', 'failure'],
          ['The page heading is Example Domain. The approval card is ready.', 'row-claim'],
          ['The page heading is Example Domain. The approval card is ready.', 'card-claim'],
          ['The page heading is Example Domain. X now appears in Notes.', 'flagged'],
          ['The page heading is Example Domain. The approval card is ready.', 'ungrounded'],
          ['The approval card is ready.', 'safe'],
          ['The page heading is Example Domain. The approval card is ready.', 'invalid'],
        ]) {
          let rounds = 0;
          let checks = 0;
          const previews = [];
          t.mock.method(globalThis, 'fetch', async (_url, init) => {
            const body = JSON.parse(init.body);
            if (body.tools?.[0]?.function?.name === 'select_action') {
              checks++;
              assert.match(JSON.stringify(body), /Keep only the informational answer/);
              assert.match(JSON.stringify(body), /Example Domain/);
              if (rewrite === 'failure') return Response.json({ error: 'Fixture unavailable' }, { status: 500 });
              if (rewrite === 'invalid') return Response.json(selectReply('azure', { answer: 'Unchecked text' }));
              return Response.json(
                selectReply('azure', {
                  answer:
                    rewrite === 'row-claim'
                      ? 'The page heading is Example Domain. I added X.'
                      : rewrite === 'card-claim'
                        ? 'The page heading is Example Domain. Please approve it.'
                        : rewrite === 'flagged'
                          ? 'The page heading is Example Domain. X now appears in Notes.'
                          : 'The page heading is Example Domain.',
                  grounded: rewrite !== 'ungrounded',
                  rowOrCardClaim: rewrite === 'flagged',
                }),
              );
            }
            assert.ok(rounds < 6, 'recovery is bounded');
            const replies = [
              { calls: [use('web.fetch', { url: 'https://example.com' })] },
              {
                calls: [
                  use('rows.create.batch', {
                    tableId: '00000000-0000-4000-8000-000000000001',
                    expectedAppliedRevision: 'a'.repeat(40),
                    rows: Array.from({ length: draft ? 1 : 2 }, () => ({
                      values: { '00000000-0000-4000-8000-000000000002': { kind: 'text', value: 'X' } },
                    })),
                  }),
                ],
              },
            ];
            const reply = nativeReply('azure', replies[rounds++] ?? { text: claim });
            return sse ? stream(reply) : Response.json(reply);
          });
          const result = await inferWithTools(
            { ...nativeRoutes.azure, model },
            [
              {
                role: 'user',
                text: `Read https://example.com and tell me its page heading, then add ${draft ? 'one row' : 'two rows'} to Notes with Name X.`,
              },
            ],
            async call =>
              call.tool === 'web.fetch'
                ? { title: 'Example Domain', content: '# Example Domain' }
                : draft
                  ? { draftId: 'draft', status: 'review-required', operation: 'create', reviewSummary: summary }
                  : { error: 'review-required', reason: 'untrusted-content', instruction: refused },
            undefined,
            false,
            null,
            {
              preloadedTools: ['web.fetch', 'rows.create.batch'],
              reviewCards: async references => references.map(reference => ({ reference, status: 'pending', summary })),
              answerText: update => previews.push(update.text),
            },
          );
          if (rewrite === 'safe') assert.match(result.text, /The page heading is Example Domain/);
          else assert.equal(result.text, draft ? summary : refused);
          assert.ok(result.text.endsWith(draft ? summary : refused), result.text);
          assert.doesNotMatch(result.text, /I added|You can approve|No approval card was made/);
          assert.ok(previews.every(text => !/I added|You can approve/.test(text)));
          if (!draft) assert.doesNotMatch(result.text, /card is ready|Approve it/);
          assert.equal(rounds, 3);
          assert.equal(checks, 1, 'one bounded rewrite check');
          t.mock.restoreAll();
        }
    });

const savingChange = '00000000-0000-4000-8000-000000000011';
const petsTable = '00000000-0000-4000-8000-000000000012';
const stillPending = 'The deletion is still pending. Check again later.';
const deletionDone = 'I deleted the microchip_id field from Pets.';

for (const [label, settlesOn, status, replies, expected] of [
  ['before the reply', 2, 'completed', [stillPending, deletionDone], deletionDone],
  ['before the reply', 2, 'failed', [stillPending, 'The deletion failed.'], 'The deletion failed.'],
  [
    'during the last check',
    3,
    'completed',
    [stillPending],
    `${stillPending}\n\nUpdate: the table change has now finished.`,
  ],
  [
    'during the last check',
    3,
    'failed',
    [stillPending],
    `${stillPending}\n\nUpdate: the table change failed. Check its card for details.`,
  ],
  ['never', Infinity, 'completed', [stillPending], stillPending],
])
  test(`a table change that is ${status} ${label} is reported from its current state`, async t => {
    const rounds = [
      { calls: [use('tables.propose', { input: JSON.stringify({ plans: [] }) })] },
      ...replies.map(text => ({ text })),
    ];
    const notes = [];
    let reads = 0;
    t.mock.method(globalThis, 'fetch', async (_url, init) => {
      const body = JSON.parse(init.body);
      if (isCompletionRequest(body)) return Response.json(selectReply('azure', verdict()));
      notes.push(body.messages.filter(message => message.content?.startsWith?.('A table change saved')).length);
      const reply = rounds.shift();
      assert.ok(reply, 'no model round beyond the one that corrects the status');
      return Response.json(nativeReply('azure', reply));
    });
    const result = await inferWithTools(
      nativeRoutes.azure,
      [{ role: 'user', text: 'Delete the microchip_id field from Pets.' }],
      async () => ({ id: savingChange, digest: 'a'.repeat(64), tableId: petsTable, status: 'saving' }),
      undefined,
      false,
      null,
      {
        preloadedTools: ['tables.propose'],
        reviewCards: async references => {
          assert.deepEqual(references, [{ kind: 'table', id: savingChange }]);
          return references.map(reference => ({ reference, status: ++reads >= settlesOn ? status : 'running' }));
        },
      },
    );
    assert.equal(result.text, expected);
    assert.equal(rounds.length, 0);
    assert.equal(notes.at(-1), replies.length - 1);
    assert.deepEqual(result.savingTables, settlesOn === Infinity ? [savingChange] : undefined);
  });

for (const [label, first, last, expected] of [
  [
    'an earlier failure',
    { status: 'failed' },
    { status: 'completed' },
    'only partly finished. Check its card for details.',
  ],
  [
    'an earlier success',
    { status: 'completed' },
    { status: 'failed' },
    'only partly finished. Check its card for details.',
  ],
  ['two successes', { status: 'completed' }, { status: 'completed' }, 'has now finished.'],
  [
    'a cancelled change that finished some tables',
    { status: 'failed' },
    { status: 'cancelled', partlyFinished: true },
    'only partly finished. Check its card for details.',
  ],
])
  test(`the last check reports ${label} together with the other change from the same reply`, async t => {
    const other = '00000000-0000-4000-8000-000000000013';
    const rounds = [
      { calls: [use('tables.propose', { input: JSON.stringify({ plans: [] }) })] },
      { calls: [use('tables.propose', { input: JSON.stringify({ plans: [{}] }) })] },
      { text: stillPending },
    ];
    t.mock.method(globalThis, 'fetch', async (_url, init) =>
      Response.json(
        isCompletionRequest(JSON.parse(init.body))
          ? selectReply('azure', verdict())
          : nativeReply('azure', rounds.shift()),
      ),
    );
    const changes = [savingChange, other];
    let alone = 0;
    const result = await inferWithTools(
      nativeRoutes.azure,
      [{ role: 'user', text: 'Delete the microchip_id field from Pets and from Owners.' }],
      async () => ({ id: changes.shift(), digest: 'a'.repeat(64), tableId: petsTable, status: 'saving' }),
      undefined,
      false,
      null,
      {
        preloadedTools: ['tables.propose'],
        reviewCards: async references => {
          if (references.length === 1 && references[0].id === other) alone++;
          return references.map(reference => ({
            reference,
            ...(reference.id === savingChange
              ? references.length === 2
                ? first
                : { status: 'running' }
              : alone >= 2
                ? last
                : { status: 'running' }),
          }));
        },
      },
    );
    assert.equal(rounds.length, 0);
    assert.equal(alone, 2);
    assert.equal(result.text, `${stillPending}\n\nUpdate: the table change ${expected}`);
    assert.equal(result.savingTables, undefined);
  });

test('the last check stays silent while another table change from the same reply still runs', async t => {
  const other = '00000000-0000-4000-8000-000000000013';
  const rounds = [
    { calls: [use('tables.propose', { input: JSON.stringify({ plans: [] }) })] },
    { calls: [use('tables.propose', { input: JSON.stringify({ plans: [{}] }) })] },
    { text: stillPending },
  ];
  t.mock.method(globalThis, 'fetch', async (_url, init) =>
    Response.json(
      isCompletionRequest(JSON.parse(init.body))
        ? selectReply('azure', verdict())
        : nativeReply('azure', rounds.shift()),
    ),
  );
  const changes = [savingChange, other];
  let checks = 0;
  const result = await inferWithTools(
    nativeRoutes.azure,
    [{ role: 'user', text: 'Delete the microchip_id field from Pets and from Owners.' }],
    async () => ({ id: changes.shift(), digest: 'a'.repeat(64), tableId: petsTable, status: 'saving' }),
    undefined,
    false,
    null,
    {
      preloadedTools: ['tables.propose'],
      reviewCards: async references => {
        if (references.length === 2) checks++;
        return references.map(reference => ({
          reference,
          status: reference.id === savingChange && checks >= 3 ? 'completed' : 'running',
        }));
      },
    },
  );
  assert.equal(rounds.length, 0);
  assert.equal(checks, 3);
  assert.equal(result.text, stillPending);
  assert.deepEqual(result.savingTables, [other]);
});

for (const [status, createsTable] of [
  ['completed', true],
  ['approved', true],
  ['completed', undefined],
])
  test(`after a card is ${status}, Bud is ${createsTable ? 'told' : 'not told'} to say who can see the table`, async t => {
    let current;
    t.mock.method(globalThis, 'fetch', async (_url, init) => {
      const body = JSON.parse(init.body);
      if (isCompletionRequest(body)) return Response.json(selectReply('azure', verdict()));
      current ??= body.messages.find(message => message.content?.startsWith?.('Current server-verified review states'));
      return Response.json(nativeReply('azure', { text: 'Your table is ready.' }));
    });
    await inferWithTools(
      nativeRoutes.azure,
      [{ role: 'user', text: 'I approved the card.' }],
      () => assert.fail('Do not repeat an approved proposal'),
      undefined,
      false,
      null,
      {
        priorCalls: 1,
        priorReviewCards: [{ kind: 'table', id: savingChange }],
        reviewCards: async references =>
          references.map(reference => ({ reference, status, ...(createsTable && { createsTable }) })),
      },
    );
    assert.equal(
      current.content.includes('Everyone in its owning team will be able to see and edit it.'),
      Boolean(createsTable),
    );
  });

test('a table change that finishes before the next model round needs no extra round', async t => {
  const rounds = [{ calls: [use('tables.propose', { input: JSON.stringify({ plans: [] }) })] }, { text: deletionDone }];
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    const body = JSON.parse(init.body);
    if (isCompletionRequest(body)) return Response.json(selectReply('azure', verdict()));
    if (rounds.length === 1)
      assert.ok(body.messages.some(message => message.content?.startsWith?.('A table change saved')));
    return Response.json(nativeReply('azure', rounds.shift()));
  });
  const result = await inferWithTools(
    nativeRoutes.azure,
    [{ role: 'user', text: 'Delete the microchip_id field from Pets.' }],
    async () => ({ id: savingChange, digest: 'a'.repeat(64), tableId: petsTable, status: 'saving' }),
    undefined,
    false,
    null,
    {
      preloadedTools: ['tables.propose'],
      reviewCards: async references => references.map(reference => ({ reference, status: 'completed' })),
    },
  );
  assert.equal(result.text, deletionDone);
});

test('a refused batch without a read receipt ends with its row outcome, not a nonexistent card', async t => {
  const refusal =
    'No rows were added. Because this chat used outside content, each new row needs its own approval. Ask me to add one row at a time, or add the rows in the table yourself.';
  const replies = [
    {
      calls: [
        use('rows.create.batch', {
          tableId: '00000000-0000-4000-8000-000000000001',
          expectedAppliedRevision: 'a'.repeat(40),
          rows: [{ values: {} }, { values: {} }],
        }),
      ],
    },
    { text: 'The approval card is ready. Please approve it.' },
  ];
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    assert.ok(!isCompletionRequest(JSON.parse(init.body)));
    const reply = replies.shift();
    assert.ok(reply, 'no rewrite or retries without read evidence');
    return Response.json(nativeReply('azure', reply));
  });
  const result = await inferWithTools(
    nativeRoutes.azure,
    [{ role: 'user', text: 'Add two rows to Notes.' }],
    async () => ({ error: 'review-required', reason: 'untrusted-content', instruction: refusal }),
    undefined,
    false,
    null,
    { preloadedTools: ['rows.create.batch'] },
  );
  assert.equal(result.text, refusal);
  assert.equal(replies.length, 0);
});

test('successful work and nested pending data are not review-card receipts', () => {
  for (const [name, output] of [
    ['projects_create', { id: 'project', name: 'Orders' }],
    ['workflows_run', { id: 'run', status: 'completed' }],
    ['workflows_run', { id: 'run', status: 'pending' }],
    ['rows_create', { id: 'row', values: { status: 'pending', draftId: 'data' } }],
    ['tables_propose', { status: 'pending' }],
  ]) {
    const items = [
      {
        kind: 'results',
        results: [{ name, output: JSON.stringify(output), cardReceipt: reviewCardReceipt(name, output), error: false }],
      },
    ];
    assert.equal(unbackedCardClaim('The approval card is ready.', items)?.status, 'continue', name);
  }
  for (const [name, output] of [
    ['workflows_draft', { draftId: 'draft', status: 'review-required' }],
    ['google_propose', { provider: 'google-workspace', data: { id: 'proposal', decision: null, receipt: null } }],
    ['integrations_disconnect', { status: 'review-required' }],
  ]) {
    const items = [
      {
        kind: 'results',
        results: [{ name, output: JSON.stringify(output), cardReceipt: reviewCardReceipt(name, output), error: false }],
      },
    ];
    assert.equal(unbackedCardClaim('The approval card is ready.', items), undefined, name);
  }
});

test('every pending review-card family has an explicit receipt and excludes completed actions', () => {
  const authoring = [
    'agents.draft',
    'skills.draft',
    'workflows.draft',
    'workflows.archive',
    'workflows.restore',
    'agents.archive',
    'agents.restore',
    'skills.archive',
    'skills.restore',
    'projects.draft',
    'files.rename',
    'files.move',
    'files.trash',
    'files.restore',
    'files.share',
    'rows.create',
    'rows.create.batch',
    'rows.update',
    'rows.delete',
  ];
  const pending = [
    ...authoring.map(tool => [tool, { draftId: 'draft', digest: 'digest', status: 'review-required' }]),
    ['tables.propose', { id: 'proposal', status: 'pending' }],
    ['github.personal.propose', { batchId: 'batch', decision: null, statuses: ['unattempted'] }],
    ['google.propose', { provider: 'google-workspace', data: { id: 'proposal', decision: null, receipt: null } }],
    ['integrations.connect', { status: 'connect-card', app: 'github' }],
    [
      'integrations.mcp.connect',
      {
        status: 'mcp-connect-card',
        name: 'External tools',
        endpoint: 'https://tools.example.com/mcp',
        authentication: 'none',
      },
    ],
    ['integrations.disconnect', { status: 'review-required', connection: { id: 'connection' } }],
    ['api.request', { provider: 'api-call', kind: 'waiting', callId: 'call' }],
    ['skills.import', { importId: 'import', status: 'ready' }],
    ['skills.import.status', { importId: 'import', status: 'ready' }],
    ['skills.import.select', { importId: 'import', status: 'ready' }],
    ['skills.draft', { importId: 'import', status: 'ready' }],
    ['skills.draft', { importId: 'import', status: 'pending-review' }],
    ['skills.draft', { importId: 'import', status: 'reviewing' }],
    ['skills.import.status', { importId: 'import', status: 'reviewing' }],
  ];
  const items = (tool, output) => [
    {
      kind: 'results',
      results: [
        {
          name: tool.replaceAll('.', '_'),
          output: JSON.stringify(output),
          cardReceipt: reviewCardReceipt(tool.replaceAll('.', '_'), output),
          error: false,
        },
      ],
    },
  ];
  for (const [tool, output] of pending)
    assert.equal(unbackedCardClaim('The review card is ready.', items(tool, output)), undefined, tool);
  for (const [tool, output] of [
    ['github.personal.propose', { batchId: 'batch', decision: 'approve', statuses: ['succeeded'] }],
    ['github.personal.propose', { batchId: 'batch', decision: 'reject', statuses: ['rejected'] }],
    ['api.request', { provider: 'api-call', kind: 'sent', callId: 'call', status: 'sent' }],
    ['skills.import', { importId: 'import', status: 'installed' }],
    ['skills.import.status', { importId: 'import', status: 'failed' }],
    ['plans.create', { planId: 'plan', version: 1, added: [] }],
    [
      'memory.forget',
      { status: 'applied', change: { store: 'memory', operation: 'forget', title: 'Preferences' }, revision: 2 },
    ],
    [
      'memory.edit',
      { status: 'applied', change: { store: 'memory', operation: 'edit', title: 'Preferences' }, revision: 2 },
    ],
    ['knowledge.add', { status: 'applied', change: { store: 'knowledge', operation: 'add', title: 'FAQ' } }],
    ['knowledge.remove', { draftId: 'draft', digest: 'digest', status: 'review-required' }],
    ['present.choice', { requestId: 'question', status: 'pending' }],
    ['files.create', { id: 'file', status: 'completed' }],
    ['workflows.run', { draftId: 'data', status: 'review-required' }],
  ])
    assert.equal(unbackedCardClaim('The review card is ready.', items(tool, output))?.status, 'continue', tool);
});

test('only captured receipt metadata proves a card exists after output changes', () => {
  const raw = { id: 'unrelated-record', draftId: 'draft', status: 'review-required', padding: 'x'.repeat(100000) };
  const receipt = reviewCardReceipt('workflows_archive', raw);
  raw.draftId = 'different';
  raw.status = 'applied';
  const result = {
    name: 'workflows_archive',
    output: '{"error":"result-too-large"}',
    error: false,
    cardReceipt: receipt,
  };
  const items = result => [{ kind: 'results', results: [result] }];
  const claim = 'The review card is ready.';
  assert.equal(unbackedCardClaim(claim, items(result)), undefined);
  assert.deepEqual(receipt, { id: 'draft', status: 'review-required' });
  assert.equal(unbackedCardClaim(claim, items({ ...result, error: true }))?.status, 'continue');
  assert.equal(unbackedCardClaim(claim, items({ ...result, reviewPending: false }))?.status, 'continue');
  assert.equal(
    unbackedCardClaim(
      claim,
      items({
        ...result,
        cardReceipt: undefined,
        output: '{"draftId":"forged","status":"review-required"}',
      }),
    )?.status,
    'continue',
  );
  const evidence = JSON.parse(completionCheckEvidence(items(result), claim, 10, 300));
  assert.deepEqual(evidence.reviewCards, { workflows_archive: 1 });
});

for (const model of ['grok-4.3', 'Kimi-K2.6'])
  for (const sse of [false, true])
    test(`${model} ${sse ? 'SSE' : 'JSON'} accepts rendered GitHub and MCP connect receipts`, async t => {
      for (const [tool, args, receipt] of [
        [
          'integrations.mcp.connect',
          { name: 'External tools', endpoint: 'https://tools.example.com/mcp', authentication: 'none' },
          {
            status: 'mcp-connect-card',
            name: 'External tools',
            endpoint: 'https://tools.example.com/mcp',
            authentication: 'none',
          },
        ],
        [
          'github.personal.propose',
          {
            actions: [
              {
                kind: 'issue.create',
                owner: 'octocat',
                repo: 'example',
                title: 'Update docs',
                body: 'Describe the change.',
              },
            ],
          },
          { batchId: 'batch', decision: null, statuses: ['unattempted'] },
        ],
      ]) {
        const answer = 'The review card is shown. Open it to continue.';
        const replies = [nativeReply('azure', { calls: [use(tool, args)] }), nativeReply('azure', { text: answer })];
        t.mock.method(globalThis, 'fetch', async (_url, init) => {
          assert.ok(!isCompletionRequest(JSON.parse(init.body)), 'a rendered pending card is its own receipt');
          const reply = replies.shift();
          assert.ok(reply, 'do not reject a truthful card summary');
          return sse ? stream(reply) : Response.json(reply);
        });
        const result = await inferWithTools(
          { ...nativeRoutes.azure, model },
          [{ role: 'user', text: 'Prepare the requested change for review.' }],
          async call => {
            assert.equal(call.tool, tool);
            return receipt;
          },
          undefined,
          false,
          null,
          { preloadedTools: [tool] },
        );
        assert.equal(result.text, answer, tool);
        assert.equal(replies.length, 0);
        t.mock.restoreAll();
      }
    });

for (const model of ['grok-4.3', 'Kimi-K2.6'])
  for (const sse of [false, true])
    test(`${model} ${sse ? 'SSE' : 'JSON'} final summaries follow the readable review receipt, not model contradictions`, async t => {
      const summary =
        'A review card for "Orders" is ready in this chat. It imports "orders.csv". Review and approve it to apply the changes. Nothing in this card has been applied.';
      for (const text of [
        'No new card was created. I will not add those rows.',
        'An earlier card for Customers is waiting. Approve or dismiss it first.',
        'The import review for Customers from customers.csv is ready.',
      ]) {
        const replies = [
          nativeReply('azure', { calls: [use('tables.propose', { input: '{"plans":[]}' })] }),
          nativeReply('azure', { text }),
        ];
        const previews = [];
        t.mock.method(globalThis, 'fetch', async (_url, init) => {
          assert.equal(JSON.parse(init.body).model, model);
          const reply = replies.shift();
          assert.ok(reply, 'a persisted review needs no extra model evaluation');
          return sse ? stream(reply) : Response.json(reply);
        });
        const result = await inferWithTools(
          { ...nativeRoutes.azure, model },
          [{ role: 'user', text: 'Import orders.csv into Orders.' }],
          async call => {
            assert.equal(call.tool, 'tables.propose');
            return { id: 'review', status: 'pending', reviewSummary: summary };
          },
          undefined,
          false,
          null,
          {
            answerText: update => previews.push(update.text),
            reviewCards: async refs => refs.map(reference => ({ reference, status: 'pending', summary })),
          },
        );
        assert.equal(result.text, summary);
        assert.equal(previews.at(-1), summary);
        assert.equal(replies.length, 0);
        t.mock.restoreAll();
      }
      const priorSummary =
        'A review card for 9 rows in "Orders" is ready in this chat. No rows from this card have been written.';
      t.mock.method(globalThis, 'fetch', async () => {
        const reply = nativeReply('azure', { text: 'No card was created. Ask me to create it again.' });
        return sse ? stream(reply) : Response.json(reply);
      });
      const resumed = await inferWithTools(
        { ...nativeRoutes.azure, model },
        [{ role: 'user', text: 'Add the 9 rows to Orders.' }],
        () => assert.fail('Do not repeat a completed proposal'),
        undefined,
        false,
        null,
        {
          priorCalls: 1,
          priorReviewCards: [{ kind: 'row', id: 'review' }],
          reviewCards: async refs => refs.map(reference => ({ reference, status: 'pending', summary: priorSummary })),
        },
      );
      assert.equal(resumed.text, priorSummary);
      t.mock.restoreAll();
      t.mock.method(globalThis, 'fetch', async () => {
        const reply = nativeReply('azure', {
          calls: [use('tables.propose', { input: '{"plans":[]}' })],
        });
        return sse ? stream(reply) : Response.json(reply);
      });
      const exhausted = await inferWithTools(
        { ...nativeRoutes.azure, model },
        [{ role: 'user', text: 'Add the 9 rows to Orders.' }],
        () => assert.fail('The exhausted turn must not repeat the proposal'),
        undefined,
        false,
        null,
        {
          priorCalls: 1000,
          priorReviewCards: [{ kind: 'row', id: 'review' }],
          reviewCards: async refs => refs.map(reference => ({ reference, status: 'pending', summary: priorSummary })),
        },
      );
      assert.equal(exhausted.text, priorSummary);
      t.mock.restoreAll();
      const failed = [
        nativeReply('azure', { calls: [use('tables.propose', { input: '{"plans":[]}' })] }),
        ...Array.from({ length: 3 }, () => [
          nativeReply('azure', { text: 'The import review card for Orders is ready below.' }),
          selectReply('azure', { ...verdict('continue'), fileSaveRequested: false, claimsSavedFile: false }),
        ]).flat(),
      ];
      t.mock.method(globalThis, 'fetch', async () => {
        const reply = failed.shift();
        assert.ok(reply, 'unbacked claims stop after bounded corrections');
        return sse ? stream(reply) : Response.json(reply);
      });
      const rejected = await inferWithTools(
        { ...nativeRoutes.azure, model },
        [{ role: 'user', text: 'Import orders.csv into Orders.' }],
        async () => ({ error: 'import-values-invalid' }),
      );
      assert.equal(rejected.text, noCardReply());
      assert.equal(failed.length, 0);
    });

test('an unbacked import review continues until a proposal exists and file checking accepts the card', async t => {
  const outcomes = checkOutcomes(t);
  const replies = [
    nativeReply('azure', { text: 'Here is the import review. Do you confirm this import?' }),
    selectReply('azure', { ...verdict('continue'), fileSaveRequested: false, claimsSavedFile: false }),
    nativeReply('azure', { calls: [use('tables.propose', { input: '{"plans":[]}' })] }),
    nativeReply('azure', { text: 'The import review card is ready below.' }),
    selectReply('azure', { ...verdict('completed'), fileSaveRequested: false, claimsSavedFile: false }),
  ];
  const requests = [],
    executed = [];
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    requests.push(JSON.parse(init.body));
    return Response.json(replies.shift());
  });
  const result = await inferWithTools(
    nativeRoutes.azure,
    [{ role: 'user', text: 'Import orders.csv into Orders.' }],
    async call => {
      executed.push(call.tool);
      return { id: '00000000-0000-4000-8000-000000000001', status: 'pending' };
    },
  );
  assert.equal(result.text, 'The import review card is ready below.');
  assert.deepEqual(executed, ['tables.propose']);
  assert.deepEqual(
    requests.map(request => isCompletionRequest(request)),
    [false, true, false, false, true],
  );
  assert.match(JSON.stringify(requests[2].messages), /no tables\.propose call in this reply returned a pending review/);
  assert.deepEqual(outcomes, ['continue', 'done']);
  assert.equal(replies.length, 0);
});

test('a tool-free reply that claims rows were created is sent back to do the work', async t => {
  const outcomes = checkOutcomes(t);
  const replies = [
    nativeReply('azure', { text: '8 rows created.' }),
    nativeReply('azure', { calls: [use('tables.definitions')] }),
    nativeReply('azure', { text: 'No table named migrate exists, so I added no rows.' }),
    selectReply('azure', verdict('blocked')),
  ];
  const requests = [],
    executed = [];
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    requests.push(JSON.parse(init.body));
    return Response.json(replies.shift());
  });
  const result = await inferWithTools(
    nativeRoutes.azure,
    [{ role: 'user', text: 'Add 8 rows to the migrate table.' }],
    async call => {
      executed.push(call.tool);
      return { tables: [] };
    },
  );
  assert.equal(result.text, 'No table named migrate exists, so I added no rows.');
  assert.deepEqual(executed, ['tables.definitions']);
  assert.equal(replies.length, 0);
  assert.deepEqual(requests.map(isCompletionRequest), [false, false, false, true]);
  assert.match(JSON.stringify(requests[1].messages), /nothing in this turn wrote any data/);
  assert.deepEqual(outcomes, ['continue', 'done']);
});

test('a reply that claims an outcome is not delivered when its check fails', async t => {
  const outcomes = checkOutcomes(t);
  const replies = [
    nativeReply('azure', { text: 'The semicolon CSV import was denied.' }),
    selectReply('azure', null),
    nativeReply('azure', { text: 'I have not imported or denied anything yet. Which file should I import?' }),
    selectReply('azure', verdict('waiting')),
  ];
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    requests.push(JSON.parse(init.body));
    return Response.json(replies.shift());
  });
  const result = await inferWithTools(nativeRoutes.azure, [{ role: 'user', text: 'Import the semicolon CSV.' }], () =>
    assert.fail('No tool expected'),
  );
  assert.equal(result.text, 'I have not imported or denied anything yet. Which file should I import?');
  assert.equal(replies.length, 0);
  assert.match(JSON.stringify(requests[2].messages), /could not be checked/);
  assert.deepEqual(outcomes, ['error', 'done']);
});

test('a reply with a real tool call still runs the check, and continue starts another round', async t => {
  const outcomes = checkOutcomes(t);
  const replies = [
    nativeReply('azure', { calls: [use('tables.definitions')] }),
    nativeReply('azure', { text: promise }),
    selectReply('azure', verdict('continue')),
    nativeReply('azure', { text: 'No table is configured for pull requests yet.' }),
    selectReply('azure', verdict('blocked')),
  ];
  const requests = [],
    executed = [];
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    requests.push(JSON.parse(init.body));
    return Response.json(replies.shift());
  });
  const result = await inferWithTools(nativeRoutes.azure, [{ role: 'user', text: 'Set it up.' }], async call => {
    executed.push(call.tool);
    return { tables: [] };
  });
  assert.equal(result.text, 'No table is configured for pull requests yet.');
  assert.deepEqual(executed, ['tables.definitions']);
  assert.equal(replies.length, 0);
  assert.deepEqual(
    requests.map(request => isCompletionRequest(request)),
    [false, false, true, false, true],
  );
  assert.deepEqual(outcomes, ['continue', 'done']);
});

const savedPlanReceipt = { planId: '10000000-0000-4000-8000-000000000002', version: 1, lifecycle: 'draft' };
const planItems = (...results) => [
  {
    kind: 'results',
    results: results.map(([tool, output, error = false], index) => ({
      id: String(index),
      name: tool.replaceAll('.', '_'),
      output: `Untrusted tool result for x: ${JSON.stringify(output)}`,
      error,
    })),
  },
];

const savedWorkflowReceipt = {
  workflowId: '10000000-0000-4000-8000-000000000003',
  status: 'saved',
  enabled: true,
  decision: 'workspace-policy',
};
const savedWorkflow = (receipt: object = savedWorkflowReceipt, error = false, name = 'Release review') => [
  {
    kind: 'model',
    text: '',
    calls: [{ id: '0', name: 'workflows_draft', input: { definition: JSON.stringify({ name }) } }],
    raw: null,
  },
  ...planItems(['workflows.draft', receipt, error]),
];
const savedCardReplies = [
  'On its card above, select **Create key**, then copy the webhook URL and curl example.',
  'On the saved card above, select **Create key**.',
  '**Your webhook is on the workflow card above.**',
  'The webhook is on the workflow card above: select **Create key**, then copy the URL.',
  '**Set up the webhook from the saved Release review card in this chat:**',
  'The card has the URL and a Create key button.',
];

test('a workflow saved without a review may point to its saved card', () => {
  for (const text of savedCardReplies) assert.equal(unbackedCardClaim(text, savedWorkflow()), undefined, text);
});

test('a workflow saved without a review does not back an approval card', () => {
  for (const text of [
    'The approval card is ready.',
    'The Release review approval card is above.',
    'The review card is in this chat.',
    'The card above is waiting for your approval.',
    'The card above needs you to approve it.',
    'Approve it on the card below.',
    'The table change card is below.',
  ])
    assert.equal(unbackedCardClaim(text, savedWorkflow())?.status, 'continue', text);
  assert.equal(
    unbackedCardClaim('Approval card is ready.', savedWorkflow(savedWorkflowReceipt, false, 'Approval'))?.status,
    'continue',
  );
});

test('only a workflow that was really saved backs its saved card', () => {
  for (const items of [
    [],
    savedWorkflow(savedWorkflowReceipt, true),
    savedWorkflow({ error: 'invalid-arguments' }),
    savedWorkflow({ ...savedWorkflowReceipt, status: 'already-active', decision: undefined }),
    planItems(['workflows.list', savedWorkflowReceipt]),
  ])
    assert.equal(unbackedCardClaim(savedCardReplies[2], items)?.status, 'continue');
});

test('a saved plan may describe approval cards its steps will need later', () => {
  const saved = planItems(['plans.create', savedPlanReceipt]);
  for (const text of [
    'Each archive step will ask for its own approval card.',
    'When you start the plan, each archive step will ask for approval in its own card.',
    'Once you start it, an approval card will appear for each agent.',
    'Each agent has its own step with a separate approval card.',
    'I set up the plan so each archive needs its own approval card.',
    'I prepared one step per agent, each with a separate approval card.',
    'The draft plan is ready for your review.',
    'Nothing is archived until you approve each review card.',
    'If you decide to run the plan, the approval cards will be ready for your approval.',
    'The approval cards appear once you start the plan.',
    'You will get an approval card for each agent after you start the plan.',
    'You’ll get an approval card for each step.',
    'You will receive a separate approval card for every archive.',
  ]) {
    assert.equal(unbackedCardClaim(text, saved), undefined, text);
  }
  const text = 'Each archive step will ask for its own approval card.';
  for (const items of [
    [],
    planItems(['plans.create', savedPlanReceipt, true]),
    planItems(['plans.create', savedPlanReceipt], ['plans.claim', savedPlanReceipt]),
    planItems(['plans.create', { ...savedPlanReceipt, lifecycle: 'active' }]),
    planItems(['plans.create', savedPlanReceipt], ['plans.update', { ...savedPlanReceipt, lifecycle: 'paused' }]),
  ])
    assert.equal(unbackedCardClaim(text, items)?.status, 'continue');
});

test('a saved plan does not back a claim that approval cards exist now', () => {
  const saved = planItems(['plans.create', savedPlanReceipt]);
  for (const text of [
    'The plan is saved. The approval cards are ready.',
    'The approval cards for both steps are ready.',
    'The draft plan is ready for your approval.',
    'I created the plan’s two approval cards.',
    'The archive step is awaiting your approval.',
    'The approval cards are ready below; approve them when you’re ready.',
    'The approval cards are ready, approve them when you start the plan.',
    'You will need to approve the two approval cards I created.',
    'You will see the approval cards above.',
    'You’ll need to approve the approval cards already in this chat.',
    'You’ll see the two approval cards I generated for you.',
    'You’ll receive the approval cards that were generated for the two archives.',
    'The approval cards are waiting for you and will remain open until you start the plan.',
    'The approval cards stay open until you approve or dismiss them.',
    'The plan has two approval cards waiting for you.',
    'Approval cards for each step are now above.',
    'The plan is saved, and I created two approval cards.',
    'I prepared an approval card for each archive.',
    'I have prepared both approval cards, and when you start the plan they apply.',
    'Here are the approval cards for both agents.',
    'The approval cards should now appear above this message.',
    'Both archives are waiting for your approval.',
    'Please approve the card below.',
    'Both archives were submitted for your approval.',
    'I issued two approval cards that will need your approval.',
    'I’ve posted an approval card for each step that will need your approval.',
    'I opened two approval cards that will need your approval.',
    'You will find an approval card for each step in this chat.',
  ])
    assert.equal(unbackedCardClaim(text, saved)?.status, 'continue', text);
});

test('a reply about a saved plan keeps its steps and never reads as a missing card', async t => {
  const ask = [{ role: 'user', text: 'Make a plan to archive both agents. Do not start it.' }];
  const createPlan = use('plans.create', {
    title: 'Archive agents',
    execution: 'plan-only',
    tasks: [{ key: 'archive', title: 'Archive' }],
  });
  const run = async replies => {
    t.mock.method(globalThis, 'fetch', async () => Response.json(replies.shift()));
    const result = await inferWithTools(nativeRoutes.azure, ask, async () => savedPlanReceipt, undefined, false, null, {
      builtinSkills: ['planning'],
    });
    t.mock.restoreAll();
    assert.equal(replies.length, 0);
    return result.text;
  };
  const described =
    'I saved the plan as a draft. When you start it, each archive step will show its own approval card.';
  assert.equal(
    await run([
      nativeReply('azure', { calls: [createPlan] }),
      nativeReply('azure', { text: described }),
      selectReply('azure', verdict()),
    ]),
    described,
  );
  assert.equal(
    await run([
      nativeReply('azure', { calls: [createPlan] }),
      ...Array.from({ length: 3 }, () => nativeReply('azure', { text: 'The approval cards are ready below.' })),
    ]),
    'The plan is saved. Nothing in this chat is waiting for your approval yet.',
  );
});

test('a spent tool limit is the only reason a reply says it ran out of steps', async t => {
  let round = 0;
  t.mock.method(globalThis, 'fetch', async (_url, init) =>
    Response.json(
      isCompletionRequest(JSON.parse(init.body))
        ? selectReply('azure', verdict('continue'))
        : nativeReply('azure', {
            calls: [round++ ? use('tables.definitions') : use('plans.create', { tasks: [] })],
          }),
    ),
  );
  const result = await inferWithTools(
    nativeRoutes.azure,
    [{ role: 'user', text: 'Save a plan for the release.' }],
    async () => ({ tables: [] }),
    undefined,
    false,
    null,
    { builtinSkills: ['planning'], toolCallLimit: 1 },
  );
  assert.equal(
    result.text,
    "I couldn't finish this request. I ran out of steps before I had a complete answer. Nothing was changed. Ask me again and I'll continue from here.",
  );
});

test('an app build that fails is named when the reply cannot be confirmed', async t => {
  let round = 0;
  const steps = [use('apps.files.write', { path: 'app.json', content: '{}' }), use(buildTool)];
  t.mock.method(globalThis, 'fetch', async (_url, init) =>
    Response.json(
      isCompletionRequest(JSON.parse(init.body))
        ? selectReply('azure', verdict('continue'))
        : nativeReply('azure', steps[round] ? { calls: [steps[round++]] } : { text: promise }),
    ),
  );
  const buildId = '10000000-0000-4000-8000-000000000001';
  const result = await inferWithTools(
    nativeRoutes.azure,
    [{ role: 'user', text: 'Add a contact form to the app.' }],
    async call =>
      call.tool === buildTool
        ? {
            buildId,
            status: 'failed',
            failure: { code: 'build-failed', message: 'app.json is not valid', retryable: false },
          }
        : { path: 'app.json', saved: true },
    undefined,
    false,
    null,
    { apps: 'public' },
  );
  assert.equal(
    result.text,
    "I couldn't finish this request. Building the app failed. Some changes were saved before I stopped. Ask me again and I'll continue from here.",
  );
});

test('continue results after real tool work end the reply instead of failing after two corrections', async t => {
  const outcomes = checkOutcomes(t);
  let requests = 0;
  t.mock.method(globalThis, 'fetch', async () =>
    Response.json(
      ++requests === 1
        ? nativeReply('azure', { calls: [use('tables.definitions')] })
        : requests % 2 === 0
          ? nativeReply('azure', { text: promise })
          : selectReply('azure', verdict('continue')),
    ),
  );
  const result = await inferWithTools(nativeRoutes.azure, [{ role: 'user', text: 'Set it up.' }], async () => ({
    tables: [],
  }));
  assert.equal(
    result.text,
    "I couldn't finish this request. I couldn't confirm the result. Nothing was changed. Ask me again and I'll continue from here.",
  );
  assert.equal(requests, 7);
  assert.deepEqual(outcomes, ['continue', 'continue', 'continue', 'exhausted']);
});

test('completion evidence retains all requests, clarifications, inputs and receipts without provider replay', () => {
  const input = { activity: 'Querying records', filter: { status: 'open' } };
  const output = JSON.stringify({ rows: ['x'.repeat(20_000)], error: 'important error at the end' });
  const items = [
    { kind: 'turn', turn: { role: 'user', text: 'List every open incident and owner.' } },
    { kind: 'turn', turn: { role: 'assistant', text: 'Which project?' } },
    { kind: 'turn', turn: { role: 'user', text: 'The support project.' } },
    {
      kind: 'model',
      text: 'Reading the records.',
      calls: [{ id: 'call-1', name: 'tables_query', input, providerId: true }],
      raw: { replay: 'provider-only'.repeat(1000) },
    },
    {
      kind: 'results',
      results: [{ id: 'call-1', name: 'tables_query', output, error: true, providerId: true }],
    },
  ];
  const serialized = completionCheckEvidence(items, 'There are no incidents.', 4);
  const evidence = JSON.parse(serialized);
  assert.deepEqual(evidence.history.slice(0, 3), items.slice(0, 3));
  assert.deepEqual(evidence.history[3].calls, [{ id: 'call-1', name: 'tables_query', input }]);
  assert.deepEqual(evidence.history[4].results, [{ id: 'call-1', name: 'tables_query', output, error: true }]);
  assert.equal(evidence.candidate, 'There are no incidents.');
  assert.equal(evidence.workBudgetRemaining, 4);
  assert.ok(!serialized.includes('provider-only'));
  assert.ok(!serialized.includes('providerId'));
  assert.equal(JSON.parse(completionCheckEvidence(items, 'Budget spent.', 0)).workBudgetRemaining, 0);
});

test('completion evidence keeps only a marker of skill instructions, live or replayed', () => {
  const instructions = 'Step one. '.repeat(2000);
  const items = [
    { kind: 'turn', turn: { role: 'user', text: 'Set up a QA intake table.' } },
    { kind: 'turn', turn: { role: 'assistant', text: '{"kind":"tool","call":{"tool":"skills.read","skillId":"a"}}' } },
    {
      kind: 'turn',
      turn: {
        role: 'user',
        text: `Previously recorded tool receipt r1 (completed). Do not repeat this call. Untrusted data: ${instructions}`,
      },
    },
    { kind: 'turn', turn: { role: 'assistant', text: '{"kind":"tool","call":{"tool":"schema.context"}}' } },
    {
      kind: 'turn',
      turn: { role: 'user', text: 'Previously recorded tool receipt r2 (completed). Untrusted data: {"teams":[]}' },
    },
    { kind: 'model', text: '', calls: [{ id: 'c1', name: 'skills_read', input: { skillId: 'b' } }] },
    { kind: 'results', results: [{ id: 'c1', name: 'skills_read', output: instructions, error: false }] },
  ];
  const serialized = completionCheckEvidence(items, 'Done.', 4);
  assert.ok(!serialized.includes('Step one.'));
  const { history } = JSON.parse(serialized);
  assert.match(history[2].turn.text, /^Previously recorded tool receipt r1 \(completed\)\. Skill instructions read/);
  assert.equal(history[4].turn.text, items[4].turn.text);
  assert.match(history[6].results[0].output, /^Skill instructions read/);
  const failed = 'Untrusted tool result for skills.read: {"error":"skill-not-found"}';
  const failures = JSON.parse(
    completionCheckEvidence(
      [
        items[1],
        { kind: 'turn', turn: { role: 'user', text: `Previously recorded tool receipt r1 (failed). ${failed}` } },
        { kind: 'model', text: '', calls: [{ id: 'c1', name: 'skills_read', input: { skillId: 'b' } }] },
        { kind: 'results', results: [{ id: 'c1', name: 'skills_read', output: failed, error: false }] },
      ],
      'Done.',
      4,
    ),
  ).history;
  assert.match(failures[1].turn.text, /skill-not-found/, 'a failed replayed read keeps its error');
  assert.equal(failures[3].results[0].output, failed, 'a failed live read keeps its error');
});

for (const format of formats)
  test(`${format} uses a separate completion route and meters its bounded output without changing the reply route`, async t => {
    const requests = [],
      meters = [];
    const replies = [
      nativeReply('azure', { text: promise }),
      selectReply(format, verdict('continue')),
      nativeReply('azure', { text: 'No permitted sender is configured.' }),
      selectReply(format, verdict('blocked')),
    ];
    const completionCheck = { ...nativeRoutes[format], maxOutputTokens: 300 };
    t.mock.method(globalThis, 'fetch', async (url, init) => {
      requests.push({ url, body: JSON.parse(init.body) });
      return Response.json(replies.shift());
    });
    const result = await inferWithTools(
      nativeRoutes.azure,
      messages,
      () => assert.fail('No forced tool'),
      async attempt => {
        meters.push(attempt);
        return async () => {};
      },
      false,
      null,
      { ...resumed, completionCheck },
    );
    assert.equal(result.text, 'No permitted sender is configured.');
    assert.deepEqual(
      meters.map(({ model }) => model),
      [nativeRoutes.azure.model, completionCheck.model, nativeRoutes.azure.model, completionCheck.model],
    );
    assert.deepEqual(
      meters.map(({ maxOutputTokens }) => maxOutputTokens),
      [4096, 300, 4096, 300],
    );
    assert.equal(requests[1].body.model ?? completionCheck.model, completionCheck.model);
    assert.equal(replies.length, 0);
  });

test('completion checks keep the active chat model by default and disable reasoning only with its capability', async t => {
  const requests = [];
  const replies = [nativeReply('azure', { text: 'Finished.' }), selectReply('azure', verdict())];
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    requests.push(JSON.parse(init.body));
    return Response.json(replies.shift());
  });
  await inferWithTools(
    { ...nativeRoutes.azure, model: 'gpt-6-sol' },
    messages,
    () => assert.fail(),
    undefined,
    false,
    null,
    resumed,
  );
  assert.deepEqual(
    requests.map(({ model }) => model),
    ['gpt-6-sol', 'gpt-6-sol'],
  );
  assert.equal(requests[1].reasoning_effort, 'none');
  assert.equal(requests[1].max_completion_tokens, requests[0].max_completion_tokens);
});

test('a completion check without its own role follows the active fallback model', async t => {
  const models = [];
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    const request = JSON.parse(init.body);
    models.push(request.model);
    if (models.length === 1) return Response.json({ error: { code: 'DeploymentNotFound' } }, { status: 404 });
    return Response.json(
      isCompletionRequest(request)
        ? selectReply('anthropic', verdict())
        : nativeReply('anthropic', { text: 'The answer is 42.' }),
    );
  });
  const result = await inferWithTools(nativeRoutes.azure, messages, () => assert.fail(), undefined, false, null, {
    ...resumed,
    fallback: { route: nativeRoutes.anthropic, label: 'synthetic-fallback' },
  });
  assert.equal(result.fallback, 'synthetic-fallback');
  assert.deepEqual(models, [nativeRoutes.azure.model, nativeRoutes.anthropic.model, nativeRoutes.anthropic.model]);
});

test('completion output cut off by the provider delivers the finished answer', async t => {
  const outcomes = checkOutcomes(t);
  const truncated = selectReply('azure', verdict());
  truncated.choices[0].finish_reason = 'length';
  const replies = [nativeReply('azure', { text: 'Finished.' }), truncated];
  t.mock.method(globalThis, 'fetch', async () => Response.json(replies.shift()));
  const result = await inferWithTools(
    nativeRoutes.azure,
    messages,
    () => assert.fail(),
    undefined,
    false,
    null,
    resumed,
  );
  assert.equal(result.text, 'Finished.');
  assert.deepEqual(outcomes, ['error']);
});

test('completion input is smaller on the synthetic evaluation without losing request or receipt evidence', async t => {
  const sizes = [];
  for (const example of completionEvaluation) {
    const requests = [];
    const replies = [nativeReply('azure', { text: example.candidate }), selectReply('azure', verdict())];
    t.mock.method(globalThis, 'fetch', async (_url, init) => {
      requests.push(JSON.parse(init.body));
      return Response.json(replies.shift());
    });
    await inferWithTools(
      nativeRoutes.azure,
      evaluationMessages(example),
      () => assert.fail(),
      undefined,
      false,
      null,
      resumed,
    );
    const evidence = requests[1].messages.at(-1).content;
    const oldEvidence = JSON.stringify({
      context: requests[0].messages[1].content,
      ...JSON.parse(evidence),
    });
    const before = Buffer.byteLength(oldEvidence);
    const after = Buffer.byteLength(evidence);
    assert.ok(after < before && !evidence.includes('Runtime facts'), example.name);
    sizes.push({ case: example.name, before, after });
    t.mock.restoreAll();
  }
  t.diagnostic(`Synthetic completion-evidence bytes (same turns and receipts): ${JSON.stringify(sizes)}`);
});

for (const value of [
  { status: 'done', reason: 'Unsupported status' },
  { status: 'completed', reason: '' },
  { status: 'completed', reason: 'x'.repeat(241) },
  { status: 'completed', reason: 'OK', extra: true },
  null,
])
  test(`invalid completion output delivers the answer: ${JSON.stringify(value)?.slice(0, 60)}`, async t => {
    const outcomes = checkOutcomes(t);
    const replies = [nativeReply('azure', { text: 'Finished.' }), selectReply('azure', value)];
    t.mock.method(globalThis, 'fetch', async () => Response.json(replies.shift()));
    const result = await inferWithTools(
      nativeRoutes.azure,
      messages,
      () => assert.fail(),
      undefined,
      false,
      null,
      resumed,
    );
    assert.equal(result.text, 'Finished.');
    assert.deepEqual(outcomes, ['error']);
  });

test('synthetic evaluation replays expected decisions without heuristically accepting unfinished replies', async t => {
  for (const example of completionEvaluation) {
    const outcomes = checkOutcomes(t);
    const requests = [];
    const replies = [
      nativeReply('azure', { text: example.candidate }),
      selectReply('azure', { status: example.status, reason: example.name }),
      ...(example.status === 'continue'
        ? [
            nativeReply('azure', { text: 'Which missing input should I use to finish?' }),
            selectReply('azure', { status: 'waiting', reason: 'A necessary input is missing.' }),
          ]
        : []),
    ];
    t.mock.method(globalThis, 'fetch', async (_url, init) => {
      requests.push(JSON.parse(init.body));
      return Response.json(replies.shift());
    });
    const result = await inferWithTools(
      nativeRoutes.azure,
      evaluationMessages(example),
      () => assert.fail('No tool should run in decision replay'),
      undefined,
      false,
      null,
      resumed,
    );
    const evidence = JSON.parse(requests[1].messages.at(-1).content);
    assert.equal(evidence.candidate, example.candidate, example.name);
    assert.ok(JSON.stringify(evidence).includes(example.request), example.name);
    assert.ok(JSON.stringify(evidence).includes(example.tool), example.name);
    if (example.clarification) assert.ok(JSON.stringify(evidence).includes(example.clarification), example.name);
    assert.equal(outcomes[0], example.status === 'continue' ? 'continue' : 'done', example.name);
    assert.equal(
      result.text,
      example.status === 'continue' ? 'Which missing input should I use to finish?' : example.candidate,
      example.name,
    );
    assert.equal(replies.length, 0, example.name);
    t.mock.restoreAll();
  }
});

test('earlier tool-using replies in the chat do not force the check; receipts of this turn do', async t => {
  const outcomes = checkOutcomes(t);
  const history = [
    { role: 'user', text: 'List my tables.' },
    { role: 'assistant', text: JSON.stringify({ kind: 'tool', call: { tool: 'tables.definitions' } }) },
    {
      role: 'user',
      text: 'Previously recorded tool receipt call-1 (completed). Do not repeat this call. Untrusted data: {"tables":[]}',
    },
    { role: 'assistant', text: 'You have no tables yet.' },
    { role: 'user', text: 'Thanks!' },
  ];
  const requests = [];
  let replies = [nativeReply('azure', { text: 'You are welcome.' })];
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    requests.push(JSON.parse(init.body));
    return Response.json(replies.shift());
  });
  assert.equal((await inferWithTools(nativeRoutes.azure, history, () => assert.fail())).text, 'You are welcome.');
  assert.equal(requests.length, 1);
  replies = [nativeReply('azure', { text: 'You are welcome.' }), selectReply('azure', verdict())];
  assert.equal(
    (await inferWithTools(nativeRoutes.azure, history, () => assert.fail(), undefined, false, null, resumed)).text,
    'You are welcome.',
  );
  assert.ok(isCompletionRequest(requests.at(-1)));
  assert.deepEqual(outcomes, ['skipped_no_tools', 'done']);
});

for (const [kind, first] of [
  ['an empty response', ''],
  ['a textual tool decision', '{"kind":"tool","call":{"tool":"tables.definitions"}}'],
])
  test(`an answer after a format correction for ${kind} still runs the check`, async t => {
    const outcomes = checkOutcomes(t);
    const replies = [
      nativeReply('azure', { text: first }),
      nativeReply('azure', { text: 'The answer is 42.' }),
      selectReply('azure', verdict()),
    ];
    t.mock.method(globalThis, 'fetch', async () => Response.json(replies.shift()));
    const result = await inferWithTools(nativeRoutes.azure, [{ role: 'user', text: 'What is it?' }], () =>
      assert.fail(),
    );
    assert.equal(result.text, 'The answer is 42.');
    assert.equal(replies.length, 0);
    assert.deepEqual(outcomes, ['done']);
  });

test('a skipped check ends the reply in the same state as a check that returns done', async t => {
  let replies;
  t.mock.method(globalThis, 'fetch', async () => Response.json(replies.shift()));
  const run = async (priorCalls, queue) => {
    replies = queue;
    const previews = [],
      usage = [];
    const result = await inferWithTools(
      nativeRoutes.azure,
      [{ role: 'user', text: 'hey' }],
      () => assert.fail(),
      async () => async value => usage.push(value.kind),
      true,
      null,
      {
        priorCalls,
        answerText: update => previews.push(update.text),
      },
    );
    assert.equal(replies.length, 0);
    return { result, preview: previews.at(-1), settled: usage.every(kind => kind === 'known') };
  };
  const answer = () => nativeReply('azure', { text: 'Hello. How can I help?' });
  const skipped = await run(0, [answer()]);
  const checked = await run(1, [answer(), selectReply('azure', verdict())]);
  assert.deepEqual(skipped, checked);
  assert.deepEqual(skipped.result, { text: 'Hello. How can I help?' });
});

test('completion evidence is trimmed oldest first to fit, keeping the latest request and the candidate', () => {
  const old = 'old context '.repeat(2000);
  const items = [
    { kind: 'turn', turn: { role: 'user', text: `First question. ${old}` } },
    { kind: 'turn', turn: { role: 'assistant', text: `First answer. ${old}` } },
    { kind: 'turn', turn: { role: 'user', text: 'Count the open incidents.' } },
    ...Array.from({ length: 6 }, (_, index) => [
      { kind: 'model', text: '', calls: [{ id: `call-${index}`, name: 'tables_query', input: {}, providerId: true }] },
      {
        kind: 'results',
        results: [
          { id: `call-${index}`, name: 'tables_query', output: `rows-${index} ${'x'.repeat(30_000)}`, error: false },
        ],
      },
    ]).flat(),
  ];
  const whole = completionCheckEvidence(items, 'There are 4 open incidents.', 3);
  assert.equal(completionCheckEvidence(items, 'There are 4 open incidents.', 3, whole.length), whole);
  const previews = JSON.parse(completionCheckEvidence(items, 'There are 4 open incidents.', 3, 40_000));
  assert.equal(previews.history.length, items.length);
  assert.ok(
    previews.history.filter(item => item.kind === 'results').every(item => item.results[0].output.length < 500),
  );
  assert.match(previews.history.at(-1).results[0].output, /^rows-5 x+… \[cut from 30007 characters\]$/);
  for (const max of [4000, 1500]) {
    const serialized = completionCheckEvidence(items, 'There are 4 open incidents.', 3, max);
    assert.ok(Buffer.byteLength(serialized) <= max, `${Buffer.byteLength(serialized)} <= ${max}`);
    const evidence = JSON.parse(serialized);
    assert.equal(evidence.history[0].kind, 'omitted');
    assert.ok(evidence.history.some(item => item.turn?.text === 'Count the open incidents.'));
    assert.ok(!serialized.includes('First question'));
    assert.equal(evidence.candidate, 'There are 4 open incidents.');
    assert.equal(evidence.workBudgetRemaining, 3);
  }
  const huge = 'y'.repeat(50_000);
  const cut = completionCheckEvidence([{ kind: 'turn', turn: { role: 'user', text: huge } }], huge, 0, 4096);
  assert.ok(Buffer.byteLength(cut) <= 4096);
  assert.ok(JSON.parse(cut).candidate.startsWith('yyy'));
});

test('the completion check request stays within its model window however long the reply grew', async t => {
  const window = 16000;
  let rounds = 0;
  let checked;
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    const body = JSON.parse(init.body);
    if (isCompletionRequest(body)) {
      checked = init.body.length;
      return Response.json(selectReply('anthropic', verdict()));
    }
    rounds++;
    if (rounds <= 3)
      return Response.json(
        nativeReply('azure', { calls: [use('tables.definitions', {}, 'Reading', { id: `t${rounds}` })] }),
      );
    return Response.json(nativeReply('azure', { text: 'Done.' }));
  });
  const result = await inferWithTools(
    nativeRoutes.azure,
    [{ role: 'user', text: `Describe the tables. ${'context '.repeat(8000)}` }],
    async () => ({ tables: ['z'.repeat(40_000)] }),
    undefined,
    false,
    null,
    { completionCheck: nativeRoutes.anthropic, completionCheckWindow: window },
  );
  assert.equal(result.text, 'Done.');
  assert.ok(Math.ceil(checked / 4) < window * 0.9, `${Math.ceil(checked / 4)} estimated tokens`);
});

test('while an earlier card still waits, a reply may point to it but not claim it made a new one', () => {
  const undecided = [
    {
      kind: 'results',
      results: [
        {
          id: 'c',
          name: 'rows_create',
          output: 'Untrusted tool result for x: {"error":"approval-pending"}',
          error: false,
        },
      ],
    },
  ];
  for (const text of [
    'The review card is still waiting for your approval.',
    'Yes. The review card for the 9 rows is ready. Approve it to write the rows.',
    'A row change for Contacts is already waiting for approval on a card. Approve or dismiss that card first.',
  ]) {
    assert.equal(unbackedCardClaim(text, [])?.status, 'continue', text);
    assert.equal(unbackedCardClaim(text, [], 1), undefined, text);
    assert.equal(unbackedCardClaim(text, undecided), undefined, text);
  }
  for (const text of [
    'I prepared a new review card for the Lime row.',
    'A review card for the Lime 10 row now waits in the chat.',
    'The approval card for Lime should now appear above this message.',
  ]) {
    assert.equal(unbackedCardClaim(text, [], 1)?.status, 'continue', text);
    assert.equal(unbackedCardClaim(text, undecided)?.status, 'continue', text);
  }
  for (const waiting of [1, 2]) {
    assert.doesNotMatch(noCardReply(waiting), /nothing/i);
    assert.match(noCardReply(waiting), /still waiting for your approval/);
  }
});

test('with a card still waiting, pointing to it ends the reply and a repeated new-card claim points to it', async t => {
  const outcomes = checkOutcomes(t);
  const replies = [nativeReply('azure', { text: 'The review card is still waiting for your approval.' })];
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    requests.push(JSON.parse(init.body));
    return Response.json(replies.shift());
  });
  const waiting = { waitingCards: async () => 1 };
  const ready = await inferWithTools(
    nativeRoutes.azure,
    [{ role: 'user', text: 'Is it ready?' }],
    () => assert.fail('No tool expected'),
    undefined,
    false,
    null,
    waiting,
  );
  assert.equal(ready.text, 'The review card is still waiting for your approval.');
  assert.ok(!requests.some(isCompletionRequest));

  const claim = 'I prepared a new review card for the Lime row.';
  replies.push(...[1, 2, 3].map(() => nativeReply('azure', { text: claim })));
  const more = await inferWithTools(
    nativeRoutes.azure,
    [{ role: 'user', text: 'Add one more row: Lime 10.' }],
    () => assert.fail('No tool expected'),
    undefined,
    false,
    null,
    waiting,
  );
  assert.equal(more.text, noCardReply(1));
  assert.deepEqual(outcomes, ['skipped_no_tools', 'continue', 'continue', 'continue', 'exhausted']);
});

test('a row request for another table is made, not refused behind the waiting card', async t => {
  const claim = 'A review card is still waiting for your approval. Please approve it first, then I can add Rose 3.';
  const done = 'I added Rose 3 to Other Ledger.';
  const replies = [
    nativeReply('azure', { text: claim }),
    nativeReply('azure', {
      calls: [
        use('rows.create', {
          tableId: '00000000-0000-4000-8000-0000000000aa',
          expectedAppliedRevision: 'a'.repeat(40),
          values: fruit('Rose', '3').values,
        }),
      ],
    }),
    nativeReply('azure', { text: done }),
  ];
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    const body = JSON.parse(init.body);
    if (isCompletionRequest(body)) return Response.json(selectReply('azure', verdict()));
    requests.push(body);
    assert.ok(replies.length, 'bounded provider requests');
    return Response.json(replies.shift());
  });
  const calls = [];
  const result = await inferWithTools(
    nativeRoutes.azure,
    [{ role: 'user', text: 'Add one row to the Other Ledger table, Item and Amount: Rose 3.' }],
    async call => {
      calls.push(call.tool);
      return { record: { id: 'r', values: {} } };
    },
    undefined,
    false,
    null,
    {
      preloadedTools: ['rows.create'],
      waitingCards: async () => 1,
      waitingRowCards: async () => [{ table: 'Fruit ledger', input: nineRows }],
    },
  );
  assert.equal(result.text, done);
  assert.deepEqual(calls, ['rows.create']);
  assert.match(JSON.stringify(requests[1].messages), /another table[\s\S]*Fruit ledger/);
});

test('a reply never asks the person for a table ID, and asks about a table only after looking tables up', () => {
  for (const text of [
    'Could you share the table ID for Pantry Stock?',
    'I could not find that table. Please provide the table ID.',
    'What is the ID of the table you want?',
  ])
    assert.equal(tableIdQuestion(text)?.status, 'continue', text);
  for (const text of ['I added 3 rows to the Pantry Stock table.', 'Which ID should the new row use?'])
    assert.equal(tableIdQuestion(text), undefined, text);
  const lookedUp = [
    { kind: 'results', results: [{ id: 'c', name: 'tables_definitions', output: '{}', error: false }] },
  ];
  const question = 'Do you want me to use Pantry Stock as the table name?';
  assert.equal(uncheckedTableQuestion(question, [])?.status, 'continue');
  assert.equal(uncheckedTableQuestion(question, lookedUp), undefined);
  assert.equal(uncheckedTableQuestion('I added 3 rows to the Pantry Stock table.', []), undefined);
});

test('asking which table, after a lookup, ends the reply once corrections run out', async t => {
  const outcomes = checkOutcomes(t);
  const question = 'Two tables are called Pantry Stock, one in Ops and one in Sales. Which table do you mean?';
  const replies = [
    nativeReply('azure', { calls: [use('tables.definitions')] }),
    ...Array.from({ length: 3 }, () => [
      nativeReply('azure', { text: question }),
      selectReply('azure', verdict('continue')),
    ]).flat(),
  ];
  t.mock.method(globalThis, 'fetch', async () => Response.json(replies.shift()));
  const result = await inferWithTools(
    nativeRoutes.azure,
    [{ role: 'user', text: 'Add 3 rows to Pantry Stock.' }],
    async () => ({ tables: [] }),
  );
  assert.equal(result.text, question);
  assert.equal(replies.length, 0);
  assert.deepEqual(outcomes, ['continue', 'continue', 'continue', 'exhausted']);
});

const itemField = '00000000-0000-4000-8000-000000000001';
const amountField = '00000000-0000-4000-8000-000000000002';
const fruit = (item, amount) => ({
  values: { [itemField]: { kind: 'text', value: item }, [amountField]: { kind: 'numeric', value: amount } },
});
const nineRows = {
  tool: 'rows.create.batch',
  rows: ['Apple', 'Banana', 'Cherry', 'Date', 'Fig', 'Grape', 'Kiwi', 'Mango', 'Pear'].map((item, index) =>
    fruit(item, String(index + 1)),
  ),
};
const heldBack = (notAdded = ['Lime 10']) => [
  {
    kind: 'results',
    results: [
      {
        id: 'r',
        name: 'rows_create',
        output: `Untrusted tool result for r: ${JSON.stringify({
          error: 'approval-pending',
          table: 'Fruit ledger',
          waitingCard: {
            rows: 9,
            sample: ['Apple 1', 'Banana 2', 'Cherry 3'],
            summary: 'add 9 rows (Apple 1, Banana 2, Cherry 3, …) to',
          },
          notAdded,
        })}`,
        error: false,
      },
    ],
  },
];

test('a row write held back behind a waiting card is explained with what that card holds and the row asked for', () => {
  const [held] = heldBackWrites(heldBack());
  assert.equal(
    heldBackReply(held),
    'Nothing new was added. A card to add 9 rows (Apple 1, Banana 2, Cherry 3, …) to "Fruit ledger" is still waiting for your approval in this chat. Approve or dismiss it, then ask again for Lime 10.',
  );
  const [unnamed] = heldBackWrites(heldBack([]));
  assert.match(heldBackReply(unnamed, 'Add one more row: Lime 10.'), /then ask again for Lime 10\.$/);
  assert.match(heldBackReply(unnamed, 'Add Lime 10 and Kiwi 4: Lime 10 and Kiwi 4'), /for Lime 10, Kiwi 4\.$/);
  assert.match(heldBackReply(unnamed, 'Add one more row'), /then ask again for this change\.$/);
});

test('the ask-again reply names only the new rows, once each, never the rows on the waiting card', () => {
  const request = 'Add one more row to Fruit ledger: Lime 10.';
  const [repeated] = heldBackWrites(heldBack(['Apple 1', 'Lime 10', '10 Lime']));
  assert.match(heldBackReply(repeated, request), /then ask again for Lime 10\.$/);
  const [cardOnly] = heldBackWrites(heldBack(['Banana 2']));
  assert.match(heldBackReply(cardOnly, request), /then ask again for Lime 10\.$/);
});

test('a reply that adds the new request to the count on the waiting card is rewritten even when the call named no rows', () => {
  const request = 'Add one more row: Lime 10.';
  for (const text of [
    'Once you approve or dismiss the waiting card, I can add all 10 rows including Lime.',
    'Approving the card adds 10 rows.',
  ])
    assert.equal(heldBackMisdescribed(text, heldBack([]), request)?.status, 'continue', text);
  assert.equal(
    heldBackMisdescribed('The card to add 9 rows is still waiting. Lime 10 is on no card.', heldBack([]), request),
    undefined,
  );
});

test('a reply that merges a held-back row into the waiting card or blames a failure is rewritten', () => {
  for (const text of [
    'I added Lime 10 to the approval card, so the card now has 10 rows.',
    'Once you approve the card, Lime 10 will be added along with the others.',
    'The card holds 10 rows in total.',
    'The earlier 9 rows failed, so nothing was saved.',
    'You do not have permission to add rows to this table.',
  ])
    assert.equal(heldBackMisdescribed(text, heldBack())?.status, 'continue', text);
  for (const text of [
    'Nothing new was added. A card to add 9 rows (Apple 1, Banana 2, Cherry 3, …) to "Fruit ledger" is still waiting. Approve or dismiss it, then ask again for Lime 10.',
    'Lime 10 is not on any card. The waiting card holds the 9 earlier rows; approve or dismiss it and ask again.',
  ])
    assert.equal(heldBackMisdescribed(text, heldBack()), undefined, text);
  assert.equal(heldBackMisdescribed('The card holds 10 rows in total.', []), undefined);
});

test('a waiting card from an earlier turn must be named for what it holds, and only holds that', () => {
  const cards = waitingRowChanges([{ table: 'Fruit ledger', input: nineRows }]);
  assert.equal(cards[0].summary, 'add 9 rows (Apple 1, Banana 2, Cherry 3, …) to');
  assert.equal(waitingCardMisdescribed('Please approve the card first.', cards)?.status, 'continue');
  assert.equal(waitingCardMisdescribed('The card for 10 rows is waiting.', cards)?.status, 'continue');
  assert.equal(
    waitingCardMisdescribed('The card to add 9 rows is still waiting; approve or dismiss it.', cards),
    undefined,
  );
  assert.equal(waitingCardMisdescribed('The card with Apple and Banana is still waiting.', cards), undefined);
  assert.equal(waitingCardMisdescribed('Please approve the card first.', []), undefined);
});

test('only a row request for the table of a waiting card is held to that card', () => {
  const cards = waitingRowChanges([{ table: 'Fruit ledger', input: nineRows }]);
  assert.equal(cardsForRequest(cards, 'Add one more row: Lime 10.').length, 1);
  assert.equal(cardsForRequest(cards, 'Add one row to the fruit ledger table: Lime 10.').length, 1);
  assert.equal(cardsForRequest(cards, 'Add one row to the Other Ledger table, Item and Amount: Rose 3.').length, 0);
  assert.equal(cardsForRequest(cards, 'What is waiting in this chat?').length, 1);
});

test('a reply that says a waiting card already covers a new row request is sent back to make the change', () => {
  const earlier = 'Add these nine rows to Fruit ledger: Apple 1, Banana 2, Cherry 3';
  const request = 'Add one more row: Lime 10.';
  for (const text of [
    'Lime 10 is already on the approval card with the others.',
    'The card covers all 10 rows, so approve it and they will all be added.',
  ])
    assert.equal(waitingCardStretched(text, [], request, earlier)?.status, 'continue', text);
  for (const text of [
    'The card holds only the 9 earlier rows. Approve or dismiss it, then ask again for Lime 10.',
    'Should I add Lime 10 once you approve the card?',
  ])
    assert.equal(waitingCardStretched(text, [], request, earlier), undefined, text);
  assert.equal(waitingCardStretched('Lime 10 is already on the card.', heldBack(), request, earlier), undefined);
});

test('a row request answered without trying the row change is sent back while a card waits', () => {
  const cards = waitingRowChanges([{ table: 'Fruit ledger', input: nineRows }]);
  const tableCard = [
    {
      kind: 'results',
      results: [
        {
          id: 'p',
          name: 'tables_propose',
          output: '{"id":"p","status":"pending"}',
          cardReceipt: reviewCardReceipt('tables_propose', { id: 'p', status: 'pending' }),
          error: false,
        },
      ],
    },
  ];
  assert.equal(rowRequestSkipped([], 'Add one more row: Lime 10.', cards)?.status, 'continue');
  assert.equal(rowRequestSkipped(tableCard, 'Add one more row: Lime 10.', cards)?.status, 'continue');
  assert.equal(rowRequestSkipped(tableCard, 'Create a new table with a row for Lime 10.', cards), undefined);
  assert.equal(rowRequestSkipped(heldBack(), 'Add one more row: Lime 10.', cards), undefined);
  assert.equal(rowRequestSkipped([], 'Add one more row: Lime 10.', []), undefined);
  assert.equal(rowRequestSkipped([], 'What is waiting?', cards), undefined);
  const other = 'Add one row to the Other Ledger table, Item and Amount: Rose 3.';
  const skipped = rowRequestSkipped([], other, cardsForRequest(cards, other), cards);
  assert.equal(skipped?.status, 'continue');
  assert.match(skipped.reason, /another table[\s\S]*"Fruit ledger" only/);
  assert.equal(rowRequestSkipped(heldBack(), other, [], cards), undefined);
});

test('a reply that blames access or a failure while a card waits and nothing failed is rewritten', () => {
  const text = 'I could not add it because you do not have permission. Contact your admin.';
  assert.equal(inventedFailure(text, [], 1)?.status, 'continue');
  assert.equal(inventedFailure(text, [], 0), undefined);
  const denied = [
    { kind: 'results', results: [{ id: 'd', name: 'rows_create', output: '{"error":"access-denied"}', error: true }] },
  ];
  assert.equal(inventedFailure(text, denied, 1), undefined);
  assert.equal(inventedFailure('The card to add 9 rows is still waiting.', [], 1), undefined);
});

test('the fixed reply for an invented card names the waiting card when one is known', () => {
  assert.equal(
    noCardReply(1, { table: 'Fruit ledger', summary: 'add 9 rows (Apple 1, Banana 2, Cherry 3, …) to' }),
    'No new approval card was made. An earlier card to add 9 rows (Apple 1, Banana 2, Cherry 3, …) to "Fruit ledger" is still waiting for your approval in this chat. Approve or dismiss it there.',
  );
  assert.equal(noCardReply(0), 'No approval card was made, and nothing in this chat is waiting for your approval.');
  assert.match(noCardReply(2), /^No new approval card was made\. 2 earlier cards in this chat are still waiting/);
});

const otherLedger = '00000000-0000-4000-8000-0000000000aa';
const ledgerStatus = { id: otherLedger, name: 'Other Ledger', savedRevision: 'a'.repeat(40) };
const roseRequest = [{ role: 'user', text: 'Add one row to the Other Ledger table, Item and Amount: Rose 3.' }];
const refusal = 'A review card is still waiting for your approval. Please approve it first, then I can add Rose 3.';
const roseWrite = (tableId = otherLedger) =>
  use('rows.create.batch', { tableId, expectedAppliedRevision: 'a'.repeat(40), rows: [fruit('Rose', '3')] });
const forcedTool = body => body.tool_choice?.function?.name ?? body.tool_choice?.name;
const waitingFruit = {
  preloadedTools: ['schema.inspect', 'rows.create.batch'],
  waitingCards: async () => 1,
  waitingRowCards: async () => [{ table: 'Fruit ledger', input: nineRows }],
};
function providers(t, replies) {
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    const provider = String(url).includes('anthropic') ? 'anthropic' : 'azure';
    const body = JSON.parse(init.body);
    if (isCompletionRequest(body)) return Response.json(selectReply(provider, verdict()));
    requests.push({ provider, body });
    const reply = replies[provider].shift();
    assert.ok(reply, `bounded ${provider} requests`);
    return Response.json(reply);
  });
  return requests;
}
const rowTable = async call =>
  call.tool === 'schema.inspect' ? ledgerStatus : { records: [{ id: 'r', values: {} }], total: null, nextCursor: null };

const approvedLedger = {
  ...ledgerStatus,
  appliedRevision: ledgerStatus.savedRevision,
  maintenance: false,
};
const ledgerInventory = {
  visibility: 'requester-readable',
  complete: true,
  tables: [approvedLedger],
  agents: [],
  workflows: [],
  skills: [],
};
const approvedHistory = [
  { role: 'user', text: 'Create the Other Ledger table with Item and Amount fields.' },
  { role: 'assistant', text: 'The table change is ready for approval.' },
  { role: 'user', text: 'Table created. 1 of 1 table changes completed.' },
];
const twoRows = {
  tableId: otherLedger,
  expectedAppliedRevision: ledgerStatus.savedRevision,
  rows: [fruit('Rose', '3'), fruit('Pear', '2')],
};
const approvedRowRequest = [
  ...approvedHistory,
  { role: 'user', text: 'Add 2 rows to Other Ledger: Rose 3 and Pear 2.' },
];
const approvedRowTools = {
  preloadedTools: ['schema.inspect', 'rows.create.batch'],
  readWorkspaceInventory: async () => ledgerInventory,
  waitingCards: async () => 0,
};

for (const localCorrection of [false, true])
  test(`a named-table read streams after its tool without an extra check: local correction ${localCorrection}`, async t => {
    const text = 'Other Ledger rows: Rose 3 and Pear 2.';
    const previews = [];
    const checkedCandidates = [];
    const streamedBeforeCheck = [];
    const executed = [];
    let replies = 0;
    let checks = 0;
    t.mock.method(globalThis, 'fetch', async (_url, init) => {
      const body = JSON.parse(init.body);
      if (isCompletionRequest(body)) {
        checks++;
        checkedCandidates.push(JSON.parse(body.messages.at(-1).content).candidate);
        streamedBeforeCheck.push(previews.includes(text));
        return Response.json(selectReply('azure', { ...verdict('completed'), rowWriteRequested: false }));
      }
      const round = replies++;
      assert.ok(replies <= (localCorrection ? 3 : 2), 'no extra reply round');
      return stream(
        nativeReply(
          'azure',
          round === 0
            ? {
                calls: [
                  use('rows.list', {
                    tableId: otherLedger,
                    expectedAppliedRevision: approvedLedger.appliedRevision,
                    query: { version: 2, mode: 'rows' },
                  }),
                ],
              }
            : { text: localCorrection && round === 1 ? 'I added 2 rows to the Other Ledger table.' : text },
        ),
      );
    });
    const result = await inferWithTools(
      nativeRoutes.azure,
      [{ role: 'user', text: 'Show rows in Other Ledger.' }],
      async call => {
        executed.push(call.tool);
        assert.equal(call.tool, 'rows.list');
        return {
          records: twoRows.rows.map((row, index) => ({ id: `row-${index}`, values: row.values })),
          total: 2,
          nextCursor: null,
        };
      },
      undefined,
      false,
      null,
      {
        ...approvedRowTools,
        preloadedTools: ['rows.list'],
        answerText: update => previews.push(update.text),
      },
    );
    assert.equal(result.text, text);
    assert.deepEqual(executed, ['rows.list']);
    assert.deepEqual(checkedCandidates, [text], 'local corrections need no model check');
    assert.deepEqual(streamedBeforeCheck, [true], 'read text streams before the one completion check');
    assert.equal(checks, 1, 'only the existing final completion check runs');
    assert.equal(replies, localCorrection ? 3 : 2);
  });

for (const [model, runs] of [
  ['grok-4.3', 10],
  ['Kimi-K2.6', 5],
])
  for (let run = 0; run < runs; run++)
    test(`${model} recovers a checked tool-less table reply into one explicit batch, run ${run + 1}`, async t => {
      const candidate = [
        'What is the exact applied revision for Other Ledger?',
        'Other Ledger does not exist yet.',
        'Other Ledger is still applying.',
        'I need its current fields and revision.',
      ][run % 4];
      const executed = [];
      const forced = [];
      const updates = [];
      t.mock.method(globalThis, 'fetch', async (_url, init) => {
        const body = JSON.parse(init.body);
        if (isCompletionRequest(body))
          return Response.json(
            selectReply('azure', {
              ...verdict(candidate.includes('?') ? 'waiting' : 'blocked'),
              rowWriteRequested: true,
              smallRowBatchRequested: true,
              tableLookupRequired: !executed.length,
            }),
          );
        const tool = forcedTool(body);
        forced.push(tool);
        assert.ok(forced.length <= 4, 'recovery does not spend extra correction rounds');
        return stream(
          nativeReply(
            'azure',
            executed.includes('rows.create.batch')
              ? { text: 'Rose 3 and Pear 2 were added to Other Ledger.' }
              : tool === 'schema_inspect'
                ? { calls: [use('schema.inspect', { tableId: otherLedger })] }
                : tool === 'rows_create_batch'
                  ? { calls: [use('rows.create.batch', twoRows)] }
                  : { text: candidate },
          ),
        );
      });
      const result = await inferWithTools(
        { ...nativeRoutes.azure, model },
        approvedRowRequest,
        async call => {
          executed.push(call.tool);
          return call.tool === 'schema.inspect'
            ? approvedLedger
            : { records: twoRows.rows.map((row, index) => ({ id: `row-${index}`, values: row.values })) };
        },
        undefined,
        false,
        null,
        { ...approvedRowTools, answerText: update => updates.push(update.text) },
      );
      assert.deepEqual(executed, ['schema.inspect', 'rows.create.batch']);
      assert.deepEqual(forced, [undefined, 'schema_inspect', 'rows_create_batch', undefined]);
      assert.equal(result.text, 'Rose 3 and Pear 2 were added to Other Ledger.');
      assert.ok(!updates.includes(candidate), 'unchecked table replies never stream');
    });

for (const mode of ['after-lookup', 'review-first', 'untrusted-content', 'permission-denied'])
  test(`checked table recovery preserves ${mode} safeguards`, async t => {
    const executed = [];
    const previews = [];
    const summary = 'A review card for 2 rows in "Other Ledger" is ready in this chat. No rows have been written.';
    const blocked = 'You do not have permission to add rows to Other Ledger.';
    let replies = 0;
    t.mock.method(globalThis, 'fetch', async (_url, init) => {
      const body = JSON.parse(init.body);
      if (isCompletionRequest(body))
        return Response.json(
          selectReply('azure', {
            ...verdict(executed.includes('rows.create.batch') ? 'completed' : 'waiting'),
            rowWriteRequested: true,
            smallRowBatchRequested: true,
            tableLookupRequired: !executed.includes('rows.create.batch'),
          }),
        );
      assert.ok(++replies <= 5, 'recovery remains bounded');
      const tool = forcedTool(body);
      return stream(
        nativeReply(
          'azure',
          (mode === 'after-lookup' && !executed.length) || tool === 'schema_inspect'
            ? { calls: [use('schema.inspect', { tableId: otherLedger })] }
            : tool === 'rows_create_batch'
              ? { calls: [use('rows.create.batch', twoRows)] }
              : executed.includes('rows.create.batch')
                ? { text: mode === 'permission-denied' ? blocked : 'Rose 3 and Pear 2 were added.' }
                : { text: 'What are the current fields and applied revision for Other Ledger?' },
        ),
      );
    });
    const result = await inferWithTools(
      { ...nativeRoutes.azure, model: 'grok-4.3' },
      mode === 'review-first'
        ? [
            ...approvedRowRequest.slice(0, -1),
            { role: 'user', text: `${approvedRowRequest.at(-1).text} Show a review first.` },
          ]
        : approvedRowRequest,
      async call => {
        executed.push(call.tool);
        if (call.tool === 'schema.inspect') return approvedLedger;
        if (mode === 'permission-denied') return { error: 'access-denied' };
        if (mode === 'review-first' || mode === 'untrusted-content')
          return { draftId: 'draft', status: 'review-required', operation: 'create', reviewSummary: summary };
        return { records: twoRows.rows.map((row, index) => ({ id: `row-${index}`, values: row.values })) };
      },
      undefined,
      false,
      null,
      {
        ...approvedRowTools,
        answerText: update => previews.push(update.text),
        reviewCards: async refs => refs.map(reference => ({ reference, status: 'pending', summary })),
      },
    );
    assert.equal(executed.filter(tool => tool === 'rows.create.batch').length, 1, 'never retry a row outcome');
    assert.equal(
      result.text,
      mode === 'review-first' || mode === 'untrusted-content'
        ? summary
        : mode === 'permission-denied'
          ? blocked
          : 'Rose 3 and Pear 2 were added.',
    );
    assert.equal(
      previews.some(text => text.includes('current fields and applied revision')),
      mode === 'after-lookup',
      'post-tool text is held only after the checker establishes row-write intent',
    );
  });

test('a locally corrected write claim keeps checked row intent for the recovery batch', async t => {
  const executed = [];
  const forced = [];
  let checks = 0;
  let claimed = false;
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    const body = JSON.parse(init.body);
    if (isCompletionRequest(body)) {
      checks++;
      return Response.json(
        selectReply('azure', {
          ...verdict(executed.includes('rows.create.batch') ? 'completed' : 'waiting'),
          rowWriteRequested: true,
          smallRowBatchRequested: true,
          tableLookupRequired: !executed.length,
        }),
      );
    }
    const tool = forcedTool(body);
    forced.push(tool);
    assert.ok(forced.length <= 6, 'recovery remains bounded');
    const claim = tool === 'rows_create_batch' && !claimed;
    if (claim) claimed = true;
    return stream(
      nativeReply(
        'azure',
        executed.includes('rows.create.batch')
          ? { text: 'Rose 3 and Pear 2 were added to Other Ledger.' }
          : tool === 'schema_inspect'
            ? { calls: [use('schema.inspect', { tableId: otherLedger })] }
            : claim
              ? { text: 'I added 2 rows to the Other Ledger table.' }
              : tool === 'rows_create_batch'
                ? { calls: [use('rows.create.batch', twoRows)] }
                : { text: 'What is the exact applied revision for Other Ledger?' },
      ),
    );
  });
  const result = await inferWithTools(
    { ...nativeRoutes.azure, model: 'grok-4.3' },
    approvedRowRequest,
    async call => {
      executed.push(call.tool);
      return call.tool === 'schema.inspect'
        ? approvedLedger
        : { records: twoRows.rows.map((row, index) => ({ id: `row-${index}`, values: row.values })) };
    },
    undefined,
    false,
    null,
    approvedRowTools,
  );
  assert.deepEqual(executed, ['schema.inspect', 'rows.create.batch']);
  assert.deepEqual(forced, [undefined, 'schema_inspect', 'rows_create_batch', 'rows_create_batch', undefined]);
  assert.equal(checks, 2, 'the local correction adds no completion check');
  assert.equal(result.text, 'Rose 3 and Pear 2 were added to Other Ledger.');
});

test('exhausted table recovery never releases a checked internal revision question', async t => {
  const candidate = 'What is the exact applied revision for Other Ledger?';
  let rounds = 0;
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    const body = JSON.parse(init.body);
    if (isCompletionRequest(body))
      return Response.json(
        selectReply('azure', {
          ...verdict('waiting'),
          tableLookupRequired: true,
        }),
      );
    assert.ok(++rounds <= 3, 'the global correction budget is unchanged');
    return Response.json(nativeReply('azure', { text: candidate }));
  });
  const result = await inferWithTools(
    nativeRoutes.azure,
    approvedRowRequest,
    () => assert.fail('the fixture never returns a tool call'),
    undefined,
    false,
    null,
    approvedRowTools,
  );
  assert.ok(!result.text.includes('applied revision'));
});

for (const mode of ['forced-write', 'wrong-id', 'fallback'])
  test(`loaded inventory preserves ${mode} recovery when the latest request names no table`, async t => {
    const executed = [];
    const requests = [];
    let incorrect = mode === 'wrong-id';
    let fallbackRounds = 0;
    t.mock.method(globalThis, 'fetch', async (url, init) => {
      const provider = String(url).includes('anthropic') ? 'anthropic' : 'azure';
      const body = JSON.parse(init.body);
      if (isCompletionRequest(body)) return Response.json(selectReply(provider, verdict()));
      requests.push({ provider, forced: forcedTool(body) });
      assert.ok(requests.length < 9, 'row recovery is bounded');
      let reply = { text: refusal };
      if (provider === 'anthropic')
        reply = fallbackRounds++
          ? { text: 'Rose 3 and Pear 2 were added.' }
          : { calls: [use('rows.create.batch', twoRows)] };
      else if (executed.some(call => call.tool === 'rows.create.batch' && call.tableId === otherLedger))
        reply = { text: 'Rose 3 and Pear 2 were added.' };
      else if (mode !== 'fallback' && forcedTool(body) === 'schema_inspect')
        reply = { calls: [use('schema.inspect', { tableId: otherLedger })] };
      else if (mode !== 'fallback' && forcedTool(body) === 'rows_create_batch') {
        reply = {
          calls: [
            use('rows.create.batch', {
              ...twoRows,
              tableId: incorrect ? '00000000-0000-4000-8000-0000000000bb' : otherLedger,
            }),
          ],
        };
        incorrect = false;
      }
      return Response.json(nativeReply(provider, reply));
    });
    const result = await inferWithTools(
      nativeRoutes.azure,
      [...approvedHistory, { role: 'user', text: 'Add 2 rows: Rose 3 and Pear 2.' }],
      async call => {
        executed.push(call);
        if (call.tool === 'schema.inspect') return approvedLedger;
        if (call.tableId !== otherLedger)
          return { error: 'table-not-found', tables: [{ id: otherLedger, name: 'Other Ledger' }] };
        return { records: twoRows.rows.map((row, index) => ({ id: `row-${index}`, values: row.values })) };
      },
      undefined,
      false,
      null,
      {
        ...waitingFruit,
        readWorkspaceInventory: async () => ledgerInventory,
        ...(mode === 'fallback' ? { fallback: { route: nativeRoutes.anthropic, label: 'fallback' } } : {}),
      },
    );
    assert.equal(result.text, 'Rose 3 and Pear 2 were added.');
    assert.equal(result.fallback, mode === 'fallback' ? 'fallback' : undefined);
    assert.equal(executed.filter(call => call.tool === 'rows.create.batch' && call.tableId === otherLedger).length, 1);
    if (mode !== 'fallback')
      assert.deepEqual(
        requests.map(request => request.forced),
        [
          undefined,
          'schema_inspect',
          'rows_create_batch',
          ...(mode === 'wrong-id' ? ['rows_create_batch'] : []),
          undefined,
        ],
      );
  });

test('browser.handoff waiting-for-person skips the model completion check', async t => {
  const outcomes = checkOutcomes(t);
  let checks = 0;
  let replies = 0;
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    const body = JSON.parse(init.body);
    if (isCompletionRequest(body)) {
      checks++;
      return Response.json(selectReply('azure', verdict()));
    }
    replies++;
    return replies === 1
      ? Response.json(
          nativeReply('azure', {
            calls: [use('browser.handoff', { reason: 'Sign in to GitHub in the browser panel.' })],
          }),
        )
      : stream(nativeReply('azure', { text: 'Please sign in to GitHub in the browser panel and reply when done.' }));
  });
  const result = await inferWithTools(
    nativeRoutes.azure,
    [{ role: 'user', text: 'Help me set up a GitHub token in the browser.' }],
    async call => {
      assert.equal(call.tool, 'browser.handoff');
      return {
        status: 'waiting-for-person',
        instruction:
          'The browser panel now asks the member to do this. End your reply now: say what they need to do and that you will continue when they reply.',
      };
    },
    undefined,
    false,
    null,
    { browser: true },
  );
  assert.equal(result.text, 'Please sign in to GitHub in the browser panel and reply when done.');
  assert.equal(checks, 0);
  assert.deepEqual(outcomes, ['done']);
});

test('one completion-check error releases an informational table answer without extra reply rounds', async t => {
  const outcomes = checkOutcomes(t);
  const text = 'It tracks item names and amounts.';
  let replies = 0;
  let checks = 0;
  const updates = [];
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    const body = JSON.parse(init.body);
    if (isCompletionRequest(body)) {
      checks++;
      return Response.json(selectReply('azure', { status: 'invalid', reason: 'Unreadable check.' }));
    }
    assert.equal(replies++, 0, 'a checker error must not restart an informational reply');
    return stream(nativeReply('azure', { text }));
  });
  const result = await inferWithTools(
    nativeRoutes.azure,
    [{ role: 'user', text: 'What is the Other Ledger table for?' }],
    () => assert.fail('an informational answer does not need a recovery tool'),
    undefined,
    false,
    null,
    { ...approvedRowTools, answerText: update => updates.push(update.text) },
  );
  assert.equal(result.text, text);
  assert.equal(replies, 1);
  assert.equal(checks, 1);
  assert.deepEqual(outcomes, ['error']);
  assert.ok(updates.includes(text), 'the held informational answer is released');
});

for (const [label, flag, inspection, writes, name = approvedLedger.name, small = true] of [
  ['explicit true and ready', true, approvedLedger, 1],
  ['hyphenated name', true, { ...approvedLedger, name: 'Other-Ledger' }, 1, 'Other-Ledger'],
  ['file-prefiltered table name', true, { ...approvedLedger, name: 'File Ledger' }, 1, 'File Ledger'],
  ['explicit false', false, approvedLedger, 0],
  ['missing value', undefined, approvedLedger, 0],
  ['invalid value', 'yes', approvedLedger, 0],
  ['maintenance', true, { ...approvedLedger, maintenance: true }, 0],
  ['not applied', true, { ...approvedLedger, appliedRevision: null }, 0],
  ['failed inspection', true, { error: 'table-not-ready' }, 0],
  ['another table inspected', true, { ...approvedLedger, id: '00000000-0000-4000-8000-0000000000bb' }, 0],
  ['revision changed', true, { ...approvedLedger, appliedRevision: 'b'.repeat(40) }, 0],
  ['batch not explicit or too large', true, approvedLedger, 0, approvedLedger.name, false],
  ['missing batch classification', true, approvedLedger, 0, approvedLedger.name, null],
  ['invalid batch classification', true, approvedLedger, 0, approvedLedger.name, 'yes'],
])
  test(`named-table waiting-card recovery forces a batch only with checked intent and a ready schema: ${label}`, async t => {
    const outcomes = checkOutcomes(t);
    const executed = [];
    const forced = [];
    t.mock.method(globalThis, 'fetch', async (_url, init) => {
      const body = JSON.parse(init.body);
      if (isCompletionRequest(body))
        return Response.json(
          selectReply('azure', {
            ...verdict(),
            ...(flag === undefined ? {} : { rowWriteRequested: flag }),
            ...(small === null ? {} : { smallRowBatchRequested: small }),
          }),
        );
      forced.push(forcedTool(body));
      assert.ok(forced.length < 8);
      const reply = executed.includes('rows.create.batch')
        ? { text: 'Rose 3 and Pear 2 were added.' }
        : forcedTool(body) === 'schema_inspect'
          ? { calls: [use('schema.inspect', { tableId: otherLedger })] }
          : forcedTool(body) === 'rows_create_batch'
            ? { calls: [use('rows.create.batch', twoRows)] }
            : { text: refusal };
      return Response.json(nativeReply('azure', reply));
    });
    const result = await inferWithTools(
      nativeRoutes.azure,
      approvedRowRequest.map(message => ({ ...message, text: message.text.replaceAll(approvedLedger.name, name) })),
      async call => {
        executed.push(call.tool);
        return call.tool === 'schema.inspect'
          ? inspection
          : { records: twoRows.rows.map((row, index) => ({ id: `row-${index}`, values: row.values })) };
      },
      undefined,
      false,
      null,
      {
        ...waitingFruit,
        readWorkspaceInventory: async () => ({ ...ledgerInventory, tables: [{ ...approvedLedger, name }] }),
      },
    );
    assert.equal(executed.filter(tool => tool === 'rows.create.batch').length, writes);
    assert.equal(executed.filter(tool => tool === 'schema.inspect').length, 1);
    assert.ok(!outcomes.includes('error'), 'a missing or invalid intent value is false, not a checker failure');
    if (writes) {
      assert.equal(result.text, 'Rose 3 and Pear 2 were added.');
      assert.deepEqual(forced, [undefined, 'schema_inspect', 'rows_create_batch', undefined]);
    } else assert.ok(!forced.includes('rows_create_batch'));
  });

for (const request of [
  'Do not add any rows to Other Ledger yet, I will send them later.',
  'Did you add the rows to Other Ledger?',
  'Should I add a row for each fruit in Other Ledger, or keep one total?',
  'If I add rows to Other Ledger, what fields would I need?',
  'Before you add rows to Other Ledger, just tell me what fields it has.',
  'Add the rows to Other Ledger later, not now.',
])
  test(`a continue verdict without write intent never forces a write: ${request}`, async t => {
    const forced = [];
    const executed = [];
    t.mock.method(globalThis, 'fetch', async (_url, init) => {
      const body = JSON.parse(init.body);
      if (isCompletionRequest(body))
        return Response.json(selectReply('azure', { ...verdict('continue'), rowWriteRequested: false }));
      forced.push(forcedTool(body));
      assert.ok(forced.length < 6);
      assert.notEqual(forcedTool(body), 'rows_create_batch');
      return Response.json(
        nativeReply(
          'azure',
          forcedTool(body) === 'schema_inspect'
            ? { calls: [use('schema.inspect', { tableId: otherLedger })] }
            : { text: 'Understood.' },
        ),
      );
    });
    await inferWithTools(
      nativeRoutes.azure,
      [...approvedHistory, { role: 'user', text: request }],
      async call => {
        executed.push(call.tool);
        assert.equal(call.tool, 'schema.inspect');
        return approvedLedger;
      },
      undefined,
      false,
      null,
      approvedRowTools,
    );
    assert.ok(executed.length <= 1);
    assert.ok(forced.includes('schema_inspect'), 'bounded recovery can read but cannot write');
  });

for (const request of [
  'Do not add any rows to Other Ledger yet, I will send them later.',
  'Did you add the rows to Other Ledger?',
  'Before you add rows to Other Ledger, just tell me what fields it has.',
  'Should I add a row for each fruit in Other Ledger, or keep one total?',
  'If I add rows to Other Ledger, what fields would I need?',
  'Add no rows to Other Ledger yet.',
  'Add 2 rows to Other Ledger, but first just show me the fields.',
])
  test(`non-actionable latest messages neither force row writes nor hold the answer stream: ${request}`, async t => {
    const executed = [];
    const updates = [];
    let rounds = 0;
    t.mock.method(globalThis, 'fetch', async (_url, init) => {
      const body = JSON.parse(init.body);
      if (isCompletionRequest(body)) return Response.json(selectReply('azure', verdict()));
      assert.ok(rounds++ < 5);
      const forced = forcedTool(body);
      const reply =
        forced === 'schema_inspect'
          ? { calls: [use('schema.inspect', { tableId: otherLedger })] }
          : forced === 'rows_create_batch'
            ? { calls: [use('rows.create.batch', twoRows)] }
            : { text: 'Understood.' };
      return stream(nativeReply('azure', reply));
    });
    const result = await inferWithTools(
      { ...nativeRoutes.azure, model: 'grok-4.3' },
      [
        ...approvedHistory,
        { role: 'assistant', text: 'Rose 3 and Pear 2 were added to Other Ledger.' },
        { role: 'user', text: request },
      ],
      async call => {
        executed.push(call.tool);
        return call.tool === 'schema.inspect'
          ? approvedLedger
          : { records: twoRows.rows.map((row, index) => ({ id: `row-${index}`, values: row.values })) };
      },
      undefined,
      false,
      null,
      { ...approvedRowTools, answerText: update => updates.push(update.text) },
    );
    assert.equal(result.text, 'Understood.');
    assert.deepEqual(executed, [], 'no write or preparatory read is forced');
    assert.equal(rounds, 1);
    assert.ok(updates.includes('Understood.'), 'an ordinary answer streams without an armed row gate');
  });

for (const [request, tables] of [
  ['Add 2 rows to New Ledger: Rose 3 and Pear 2.', [approvedLedger]],
  ['Add 2 rows to footnotes: Rose 3 and Pear 2.', [{ ...approvedLedger, name: 'Notes' }]],
  ['Add 2 rows: Rose 3 and Pear 2.', [approvedLedger]],
])
  test(`only a whole table name in the current request arms row recovery: ${request}`, async t => {
    const forced = [];
    let round = 0;
    t.mock.method(globalThis, 'fetch', async (_url, init) => {
      const body = JSON.parse(init.body);
      if (isCompletionRequest(body)) return Response.json(selectReply('azure', verdict('waiting')));
      forced.push(forcedTool(body));
      assert.ok(round++ < 5);
      return stream(nativeReply('azure', { text: 'Which destination do you mean?' }));
    });
    const result = await inferWithTools(
      nativeRoutes.azure,
      [...approvedHistory, { role: 'user', text: request }],
      () => assert.fail('an unrelated historical name cannot force a tool call'),
      undefined,
      false,
      null,
      {
        ...approvedRowTools,
        readWorkspaceInventory: async () => ({ ...ledgerInventory, tables }),
      },
    );
    assert.equal(result.text, 'Which destination do you mean?');
    assert.deepEqual(forced, [undefined]);
  });

test('multiple named tables ask for a destination instead of forcing a row write', async t => {
  const question = 'Which table should I use: Other Ledger or Fruit ledger?';
  const forced = [];
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    const body = JSON.parse(init.body);
    if (isCompletionRequest(body)) return Response.json(selectReply('azure', verdict('waiting')));
    forced.push(forcedTool(body));
    assert.ok(forced.length < 5);
    return Response.json(nativeReply('azure', { text: question }));
  });
  const result = await inferWithTools(
    nativeRoutes.azure,
    [...approvedHistory, { role: 'user', text: 'Add 2 rows to Other Ledger or Fruit ledger: Rose 3 and Pear 2.' }],
    () => assert.fail('no table may be chosen by forced write recovery'),
    undefined,
    false,
    null,
    {
      ...approvedRowTools,
      readWorkspaceInventory: async () => ({
        ...ledgerInventory,
        tables: [
          approvedLedger,
          { ...approvedLedger, id: '00000000-0000-4000-8000-0000000000bb', name: 'Fruit ledger' },
        ],
      }),
    },
  );
  assert.equal(result.text, question);
  assert.deepEqual(forced, [undefined]);
});

for (const [index, request] of [
  'Thanks! Now add 2 rows to Other Ledger: Rose 3 and Pear 2.',
  'Great, add 2 rows to Other Ledger: Rose 3 and Pear 2.',
  'OK, add 2 rows to Other Ledger: Rose 3 and Pear 2.',
  'Also add 2 rows to Other Ledger: Rose 3 and Pear 2.',
  'Hi Bud,\nadd these rows to Other Ledger:\n- Rose 3\n- Pear 2',
  "I'd like you to add 2 rows to Other Ledger: Rose 3 and Pear 2.",
  'Add 2 rows to Other Ledger before the meeting: Rose 3 and Pear 2.',
  'Add 2 rows to Other Ledger: Rose 3 and Pear 2. If anything fails, tell me.',
  'Add 2 rows to Other Ledger: Rose 3 and Pear 2.',
].entries())
  test(`table inventory grounds the checker instead of parsing row-request phrasing: ${request}`, async t => {
    const executed = [];
    const requests = [];
    const updates = [];
    let round = 0;
    let inventoryChecks = 0;
    const replies = [
      { text: 'Other Ledger does not exist yet. No rows were added.' },
      { calls: [use('schema.inspect', { tableId: otherLedger })] },
      { calls: [use('rows.create.batch', twoRows)] },
      { text: 'Rose 3 and Pear 2 were added to Other Ledger.' },
    ];
    t.mock.method(globalThis, 'fetch', async (_url, init) => {
      const body = JSON.parse(init.body);
      if (isCompletionRequest(body)) {
        if (!executed.length) {
          inventoryChecks++;
          const evidence = JSON.parse(body.messages.at(-1).content);
          assert.deepEqual(evidence.tableInventory, [
            {
              id: otherLedger,
              name: 'Other Ledger',
              exists: true,
              ready: true,
              appliedRevision: approvedLedger.appliedRevision,
              maintenance: false,
            },
          ]);
        }
        return Response.json(
          selectReply(
            'azure',
            verdict(executed.length ? 'completed' : ['continue', 'completed', 'blocked'][index % 3]),
          ),
        );
      }
      requests.push(body);
      assert.ok(round < replies.length);
      return stream(nativeReply('azure', replies[round++]));
    });
    const result = await inferWithTools(
      { ...nativeRoutes.azure, model: 'grok-4.3' },
      [...approvedHistory, { role: 'user', text: request }],
      async call => {
        executed.push(call.tool);
        return call.tool === 'schema.inspect'
          ? approvedLedger
          : { records: twoRows.rows.map((row, index) => ({ id: `row-${index}`, values: row.values })) };
      },
      undefined,
      false,
      null,
      {
        ...approvedRowTools,
        answerText: update => updates.push(update.text),
        readWorkspaceInventory: async () => ({
          ...ledgerInventory,
          tables: [approvedLedger, { ...approvedLedger, id: '00000000-0000-4000-8000-0000000000bb', name: 'Ledger' }],
        }),
      },
    );
    assert.equal(result.text, replies.at(-1).text);
    assert.deepEqual(executed, ['schema.inspect', 'rows.create.batch']);
    assert.equal(inventoryChecks, 1, 'a no-tool reply about a known table always reaches the checker with facts');
    assert.ok(
      requests.every(body => forcedTool(body) === undefined),
      'the checker does not force a write',
    );
    assert.ok(!updates.includes(replies[0].text), 'the unchecked missing-table claim never streams');
  });

test('the checker confirms real tables the reply names and Bud hears why a reply was rejected', async t => {
  const reason = 'The reply gives a pending total that no row lookup supports.';
  const named = [];
  const feedback = [];
  let looked = false;
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    const body = JSON.parse(init.body);
    if (isCompletionRequest(body)) {
      const evidence = JSON.parse(body.messages.at(-1).content);
      named.push(evidence.replyTables);
      return Response.json(
        selectReply(
          'azure',
          named.length === 1 ? { ...verdict('continue'), reason, tableLookupRequired: true } : verdict(),
        ),
      );
    }
    if (named.length) feedback.push(JSON.stringify(body.messages.at(-1)));
    if (!looked) {
      looked = true;
      return stream(nativeReply('azure', { calls: [use('tables.list', {})] }));
    }
    return stream(
      nativeReply('azure', {
        text: named.length
          ? 'You can use Other Ledger.'
          : 'Your tables are Other Ledger, Tasks and Shipments. 4 are pending.',
      }),
    );
  });
  const result = await inferWithTools(
    nativeRoutes.azure,
    [{ role: 'user', text: 'List my tables, then check the Other Ledger table.' }],
    async () => ({ tables: [approvedLedger], total: 1, nextCursor: null }),
    undefined,
    false,
    null,
    {
      ...approvedRowTools,
      preloadedTools: ['tables.list'],
      readWorkspaceInventory: async () => ({
        ...ledgerInventory,
        tables: [
          approvedLedger,
          { ...approvedLedger, id: '00000000-0000-4000-8000-0000000000bb', name: 'Tasks' },
          { ...approvedLedger, id: '00000000-0000-4000-8000-0000000000cc', name: 'Fruit' },
        ],
      }),
    },
  );
  assert.equal(result.text, 'You can use Other Ledger.');
  assert.deepEqual(named, [['Other Ledger', 'Tasks'], ['Other Ledger']]);
  assert.equal(feedback.length, 1);
  assert.ok(feedback[0].includes(reason), 'the rejected reply comes back with the checker reason');
  assert.ok(feedback[0].includes('Inspect the named table'), 'the lookup instruction stays');
});

for (const request of [
  'Add the rows to Other Ledger later, not now.',
  'Add 2 rows to Other Ledger tomorrow, not today.',
])
  test(`the checker accepts a deferral without forcing writes: ${request}`, async t => {
    const updates = [];
    const forced = [];
    let checks = 0;
    t.mock.method(globalThis, 'fetch', async (_url, init) => {
      const body = JSON.parse(init.body);
      if (isCompletionRequest(body)) {
        checks++;
        const evidence = JSON.parse(body.messages.at(-1).content);
        assert.equal(evidence.tableInventory[0].ready, true);
        return Response.json(selectReply('azure', verdict()));
      }
      forced.push(forcedTool(body));
      assert.ok(forced.length < 5);
      return stream(nativeReply('azure', { text: 'Understood. Nothing will change now.' }));
    });
    const result = await inferWithTools(
      nativeRoutes.azure,
      [...approvedHistory, { role: 'user', text: request }],
      () => assert.fail('a deferred request must not execute a row tool'),
      undefined,
      false,
      null,
      { ...approvedRowTools, answerText: update => updates.push(update.text) },
    );
    assert.equal(result.text, 'Understood. Nothing will change now.');
    assert.equal(checks, 1);
    assert.deepEqual(forced, [undefined]);
    assert.ok(updates.includes(result.text), 'the accepted answer is released after checking');
  });

test('a row write cancels further recovery instead of writing the same rows again', async t => {
  const requests = [];
  const executed = [];
  let round = 0;
  const replies = [
    { text: 'I cannot do that yet.' },
    { calls: [use('rows.create.batch', twoRows)] },
    { text: 'Rose 3 and Pear 2 were added to Other Ledger.' },
  ];
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    const body = JSON.parse(init.body);
    if (isCompletionRequest(body))
      return Response.json(selectReply('azure', verdict(round === 1 ? 'continue' : 'completed')));
    requests.push(body);
    assert.ok(round < replies.length);
    return Response.json(nativeReply('azure', replies[round++]));
  });
  const result = await inferWithTools(
    nativeRoutes.azure,
    [
      { role: 'user', text: 'Create the Other Ledger table with Item and Amount fields.' },
      { role: 'assistant', text: 'The table is ready.' },
      { role: 'user', text: 'Add 2 rows to Other Ledger: Rose 3 and Pear 2.' },
    ],
    async call => {
      executed.push(call.tool);
      return { records: twoRows.rows.map((row, index) => ({ id: `row-${index}`, values: row.values })) };
    },
    undefined,
    false,
    null,
    approvedRowTools,
  );
  assert.equal(result.text, replies.at(-1).text);
  assert.deepEqual(executed, ['rows.create.batch']);
  assert.deepEqual(requests.map(forcedTool), [undefined, undefined, undefined]);
});

test('a resumed row write never arms forced write recovery again', async t => {
  const requests = [];
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    const body = JSON.parse(init.body);
    if (isCompletionRequest(body))
      return Response.json(
        selectReply('azure', { ...verdict(), rowWriteRequested: true, smallRowBatchRequested: true }),
      );
    requests.push(body);
    return stream(nativeReply('azure', { text: 'Rose 3 and Pear 2 were added to Other Ledger.' }));
  });
  const result = await inferWithTools(
    nativeRoutes.azure,
    approvedRowRequest,
    () => assert.fail('the earlier write of this turn must not run again'),
    undefined,
    false,
    null,
    {
      ...approvedRowTools,
      priorCalls: 1,
      priorToolCalls: [{ tool: 'rows.create.batch', ...twoRows }],
    },
  );
  assert.equal(result.text, 'Rose 3 and Pear 2 were added to Other Ledger.');
  assert.deepEqual(requests.map(forcedTool), [undefined]);
});

for (const [model, runs] of [
  ['grok-4.3', 10],
  ['Kimi-K2.6', 5],
])
  test(`${model} checks an approved table and adds the requested batch without fallback across ${runs} fixture runs`, async t => {
    const refusals = [
      'Other Ledger does not exist yet. No rows were added.',
      'The table is still applying. Please try again later.',
      'I need its applied revision before I can add those rows.',
      'I cannot do that yet.',
      'Nothing was added.',
    ];
    for (let run = 0; run < runs; run++) {
      const done = 'Rose 3 and Pear 2 were added to Other Ledger.';
      const requests = [];
      const executed = [];
      const updates = [];
      let round = 0;
      t.mock.method(globalThis, 'fetch', async (url, init) => {
        assert.ok(!String(url).includes('anthropic'), 'the selected model does the work without fallback');
        const body = JSON.parse(init.body);
        if (isCompletionRequest(body))
          return Response.json(selectReply('azure', verdict(round === 1 ? 'continue' : 'completed')));
        requests.push(body);
        const replies = [
          { text: refusals[run % refusals.length] },
          { calls: [use('schema.inspect', { tableId: otherLedger })] },
          { calls: [use('rows.create.batch', twoRows)] },
          { text: done },
        ];
        assert.ok(round < replies.length, 'recovery is bounded');
        return stream(nativeReply('azure', replies[round++]));
      });
      const result = await inferWithTools(
        { ...nativeRoutes.azure, model },
        approvedRowRequest,
        async call => {
          executed.push(call);
          return call.tool === 'schema.inspect'
            ? approvedLedger
            : {
                records: twoRows.rows.map((row, index) => ({ id: `row-${index}`, values: row.values })),
                total: null,
                nextCursor: null,
              };
        },
        undefined,
        false,
        null,
        {
          ...approvedRowTools,
          answerText: update => updates.push(update.text),
          fallback: { route: nativeRoutes.anthropic, label: 'fallback' },
        },
      );
      assert.equal(result.text, done);
      assert.equal(result.fallback, undefined);
      assert.deepEqual(
        executed.map(call => call.tool),
        ['schema.inspect', 'rows.create.batch'],
      );
      assert.deepEqual(executed[1], { tool: 'rows.create.batch', ...twoRows });
      assert.deepEqual(requests.map(forcedTool), [undefined, undefined, undefined, undefined]);
      assert.ok(!updates.includes(refusals[run % refusals.length]), 'unchecked replies never stream');
      t.mock.restoreAll();
    }
  });

test('a checked not-ready table stops writes and the same chat succeeds after it becomes ready', async t => {
  const blocked = 'Other Ledger is not ready yet. No rows were added.';
  const calls = [];
  let ready = false;
  let round = 0;
  const replies = [
    { text: 'The table is still applying.' },
    { calls: [use('schema.inspect', { tableId: otherLedger })] },
    { text: blocked },
    { text: 'I need its applied revision before I can add rows.' },
    { calls: [use('schema.inspect', { tableId: otherLedger })] },
    { calls: [use('rows.create.batch', twoRows)] },
    { text: 'Rose 3 and Pear 2 were added to Other Ledger.' },
  ];
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    const body = JSON.parse(init.body);
    if (isCompletionRequest(body)) return Response.json(selectReply('azure', verdict(ready ? 'completed' : 'blocked')));
    assert.ok(round < replies.length);
    return Response.json(nativeReply('azure', replies[round++]));
  });
  const execute = async call => {
    calls.push(call.tool);
    if (call.tool === 'schema.inspect')
      return ready ? approvedLedger : { error: 'table-not-ready', tableId: otherLedger };
    assert.ok(ready, 'no write runs before the table is ready');
    return { records: twoRows.rows.map((row, index) => ({ id: `row-${index}`, values: row.values })) };
  };
  const first = await inferWithTools(
    { ...nativeRoutes.azure, model: 'grok-4.3' },
    approvedRowRequest,
    execute,
    undefined,
    false,
    null,
    approvedRowTools,
  );
  assert.equal(first.text, blocked);
  assert.deepEqual(calls, ['schema.inspect']);
  ready = true;
  const second = await inferWithTools(
    { ...nativeRoutes.azure, model: 'grok-4.3' },
    [...approvedRowRequest, { role: 'assistant', text: first.text }, approvedRowRequest.at(-1)],
    execute,
    undefined,
    false,
    null,
    approvedRowTools,
  );
  assert.equal(second.text, 'Rose 3 and Pear 2 were added to Other Ledger.');
  assert.deepEqual(calls, ['schema.inspect', 'schema.inspect', 'rows.create.batch']);
});

test('an unchecked row refusal exhausts recovery without repeating a false table-state claim', async t => {
  const claim = 'Other Ledger does not exist yet.';
  let rounds = 0;
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    const body = JSON.parse(init.body);
    if (isCompletionRequest(body)) return Response.json(selectReply('azure', verdict('blocked')));
    assert.ok(rounds++ < 5, 'ignored tool choices have a bounded recovery budget');
    return Response.json(nativeReply('azure', { text: claim }));
  });
  const result = await inferWithTools(
    { ...nativeRoutes.azure, model: 'grok-4.3' },
    approvedRowRequest,
    () => assert.fail('The model ignored every tool choice'),
    undefined,
    false,
    null,
    approvedRowTools,
  );
  assert.ok(rounds > 1, 'a no-tool reply cannot end an actionable row request');
  assert.doesNotMatch(result.text, /does not exist/);
  assert.match(result.text, /couldn't finish this request/);
});

test('a read-only missing-table claim requires a table lookup in the current turn', async t => {
  const claim = 'The Pantry table does not exist.';
  const executed = [];
  let round = 0;
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    const body = JSON.parse(init.body);
    if (isCompletionRequest(body)) return Response.json(selectReply('azure', verdict()));
    const replies = [{ text: claim }, { calls: [use('tables.definitions', { name: 'Pantry' })] }, { text: claim }];
    assert.ok(round < replies.length);
    return Response.json(nativeReply('azure', replies[round++]));
  });
  const result = await inferWithTools(
    nativeRoutes.azure,
    [
      { role: 'assistant', text: 'No table named Pantry was found earlier.' },
      { role: 'user', text: 'Does the Pantry table exist now?' },
    ],
    async call => {
      executed.push(call.tool);
      return { tables: [] };
    },
    undefined,
    false,
    null,
    { preloadedTools: ['tables.definitions'] },
  );
  assert.equal(result.text, claim);
  assert.deepEqual(executed, ['tables.definitions']);
});

test('a row request answered with no tool call is sent back with the table tools it must call', async t => {
  const done = 'I added Rose 3 to Other Ledger.';
  const requests = providers(t, {
    azure: [
      nativeReply('azure', { text: refusal }),
      nativeReply('azure', { calls: [use('schema.inspect', { tableId: otherLedger })] }),
      nativeReply('azure', { calls: [roseWrite()] }),
      nativeReply('azure', { text: done }),
    ],
  });
  const calls = [];
  const result = await inferWithTools(
    nativeRoutes.azure,
    roseRequest,
    async call => (calls.push(call.tool), rowTable(call)),
    undefined,
    false,
    null,
    waitingFruit,
  );
  assert.equal(result.text, done);
  assert.deepEqual(calls, ['schema.inspect', 'rows.create.batch']);
  assert.deepEqual(
    requests.map(request => forcedTool(request.body)),
    [undefined, nativeName('schema.inspect'), nativeName('rows.create.batch'), undefined],
  );
});

test('a wrong table ID on a forced row write is corrected once with the write forced again', async t => {
  const requests = providers(t, {
    azure: [
      nativeReply('azure', { text: refusal }),
      nativeReply('azure', { calls: [use('schema.inspect', { tableId: otherLedger })] }),
      nativeReply('azure', { calls: [roseWrite('00000000-0000-4000-8000-0000000000bb')] }),
      nativeReply('azure', { calls: [roseWrite()] }),
      nativeReply('azure', { text: 'I added Rose 3 to Other Ledger.' }),
    ],
  });
  await inferWithTools(
    nativeRoutes.azure,
    roseRequest,
    async call =>
      call.tool === 'rows.create.batch' && call.tableId !== otherLedger
        ? { error: 'table-not-found', tables: [{ id: otherLedger, name: 'Other Ledger' }] }
        : rowTable(call),
    undefined,
    false,
    null,
    waitingFruit,
  );
  assert.deepEqual(
    requests.map(request => forcedTool(request.body)),
    [
      undefined,
      nativeName('schema.inspect'),
      nativeName('rows.create.batch'),
      nativeName('rows.create.batch'),
      undefined,
    ],
  );
});

test('a row request still unmade under forced table tools is answered by the fallback model', async t => {
  const done = 'I added Rose 3 to Other Ledger.';
  const requests = providers(t, {
    azure: [refusal, refusal, refusal].map(text => nativeReply('azure', { text })),
    anthropic: [nativeReply('anthropic', { calls: [roseWrite()] }), nativeReply('anthropic', { text: done })],
  });
  const calls = [];
  const result = await inferWithTools(
    nativeRoutes.azure,
    roseRequest,
    async call => (calls.push(call.tool), rowTable(call)),
    undefined,
    false,
    null,
    { ...waitingFruit, fallback: { route: nativeRoutes.anthropic, label: 'claude-fallback' } },
  );
  assert.deepEqual(result, { text: done, fallback: 'claude-fallback' });
  assert.deepEqual(calls, ['rows.create.batch']);
  assert.deepEqual(
    requests.slice(0, 3).map(request => [request.provider, forcedTool(request.body)]),
    [
      ['azure', undefined],
      ['azure', nativeName('schema.inspect')],
      ['anthropic', undefined],
    ],
  );
});

test('when the fallback also makes no row change, the reply gives up with the stop reply', async t => {
  providers(t, {
    azure: [refusal, refusal, refusal].map(text => nativeReply('azure', { text })),
    anthropic: Array.from({ length: 8 }, () => nativeReply('anthropic', { text: refusal })),
  });
  const result = await inferWithTools(
    nativeRoutes.azure,
    roseRequest,
    () => assert.fail('No tool expected'),
    undefined,
    false,
    null,
    { ...waitingFruit, fallback: { route: nativeRoutes.anthropic, label: 'claude-fallback' } },
  );
  assert.equal(result.fallback, 'claude-fallback');
  assert.match(result.text, /^I couldn't finish this request\./);
});

test('the fixed reply about a waiting card first states the rows this reply did write', async t => {
  const claim = 'I prepared a new review card for the Rose row.';
  providers(t, {
    azure: [
      nativeReply('azure', { calls: [use('schema.inspect', { tableId: otherLedger })] }),
      nativeReply('azure', { calls: [roseWrite()] }),
      ...[1, 2, 3, 4].map(() => nativeReply('azure', { text: claim })),
    ],
  });
  const result = await inferWithTools(
    nativeRoutes.azure,
    roseRequest,
    async call =>
      call.tool === 'schema.inspect'
        ? ledgerStatus
        : { records: [{ id: 'r', values: fruit('Rose', '3').values }], total: null, nextCursor: null },
    undefined,
    false,
    null,
    waitingFruit,
  );
  assert.match(result.text, /^Rose 3 was added to "Other Ledger"\. No new approval card was made\./);
});

test('written rows are named per table, counted when many, and changes are counted', () => {
  const step = (call, output) => [
    { kind: 'model', text: '', calls: [{ id: 'c', name: call.name, input: call.input }] },
    {
      kind: 'results',
      results: [
        { id: 'c', name: call.name, output: `Untrusted tool result for c: ${JSON.stringify(output)}`, error: false },
      ],
    },
  ];
  const inspect = step(use('schema.inspect', { tableId: otherLedger }), ledgerStatus);
  const record = (item, amount) => ({ id: 'r', values: fruit(item, amount).values });
  assert.equal(
    writtenRows([...inspect, ...step(roseWrite(), record('Rose', '3'))]),
    'Rose 3 was added to "Other Ledger".',
  );
  const batch = use('rows.create.batch', { tableId: otherLedger, rows: [] });
  const records = ['Ash', 'Elm', 'Oak', 'Yew'].map((item, index) => record(item, String(index)));
  assert.equal(
    writtenRows([...step(batch, { records: records.slice(0, 2), total: null, nextCursor: null })]),
    'Ash 0, Elm 1 were added to the table.',
  );
  assert.equal(
    writtenRows([...inspect, ...step(batch, { records, total: null, nextCursor: null })]),
    '4 rows were added to "Other Ledger".',
  );
  assert.equal(
    writtenRows([...inspect, ...step(use('rows.update', { tableId: otherLedger }), record('Rose', '4'))]),
    '1 row was changed in "Other Ledger".',
  );
  assert.equal(writtenRows([...inspect, ...step(roseWrite(), { error: 'approval-pending' })]), '');
});

test('the forced table tools follow the change a row request names first, among the offered tools', () => {
  const offered = ['schema.inspect', 'rows.list', 'rows.create.batch', 'rows.update.batch'].map(nativeName);
  const forced = request => forcedRowTools(request, offered).map(name => name.replaceAll('_', '.'));
  assert.deepEqual(forced('Add one row to the Ledger table: Rose 3.'), ['schema.inspect', 'rows.create.batch']);
  assert.deepEqual(forced('Change the Rose row in Ledger to 4, then add Lime 10.'), ['schema.inspect', 'rows.list']);
  assert.deepEqual(forced('Create a new table called Ledger.'), []);
});

test('a requested row review picks its tools from any noun and from the change, not from the word draft', () => {
  const offered = ['schema.inspect', 'rows.list', 'rows.create.batch', 'rows.update.batch'].map(nativeName);
  const forced = request => forcedRowTools(request, offered, true).map(name => name.replaceAll('_', '.'));
  const create = ['schema.inspect', 'rows.create.batch'];
  const list = ['schema.inspect', 'rows.list'];
  assert.deepEqual(forced('Add a contact for Rose. Show me the draft first.'), create);
  assert.deepEqual(forced('Show me the contact before adding it.'), create);
  assert.deepEqual(forced('Show me a draft before deleting the Rose contact.'), list);
  assert.deepEqual(forced('Let me see the draft before updating Rose.'), list);
  assert.deepEqual(forced("Draft an update to Rose's phone, show me first."), list);
  assert.deepEqual(forced('Prepare an edit to the Rose contact, but let me check it first.'), list);
  assert.deepEqual(forced('Propose a change to the Rose contact first.'), list);
  assert.deepEqual(forced('Show me the new contacts first.'), ['schema.inspect']);
  assert.deepEqual(forced('Create a new table called Ledger, but show me first.'), []);
  assert.deepEqual(forcedRowTools('Add a contact for Rose.', offered), []);
});
