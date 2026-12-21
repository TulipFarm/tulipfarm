import assert from 'node:assert/strict';
import { test } from 'node:test';
import Fastify from 'fastify';
import { savedTaskAgent } from '../../../packages/agents/test/task-fixture.ts';
import { knowledgeFixture } from './knowledge-fixture.ts';
import { registerAgents } from '../src/agents.ts';
import { createAgentWork } from '../src/agent-sweeps.ts';
import { authConfig } from '../src/auth.ts';
import { protectBusinessRequests } from '../src/business.ts';

test('repository consent is private, opt-in and revocable through authenticated requests', async t => {
  const f = await knowledgeFixture();
  const app = Fastify();
  t.after(async () => {
    await app.close();
    await f.close();
  });
  protectBusinessRequests(app);
  registerAgents(app, {
    runtime: f.runtime,
    pool: f.signed.identity,
    auth: f.signed.auth,
    work: createAgentWork({ runtime: f.runtime }),
  });
  const w = f.workspace;
  const agent = await savedTaskAgent(f.db, w, f.runtime, f.signed.owner.id, w.membershipId, [], ['coding.run']);
  const url = `/workspaces/${w.id}/agents/${agent.agentId}/repository-grants/42/81/${agent.revision}`;
  const request = (actions, cookie = f.signed.owner.cookie) =>
    app.inject({
      url,
      headers: { cookie, origin: authConfig().webOrigin },
      ...(actions ? { method: 'PUT', payload: { actions } } : { method: 'GET' }),
    });
  assert.equal((await request(undefined, '')).statusCode, 401);
  assert.deepEqual((await request()).json(), { actions: [] });
  assert.equal((await request(['repair'])).statusCode, 200);
  assert.deepEqual((await request()).json(), { actions: ['repair'] });
  const other = await request(undefined, f.signed.admin.cookie);
  if (other.statusCode === 200) assert.deepEqual(other.json(), { actions: [] });
  else assert.equal(other.statusCode, 404);
  assert.equal((await request(['unknown'])).statusCode, 400);
  assert.equal((await request([])).statusCode, 200);
  assert.deepEqual((await request()).json(), { actions: [] });
});
