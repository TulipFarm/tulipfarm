import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, writeFileSync } from 'node:fs';
import { test } from 'node:test';
import { taskInstructions } from '../../agents/src/task-runtime.ts';
import { taskSummarySystemPrompt } from '../../agents/src/task-compaction.ts';
import { inferDecision, inferWithTools } from '../../agents/src/inference.ts';
import { inferChatTitle, inferWithSystem } from '../../agents/src/inference-transport.ts';
import { handoffSystem, summarySystemPrompt } from '../../conversations/src/compaction.ts';
import { completionReply, isCompletionRequest, nativeReply } from '../../agents/test/native-fixture.ts';

const golden = new URL('./golden/', import.meta.url);
const updating = process.env.UPDATE_PROMPT_GOLDEN === '1';
const now = Date.parse('2027-03-09T09:30:00Z');
const route = {
  provider: 'anthropic' as const,
  endpoint: 'https://api.anthropic.com/',
  model: 'claude-opus-5-5',
  apiKey: 'synthetic-key',
};
const switches = {
  SLACK_OUTBOUND_ENABLED: 'true',
  TYPESAFE_API_KEY: undefined,
  TULIPFARM_EXECUTION_BACKEND: undefined,
};

const leads = '11111111-1111-4111-8111-111111111111';
const sales = '22222222-2222-4222-8222-222222222222';
const inventory = {
  visibility: 'requester-readable' as const,
  complete: true,
  tables: [
    {
      id: leads,
      name: 'Leads',
      savedRevision: 'a'.repeat(40),
      appliedRevision: 'a'.repeat(40),
      maintenance: false,
    },
  ],
  agents: [],
  workflows: [],
  skills: [],
  capabilities: {
    complete: true,
    tables: [
      {
        id: leads,
        name: 'Leads',
        permissions: ['table.row.read'],
        teams: [{ id: sales, name: 'Sales', permissions: ['table.row.read'] }],
      },
    ],
    teams: [],
  },
};
const catalog = {
  discovery: true,
  tools: [],
  connected: [
    { name: 'Billing', ownership: 'shared' as const, toolsOn: 4 },
    { name: 'Calendar', ownership: 'personal' as const, toolsOn: 2, paused: true },
  ],
};
const chat = {
  layout: true,
  permissionMode: 'auto' as const,
  readWorkspaceInventory: async () => inventory,
  readPersonalMemory: async () => ({ content: 'Prefers short answers.', revision: 3 }),
  workspaceApps: 'all' as const,
};
const slack = {
  layout: { slack: { interactive: true } },
  permissionMode: 'auto' as const,
  readWorkspaceInventory: async () => inventory,
  preloadedTools: ['slack.thread.react'],
  personalGitHub: false,
};
const question = 'Which leads are Qualified?';
const ask =
  (context, text = question) =>
  () =>
    inferWithTools(
      route,
      [{ role: 'user', text }],
      () => assert.fail('No tool call expected'),
      undefined,
      false,
      'Africa/Lagos',
      context,
    );
const decide = (tools, extra) => () =>
  inferDecision(route, {
    prompt: JSON.stringify({
      instructions: taskInstructions,
      history: [{ role: 'user', text: question }],
      results: [],
      references: [],
      files: [],
      destinations: [],
    }),
    definition: { name: 'Lead helper', instructions: 'Keep the leads tidy.', tools },
    scope: [{ assetId: leads, permissions: ['table.row.read'] }],
    task: true,
    ...extra,
  });
const summarise = system => () => inferWithSystem(route, system, [{ role: 'user', text: 'Transcript.' }]);

const requests = {
  'chat-auto': ask(chat),
  'chat-ask': ask({ ...chat, permissionMode: 'ask' }),
  'chat-add-rows': ask(chat, 'Add Bola Adeniran to Leads. Show me the draft first.'),
  'chat-connected-apps': ask({ ...chat, catalog: async () => catalog }),
  'chat-web-withheld': ask({ ...chat, webWithheld: async () => true }),
  'chat-project': ask({ ...chat, projectInstructions: 'Answer in one sentence.' }),
  'chat-agent': ask({ ...chat, agentDefinition: { name: 'Lead helper', instructions: 'Keep the leads tidy.' } }),
  'chat-style-custom': ask({ ...chat, outputStyle: { style: 'custom', custom: 'Write like a pirate.' } }),
  'chat-style-warm': ask({ ...chat, outputStyle: { style: 'warm' } }),
  'chat-last-round': ask({ ...chat, toolCallLimit: 1, priorCalls: 1 }),
  slack: ask(slack),
  agent: decide(['schema.inspect', 'rows.list', 'rows.update']),
  'agent-lessons': decide(['schema.inspect', 'rows.list'], {
    lessons: [{ text: 'Check the stage before you edit a lead.' }],
    personalMemory: { content: 'Prefers short answers.', revision: 3 },
    permissionMode: 'ask',
  }),
  title: () => inferChatTitle(route, question),
  'chat-summary': summarise(summarySystemPrompt),
  handoff: summarise(handoffSystem(null)),
  'handoff-format': summarise(handoffSystem('Use three bullets.')),
  'task-summary': summarise(taskSummarySystemPrompt),
};

const textOf = content =>
  typeof content === 'string'
    ? content
    : content.map(part => (part.type === 'text' ? part.text : JSON.stringify(part))).join('\n\n');
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex').slice(0, 12);

function describeRequest(body) {
  const system = typeof body.system === 'string' ? [{ text: body.system }] : (body.system ?? []);
  return [
    ...system.map(({ text }, index) => `=== system ${index + 1} ===\n${text}`),
    ...body.messages.map(({ role, content }) => `=== ${role} ===\n${textOf(content)}`),
    `=== tools ===\n${(body.tools ?? []).map(tool => `${tool.name} ${hash(tool)}`).join('\n') || 'none'}`,
    '',
  ].join('\n\n');
}

async function capture(t, send) {
  const bodies = [];
  t.mock.timers.enable({ apis: ['Date'], now });
  const before = Object.fromEntries(Object.keys(switches).map(name => [name, process.env[name]]));
  const apply = values => {
    for (const [name, value] of Object.entries(values)) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value as string;
    }
  };
  apply(switches);
  t.mock.method(globalThis, 'fetch', async (_url, init) => {
    const body = JSON.parse(init.body);
    bodies.push(body);
    const reply = isCompletionRequest(body)
      ? completionReply('anthropic')
      : nativeReply('anthropic', { text: 'Done.' });
    return new Response(JSON.stringify(reply), { headers: { 'content-type': 'application/json' } });
  });
  try {
    await send();
  } finally {
    apply(before);
  }
  assert.ok(bodies.length, 'no request reached the model');
  return bodies[0];
}

const toolText = new Map();

for (const [name, send] of Object.entries(requests))
  test(`the ${name} request sends the recorded prompt`, async t => {
    const body = await capture(t, send);
    for (const tool of body.tools ?? []) toolText.set(`${tool.name} ${hash(tool)}`, tool.description);
    compare(`${name}.txt`, describeRequest(body));
  });

test('the tools those requests offer keep their recorded descriptions', () => {
  const text = [...toolText].sort(([a], [b]) => (a < b ? -1 : 1)).map(([key, value]) => `=== ${key} ===\n${value}\n`);
  compare('tool-descriptions.txt', text.join('\n'));
});

test('every recorded prompt still has a request that produces it', () => {
  assert.deepEqual(
    readdirSync(golden).sort(),
    [...Object.keys(requests).map(name => `${name}.txt`), 'tool-descriptions.txt'].sort(),
  );
});

function compare(file, text) {
  if (updating) {
    mkdirSync(golden, { recursive: true });
    writeFileSync(new URL(file, golden), text);
    return;
  }
  assert.equal(
    text,
    readFileSync(new URL(file, golden), 'utf8'),
    `${file} changed. Record it with UPDATE_PROMPT_GOLDEN=1 only if the prompt change is intended.`,
  );
}
