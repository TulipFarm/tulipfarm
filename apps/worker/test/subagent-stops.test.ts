import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { test } from 'node:test';
import { conversationEventChannel } from '@tulipfarm/conversations/events';
import { createSubagentStops } from '../src/subagent-stops.ts';

const target = {
  workspaceId: '00000000-0000-4000-8000-000000000001',
  conversationId: '00000000-0000-4000-8000-000000000002',
  turnId: '00000000-0000-4000-8000-000000000003',
  id: '00000000-0000-4000-8000-000000000004',
};

function fakeClient() {
  const client = new EventEmitter();
  client.subscribed = [];
  client.closed = false;
  client.subscribe = async channels => {
    client.subscribed.push([...channels]);
  };
  client.publish = async () => {};
  client.close = async () => {
    client.closed = true;
  };
  return client;
}
const notify = (client, payload) => client.emit('message', conversationEventChannel, JSON.stringify(payload));

test('a Stop notification reaches only the listener of its call, and the connection closes when none remain', async () => {
  const clients = [];
  const stops = createSubagentStops({ VALKEY_URL: 'redis://127.0.0.1:6379' }, async () => {
    const client = fakeClient();
    clients.push(client);
    return client;
  });
  const stopped = [];
  const other = [];
  const unsubscribe = stops(target, key => stopped.push(key));
  const unsubscribeOther = stops({ ...target, id: '00000000-0000-4000-8000-000000000005' }, key => other.push(key));
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(clients.length, 1);
  assert.deepEqual(clients[0].subscribed, [[conversationEventChannel]]);

  notify(clients[0], { kind: 'subagent-stop', ...target, key: 'a2' });
  notify(clients[0], { kind: 'subagent-stop', ...target, key: 'not-a-key' });
  notify(clients[0], { kind: 'changed', workspaceId: target.workspaceId, conversationId: target.conversationId });
  clients[0].emit('message', conversationEventChannel, '{');
  assert.deepEqual(stopped, ['a2']);
  assert.deepEqual(other, []);

  unsubscribe();
  assert.equal(clients[0].closed, false);
  unsubscribeOther();
  assert.equal(clients[0].closed, true);
});

test('a failed subscriber connect cleans up cleanly without throwing', async () => {
  const stops = createSubagentStops({ VALKEY_URL: 'redis://127.0.0.1:6379' }, async () => {
    throw new Error('valkey down');
  });
  const unsubscribe = stops(target, () => assert.fail('No stop can arrive'));
  await new Promise(resolve => setImmediate(resolve));
  unsubscribe();
});
