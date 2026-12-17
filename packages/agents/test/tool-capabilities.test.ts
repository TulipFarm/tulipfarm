import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  agentDefinitionSchema,
  agentRuntimeToolNames,
  agentToolRuntimeDescription,
  supportedAgentToolRuntimes,
  toolNameSchema,
} from '../dist/contracts.js';
import { modelNativeTools, parseModelDecision } from '../dist/model.js';
import { invokeAgentChatTool } from '../dist/agent-chat-tools.js';

test('saved-agent selectable tools include all framework tools across all runtimes', () => {
  for (const runtimeTools of Object.values(agentRuntimeToolNames)) {
    for (const tool of runtimeTools) assert.ok(toolNameSchema.options.includes(tool), `${tool} is selectable`);
  }
  assert.deepEqual(
    toolNameSchema.options.filter(tool => supportedAgentToolRuntimes(tool).length === 0),
    [],
  );
  assert.equal(
    agentDefinitionSchema.safeParse({
      name: 'Calendar helper',
      instructions: 'Check the calendar',
      tools: ['google.read'],
    }).success,
    true,
  );
  assert.equal(
    agentDefinitionSchema.safeParse({ name: 'Issue helper', instructions: 'Read issues', tools: ['github.issue.read'] })
      .success,
    true,
  );
  assert.equal(
    agentDefinitionSchema.safeParse({
      name: 'Task helper',
      instructions: 'Do work',
      tools: ['files.create', 'tasks.create', 'workflows.start'],
    }).success,
    true,
  );
});

test('all saved-agent runtimes advertise unified tool support', () => {
  assert.deepEqual(agentRuntimeToolNames.workflowStep, agentRuntimeToolNames.task);
  assert.deepEqual(agentRuntimeToolNames.slackChannel, agentRuntimeToolNames.task);
  for (const tool of [
    'google.read',
    'github.issue.read',
    'github.personal.read',
    'coding.run',
    'skills.execute',
    'skills.files.read',
    'files.create',
    'tasks.create',
  ]) {
    assert.deepEqual(supportedAgentToolRuntimes(tool), ['task', 'workflowStep', 'slackChannel']);
  }
  assert.equal(
    agentToolRuntimeDescription('google.read'),
    'Available to private tasks, workflow steps, Slack channel agents.',
  );
  assert.equal(
    agentToolRuntimeDescription('rows.update'),
    'Available to private tasks, workflow steps, Slack channel agents.',
  );
});

test('model tool catalogs offer granted tools across runtimes while respecting host capability flags', () => {
  const names = input => modelNativeTools({ prompt: 'Work', scope: [], ...input }).tools.map(tool => tool.name);
  const task = names({
    definition: { name: 'Agent', instructions: 'Work', tools: ['google.read', 'github.personal.read'] },
    task: true,
  });
  assert.equal(task.includes('github_personal_read'), true);
  assert.equal(task.includes('google_read'), true);

  const slack = names({
    definition: {
      name: 'Agent',
      instructions: 'Work',
      tools: ['google.read', 'github.issue.read', 'github.personal.read'],
    },
    runtime: 'slackChannel',
  });
  assert.equal(slack.includes('google_read'), true);
  assert.equal(slack.includes('github_issue_read'), true);
  assert.equal(slack.includes('github_personal_read'), true);
  const packageTools = ['skills.execute', 'skills.files.read'];
  const taskPackages = names({ definition: { name: 'Agent', instructions: 'Work', tools: packageTools }, task: true });
  const slackPackages = names({
    definition: { name: 'Agent', instructions: 'Work', tools: packageTools },
    runtime: 'slackChannel',
  });
  for (const tool of packageTools) {
    assert.equal(taskPackages.includes(tool.replaceAll('.', '_')), true);
    assert.equal(slackPackages.includes(tool.replaceAll('.', '_')), true);
  }
  const codingDef = { name: 'Coder', instructions: 'Review PRs', tools: ['coding.run'] };
  assert.equal(names({ definition: codingDef, task: true, codingRuns: true }).includes('coding_run'), true);
  assert.equal(names({ definition: codingDef, task: true }).includes('coding_run'), false);
  assert.equal(names({ definition: codingDef, runtime: 'slackChannel' }).includes('coding_run'), false);
});

test('decision parsing admits granted tools across runtimes and rejects ungranted tools', () => {
  const id = '11111111-1111-4111-8111-111111111111';
  const input = {
    prompt: 'Read the issue',
    definition: { name: 'Issue helper', instructions: 'Read issues', tools: ['github.issue.read'] },
    scope: [],
    task: true,
  };
  const decision = {
    kind: 'tool',
    text: 'Read issue',
    call: { tool: 'github.issue.read', integrationId: id, sourceId: id, issueNumber: 17 },
  };
  assert.equal(parseModelDecision(decision, input).call.tool, 'github.issue.read');
  const privateRead = {
    ...decision,
    call: { tool: 'github.personal.read', operation: { kind: 'issue.search', query: 'invoice' } },
  };
  assert.throws(() => parseModelDecision(privateRead, input), /tool-not-admitted/);
  const taskOnlyDefinition = { ...input.definition, tools: ['github.personal.read'] };
  assert.equal(
    parseModelDecision(privateRead, {
      ...input,
      task: undefined,
      definition: taskOnlyDefinition,
      runtime: 'slackChannel',
    }).call.tool,
    'github.personal.read',
  );
  assert.equal(
    parseModelDecision(privateRead, { ...input, task: undefined, definition: taskOnlyDefinition }).call.tool,
    'github.personal.read',
  );
  assert.deepEqual(parseModelDecision(decision, { ...input, task: undefined, runtime: 'slackChannel' }), decision);
});

test('invokeAgentChatTool adapts chat-only UX tools for non-chat runtimes', async () => {
  const base = {
    runtime: {
      transaction: async () => {
        throw new Error('unexpected-transaction');
      },
    },
    telemetryRuntime: 'task' as const,
    workspaceId: '11111111-1111-4111-8111-111111111111',
    actor: { userId: '22222222-2222-4222-8222-222222222222' },
    callId: '33333333-3333-4333-8333-333333333333',
    agentId: '44444444-4444-4444-8444-444444444444',
    taskId: null,
  };
  const choice = await invokeAgentChatTool({
    ...base,
    call: {
      tool: 'present.choice',
      prompt: 'Pick a release channel',
      choices: [{ label: 'Canary' }, { label: 'Stable' }],
    },
  });
  assert.equal(choice.status, 'choice-requested');
  assert.equal(choice.prompt, 'Pick a release channel');
  assert.deepEqual(choice.choices, [{ label: 'Canary' }, { label: 'Stable' }]);

  const preference = await invokeAgentChatTool({
    ...base,
    call: {
      tool: 'bud.preference.ask',
      key: 'tone',
      prompt: 'Choose tone',
    },
  });
  assert.equal(preference.status, 'preference-unavailable');

  const conversationRead = await invokeAgentChatTool({
    ...base,
    call: {
      tool: 'conversation.messages.read',
      limit: 5,
    },
  });
  assert.equal(conversationRead.error, 'context-unavailable');

  const memberNotify = await invokeAgentChatTool({
    ...base,
    call: {
      tool: 'slack.member.notify',
      membershipId: '55555555-5555-4555-8555-555555555555',
      text: 'Checking in',
    },
  });
  assert.equal(memberNotify.error, 'context-unavailable');
});
