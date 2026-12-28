import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';
import { syntheticOpusBundle } from './continuity-fixture.ts';
import { commonCompatibility, createWorkspaceRuntime } from '@tulipfarm/workspace-storage/runtime';
import { withMaintenanceTransaction } from '@tulipfarm/workspace-storage/provisioning';
import { workspaceTableMigrations } from '@tulipfarm/workspaces/table-migrations';
import { decideApiCall, listTaskApiCalls, viewApiCall } from '@tulipfarm/api-calls';
import { fixture } from '../../workspace-storage/test/integration/fixture.ts';
import { createAgentTasks } from '../src/tasks.ts';
import { createTaskRuntime } from '../src/task-runtime.ts';
import { createModelRouteHealth } from '../src/model-health.ts';
import { savedTaskAgent } from './task-fixture.ts';
import { createAgentExecutor } from '../src/executor.ts';

const route = {
  id: 'api-task',
  modelId: 'claude-opus-5-5',
  provider: 'anthropic',
  deployment: 'claude-opus-5-5',
  location: 'test',
  adapterVersion: 1,
  qualification: 'local',
  lifecycle: 'current',
  maxInputTokens: 100000,
  maxOutputTokens: 4096,
  boundedDecision: true,
};
const bundle = syntheticOpusBundle('api-task', route);

for (const [ownService, repeated, batch = false] of [
  [true, false],
  [false, false],
  [true, true],
  [true, false, true],
])
  test(
    `task API ${ownService ? 'own-service' : 'address'} refusals stop with ${batch ? 'batched' : repeated ? 'repeated' : 'changing'} URLs`,
    { timeout: 60000 },
    async t => {
      const previousOrigin = process.env.WEB_ORIGIN;
      process.env.WEB_ORIGIN = 'https://app.example.test';
      t.after(() => {
        if (previousOrigin === undefined) delete process.env.WEB_ORIGIN;
        else process.env.WEB_ORIGIN = previousOrigin;
      });
      const db = await fixture();
      let runtime;
      t.after(async () => {
        await runtime?.close();
        await db.close();
      });
      await db.platform.query('DROP TABLE app.accounts; SET search_path TO app');
      await db.platform.query(
        await readFile(new URL('../../../apps/database/migrations/0001_baseline.sql', import.meta.url), 'utf8'),
      );
      const w = await db.create(await workspaceTableMigrations()),
        table = name => `"${w.names.schema}"."${name}"`;
      runtime = createWorkspaceRuntime({
        replicaCount: 1,
        reservedConnections: 2,
        databaseConnectionBudget: 20,
        resolveCredential: async id => ({ workspaceId: id, generation: 1, connectionString: db.login(w) }),
      });
      await db.platform.query(`UPDATE ${table('tf_credit_account')} SET available=$1,granted=$1`, ['100000000000000']);
      const agent = await savedTaskAgent(db, w, runtime, w.userId, w.membershipId, [], ['rows.list']);
      await createAgentExecutor({ runtime }).configure(
        w.id,
        { kind: 'human', userId: w.userId, membershipId: w.membershipId },
        { agentId: agent.agentId, version: 0, enabled: true, teamIds: [agent.teamId], limits: [] },
      );
      let calls = 0;
      const model = {
        activeBundle: () => ({ bundle, activationRevision: 1 }),
        trustedBundle: () => bundle,
        restrictions: () => ({ allowedProviders: ['anthropic'], allowedLocations: ['test'] }),
        allowed: () => true,
        actualModelIds: () => [route.modelId],
        defaultFamily: () => 'claude-opus',
        budgetPicoUsd: () => '10000000000000',
        health: createModelRouteHealth(db.platform, () => 'api-task'),
        infer: async () => {
          assert.ok(++calls <= 4, 'failed API calls must not restart task inference');
          return {
            kind: 'success',
            decision: batch
              ? {
                  kind: 'tools',
                  text: 'Reading projects.',
                  calls: Array.from({ length: 8 }, (_, i) => ({
                    activity: 'Reading projects',
                    call: { tool: 'api.request', method: 'GET', url: `https://api.example.test/projects/${i}` },
                  })),
                }
              : {
                  kind: 'tool',
                  text: 'Reading projects.',
                  call: {
                    tool: 'api.request',
                    method: 'GET',
                    url: `https://${ownService ? 'api.example.test' : 'localhost'}/projects/${repeated ? 0 : calls}`,
                  },
                },
            actualModel: route.modelId,
            requestId: randomUUID(),
            usage: {
              kind: 'known',
              input: 10,
              output: 2,
              cacheRead: 0,
              cacheWrite: 0,
              cacheWrite5m: 0,
              cacheWrite1h: 0,
            },
          };
        },
      };
      const tasks = createAgentTasks(runtime),
        engine = createTaskRuntime(runtime, model);
      const task = await tasks.start(w.id, w.userId, {
        requestId: randomUUID(),
        agentId: agent.agentId,
        scope: [],
        text: 'List my projects.',
        limits: { toolCalls: 10, credits: 100, activeMilliseconds: 120000 },
      });
      for (let i = 0; i < 10 && (await tasks.read(w.id, w.userId, task.id)).status === 'pending'; i++)
        await engine.process(w.id, task.id);
      const rows = (
        await db.platform.query(
          `SELECT c.result FROM ${table('tf_agent_tool_calls')} c JOIN ${table('tf_agent_task_runs')} b ON b.run_id=c.run_id WHERE b.task_id=$1 AND c.status='completed' ORDER BY c.sequence`,
          [task.id],
        )
      ).rows;
      assert.ok(
        rows.every(row => row.result.code === 'address-denied'),
        'all calls use the documented address refusal',
      );
      assert.equal(rows.length, repeated ? 2 : 3);
      assert.equal(calls, batch ? 1 : repeated ? 2 : 3);
      const detail = await tasks.read(w.id, w.userId, task.id);
      assert.equal(detail.status, 'completed');
      assert.equal(
        (await tasks.history(w.id, w.userId, task.id)).messages.at(-1).text,
        repeated
          ? 'Nothing was sent. This same call was already refused. Use a different allowed address or the built-in tools instead.'
          : "I couldn't finish this request because the API calls kept failing, so I stopped instead of repeating them. Ask me to try a different way.",
      );
      assert.equal((await db.platform.query(`SELECT 1 FROM ${table('tf_api_calls')}`)).rowCount, 0);
    },
  );
for (const mode of ['ask', 'auto'])
  test(
    `a task change in ${mode} mode ${mode === 'ask' ? 'waits for its owner and continues once it is decided' : 'is attempted once without asking'}`,
    { timeout: 180000 },
    async t => {
      const db = await fixture();
      let runtime;
      t.after(async () => {
        await runtime?.close();
        await db.close();
      });
      await db.platform.query('DROP TABLE app.accounts; SET search_path TO app');
      await db.platform.query(
        await readFile(new URL('../../../apps/database/migrations/0001_baseline.sql', import.meta.url), 'utf8'),
      );
      const w = await db.create(await workspaceTableMigrations()),
        table = name => `"${w.names.schema}"."${name}"`;
      runtime = createWorkspaceRuntime({
        replicaCount: 1,
        reservedConnections: 2,
        databaseConnectionBudget: 20,
        resolveCredential: async id => ({ workspaceId: id, generation: 1, connectionString: db.login(w) }),
      });
      await db.platform.query(`UPDATE ${table('tf_credit_account')} SET available=$1,granted=$1`, ['100000000000000']);
      if (mode === 'ask')
        await db.platform.query(`UPDATE ${table('tf_action_review')} SET mode='ask', rule='Ask before creating tables',
        interpretation='Ask before creating tables', actions=ARRAY['create-table'] WHERE id=1`);
      else await db.platform.query(`UPDATE ${table('tf_action_review')} SET mode='auto' WHERE id=1`);
      const user = randomUUID(),
        member = randomUUID(),
        owner = { kind: 'human', userId: user, membershipId: member };
      await db.platform.query(`INSERT INTO ${table('tf_memberships')} (id,user_id,role) VALUES ($1,$2,'member')`, [
        member,
        user,
      ]);
      const agent = await savedTaskAgent(db, w, runtime, user, member, [], ['rows.list']);
      await createAgentExecutor({ runtime }).configure(
        w.id,
        { kind: 'human', userId: w.userId, membershipId: w.membershipId },
        { agentId: agent.agentId, version: 0, enabled: true, teamIds: [agent.teamId], limits: [] },
      );
      const prompts = [];
      const answer = (decision, input) => {
        prompts.push(input.prompt);
        return {
          kind: 'success',
          decision,
          actualModel: route.modelId,
          requestId: randomUUID(),
          usage: { kind: 'known', input: 10, output: 2, cacheRead: 0, cacheWrite: 0, cacheWrite5m: 0, cacheWrite1h: 0 },
        };
      };
      const model = {
        activeBundle: () => ({ bundle, activationRevision: 1 }),
        trustedBundle: () => bundle,
        restrictions: () => ({ allowedProviders: ['anthropic'], allowedLocations: ['test'] }),
        allowed: () => true,
        actualModelIds: () => [route.modelId],
        defaultFamily: () => 'claude-opus',
        budgetPicoUsd: () => '10000000000000',
        health: createModelRouteHealth(db.platform, () => 'api-task'),
        infer: async (_resolution, input) =>
          answer(
            prompts.length === 0
              ? {
                  kind: 'tool',
                  text: 'Closing the ticket.',
                  call: {
                    tool: 'api.request',
                    method: 'PATCH',
                    url: 'https://api.example.test/tickets/7',
                    body: { kind: 'json', value: { state: 'closed' } },
                  },
                }
              : { kind: 'answer', text: 'The ticket was left open.' },
            input,
          ),
      };
      const tasks = createAgentTasks(runtime);
      const engine = createTaskRuntime(runtime, model);
      const task = await tasks.start(w.id, user, {
        requestId: randomUUID(),
        agentId: agent.agentId,
        scope: [],
        text: 'Close ticket 7.',
        limits: { toolCalls: 10, credits: 100, activeMilliseconds: 120000 },
      });
      const settle = async () => {
        for (let n = 0; n < 8 && (await tasks.read(w.id, user, task.id)).status === 'pending'; n++)
          await engine.process(w.id, task.id);
        return (await tasks.read(w.id, user, task.id)).status;
      };

      const first = await settle();
      if (mode === 'auto') {
        assert.equal(first, 'completed');
        assert.equal(prompts.length, 2);
        const calls = await runtime.transaction(w.id, commonCompatibility, tx => listTaskApiCalls(tx, owner, task.id));
        assert.equal(calls.length, 1);
        assert.notEqual(calls[0].status, 'awaiting-approval');
        assert.notEqual(calls[0].status, 'rejected');
        assert.doesNotMatch(prompts[1], /"(rejected|expired)"/);
        return;
      }
      assert.equal(first, 'waiting-approval');
      const [call] = await runtime.transaction(w.id, commonCompatibility, tx => listTaskApiCalls(tx, owner, task.id));
      assert.equal(call.status, 'awaiting-approval');
      assert.equal(call.method, 'PATCH');
      assert.equal(prompts.length, 1);

      await engine.process(w.id, task.id);
      assert.equal(
        (await tasks.read(w.id, user, task.id)).status,
        'waiting-approval',
        'an undecided change keeps waiting',
      );
      assert.equal(prompts.length, 1);

      const view = await runtime.transaction(w.id, commonCompatibility, tx => viewApiCall(tx, owner, call.id));
      await withMaintenanceTransaction({
        workspaceId: w.id,
        connectionString: db.login(w, 'confirmation'),
        capability: 'confirmation',
        operation: tx =>
          decideApiCall(tx, owner, call.id, { commandId: randomUUID(), decision: 'reject', digest: view.digest }),
      });
      await engine.process(w.id, task.id);
      assert.equal(await settle(), 'completed');
      assert.equal(prompts.length, 2);
      assert.match(prompts[1], /rejected/);
      const stored = (
        await db.platform.query(`SELECT status,result FROM ${table('tf_agent_tool_calls')} WHERE id=$1`, [call.id])
      ).rows[0];
      assert.equal(stored.status, 'completed');
      assert.deepEqual([stored.result.status, stored.result.code], ['failed', 'rejected']);
      assert.equal(
        (await runtime.transaction(w.id, commonCompatibility, tx => viewApiCall(tx, owner, call.id))).status,
        'rejected',
      );
    },
  );
