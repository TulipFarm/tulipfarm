import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ConversationMessage } from '../src/features/chat/conversation-api.ts';
import { progressMessages, replyProgress } from '../src/features/chat/progress-messages.ts';

type Tool = ConversationMessage['tools'][number];
const tool = (fields: Partial<Tool>) =>
  ({
    id: crypto.randomUUID(),
    tool: 'tables.list',
    status: 'completed',
    activity: null,
    narration: null,
    ...fields,
  }) as Tool;
const texts = (tools: Tool[], options: Parameters<typeof progressMessages>[1] = {}) =>
  progressMessages(tools, options).map(item => item.text);

test('each saved narration is one message, in order, and later calls without one add nothing', () => {
  assert.deepEqual(
    texts([
      tool({ tool: 'agents.list', narration: 'I’ll check which agents you have.' }),
      tool({ tool: 'agents.read', activity: 'Reading the first agent' }),
      tool({ tool: 'tables.list', narration: 'You have three agents. Now the tables.' }),
    ]),
    ['I’ll check which agents you have.', 'You have three agents. Now the tables.'],
  );
});

test('narration saved on a hidden skill read is still shown, while the read itself is not', () => {
  assert.deepEqual(texts([tool({ tool: 'skills.read', narration: 'Let me look at how reports work here.' })]), [
    'Let me look at how reports work here.',
  ]);
  assert.deepEqual(texts([tool({ tool: 'skills.read', activity: 'Reading a procedure' })]), []);
});

test('a silent model still shows plain activity, once per kind of work', () => {
  assert.deepEqual(
    texts([
      tool({ tool: 'agents.list', activity: 'Fetching all agents' }),
      tool({ tool: 'rows.list', activity: 'Checking the Orders table' }),
      tool({ tool: 'rows.list', activity: 'Checking the Orders table again' }),
      tool({ tool: 'plans.report', activity: 'Recording checked plan results' }),
      tool({ tool: 'present.choice', activity: 'Choosing a table' }),
      tool({ tool: 'web.search', presentation: { label: 'web', brand: null } }),
    ]),
    ['Fetching all agents', 'Checking the Orders table', 'Searching the web'],
  );
});

test('stream-only calls and hidden sources never produce a message', () => {
  const live = tool({ activity: 'Fetching all agents' });
  delete (live as Partial<Tool>).narration;
  assert.deepEqual(texts([live]), []);
  assert.deepEqual(texts([tool({ presentation: { label: 'Used a tool', brand: null } })]), []);
});

test('plan bookkeeping stays on the plan card, even when it fails, but its narration is kept', () => {
  assert.deepEqual(
    texts([
      tool({ tool: 'plans.claim', narration: 'Found four pending orders.' }),
      tool({ tool: 'plans.report', status: 'failed', activity: 'Recording checked plan results' }),
    ]),
    ['Found four pending orders.'],
  );
});

test('problems wait for the reply to stop, follow the progress, and show once', () => {
  const tools = [
    tool({ tool: 'rows.update', status: 'blocked' }),
    tool({ tool: 'rows.update', status: 'blocked' }),
    tool({ tool: 'agents.list', narration: 'Checking your agents.' }),
  ];
  assert.deepEqual(texts(tools, { working: true }), ['Checking your agents.']);
  const settled = progressMessages(tools);
  assert.equal(settled.length, 2);
  assert.equal(settled[0]?.text, 'Checking your agents.');
  assert.match(settled[1]!.problem!.detail, /needs Update rows on the table/);
});

test('a problem that a later call of the same tool got past is dropped, but not the reverse', () => {
  const failed = tool({ tool: 'web.fetch', status: 'failed', narration: 'Opening the page.' });
  const passed = tool({ tool: 'web.fetch' });
  assert.equal(progressMessages([failed, passed]).filter(item => item.problem).length, 0);
  assert.equal(progressMessages([passed, failed]).filter(item => item.problem).length, 1);
});

test('waiting and cancelled calls are not problems', () => {
  for (const activityStatus of ['waiting', 'cancelled'] as const)
    assert.equal(progressMessages([tool({ activityStatus })]).filter(item => item.problem).length, 0);
});

test('work after an answered question appears below that question', () => {
  const message = (fields: Partial<ConversationMessage>) =>
    ({
      id: crypto.randomUUID(),
      author: 'assistant',
      turn: null,
      tools: [],
      parts: [],
      ...fields,
    }) as ConversationMessage;
  const requestId = crypto.randomUUID();
  const asked = message({
    sequence: 1,
    author: 'human',
    turn: { id: 'turn', generation: 0, status: 'completed' } as ConversationMessage['turn'],
    tools: [
      tool({ narration: 'Checking your tables.' }),
      tool({ tool: 'present.choice', narration: 'Two tables match.' }),
      tool({ tool: 'rows.list', narration: 'Reading Orders.' }),
    ],
  });
  const question = message({ sequence: 2, turnSequence: 1, parts: [{ kind: 'request', requestId }] });
  const shown = (messages: ConversationMessage[]) =>
    replyProgress(messages, {}).map(items => items.map(item => item.text));
  assert.deepEqual(shown([asked, question]), [['Checking your tables.', 'Two tables match.'], ['Reading Orders.']]);
  assert.deepEqual(shown([asked]), [['Checking your tables.', 'Two tables match.', 'Reading Orders.']]);
});
