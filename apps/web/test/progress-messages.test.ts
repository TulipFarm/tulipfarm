import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ConversationMessage } from '../src/features/chat/conversation-api.ts';
import { currentWork, problemMessages, replyProblems, saidMessages } from '../src/features/chat/progress-messages.ts';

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

test('the line names the running step, then holds the latest one until the next starts', () => {
  const agents = tool({ tool: 'agents.list', narration: 'Fetching all agents' });
  const orders = tool({ tool: 'rows.list', narration: 'Checking the Orders table' });
  assert.equal(currentWork([]), null);
  assert.equal(currentWork([agents, orders]), 'Checking the Orders table');
  assert.equal(currentWork([{ ...agents, status: 'running' } as Tool, orders]), 'Fetching all agents');
});

test('internal, asking and failed steps never replace the line', () => {
  const agents = tool({ tool: 'agents.list', narration: 'Fetching all agents' });
  for (const quiet of [
    tool({ tool: 'skills.read', activity: 'Reading a procedure' }),
    tool({ tool: 'present.choice', narration: 'Two tables match.' }),
    tool({ tool: 'rows.update', status: 'failed', narration: 'Updating the order' }),
  ])
    assert.equal(currentWork([agents, quiet]), 'Fetching all agents');
});

test('text too long for one line falls back to the plain activity', () => {
  const long = 'I found several tables. '.repeat(10);
  assert.equal(currentWork([tool({ activity: 'Checking tables', narration: long })]), 'Checking tables');
});

test('opening messages stay in order, once each, and never repeat a question card', () => {
  const opening = tool({ tool: 'agents.list', said: 'Checking your agents now.', narration: 'Listing the agents' });
  assert.deepEqual(
    saidMessages([
      opening,
      tool({ narration: 'Checking the Orders table' }),
      tool({ tool: 'present.choice', said: 'Two tables match.' }),
      tool({ tool: 'rows.list', said: 'Orders has what you need.' }),
      { ...opening, id: 'retry' } as Tool,
    ]).map(item => item.text),
    ['Checking your agents now.', 'Orders has what you need.'],
  );
  assert.equal(currentWork([opening]), 'Listing the agents');
});

test('repeated problems show once, and a later success of the same tool drops them', () => {
  const blocked = [tool({ tool: 'rows.update', status: 'blocked' }), tool({ tool: 'rows.update', status: 'blocked' })];
  const shown = problemMessages(blocked);
  assert.equal(shown.length, 1);
  assert.match(shown[0]!.detail, /needs Update rows on the table/);
  const failed = tool({ tool: 'web.fetch', status: 'failed' });
  const passed = tool({ tool: 'web.fetch' });
  assert.equal(problemMessages([failed, passed]).length, 0);
  assert.equal(problemMessages([passed, failed]).length, 1);
});

test('a failed workspace read is dropped once another step works, but a refusal or a failed change stays', () => {
  const done = tool({ tool: 'tasks.list' });
  const inspect = tool({ tool: 'schema.inspect', status: 'failed' });
  assert.equal(problemMessages([inspect, done]).length, 0);
  assert.equal(problemMessages([done, inspect]).length, 1);
  assert.equal(problemMessages([{ ...inspect, status: 'blocked' } as Tool, done]).length, 1);
  assert.equal(problemMessages([tool({ tool: 'rows.update', status: 'failed' }), done]).length, 1);
});

test('waiting and cancelled calls are not problems', () => {
  for (const activityStatus of ['waiting', 'cancelled'] as const)
    assert.equal(problemMessages([tool({ activityStatus })]).length, 0);
});

test('problems wait for the reply to stop and appear below its answered question', () => {
  const message = (fields: Partial<ConversationMessage>) =>
    ({
      id: crypto.randomUUID(),
      author: 'assistant',
      turn: null,
      tools: [],
      parts: [],
      ...fields,
    }) as ConversationMessage;
  const asked = (status: 'processing' | 'completed') =>
    message({
      sequence: 1,
      author: 'human',
      turn: { id: 'turn', generation: 0, status } as ConversationMessage['turn'],
      tools: [tool({ tool: 'web.fetch', status: 'failed' })],
    });
  const question = message({
    sequence: 2,
    turnSequence: 1,
    parts: [{ kind: 'request', requestId: crypto.randomUUID() }],
  });
  const counts = (messages: ConversationMessage[]) => replyProblems(messages, {}).map(items => items.length);
  assert.deepEqual(counts([asked('processing'), question]), [0, 0]);
  assert.deepEqual(counts([asked('completed'), question]), [0, 1]);
  assert.deepEqual(counts([asked('completed')]), [1]);
});
