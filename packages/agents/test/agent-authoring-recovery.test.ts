import assert from 'node:assert/strict';
import { test } from 'node:test';
import { inferWithTools } from '../src/inference.ts';
import { unfinishedReplyFor } from '../src/inference-claims.ts';
import { toolOutcomeStatus } from '@tulipfarm/conversations/tool-activity';
import { nativeReply, nativeRoutes, use, isCompletionRequest, selectReply } from './native-fixture.ts';

const member = '11111111-1111-4111-8111-111111111111';
const agentId = '22222222-2222-4222-8222-222222222222';
const revision = 'a'.repeat(40);
const context = {
  membershipId: member,
  currentSoulRevision: revision,
  expectedPolicyVersion: 0,
  expectedActivationIds: [],
  expectedWorkflowRevision: null,
  expectedWorkflowGeneration: null,
};
const draftInput = () => ({
  expectedSoulRevision: revision,
  owningTeamId: null,
  definition: { name: 'Records helper', instructions: 'Answer read-only table questions.', tools: ['rows.list'] },
  expectedPolicyVersion: 0,
  expectedActivationIds: [],
  setup: {
    policy: { grants: [], personGrants: [{ membershipId: member, permissions: ['read', 'manage', 'invoke'] }] },
    enrollment: [],
    scope: [],
    limits: [],
    taskLimits: { toolCalls: 10, activeMilliseconds: 60000, credits: 10 },
    slackSender: 'user',
    slackChannels: [],
    triggers: [],
  },
});
const receipt = { draftId: 'draft', digest: 'd'.repeat(64), status: 'review-required' };
const ready = 'The Records helper draft is ready for your review.';
const stopped = "I couldn't draft this agent in chat. [Create it in the agent builder](/sample/agents/new) instead.";
const domainStopped = {
  'agent-table-access-unavailable':
    "I couldn't draft this agent because the selected teams do not supply all required table permissions. Nothing was changed.",
  'agent-team-assignment-required':
    "I couldn't draft this agent because a selected team cannot be assigned. Nothing was changed. Choose an assignable team.",
  'draft-stale':
    "I couldn't draft this agent because its setup changed again. Nothing was changed. Try again with the current setup.",
};
const invalidStopped =
  "I couldn't draft this agent in chat. The setup still had missing or invalid details, so nothing was changed. [Create it in the agent builder](/sample/agents/new) instead.";
const options = { builtinSkills: ['agent-authoring'], agentBuilderUrl: '/sample/agents/new' };

async function replay(t, replies, execute, { model = 'grok-4.3', capabilities, messages, completion, ...extra } = {}) {
  const requests = [];
  const failures = [];
  t.after(() => assert.deepEqual(failures, [], 'all model request assertions must pass'));
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    try {
      const body = JSON.parse(init.body);
      requests.push(body);
      if (completion && isCompletionRequest(body)) return Response.json(selectReply('azure', completion));
      const reply = replies.shift();
      assert.ok(reply, 'the preparation and repair rounds are bounded');
      return Response.json(nativeReply('azure', typeof reply === 'function' ? reply(body) : reply));
    } catch (error) {
      failures.push(error.message);
      throw error;
    }
  });
  const result = await inferWithTools(
    { ...nativeRoutes.azure, model, ...(capabilities ? { capabilities } : {}) },
    messages ?? [{ role: 'user', text: 'Create a read-only table agent. No team, skills, channels or triggers.' }],
    execute,
    undefined,
    false,
    null,
    { ...options, ...extra },
  );
  return { result, requests };
}

for (const [decision, status] of [
  ['workspace-policy', 'preparing'],
  ['workspace-policy', 'accepted'],
  ['plan-approval', 'preparing'],
  ['chat-pre-approval', 'accepted'],
  ['workspace-policy', 'failed'],
  ['workspace-policy', 'conflict'],
])
  test(`${decision} agent save with ${status} command reports the result without another draft`, async t => {
    const executed = [];
    const reply = status === 'accepted' ? 'The agent definition was saved.' : 'The agent is being saved.';
    const { result } = await replay(
      t,
      [
        { calls: [use('agents.context')] },
        { calls: [use('agents.draft', { agent: 'new', input: draftInput() })] },
        { text: reply },
      ],
      async call => {
        executed.push(call.tool);
        if (call.tool === 'agents.context') return context;
        if (call.tool === 'agents.status') {
          assert.equal(call.commandId, member);
          return { commandId: member, agentId, status: 'accepted', savedRevision: revision };
        }
        return {
          decision,
          status: 'saving',
          agentId,
          url: `/sample/agents/${agentId}`,
          receipt: { commandId: member, agentId, status, savedRevision: status === 'accepted' ? revision : null },
        };
      },
      { completion: { status: status === 'preparing' ? 'waiting' : 'completed', reason: reply } },
    );
    if (status === 'preparing') {
      assert.match(result.text, /definition was saved/);
      assert.deepEqual(executed, ['agents.context', 'agents.draft', 'agents.status']);
    } else {
      assert.equal(result.text, status === 'failed' || status === 'conflict' ? stopped : reply);
      assert.deepEqual(executed, ['agents.context', 'agents.draft']);
    }
  });

for (const [settled, status, instruction] of [
  ['accepted', 'applied', /save finished/],
  ['failed', 'failed', /did not finish/],
  ['preparing', 'saving', /still being saved/],
])
  test(`a draft confirmed in chat reports its ${settled} save only after checking it`, async t => {
    const draftId = '55555555-5555-4555-8555-555555555555';
    const command = { commandId: member, agentId, status: 'preparing', savedRevision: null };
    const executed = [];
    const { result, requests } = await replay(
      t,
      [{ calls: [use('drafts.decide', { draftId, decision: 'save' })] }, { text: 'Here is where the agent stands.' }],
      async call => {
        executed.push(call.tool);
        if (call.tool !== 'agents.status')
          return {
            draftId,
            decision: 'save',
            status: 'applied',
            outcome: { kind: 'agent', receipt: command },
            url: `/sample/agents/${agentId}`,
            instruction: 'The pending card has been applied.',
          };
        assert.deepEqual(call, { tool: 'agents.status', commandId: member, setup: false });
        if (settled === 'preparing' || executed.length < 3) return command;
        return { ...command, status: settled, savedRevision: settled === 'accepted' ? revision : null };
      },
      {
        messages: [{ role: 'user', text: 'Save it. Do not activate it.' }],
        completion: { status: 'completed', reason: 'Reported.' },
        builtinSkills: [],
      },
    );
    assert.equal(executed.filter(tool => tool === 'drafts.decide').length, 1);
    assert.ok(executed.filter(tool => tool === 'agents.status').length >= 2);
    const shown = requests[1].messages.find(message => message.role === 'tool').content;
    const seen = JSON.parse(shown.slice(shown.indexOf('{')));
    assert.equal(seen.status, status);
    assert.equal(seen.outcome.receipt.status, settled);
    assert.match(seen.instruction, instruction);
    assert.match(result.text, /where the agent stands/);
  });

for (const [code, blocked, reason] of [
  ['setup-access-denied', 'blocked', /required permission is missing/],
  ['activation-scope-exceeds-limits', 'blocked', /exceeds the agent’s limits/],
  ['linked-workflow-archived', 'conflict', /workflow is archived/],
])
  test(`an activation confirmed in chat and blocked by ${code} tells the model why`, async t => {
    const draftId = '55555555-5555-4555-8555-555555555555';
    const command = { commandId: member, agentId, status: 'accepted', savedRevision: revision };
    const setup = {
      commandId: '33333333-3333-4333-8333-333333333333',
      agentId,
      status: 'preparing',
      savedRevision: null,
      activationId: '44444444-4444-4444-8444-444444444444',
      version: 1,
      digest: 'b'.repeat(64),
      error: null,
    };
    const { requests } = await replay(
      t,
      [{ calls: [use('drafts.decide', { draftId, decision: 'activate' })] }, { text: 'Here is what blocks it.' }],
      async call =>
        call.tool === 'agents.status'
          ? {
              ...setup,
              status: blocked,
              savedRevision: revision,
              ...(blocked === 'blocked' ? { setupError: code, error: null } : { error: code }),
            }
          : {
              draftId,
              decision: 'activate',
              status: 'applied',
              outcome: { kind: 'agent', receipt: command, setupReceipt: setup },
              url: `/sample/agents/${agentId}`,
              instruction: 'The pending card has been applied.',
            },
      {
        messages: [{ role: 'user', text: 'Activate it.' }],
        completion: { status: 'completed', reason: 'Reported.' },
        builtinSkills: [],
      },
    );
    const shown = requests[1].messages.find(message => message.role === 'tool').content;
    const seen = JSON.parse(shown.slice(shown.indexOf('{')));
    assert.equal(seen.status, blocked);
    assert.match(seen.instruction, reason);
  });

test('activation follows the original setup past definition acceptance without another write', async t => {
  const setup = {
    commandId: '33333333-3333-4333-8333-333333333333',
    agentId,
    version: 1,
    digest: 'b'.repeat(64),
    status: 'preparing',
    savedRevision: null,
    activationId: '44444444-4444-4444-8444-444444444444',
    error: null,
  };
  let writes = 0;
  let reads = 0;
  const { result } = await replay(
    t,
    [
      { calls: [use('agents.context')] },
      { calls: [use('agents.draft', { agent: 'new', input: draftInput() })] },
      { text: 'The agent is being saved.' },
    ],
    async call => {
      if (call.tool === 'agents.context') return context;
      if (call.tool === 'agents.draft') {
        writes++;
        return {
          decision: 'workspace-policy',
          status: 'saving',
          agentId,
          receipt: { commandId: member, agentId, status: 'accepted', savedRevision: revision },
          setupReceipt: setup,
        };
      }
      assert.deepEqual(call, { tool: 'agents.status', commandId: setup.commandId, setup: true });
      return ++reads < 4 ? setup : { ...setup, status: 'active', savedRevision: revision };
    },
    { completion: { status: 'waiting', reason: 'The agent is being saved.' } },
  );
  assert.match(result.text, /saved and active/i);
  assert.equal(writes, 1);
  assert.equal(reads, 4);
});

test('an agent that was only saved is reported as inactive with the reason', async t => {
  const { result } = await replay(
    t,
    [
      { calls: [use('agents.context')] },
      { calls: [use('agents.draft', { agent: 'new', input: draftInput() })] },
      { text: 'The agent is being saved.' },
    ],
    async call =>
      call.tool === 'agents.context'
        ? context
        : call.tool === 'agents.status'
          ? { commandId: member, agentId, status: 'accepted', savedRevision: revision }
          : {
              decision: 'workspace-policy',
              status: 'saving',
              agentId,
              inactiveReason: 'not-requested',
              receipt: { commandId: member, agentId, status: 'preparing', savedRevision: null },
            },
    { completion: { status: 'waiting', reason: 'The agent is being saved.' } },
  );
  assert.match(result.text, /definition was saved.*still inactive because activation wasn’t requested/);
});

test('a matching setup receipt preserves a saved definition when activation is blocked', async t => {
  const setup = {
    commandId: '33333333-3333-4333-8333-333333333333',
    agentId,
    version: 1,
    digest: 'b'.repeat(64),
    status: 'preparing',
    savedRevision: null,
    activationId: null,
    error: null,
  };
  const draft = {
    decision: 'workspace-policy',
    status: 'saving',
    agentId,
    receipt: { commandId: member, agentId, status: 'preparing', savedRevision: null },
    setupReceipt: setup,
  };
  const blocked = { ...setup, status: 'blocked', savedRevision: revision, error: 'activation-scope-exceeds-limits' };
  const { result } = await replay(
    t,
    [
      { calls: [use('agents.context')] },
      { calls: [use('agents.draft', { agent: 'new', input: draftInput() })] },
      { text: 'The agent is being saved.' },
    ],
    async call =>
      call.tool === 'agents.context'
        ? context
        : call.tool === 'agents.draft'
          ? draft
          : { ...blocked, error: null, setupError: blocked.error },
    { completion: { status: 'waiting', reason: 'The agent is being saved.' } },
  );
  assert.match(result.text, /saved.*access.*limits/i);
  assert.equal(toolOutcomeStatus(draft, 'agents.draft'), 'waiting');
  assert.equal(toolOutcomeStatus({ ...draft, setupReceipt: blocked }, 'agents.draft'), 'blocked');
  const reply = (status: unknown) =>
    unfinishedReplyFor(
      [
        {
          kind: 'results',
          results: [
            { name: 'agents_draft', output: JSON.stringify(draft), executionStatus: 'waiting' },
            { name: 'agents_status', output: JSON.stringify(status), readOnly: true },
          ],
        },
      ],
      'unconfirmed',
    );
  assert.match(reply(blocked), /instructions were saved, but setup is incomplete/);
  assert.doesNotMatch(reply(blocked), /saved failed|Nothing was changed/);
  assert.doesNotMatch(reply({ ...blocked, commandId: member }), /The agent instructions were saved/);
});

test('a failure after an approved change does not say nothing was changed', async t => {
  const archive = { tool: 'agents.archive', agentIds: [member] };
  const list = { tool: 'agents.list', archived: true };
  const resume = (priorToolCalls: unknown[], priorToolResults: unknown[]) =>
    replay(
      t,
      [
        { calls: [use('agents.list', { archived: true })] },
        ...Array.from({ length: 6 }, () => ({ text: 'Let me check the archived agents now.' })),
      ],
      async () => ({ error: 'internal-error' }),
      {
        builtinSkills: [],
        messages: [{ role: 'user', text: 'Start the plan and archive the agent.' }],
        priorToolCalls,
        priorToolResults,
        completion: { status: 'continue', reason: 'The archive result was not confirmed.' },
      },
    );
  const applied = await resume(
    [archive],
    [{ call: archive, output: { result: { status: 'review-required', draftId: member, agentIds: [member] } } }],
  );
  assert.match(applied.result.text, /failed because of an error in TulipFarm/);
  assert.match(applied.result.text, /Anything approved or saved earlier in this request still applies/);
  assert.doesNotMatch(applied.result.text, /Nothing was changed/);
  for (const [call, output] of [
    [list, { agents: [] }],
    [archive, { result: { error: 'access-denied' } }],
    [archive, { result: { status: 'failed' } }],
    [{ tool: 'api.request', method: 'GET', url: 'https://example.com' }, { status: 200 }],
    [
      { tool: 'api.request', method: 'POST', url: 'https://example.com' },
      { status: 'sent', response: { status: 422 } },
    ],
    [
      { tool: 'api.request', method: 'POST', url: 'https://example.com' },
      { status: 'sent', response: { status: 307 } },
    ],
  ]) {
    const untouched = await resume([call], [{ call, output }]);
    assert.match(untouched.result.text, /Nothing was changed/);
  }
});

test('a resumed reply describes its own decided cards truthfully', async t => {
  const archive = { tool: 'agents.archive', agentIds: [member] };
  const plan = '66666666-6666-4666-8666-666666666666';
  const report = { planId: plan, attemptId: member, report: { outcome: 'passed', summary: 'Done.', checks: [] } };
  const resume = async (
    texts: string[],
    {
      status = 'completed',
      waiting = 0,
      open = 0,
      planned = false,
      earlier = true,
      verdict = '',
      untracked = false,
    } = {},
  ) => {
    const seen = await replay(
      t,
      [
        { calls: [planned ? use('plans.report', report) : use('agents.list', { archived: true })] },
        ...texts.map(text => ({ text })),
      ],
      async () =>
        planned
          ? { planId: plan, attemptId: member, version: 12, task: 'verify', lifecycle: 'completed' }
          : { agents: [{ id: member, name: 'Helper' }] },
      {
        builtinSkills: [],
        messages: [{ role: 'user', text: 'Archive the agent.' }],
        ...(earlier
          ? {
              priorToolCalls: [archive],
              priorToolResults: [
                {
                  call: archive,
                  output: { result: { status: 'review-required', draftId: member, agentIds: [member] } },
                },
                ...(untracked
                  ? [{ call: { tool: 'integrations.connect' }, output: { result: { status: 'connect-card' } } }]
                  : []),
              ],
            }
          : {}),
        waitingCards: async () => waiting,
        requestCards: async (ids: readonly string[]) => {
          assert.deepEqual(ids, [member]);
          return { open, uncounted: waiting ? 0 : open };
        },
        completion: { status, reason: verdict || 'Checked.' },
      },
    );
    return seen.result.text;
  };
  const denied = /No (?:new )?approval card was made/;

  for (const text of [
    'Helper is archived. It went through its own approval card.',
    'Helper is archived. You approved it on its own review card.',
    'Helper is archived. The archive had a separate approval card, and that card was approved.',
    'I created an approval card for each agent, and you approved both.',
    'I prepared an approval card for each agent, and both are now archived.',
    'I sent two approval cards. Both were approved.',
    'I prepared an approval card for Helper, but you declined it.',
    'Both archive cards were created and approved.',
    'Helper was archived after you approved its review card.',
  ])
    assert.equal(await resume([text, 'Rewritten.', 'Rewritten.']), text);

  const finished = await resume(Array(3).fill('The archive review card is still waiting for you.'), {
    planned: true,
    status: 'continue',
  });
  assert.equal(finished, 'The plan is complete. All tasks have been verified.');

  for (const text of [
    'The approval card is waiting for you.',
    'You can approve it on the review card.',
    'I prepared a new approval card for the archive.',
    'Review the approval card below to archive Ledger.',
    'Click the approval card to finish archiving Ledger.',
    'I also added an approval card for Ledger.',
    'I created a new approval card for the change you approved.',
    'I prepared an approval card for Ledger. Helper was approved.',
    'I prepared an approval card for Ledger, and you approved Helper.',
    'I created an approval card for Ledger. It will be archived after you approve it.',
    'I prepared an approval card for Ledger. You can approve it there and it will be archived.',
    'Ledger will be archived when you approve the review card.',
    'Here is the approval card to get Ledger archived.',
    'Helper is archived, and I prepared an approval card for Ledger.',
  ]) {
    const corrected = await resume(Array(3).fill(text));
    assert.doesNotMatch(corrected, denied);
    assert.match(corrected, /^Nothing in this chat is waiting for your approval\./);
    assert.match(corrected, /approved earlier in this request still applies/);
  }

  const open = 'The archive has its own approval card, and it is waiting for you.';
  for (const waiting of [0, 1])
    for (const text of [open, 'I prepared a new approval card for the archive.'])
      assert.equal(await resume([text, 'Rewritten.', 'Rewritten.'], { waiting, open: 1 }), text);

  const unrelated = await resume(Array(3).fill('I prepared a new approval card for Ledger.'), { waiting: 1 });
  assert.match(unrelated, /^A card in this chat is still waiting for your approval\./);

  const connect = 'The connection card is ready for you.';
  assert.equal(await resume([connect, 'Rewritten.', 'Rewritten.'], { untracked: true }), connect);

  for (const text of [
    'I prepared an approval card for Ledger. Approve it to create the agent.',
    'The approval card is ready for you.',
  ])
    assert.equal(
      await resume(Array(3).fill(text), { untracked: true }),
      'Anything you approved earlier in this request still applies. Check the cards in this chat for anything still open.',
    );

  const invented = await resume(Array(3).fill('The approval card is ready for you.'), { earlier: false });
  assert.match(invented, denied);
});

test('skipping a missing table question ends the lookup without another model request', async t => {
  const lookup = { tool: 'tables.definitions', name: 'Missing' };
  const choice = { tool: 'present.choice', prompt: 'Did you mean another table?' };
  const { result, requests } = await replay(t, [], async () => assert.fail('no further tools'), {
    builtinSkills: [],
    priorToolCalls: [lookup, choice],
    priorToolResults: [
      { call: lookup, output: { tables: [] } },
      { call: choice, output: { status: 'cancelled' } },
    ],
  });
  assert.equal(requests.length, 0);
  assert.match(result.text, /skipped/i);
  assert.doesNotMatch(result.text, /ran out of steps/i);
});

test('Skip does not report an earlier miss after a successful table lookup', async t => {
  const lookup = { tool: 'tables.definitions', name: 'Orders' };
  const choice = { tool: 'present.choice', prompt: 'Which rows?' };
  const { result, requests } = await replay(t, [], async () => assert.fail('no further tools'), {
    builtinSkills: [],
    priorToolCalls: [lookup, lookup, choice],
    priorToolResults: [
      { call: lookup, output: { tables: [] } },
      { call: lookup, output: { tables: [{ name: 'Orders' }] } },
      { call: choice, output: { status: 'cancelled' } },
    ],
  });
  assert.equal(requests.length, 0);
  assert.match(result.text, /skipped/i);
  assert.doesNotMatch(result.text, /couldn't find|missing table/i);
});

test('a skipped clarification preserves a confirmed missing-table result', () => {
  const reply = unfinishedReplyFor([
    {
      kind: 'results',
      results: [
        { name: 'schema_inspect', output: JSON.stringify({ error: 'table-not-found' }), readOnly: true },
        { name: 'present_choice', output: JSON.stringify({ status: 'cancelled' }), readOnly: true },
      ],
    },
  ]);
  assert.match(reply, /no visible table/i);
  assert.doesNotMatch(reply, /ran out of steps/i);
});

for (const model of ['grok-4.3', 'Kimi-K2.6'])
  test(`${model} fills omitted workflow guards from this turn and normalizes null optional setup fields`, async t => {
    const input = draftInput();
    input.definition.modelFamilyId = null;
    input.definition.skills = null;
    input.setup.prompt = null;
    input.setup.runLimits = null;
    const executed = [];
    const { result } = await replay(
      t,
      [{ calls: [use('agents.context')] }, { calls: [use('agents.draft', { agent: 'new', input })] }, { text: ready }],
      async call => {
        executed.push(call.tool);
        if (call.tool === 'agents.context') return context;
        assert.deepEqual(call.input, {
          ...draftInput(),
          expectedWorkflowRevision: null,
          expectedWorkflowGeneration: null,
        });
        return receipt;
      },
      { model },
    );
    assert.equal(result.text, ready);
    assert.deepEqual(executed, ['agents.context', 'agents.draft']);
  });

test('a context read for another agent cannot fill missing guards, and field errors reach the repair round', async t => {
  const input = draftInput();
  const executed = [];
  const { result } = await replay(
    t,
    [
      { calls: [use('agents.context', { agentId })] },
      { calls: [use('agents.draft', { agent: 'new', input })] },
      body => {
        assert.match(JSON.stringify(body.messages), /input.*expectedWorkflowRevision/);
        assert.match(JSON.stringify(body.messages), /input.*expectedWorkflowGeneration/);
        assert.equal(body.tool_choice.function.name, 'agents_context');
        return { calls: [use('agents.context')] };
      },
      body => {
        assert.equal(body.tool_choice.function.name, 'agents_draft');
        return {
          calls: [
            use('agents.draft', {
              agent: 'new',
              input: { ...input, expectedWorkflowRevision: null, expectedWorkflowGeneration: null },
            }),
          ],
        };
      },
      { text: ready },
    ],
    async call => {
      executed.push(call.tool);
      if (call.tool === 'agents.context') return context;
      assert.equal(call.input.expectedWorkflowRevision, null, 'the invalid draft must never dispatch');
      return receipt;
    },
  );
  assert.equal(result.text, ready);
  assert.deepEqual(executed, ['agents.context', 'agents.context', 'agents.draft']);
});

test('a prior-turn context receipt cannot fill missing draft guards', async t => {
  const executed = [];
  const { result } = await replay(
    t,
    [
      { calls: [use('agents.draft', { agent: 'new', input: draftInput() })] },
      body => {
        assert.match(JSON.stringify(body.messages), /expectedWorkflowRevision/);
        assert.equal(body.tool_choice.function.name, 'agents_context');
        return { calls: [use('agents.context')] };
      },
      { calls: [use('agents.draft', { agent: 'new', input: draftInput() })] },
      { text: ready },
    ],
    async call => {
      executed.push(call.tool);
      return call.tool === 'agents.context' ? context : receipt;
    },
    {
      messages: [
        { role: 'user', text: 'Create a read-only agent.' },
        { role: 'assistant', text: `Earlier agents.context result: ${JSON.stringify(context)}` },
        { role: 'user', text: 'Name it Records helper.' },
      ],
    },
  );
  assert.equal(result.text, ready);
  assert.deepEqual(executed, ['agents.context', 'agents.draft']);
});

test('one validation repair remains after forced context and draft preparation', async t => {
  const input = { ...draftInput(), definition: { ...draftInput().definition, name: null } };
  const { result, requests } = await replay(
    t,
    [
      { text: 'agents.draft is unavailable.' },
      { calls: [use('agents.context')] },
      { calls: [use('agents.draft', { agent: 'new', input })] },
      body => {
        assert.match(JSON.stringify(body.messages), /input.*definition.*name/);
        assert.equal(body.tool_choice.function.name, 'agents_draft');
        return { calls: [use('agents.draft', { agent: 'new', input: draftInput() })] };
      },
      { text: ready },
    ],
    async call => (call.tool === 'agents.context' ? context : receipt),
  );
  assert.equal(result.text, ready);
  assert.equal(requests.length, 5);
});

test('a missing progress label does not spend the one draft repair', async t => {
  const input = draftInput();
  input.setup.scope = [{ assetId: agentId, permissions: ['table.row.read'] }];
  input.setup.limits = input.setup.scope;
  const unlabelled = (tool, args = {}) => {
    const call = use(tool, args);
    delete call.input.activity;
    return call;
  };
  const drafts = [];
  const { result, requests } = await replay(
    t,
    [
      { calls: [unlabelled('agents.context')] },
      { calls: [unlabelled('agents.draft', { agent: 'new', input })] },
      { text: ready },
    ],
    async call => {
      if (call.tool === 'agents.context') return context;
      drafts.push(call.input.setup);
      return receipt;
    },
  );
  assert.equal(result.text, ready);
  assert.equal(requests.length, 3);
  assert.equal(drafts.length, 1);
  assert.deepEqual(drafts[0].limits, input.setup.scope);
  assert.deepEqual(drafts[0].scope, input.setup.scope);
});

for (const [name, agent, limits] of [
  ['partial limits on a new agent', 'new', [{ assetId: member, permissions: ['table.row.read'] }]],
  ['empty limits on a new agent', 'new', []],
  ['empty limits on an existing agent', { id: agentId, savedRevision: revision }, []],
])
  test(`${name} are returned for correction instead of being widened`, async t => {
    const input = draftInput();
    input.setup.scope = [{ assetId: agentId, permissions: ['table.row.read'] }];
    input.setup.limits = limits;
    const executed = [];
    const { result } = await replay(
      t,
      [
        { calls: [use('agents.context', agent === 'new' ? {} : { agentId })] },
        { calls: [use('agents.draft', { agent, input })] },
        { calls: [use('agents.draft', { agent, input })] },
      ],
      async call => {
        executed.push(call.tool);
        return context;
      },
    );
    assert.equal(result.text, invalidStopped);
    assert.deepEqual(executed, ['agents.context']);
  });

test('an invalid draft sent before setup details are read refreshes context before its one repair', async t => {
  const input = { ...draftInput(), definition: { ...draftInput().definition, name: null } };
  const executed = [];
  const { result } = await replay(
    t,
    [
      { calls: [use('agents.context'), use('agents.draft', { agent: 'new', input })] },
      body => {
        assert.equal(body.tool_choice.function.name, 'agents_context');
        return { calls: [use('agents.context')] };
      },
      body => {
        assert.equal(body.tool_choice.function.name, 'agents_draft');
        return { calls: [use('agents.draft', { agent: 'new', input: draftInput() })] };
      },
      { text: ready },
    ],
    async call => {
      executed.push(call.tool);
      return call.tool === 'agents.context' ? context : receipt;
    },
  );
  assert.equal(result.text, ready);
  assert.deepEqual(executed, ['agents.context', 'agents.draft']);
});

test('a dispatched validation error returns field paths for one repair without rereading context', async t => {
  let attempts = 0;
  const invalid = draftInput();
  invalid.setup.enrollment = [member, member];
  const { result } = await replay(
    t,
    [
      { calls: [use('agents.context')] },
      { calls: [use('agents.draft', { agent: 'new', input: invalid })] },
      body => {
        assert.match(JSON.stringify(body.messages), /setup.*enrollment.*custom/);
        assert.equal(body.tool_choice.function.name, 'agents_draft');
        return { calls: [use('agents.draft', { agent: 'new', input: draftInput() })] };
      },
      { text: ready },
    ],
    async call => {
      if (call.tool === 'agents.context') return context;
      return attempts++
        ? receipt
        : { error: 'invalid-arguments', issues: [{ path: ['setup', 'enrollment'], code: 'custom' }] };
    },
  );
  assert.equal(result.text, ready);
  assert.equal(attempts, 2);
});

test('skipping a blocked team choice ends the turn without asking again or saving', async t => {
  const draft = { tool: 'agents.draft', agent: 'new', input: draftInput() };
  const choice = { tool: 'present.choice', prompt: "Which team should provide the agent's table access?" };
  const blocked = {
    error: 'agent-table-access-unavailable',
    repairable: true,
    details: { reason: 'enrolled-team-grant-incompatible' },
  };
  const { result, requests } = await replay(t, [], async () => assert.fail('no further tools'), {
    priorToolCalls: [draft, choice],
    priorToolResults: [
      { call: draft, output: blocked },
      { call: choice, output: { status: 'cancelled' } },
    ],
  });
  assert.equal(requests.length, 0);
  assert.match(result.text, /skipped/i);
});

test('matching enrollment resumes the exact blocked draft without asking the model to retry', async t => {
  const input = draftInput();
  input.setup.enrollment = [member];
  const draft = { tool: 'agents.draft', agent: 'new', input };
  const teams = [
    { id: member, name: 'Operations' },
    { id: agentId, name: 'Admin' },
  ];
  const choice = {
    tool: 'present.choice',
    prompt: "Which team should provide the agent's table access?",
    choices: teams.map(team => ({ id: team.id, label: team.name })),
    searchable: false,
  };
  const blocked = {
    error: 'agent-table-access-unavailable',
    repairable: true,
    details: { reason: 'enrolled-team-grant-incompatible', compatibleTeams: teams },
  };
  const calls = [];
  const { result, requests } = await replay(
    t,
    [],
    async call => {
      calls.push(call);
      return receipt;
    },
    {
      priorToolCalls: [draft, choice],
      priorToolResults: [
        { call: draft, output: blocked },
        { call: choice, output: { status: 'answered', answer: { kind: 'choices', choiceIds: [member] } } },
      ],
    },
  );
  assert.deepEqual(calls, [draft]);
  assert.equal(requests.length, 0);
  assert.match(result.text, /review/i);
});

test('ambiguous agent enrollment presents the compatible teams without selecting one', async t => {
  const calls = [];
  const teams = [
    { id: 'admin', name: 'Admin' },
    { id: 'ops', name: 'Operations' },
  ];
  await replay(
    t,
    [{ calls: [use('agents.context')] }, { calls: [use('agents.draft', { agent: 'new', input: draftInput() })] }],
    async call => {
      calls.push(call);
      if (call.tool === 'agents.context') return context;
      if (call.tool === 'present.choice') return { status: 'cancelled' };
      return {
        error: 'agent-table-access-unavailable',
        repairable: true,
        details: { reason: 'enrolled-team-grant-incompatible', compatibleTeams: teams },
      };
    },
  );
  assert.deepEqual(
    calls.map(call => call.tool),
    ['agents.context', 'agents.draft', 'present.choice'],
  );
  assert.deepEqual(
    calls.at(-1).choices,
    teams.map(team => ({ id: team.id, label: team.name })),
  );
});

for (const error of ['agent-table-access-unavailable', 'agent-team-assignment-required', 'draft-stale'])
  for (const succeeds of [true, false])
    test(`${error} refreshes context and retries once, then ${succeeds ? 'recovers' : 'stops'}`, async t => {
      const executed = [];
      let attempts = 0;
      let reads = 0;
      const freshRevision = 'b'.repeat(40);
      const repaired = { ...draftInput(), expectedSoulRevision: freshRevision };
      const { result } = await replay(
        t,
        [
          { calls: [use('agents.context')] },
          { calls: [use('agents.draft', { agent: 'new', input: draftInput() })] },
          body => {
            assert.equal(body.tool_choice.function.name, 'agents_context');
            return { calls: [use('agents.context')] };
          },
          body => {
            assert.equal(body.tool_choice.function.name, 'agents_draft');
            return { calls: [use('agents.draft', { agent: 'new', input: repaired })] };
          },
          ...(succeeds ? [{ text: ready }] : []),
        ],
        async call => {
          executed.push(call.tool);
          if (call.tool === 'agents.context')
            return { ...context, currentSoulRevision: reads++ ? freshRevision : revision };
          if (++attempts === 2) {
            assert.equal(call.input.expectedSoulRevision, freshRevision);
            if (succeeds) return receipt;
          }
          return { error, repairable: true };
        },
      );
      assert.equal(result.text, succeeds ? ready : domainStopped[error]);
      assert.deepEqual(executed, ['agents.context', 'agents.draft', 'agents.context', 'agents.draft']);
    });

for (const failure of ['access-denied', 'tool-failed', 'invalid-arguments', 'native-invalid'])
  test(`a repair retry ending in ${failure} replaces the original domain blocker`, async t => {
    let attempts = 0;
    let reads = 0;
    const input = draftInput();
    input.expectedSoulRevision = 'b'.repeat(40);
    if (failure === 'native-invalid') input.definition.name = null;
    const { result } = await replay(
      t,
      [
        { calls: [use('agents.context')] },
        { calls: [use('agents.draft', { agent: 'new', input: draftInput() })] },
        { calls: [use('agents.context')] },
        { calls: [use('agents.draft', { agent: 'new', input })] },
      ],
      async call => {
        if (call.tool === 'agents.context')
          return { ...context, currentSoulRevision: reads++ ? input.expectedSoulRevision : revision };
        if (++attempts === 1) return { error: 'agent-team-assignment-required', repairable: true };
        return {
          error: failure,
          ...(failure === 'invalid-arguments' ? { issues: [{ path: ['setup', 'enrollment'], code: 'custom' }] } : {}),
        };
      },
    );
    assert.equal(
      result.text,
      failure.endsWith('invalid') || failure === 'invalid-arguments' ? invalidStopped : stopped,
    );
    assert.equal(attempts, failure === 'native-invalid' ? 1 : 2);
  });

test('a stale existing agent refreshes context and reads the saved revision before one draft retry', async t => {
  const savedRevision = 'c'.repeat(40);
  const executed = [];
  let attempts = 0;
  const { result } = await replay(
    t,
    [
      { calls: [use('agents.context', { agentId })] },
      {
        calls: [use('agents.draft', { agent: { id: agentId, savedRevision: revision }, input: draftInput() })],
      },
      { calls: [use('agents.context', { agentId })] },
      body => {
        assert.equal(body.tool_choice.function.name, 'agents_read');
        return { calls: [use('agents.read', { agentId })] };
      },
      {
        calls: [use('agents.draft', { agent: { id: agentId, savedRevision }, input: draftInput() })],
      },
      { text: ready },
    ],
    async call => {
      executed.push(call.tool);
      if (call.tool === 'agents.context') return context;
      if (call.tool === 'agents.read') return { id: agentId, savedRevision, definition: draftInput().definition };
      if (++attempts === 1) return { error: 'draft-stale', repairable: true };
      assert.deepEqual(call.agent, { id: agentId, savedRevision });
      return receipt;
    },
  );
  assert.equal(result.text, ready);
  assert.deepEqual(executed, ['agents.context', 'agents.draft', 'agents.context', 'agents.read', 'agents.draft']);
});

test('a failed saved-revision read stops stale recovery with the current read failure', async t => {
  const executed = [];
  const { result } = await replay(
    t,
    [
      { calls: [use('agents.context', { agentId })] },
      { calls: [use('agents.draft', { agent: { id: agentId, savedRevision: revision }, input: draftInput() })] },
      { calls: [use('agents.context', { agentId })] },
      { calls: [use('agents.read', { agentId })] },
    ],
    async call => {
      executed.push(call.tool);
      if (call.tool === 'agents.context') return context;
      if (call.tool === 'agents.read') return { error: 'access-denied' };
      return { error: 'draft-stale', repairable: true };
    },
  );
  assert.equal(
    result.text,
    "I couldn't read the setup details this agent needs, so I couldn't draft it. [Create it in the agent builder](/sample/agents/new) instead.",
  );
  assert.deepEqual(executed, ['agents.context', 'agents.draft', 'agents.context', 'agents.read']);
});

test('a second invalid draft stops with the approved builder link and logs no input values', async t => {
  const records = [];
  const write = process.stdout.write.bind(process.stdout);
  t.mock.method(process.stdout, 'write', (chunk, ...args) => {
    if (typeof chunk === 'string' && chunk.startsWith('{"level":')) {
      records.push(JSON.parse(chunk));
      return true;
    }
    return write(chunk, ...args);
  });
  const input = { ...draftInput(), definition: { ...draftInput().definition, name: { secret: 'private-value' } } };
  const { result, requests } = await replay(
    t,
    [
      { calls: [use('agents.context')] },
      { calls: [use('agents.draft', { agent: 'new', input })] },
      { calls: [use('agents.draft', { agent: 'new', input })] },
    ],
    async call => {
      assert.equal(call.tool, 'agents.context');
      return context;
    },
  );
  assert.equal(result.text, invalidStopped);
  assert.equal(requests.length, 3);
  const issues = records.flatMap(record => record['error.issues'] ?? []);
  assert.ok(issues.includes('input.definition.name:invalid_type'));
  assert.doesNotMatch(JSON.stringify(records), /private-value|secret|Records helper/);
});

for (const error of ['access-denied', 'setup-draft-outdated', 'outcome-uncertain', 'agent-table-access-unavailable'])
  test(`${error} after context is not repaired, and explicit guards are preserved`, async t => {
    const input = {
      ...draftInput(),
      expectedWorkflowRevision: '33333333-3333-4333-8333-333333333333',
      expectedWorkflowGeneration: 4,
    };
    const executed = [];
    const { result } = await replay(
      t,
      [
        { calls: [use('agents.context', { agentId })] },
        { calls: [use('agents.draft', { agent: { id: agentId, savedRevision: revision }, input })] },
      ],
      async call => {
        executed.push(call.tool);
        if (call.tool === 'agents.context')
          return {
            ...context,
            expectedWorkflowRevision: input.expectedWorkflowRevision,
            expectedWorkflowGeneration: 3,
          };
        assert.equal(call.input.expectedWorkflowGeneration, 4, 'never overwrite explicit guards');
        return { error, repairable: false };
      },
    );
    assert.equal(result.text, domainStopped[error] ?? stopped);
    assert.deepEqual(executed, ['agents.context', 'agents.draft']);
  });

test('a carried-over authoring promise forces preparation without completion-model loops', async t => {
  const { result } = await replay(
    t,
    [
      { text: 'I will draft that agent now.' },
      body => {
        assert.equal(isCompletionRequest(body), false);
        assert.equal(body.tool_choice.function.name, 'agents_context');
        return { calls: [use('agents.context')] };
      },
      { calls: [use('agents.draft', { agent: 'new', input: draftInput() })] },
      { text: ready },
    ],
    async call => (call.tool === 'agents.context' ? context : receipt),
    {
      messages: [
        { role: 'user', text: 'Create a read-only table agent. No team or triggers.' },
        { role: 'assistant', text: 'What should it be called?' },
        { role: 'user', text: 'Records helper.' },
      ],
    },
  );
  assert.equal(result.text, ready);
});

for (const refusal of [
  "I can't create this agent. Shall I just give you the builder link?",
  'agents_draft tool is unavailable. Want the builder link?',
])
  test(`a builder-link question does not excuse a drafting refusal: ${refusal}`, async t => {
    const executed = [];
    const { result } = await replay(
      t,
      [
        { text: refusal },
        body => {
          assert.equal(body.tool_choice.function.name, 'agents_context');
          return { calls: [use('agents.context')] };
        },
        { calls: [use('agents.draft', { agent: 'new', input: draftInput() })] },
        { text: ready },
      ],
      async call => {
        executed.push(call.tool);
        return call.tool === 'agents.context' ? context : receipt;
      },
    );
    assert.equal(result.text, ready);
    assert.deepEqual(executed, ['agents.context', 'agents.draft']);
  });

test('answering the setup question does not start another optional-team interview', async t => {
  const { result } = await replay(
    t,
    [
      { text: 'Which team should own this agent?' },
      { calls: [use('agents.context')] },
      { calls: [use('agents.draft', { agent: 'new', input: draftInput() })] },
      { text: ready },
    ],
    async call => (call.tool === 'agents.context' ? context : receipt),
    {
      completion: { status: 'continue', reason: 'The person already declined a team; prepare the requested draft.' },
      messages: [
        { role: 'user', text: 'Create a read-only table agent. No team or triggers.' },
        { role: 'assistant', text: 'What should it be called?' },
        { role: 'user', text: 'Records helper.' },
      ],
    },
  );
  assert.equal(result.text, ready);
});

test('a necessary channel follow-up after an earlier question ends cleanly when the completion check is waiting', async t => {
  const question = 'There are two sales channels, #sales-us and #sales-eu. Which one should it post to?';
  const executed = [];
  const { result, requests } = await replay(
    t,
    [{ calls: [use('agents.context')] }, { text: question }, { text: question }],
    async call => {
      executed.push(call.tool);
      assert.equal(call.tool, 'agents.context');
      return context;
    },
    {
      completion: { status: 'waiting', reason: 'The two sales channels need a specific channel choice.' },
      messages: [
        { role: 'user', text: 'Set up an agent that posts daily sales summaries to Slack.' },
        { role: 'assistant', text: 'Which Slack channel should it post to?' },
        { role: 'user', text: 'The sales one.' },
      ],
    },
  );
  assert.equal(result.text, question);
  assert.deepEqual(executed, ['agents.context']);
  assert.equal(requests.filter(isCompletionRequest).length, 1);
});

test('a two-question setup waits for the required table choice and then produces its draft', async t => {
  const question = 'Which payroll table should it read?';
  const messages = [
    { role: 'user', text: 'Create a read-only payroll agent. No team, skills, channels or triggers.' },
    { role: 'assistant', text: 'What should it be called?' },
    { role: 'user', text: 'Records helper.' },
  ];
  const { result: waiting } = await replay(
    t,
    [{ calls: [use('agents.context')] }, { text: question }, { text: question }],
    async call => {
      assert.equal(call.tool, 'agents.context');
      return context;
    },
    {
      messages,
      completion: { status: 'waiting', reason: 'The payroll table cannot be safely chosen without the person.' },
    },
  );
  assert.equal(waiting.text, question);
  const executed = [];
  const { result } = await replay(
    t,
    [
      { calls: [use('agents.context')] },
      { calls: [use('agents.draft', { agent: 'new', input: draftInput() })] },
      { text: ready },
    ],
    async call => {
      executed.push(call.tool);
      return call.tool === 'agents.context' ? context : receipt;
    },
    {
      messages: [
        ...messages,
        { role: 'assistant', text: waiting.text },
        { role: 'user', text: 'Use employee payroll.' },
      ],
    },
  );
  assert.equal(result.text, ready);
  assert.deepEqual(executed, ['agents.context', 'agents.draft']);
});

test('a workflow changed after context leaves the pinned guard stale and is never repaired', async t => {
  const workflowRevision = '33333333-3333-4333-8333-333333333333';
  let generation = 3;
  let draftAttempts = 0;
  const { result } = await replay(
    t,
    [
      { calls: [use('agents.context', { agentId })] },
      () => {
        generation++;
        return {
          calls: [use('agents.draft', { agent: { id: agentId, savedRevision: revision }, input: draftInput() })],
        };
      },
    ],
    async call => {
      if (call.tool === 'agents.context')
        return { ...context, expectedWorkflowRevision: workflowRevision, expectedWorkflowGeneration: generation };
      draftAttempts++;
      assert.equal(call.input.expectedWorkflowRevision, workflowRevision);
      assert.equal(call.input.expectedWorkflowGeneration, 3);
      assert.notEqual(call.input.expectedWorkflowGeneration, generation);
      return { error: 'setup-draft-outdated' };
    },
  );
  assert.equal(result.text, stopped);
  assert.equal(draftAttempts, 1);
});

test('setup delegation is not offered or dispatched and preparation continues in the main chat', async t => {
  const executed = [];
  const { result } = await replay(
    t,
    [
      body => {
        assert.ok(!body.tools.some(tool => tool.function?.name === 'agents_delegate'));
        return {
          calls: [
            use('agents.delegate', {
              agents: [{ kind: 'helper', name: 'Draft prep', role: 'Prepare', task: 'Draft the agent.', tools: [] }],
            }),
          ],
        };
      },
      { calls: [use('agents.context')] },
      { calls: [use('agents.draft', { agent: 'new', input: draftInput() })] },
      { text: ready },
    ],
    async call => {
      executed.push(call.tool);
      assert.notEqual(call.tool, 'agents.delegate');
      return call.tool === 'agents.context' ? context : receipt;
    },
  );
  assert.equal(result.text, ready);
  assert.deepEqual(executed, ['agents.context', 'agents.draft']);
});

test('a necessary setup question after reading context ends without an unfinished warning', async t => {
  const question = 'Which of the two payroll tables should this agent read?';
  let step = 0;
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    const body = JSON.parse(init.body);
    if (isCompletionRequest(body))
      return Response.json(selectReply('azure', { status: 'waiting', reason: 'The table choice is missing.' }));
    assert.ok(step < 2, 'a question must not be rewritten into another interview');
    return Response.json(nativeReply('azure', step++ ? { text: question } : { calls: [use('agents.context')] }));
  });
  const result = await inferWithTools(
    { ...nativeRoutes.azure, model: 'grok-4.3' },
    [{ role: 'user', text: 'Prepare an agent to answer payroll questions.' }],
    async call => {
      assert.equal(call.tool, 'agents.context');
      return context;
    },
    undefined,
    false,
    null,
    options,
  );
  assert.equal(result.text, question);
});

test('a draft tool loaded without the skill still gets one repair and the setup stop reply', async t => {
  const input = { ...draftInput(), definition: { ...draftInput().definition, name: 7 } };
  const { result, requests } = await replay(
    t,
    [
      { calls: [use('agents.context')] },
      { calls: [use('agents.draft', { agent: 'new', input })] },
      { calls: [use('agents.draft', { agent: 'new', input })] },
    ],
    async call => {
      assert.equal(call.tool, 'agents.context');
      return context;
    },
    { builtinSkills: [], preloadedTools: ['agents.context', 'agents.draft'] },
  );
  assert.equal(result.text, invalidStopped);
  assert.equal(requests.length, 3);
});

test('authoring recovery narrows offered tools to the required authoring tool on auto toolChoice routes', async t => {
  const executed = [];
  const { result } = await replay(
    t,
    [
      { calls: [use('agents.context')] },
      { text: 'I will draft that agent now.' },
      body => {
        assert.deepEqual(
          body.tools.map(tool => tool.function?.name),
          ['agents_draft'],
        );
        assert.equal(body.tool_choice, 'auto');
        return { calls: [use('agents.draft', { agent: 'new', input: draftInput() })] };
      },
      { text: ready },
    ],
    async call => {
      executed.push(call.tool);
      return call.tool === 'agents.context' ? context : receipt;
    },
    { capabilities: { toolChoice: 'auto' }, layout: true },
  );
  assert.equal(result.text, ready);
  assert.deepEqual(executed, ['agents.context', 'agents.draft']);
});

test('a rendered form awaiting setup input is kept instead of triggering authoring recovery', async t => {
  const form = {
    placement: 'chat',
    title: 'Agent setup details',
    summary: 'I will draft the agent once you confirm these details.',
    messages: [
      { version: '1.0', createSurface: { surfaceId: 'setup', catalogId: 'sprout/basic@2' } },
      {
        version: '1.0',
        updateComponents: {
          surfaceId: 'setup',
          components: [
            { id: 'root', component: 'Column', children: ['intro', 'repos', 'send'] },
            { id: 'intro', component: 'Text', text: 'I will draft the agent once you confirm these details.' },
            { id: 'repos', component: 'TextField', label: 'Repositories', value: { '@path': '/form/repos' } },
            {
              id: 'send',
              component: 'Button',
              label: 'Confirm',
              variant: 'primary',
              action: {
                event: {
                  name: 'submit_setup',
                  userMessage: 'Confirm agent setup',
                  context: { repos: { '@path': '/form/repos' } },
                },
              },
            },
          ],
        },
      },
    ],
  };
  const executed = [];
  const { result, requests } = await replay(
    t,
    [{ calls: [use('agents.context')] }, { calls: [{ name: 'reply_render', input: form }] }],
    async call => {
      executed.push(call.tool);
      return context;
    },
    { layout: true },
  );
  assert.equal(result.text, form.summary);
  assert.deepEqual(result.layout, form);
  assert.deepEqual(executed, ['agents.context']);
  assert.equal(requests.length, 2);
});

for (const permissionMode of ['auto', 'ask'] as const)
  test(`two teams that both fit are ${permissionMode === 'auto' ? 'returned for a retry in Auto' : 'offered to the person in Ask'}`, async t => {
    let attempts = 0;
    const chosen = draftInput();
    chosen.setup.enrollment = [member];
    const { result } = await replay(
      t,
      [
        { calls: [use('agents.context')] },
        { calls: [use('agents.draft', { agent: 'new', input: draftInput() })] },
        ...(permissionMode === 'auto'
          ? [
              { calls: [use('agents.context')] },
              { calls: [use('agents.draft', { agent: 'new', input: chosen })] },
              { text: ready },
            ]
          : []),
      ],
      async call => {
        if (call.tool === 'agents.context') return context;
        if (call.tool === 'present.choice') return { status: 'cancelled' };
        return attempts++
          ? receipt
          : {
              error: 'agent-table-access-unavailable',
              repairable: true,
              details: {
                reason: 'enrolled-team-grant-incompatible',
                compatibleTeams: [
                  { id: member, name: 'Admin' },
                  { id: agentId, name: 'Operations' },
                ],
              },
            };
      },
      { permissionMode },
    );
    assert.equal(
      result.text,
      permissionMode === 'auto'
        ? ready
        : "Which team should provide the agent's table access? Choose one: Admin, Operations.",
    );
    assert.equal(attempts, permissionMode === 'auto' ? 2 : 1);
  });
