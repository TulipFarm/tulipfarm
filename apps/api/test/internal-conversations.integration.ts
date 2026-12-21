import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import Fastify from 'fastify';
import { authenticatedFixture } from './auth-fixture.ts';
import { registerConversations } from '../src/conversations.ts';
import { registerAgents } from '../src/agents.ts';
import { createAgentWork } from '../src/agent-sweeps.ts';
import { createInternalConversations } from '../../../packages/conversations/src/internal.ts';
import { internalFixture } from '../../../packages/conversations/test/internal-fixture.ts';
import { markWorkspaceReady } from '../../../packages/workspace-storage/test/integration/fixture.ts';
import { encryptCredential } from '../../../packages/workspaces/src/credentials.ts';
import { rustFront } from './rust-front.ts';

test(
  'real human sessions cannot reach internal conversation metadata, history or linked legacy chat results',
  { timeout: 60000 },
  async t => {
    const old = { ...process.env };
    t.after(() => {
      process.env = old;
    });
    const key = { keyId: 'internal-test', key: randomBytes(32) };
    Object.assign(process.env, {
      NODE_ENV: 'test',
      BETTER_AUTH_SECRET: randomUUID(),
      WORKSPACE_STORAGE_CAPABILITY: 'isolated-v1',
      WORKSPACE_RUNTIME_KEY_ID: key.keyId,
      WORKSPACE_RUNTIME_KEY: key.key.toString('hex'),
      WEB_ORIGIN: 'http://localhost:5173',
      BETTER_AUTH_URL: 'http://localhost:3001',
    });
    let authenticated;
    const f = await internalFixture(undefined, async db => {
      authenticated = await authenticatedFixture(db);
      return { userId: authenticated.owner.id, close: () => authenticated.identity.end() };
    });
    const app = Fastify();
    let front;
    try {
      const { db, table, workspace: w } = f;
      await markWorkspaceReady(db.platform, w.id);
      await db.platform.query('UPDATE app.workspace_storage SET runtime_credential=$2 WHERE workspace_id=$1', [
        w.id,
        encryptCredential(db.login(w), { workspaceId: w.id, generation: 1, capability: 'runtime' }, key),
      ]);
      await authenticated.addAdmin(w);
      const identity = authenticated.identity;
      const { auth, owner, admin } = authenticated;
      const run = await f.run();
      const { callId: _callId, ...input } = run;
      const internal = createInternalConversations(f.runtime);
      const fence = await internal.claim(input);
      await internal.append(fence, {
        producerId: randomUUID(),
        parts: [{ kind: 'text', text: 'never-human-visible' }],
      });
      await db.platform.query(
        `INSERT INTO ${table('tf_agent_chat_turns')} (id,prompt,status,decision) VALUES ($1,'hidden','answered',$2)`,
        [run.runId, { kind: 'answer', text: 'never-human-visible' }],
      );
      const legacy = await f.run();
      await db.platform.query(
        `INSERT INTO ${table('tf_agent_chat_turns')} (id,prompt,status,decision) VALUES ($1,'legacy','answered',$2)`,
        [legacy.runId, { kind: 'answer', text: 'Still readable.' }],
      );
      await app.register(
        async routes => {
          registerConversations(routes, { auth, service: f.store });
          registerAgents(routes, {
            auth,
            runtime: f.runtime,
            pool: identity,
            work: createAgentWork({ runtime: f.runtime, agentModel: null }),
          });
        },
        { prefix: '/v1' },
      );
      const base = `/v1/workspaces/${w.id}`;
      front = await rustFront(app, db.connectionString);
      const visible = randomUUID();
      await f.store.create(w.id, owner.id, { chatId: visible, commandId: randomUUID() });
      const detail = (id, cookie) => front.inject({ url: `${base}/conversations/${id}`, headers: { cookie } });
      assert.equal((await detail(visible, owner.cookie)).json().id, visible);
      for (const human of [owner, admin]) {
        const hidden = await detail(run.runId, human.cookie);
        assert.equal(hidden.statusCode, 404);
        assert.deepEqual(hidden.json(), { error: 'conversation-not-found' });
        for (const path of [
          `/conversations/${run.runId}/messages`,
          `/conversations/${run.runId}/changes`,
          `/internal-conversations/${run.runId}`,
          `/agents/${f.agentId}/chat/${run.runId}`,
        ]) {
          const response = await app.inject({
            method: 'GET',
            url: `${base}${path}`,
            headers: { cookie: human.cookie },
          });
          assert.equal(response.statusCode, 404, response.body);
          assert.equal(response.body.includes('never-human-visible'), false);
        }
        const response = await app.inject({
          method: 'GET',
          url: `${base}/conversations`,
          headers: { cookie: human.cookie },
        });
        assert.equal(response.statusCode, 200);
        assert.equal(response.body.includes(run.runId), false);
      }
      const response = await app.inject({
        method: 'GET',
        url: `${base}/agents/${f.agentId}/chat/${legacy.runId}`,
        headers: { cookie: owner.cookie },
      });
      assert.equal(response.statusCode, 200, response.body);
      assert.equal(response.json().text, 'Still readable.');
    } finally {
      await front?.close();
      await app.close();
      await f.close();
    }
  },
);
