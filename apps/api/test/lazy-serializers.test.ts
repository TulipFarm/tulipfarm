import assert from 'node:assert/strict';
import { test } from 'node:test';
import Fastify from 'fastify';
import { SerializerSelector } from '@fastify/fast-json-stringify-compiler';
import { randomUUID } from 'node:crypto';
import { createAgentWork } from '../src/agent-sweeps.ts';
import { registerAgentTasks } from '../src/agent-tasks.ts';
import { registerAgents } from '../src/agents.ts';
import { registerAuthoringDrafts } from '../src/authoring-drafts.ts';
import { lazySerializers } from '../src/lazy-serializers.ts';

process.env.ANTHROPIC_API_KEY ??= 'test-key';

const response = {
  200: {
    type: 'object',
    properties: { id: { type: 'string' }, count: { type: 'integer' } },
  },
};

function countingFactory() {
  const build = SerializerSelector();
  const compiled = [];
  const factory = (externalSchemas, options) => {
    const compile = build(externalSchemas, options);
    return route => {
      compiled.push(`${route.method} ${route.url} ${route.httpStatus}`);
      return compile(route);
    };
  };
  return { factory, compiled };
}

test('response serializers compile on the first response, not before the server is ready', async () => {
  const { factory, compiled } = countingFactory();
  const app = Fastify({ schemaController: { compilersFactory: { buildSerializer: lazySerializers(factory) } } });
  app.get('/served', { schema: { response } }, async () => ({ id: 'a', count: 1 }));
  app.get('/unused', { schema: { response } }, async () => ({ id: 'b', count: 2 }));
  await app.ready();
  assert.deepEqual(compiled, []);

  await app.inject('/served');
  await app.inject('/served');
  assert.deepEqual(compiled, ['GET /served 200']);
  await app.close();
});

test('lazy serializers send what the default serializer sends', async () => {
  const handler = async () => ({ id: 'a', count: '7', secret: 'not in the schema' });
  const eager = Fastify();
  const lazy = Fastify({ schemaController: { compilersFactory: { buildSerializer: lazySerializers() } } });
  for (const app of [eager, lazy]) app.get('/item', { schema: { response } }, handler);

  const [expected, actual] = await Promise.all([eager.inject('/item'), lazy.inject('/item')]);
  assert.equal(actual.body, expected.body);
  assert.deepEqual(JSON.parse(actual.body), { id: 'a', count: 7 });
  await Promise.all([eager.close(), lazy.close()]);
});

const session = { api: { getSession: async () => ({ user: { id: 'reader' } }) } };
const [workspaceId, id, turnId] = [randomUUID(), randomUUID(), randomUUID()];
const digest = 'a'.repeat(64);
const largeReads = [
  {
    name: 'draft',
    operationId: 'readAuthoringDraftV1',
    url: `/workspaces/${workspaceId}/conversations/${id}/drafts/${turnId}`,
    register: app => registerAuthoringDrafts(app, { auth: session, runtime: {} }),
    body: {
      id: turnId,
      digest,
      proposal: { kind: 'knowledge-receipt', targetId: id, input: { operation: 'add', entry: 'note' } },
      status: 'saved',
      outcome: null,
      replaced: false,
      agentChange: null,
      workflowNextRunAt: null,
      workflowRecordSource: null,
      workflowRowSource: null,
      workflowTableStepSources: [],
      rowTable: null,
      rowCurrent: null,
      rowCurrents: null,
    },
  },
  {
    name: 'agent chat',
    operationId: 'getAgentChatTurnV1',
    url: `/workspaces/${workspaceId}/agents/${id}/chat/${turnId}`,
    register: app =>
      registerAgents(app, {
        auth: session,
        runtime: {},
        pool: { query: async () => ({ rows: [] }) },
        work: createAgentWork({ runtime: {}, agentModel: null }),
      }),
    body: { id: turnId, revision: digest, status: 'answered', text: 'Done', call: null, execution: null },
  },
  {
    name: 'task history',
    operationId: 'readAgentTaskHistoryV1',
    url: `/workspaces/${workspaceId}/agent-tasks/${id}/history`,
    register: app => registerAgentTasks(app, { auth: session, runtime: {} }),
    body: {
      messages: [
        { sequence: 1, generation: 1, role: 'agent', text: 'Done', sources: [], createdAt: '2026-12-23 02:27:34+00' },
      ],
      nextCursor: null,
    },
  },
];

for (const { name, operationId, url, register, body } of largeReads)
  test(`the first ${name} response does not stop to compile a serializer`, async t => {
    const { factory, compiled } = countingFactory();
    const app = Fastify({ schemaController: { compilersFactory: { buildSerializer: lazySerializers(factory) } } });
    app.addHook('onRoute', route => {
      if (route.schema?.operationId === operationId) route.handler = async () => ({ ...body, secret: 'not declared' });
    });
    register(app);
    t.after(() => app.close());

    const response = await app.inject(url);
    assert.equal(response.statusCode, 200, response.body);
    assert.deepEqual(response.json(), body);
    assert.deepEqual(compiled, []);
  });

test('an agent chat turn that called a tool outside the task call list is readable with its input', async t => {
  const chat = largeReads.find(read => read.operationId === 'getAgentChatTurnV1');
  const call = { tool: 'memory.read', path: '/profile.md' };
  const app = Fastify({ schemaController: { compilersFactory: { buildSerializer: lazySerializers() } } });
  app.addHook('onRoute', route => {
    if (route.schema?.operationId === chat.operationId)
      route.handler = async () => ({ ...chat.body, status: 'tool', text: null, call });
  });
  chat.register(app);
  t.after(() => app.close());

  const response = await app.inject(chat.url);
  assert.equal(response.statusCode, 200, response.body);
  assert.deepEqual(response.json().call, call);
});

test('an agent chat turn its schema cannot describe is a server failure, not an invalid request', async t => {
  const chat = largeReads.find(read => read.operationId === 'getAgentChatTurnV1');
  const app = Fastify({ schemaController: { compilersFactory: { buildSerializer: lazySerializers() } } });
  app.addHook('onRoute', route => {
    if (route.schema?.operationId === chat.operationId)
      route.handler = async () => ({ ...chat.body, call: { tool: 'not-a-listed-tool' } });
  });
  chat.register(app);
  t.after(() => app.close());

  const response = await app.inject(chat.url);
  assert.equal(response.statusCode, 503, response.body);
  assert.deepEqual(response.json(), { error: 'agent-operation-unavailable' });
});
