import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { githubFixture } from './fixture.ts';
import { savedTaskAgent } from '../../agents/test/task-fixture.ts';
import { createAgentTasks } from '../../agents/dist/tasks.js';
import { createTaskApprovals } from '../../agents/dist/task-approvals.js';
import { createGitHubReads } from '@tulipfarm/github/reads';
import { createGitHubBatches } from '@tulipfarm/github/batches';
import { createGitHubBatchDecision } from '@tulipfarm/github/batch-approval';
import { createAgentExecutor } from '../../agents/dist/executor.js';
import { createGitHubTaskTools } from '../../agents/dist/github-tasks.js';
import { withGitHubSourceAuthorization } from '@tulipfarm/github/source-runtime';
import { createTaskRuntime } from '../../agents/dist/task-runtime.js';
import { createTaskProgress } from '../../agents/dist/task-progress.js';
import { createMemoryRouteHealth } from '../../agents/dist/model-health.js';
import { syntheticOpusBundle } from '../../agents/test/continuity-fixture.ts';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { requireDraftSources } from '../../agents/dist/draft-sources.js';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { readdir, readFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { encryptCredential } from '../../workspaces/dist/credentials.js';
import { provisionTableRegistry } from '../../workspaces/dist/table-registry.js';
import {
  AccessDenied,
  deferRemoteSourceChecks,
  lockAuthorization,
  SourceAuthorizationUnavailable,
  withRemoteSourceCheckMemo,
} from '@tulipfarm/access';
import { connect } from '../../workspace-storage/test/integration/fixture.ts';
import { anthropicChat } from '../../../apps/worker/test/native-chat-fixture.ts';
import { commonCompatibility } from '@tulipfarm/workspace-storage/runtime';
import { modelCatalogOf } from '../../../apps/worker/test/model-catalog-fixture.ts';
import { taskOutputAllowed } from '../../agents/src/task-approval-gate.ts';

const change = { kind: 'issue.create', owner: 'octocat', repo: 'private', title: 'Task issue', body: 'Reviewed body' };
const repositoryRead = {
  tool: 'github.personal.read',
  operation: { kind: 'repository.read', owner: 'octocat', repo: 'private' },
};
const resetText =
  'GitHub account selection changed. Earlier context and pending approvals cannot be reused. Describe what to do with this account.';
const route = {
  id: 'github-task-test',
  modelId: 'claude-opus-5-5',
  provider: 'anthropic',
  deployment: 'claude-opus-5-5',
  location: 'test',
  adapterVersion: 1,
  qualification: 'local scripted protocol only',
  lifecycle: 'current',
  maxInputTokens: 1000000,
  maxOutputTokens: 4096,
  boundedDecision: true,
};
const bundle = syntheticOpusBundle('github-task-test', route);
const scripted = decide => ({
  activeBundle: () => ({ bundle, activationRevision: 1 }),
  restrictions: () => ({ allowedProviders: ['anthropic'], allowedLocations: ['test'] }),
  trustedBundle: () => bundle,
  allowed: () => true,
  actualModelIds: () => [route.modelId],
  health: createMemoryRouteHealth(() => route.id),
  budgetPicoUsd: () => '10000000000000',
  defaultFamily: () => 'claude-opus',
  infer: async (_resolution, input) => ({
    kind: 'success',
    decision: decide(JSON.parse(input.prompt)),
    actualModel: route.modelId,
    requestId: randomUUID(),
    usage: { kind: 'known', input: 10, output: 2, cacheRead: 0, cacheWrite: 0, cacheWrite5m: 0, cacheWrite1h: 0 },
  }),
});
const unusedMcp = () => {
  throw new Error('The task agent has no MCP tools');
};
const emptyCatalogMcp = () => ({
  recover: async () => {},
  catalog: async () => ({ model: { discovery: false, tools: [] }, sources: [] }),
  execute: async () => {
    throw new Error('No MCP tool is offered');
  },
  resume: async () => {
    throw new Error('No MCP tool is offered');
  },
});
const refreshTokens = n => ({
  access_token: `access-${n}`,
  token_type: 'bearer',
  scope: '',
  expires_in: 28800,
  refresh_token: `refresh-${n}`,
  refresh_token_expires_in: 15811200,
});
async function setup(t, mcpSlots, { refreshable = false, read, tools = [] } = {}) {
  const f = await githubFixture();
  if (refreshable)
    f.setBehavior(async (url, init) =>
      url.endsWith('/access_token') ? Response.json(refreshTokens(0)) : f.defaultBehavior(url, init),
    );
  t.after(() => f.close());
  await f.db.platform.query(`UPDATE ${f.table('tf_action_review')} SET mode='ask', rule='Ask before creating tables',
        interpretation='Ask before creating tables', actions=ARRAY['create-table'] WHERE id=1`);
  const actor = { kind: 'human', ...f.member };
  const agent = await savedTaskAgent(
    f.db,
    f.one,
    f.runtime,
    actor.userId,
    actor.membershipId,
    [],
    [
      'github.personal.account',
      'github.personal.read',
      'github.personal.propose',
      'github.personal.download',
      ...tools,
    ],
    mcpSlots,
  );
  await createAgentExecutor({ runtime: f.runtime }).configure(
    f.one.id,
    { kind: 'human', userId: f.one.userId, membershipId: f.one.membershipId },
    { agentId: agent.agentId, version: 0, enabled: true, teamIds: [agent.teamId], limits: [] },
  );
  let tasks = createAgentTasks(f.runtime);
  const task = await tasks.start(f.one.id, actor.userId, {
    requestId: randomUUID(),
    agentId: agent.agentId,
    text: 'Read and create an issue',
    limits: { toolCalls: 20, credits: 1000, activeMilliseconds: 600000 },
  });
  const run = await createTaskApprovals(f.runtime).bindRun(f.one.id, actor.userId, task.id, { generation: 0 });
  const accountId = await f.connect();
  const effects = [];
  const fetcher = async (url, init) => {
    if (init.method === 'GET') return read ? read(url) : Response.json({ id: 1, name: 'private' });
    const result = { id: 10, number: 1, ...JSON.parse(init.body), user: { id: 123 } };
    effects.push(result);
    return Response.json(result, { status: 201 });
  };
  const originalFetch = globalThis.fetch;
  const routed = (url, init) =>
    String(url).startsWith('https://api.github.com/') ? fetcher(url, init) : originalFetch(url, init);
  let intercept;
  globalThis.fetch = (url, init) => (intercept ? intercept(url, init, routed) : routed(url, init));
  t.after(() => {
    globalThis.fetch = originalFetch;
  });
  f.runtime = withGitHubSourceAuthorization(f.runtime, {
    INTEGRATION_CREDENTIAL_KEY_ID: 'test',
    INTEGRATION_CREDENTIAL_KEY: f.keyring.keys.test,
    GITHUB_OAUTH_CLIENT_ID: f.configuration.clientId,
    GITHUB_OAUTH_CLIENT_SECRET: f.configuration.clientSecret,
    GITHUB_OAUTH_REDIRECT_URI: f.configuration.redirectUri,
  });
  tasks = createAgentTasks(f.runtime);
  const options = {
    runtime: f.runtime,
    accounts: f.makeService({ runtime: f.runtime }),
    fetcher,
    requireSources: requireDraftSources,
  };
  const reads = createGitHubReads(options),
    batches = createGitHubBatches(options);
  const decide = createGitHubBatchDecision({
    ...options,
    resolveConfirmationCredential: async () => f.db.login(f.one, 'confirmation'),
  });
  const executor = createAgentExecutor({
    runtime: f.runtime,
    github: runtime => createGitHubTaskTools({ ...options, runtime, accounts: f.makeService({ runtime }) }),
  });
  let sequence = 0;
  const queue = async call => {
    const callId = randomUUID();
    await executor.queueCall(f.one.id, actor, { runId: run.runId, callId, sequence: sequence++, call });
    return { workspaceId: f.one.id, runId: run.runId, callId };
  };
  const select = async () => {
    await f.db.platform.query(`UPDATE ${f.table('tf_agent_tasks')} SET status='waiting-clarification' WHERE id=$1`, [
      task.id,
    ]);
    await reads.select(f.one.id, actor.userId, { taskId: task.id }, { accountId, expectedVersion: 0 });
    await f.db.platform.query(`UPDATE ${f.table('tf_agent_tasks')} SET status='pending' WHERE id=$1`, [task.id]);
  };
  const engine = (decide, mcp) =>
    createTaskRuntime(f.runtime, scripted(decide), undefined, undefined, mcp, runtime =>
      createGitHubTaskTools({ ...options, runtime, accounts: f.makeService({ runtime }) }),
    );
  return {
    ...f,
    actor,
    agent,
    task,
    run,
    tasks,
    reads,
    batches,
    decide,
    executor,
    queue,
    select,
    engine,
    effects,
    accountId,
    options,
    intercept(value) {
      intercept = value;
    },
  };
}

async function readAccountAThenSwitch(f, engine) {
  await f.select();
  for (let step = 0; step < 3; step++) await engine.process(f.one.id, f.task.id);
  const before = (
    await f.db.platform.query(
      `SELECT sequence,text,jsonb_path_query_array(sources,'$[*] ? (@.kind == "github-personal").accountId') AS github FROM ${f.table('tf_agent_task_messages')} WHERE task_id=$1 AND role='agent' ORDER BY sequence`,
      [f.task.id],
    )
  ).rows;
  assert.deepEqual(before, [
    { sequence: 1, text: 'Read the repository.', github: [] },
    { sequence: 2, text: 'Account A private roadmap.', github: [f.accountId] },
  ]);
  const second = await f.connect(456);
  await f.reads.select(f.one.id, f.actor.userId, { taskId: f.task.id }, { accountId: second, expectedVersion: 1 });
  return second;
}

test('single connected GitHub account is auto-selected for task reads and github.personal.account', async t => {
  const f = await setup(t);
  const account = await f.queue({ tool: 'github.personal.account' });
  assert.equal(await f.executor.execute(account), 'completed');
  const accountResult = (await f.executor.readResult(account, f.actor)).result;
  assert.equal(accountResult.state, 'completed');
  assert.equal(accountResult.data.selected, 'person-123');
  const read = await f.queue({
    tool: 'github.personal.read',
    operation: { kind: 'repository.read', owner: 'octocat', repo: 'private' },
  });
  assert.equal(await f.executor.execute(read), 'completed');
  assert.equal((await f.executor.readResult(read, f.actor)).result.data.data.name, 'private');
});

test('task approval source reads do not wait on task or account writers and still reject revoked selections', async t => {
  const f = await setup(t);
  await f.select();
  const read = await f.queue(repositoryRead);
  assert.equal(await f.executor.execute(read), 'completed');
  const result = (await f.executor.readResult(read, f.actor)).result;
  await f.db.platform.query(`UPDATE ${f.table('tf_agent_task_messages')} SET sources=$2 WHERE task_id=$1`, [
    f.task.id,
    JSON.stringify(result.sources),
  ]);
  async function checkWhileLocked() {
    const holder = await connect(f.db.login(f.one));
    await holder.query('BEGIN');
    try {
      await holder.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 648291))', [
        `${f.one.names.schema}:${f.task.id}`,
      ]);
      await holder.query(`SELECT id FROM ${f.table('tf_github_accounts')} WHERE id=$1 FOR UPDATE`, [f.accountId]);
      const owner = await deferRemoteSourceChecks(() =>
        f.runtime.transaction(f.one.id, commonCompatibility, async tx => {
          await tx.client.query(`SET LOCAL lock_timeout='100ms'`);
          return taskOutputAllowed(tx, f.one.id, f.run.runId, false);
        }),
      );
      assert.deepEqual(owner, f.actor);
    } finally {
      await holder.query('ROLLBACK');
      await holder.end();
    }
  }
  await checkWhileLocked();
  const proposal = await f.queue({ tool: 'github.personal.propose', actions: [change] });
  assert.equal(await f.executor.execute(proposal), 'waiting');
  const batch = (await f.batches.list(f.one.id, f.actor.userId, { taskId: f.task.id })).batches[0];
  await f.decide(f.one.id, f.actor.userId, { taskId: f.task.id }, batch.snapshot.id, {
    digest: batch.digest,
    decision: 'approve',
  });
  assert.equal(await f.executor.execute(proposal), 'completed');
  await checkWhileLocked();
  await f.db.platform.query(`UPDATE ${f.table('tf_github_task_selection')} SET version=version+1 WHERE task_id=$1`, [
    f.task.id,
  ]);
  await assert.rejects(
    deferRemoteSourceChecks(() =>
      f.runtime.transaction(f.one.id, commonCompatibility, tx => taskOutputAllowed(tx, f.one.id, f.run.runId, false)),
    ),
    AccessDenied,
  );
});

test('task account is explicitly selected and exact GitHub batch survives a resumed executor', async t => {
  const f = await setup(t);
  await f.connect(456);
  const request = await f.queue({
    tool: 'github.personal.read',
    operation: { kind: 'repository.read', owner: 'octocat', repo: 'private' },
  });
  assert.equal(await f.executor.execute(request), 'completed');
  assert.equal((await f.executor.readResult(request, f.actor)).result.state, 'selection-required');
  assert.equal((await f.tasks.read(f.one.id, f.actor.userId, f.task.id)).status, 'pending');
  await f.select();
  const read = await f.queue({
    tool: 'github.personal.read',
    operation: { kind: 'repository.read', owner: 'octocat', repo: 'private' },
  });
  assert.equal(await f.executor.execute(read), 'completed');
  assert.equal((await f.executor.readResult(read, f.actor)).result.data.data.name, 'private');
  const proposal = await f.queue({ tool: 'github.personal.propose', actions: [change] });
  assert.equal(await f.executor.execute(proposal), 'waiting');
  const batch = (await f.batches.list(f.one.id, f.actor.userId, { taskId: f.task.id })).batches[0];
  assert.equal(batch.snapshot.origin.kind, 'task');
  assert.equal(batch.snapshot.actions[0].title, 'Task issue');
  const before = await f.tasks.read(f.one.id, f.actor.userId, f.task.id);
  assert.equal(await f.executor.execute(proposal), 'waiting');
  assert.equal((await f.tasks.read(f.one.id, f.actor.userId, f.task.id)).activeMilliseconds, before.activeMilliseconds);
  await assert.rejects(
    f.decide(f.one.id, f.one.userId, { taskId: f.task.id }, batch.snapshot.id, {
      digest: batch.digest,
      decision: 'approve',
    }),
  );
  await assert.rejects(
    f.runtime.transaction(f.one.id, commonCompatibility, tx =>
      tx.client.query(
        `INSERT INTO ${f.table('tf_github_batch_decisions')} (batch_id,membership_id,digest,decision) VALUES ($1,$2,$3,'approve')`,
        [batch.snapshot.id, f.actor.membershipId, batch.digest],
      ),
    ),
    error => error.code === '42501',
  );
  await f.decide(f.one.id, f.actor.userId, { taskId: f.task.id }, batch.snapshot.id, {
    digest: batch.digest,
    decision: 'approve',
  });
  assert.equal(await f.executor.execute(proposal), 'completed');
  assert.equal((await f.executor.readResult(proposal, f.actor)).result.data.actions[0].status, 'succeeded');
  assert.equal(f.effects[0].title, 'Task issue');
  assert.equal(await f.executor.execute(proposal), 'completed');
  assert.equal(f.effects.length, 1);
});

test('a GitHub read waits instead of being denied when a parallel batch call settles the shared reservation', async t => {
  const f = await setup(t, undefined, { tools: ['skills.read'] });
  await f.select();
  const skill = await f.queue({ tool: 'skills.read', skillId: 'agent-authoring' });
  const read = await f.queue(repositoryRead);
  const skillCompleted = async () => {
    for (let attempt = 0; attempt < 200; attempt++) {
      const row = await f.db.platform.query(`SELECT status FROM ${f.table('tf_agent_tool_calls')} WHERE id=$1`, [
        skill.callId,
      ]);
      if (row.rows[0].status === 'completed') return;
      await delay(25);
    }
    throw new Error('skills.read did not finish');
  };
  const executor = createAgentExecutor({
    runtime: f.runtime,
    github: runtime => {
      const tools = createGitHubTaskTools({ ...f.options, runtime, accounts: f.makeService({ runtime }) });
      return {
        execute: async input => {
          await skillCompleted();
          return tools.execute(input);
        },
      };
    },
  });
  assert.deepEqual(await executor.executeBatch([skill, read]), ['completed', 'waiting']);
  assert.equal(await executor.execute(read), 'completed');
  assert.equal((await executor.readResult(read, f.actor)).result.data.data.name, 'private');
});

test('task cancellation, changed account generation, and cross-origin access reject pending batches', async t => {
  const f = await setup(t);
  await f.select();
  const proposal = await f.queue({ tool: 'github.personal.propose', actions: [change] });
  assert.equal(await f.executor.execute(proposal), 'waiting');
  const batch = (await f.batches.list(f.one.id, f.actor.userId, { taskId: f.task.id })).batches[0];
  await assert.rejects(f.batches.read(f.one.id, f.actor.userId, f.task.id, batch.snapshot.id));
  await f.decide(f.one.id, f.actor.userId, { taskId: f.task.id }, batch.snapshot.id, {
    digest: batch.digest,
    decision: 'approve',
  });
  await f.db.platform.query(`UPDATE ${f.table('tf_agent_tasks')} SET status='paused' WHERE id=$1`, [f.task.id]);
  await assert.rejects(f.batches.execute(f.one.id, f.actor, { taskId: f.task.id }, batch.snapshot.id));
  await f.db.platform.query(`UPDATE ${f.table('tf_agent_tasks')} SET status='pending' WHERE id=$1`, [f.task.id]);
  await f.service.disconnect(f.one.id, f.actor.userId, f.accountId);
  await assert.rejects(f.batches.execute(f.one.id, f.actor, { taskId: f.task.id }, batch.snapshot.id));
  assert.deepEqual(f.effects, []);
});

test('account switch starts a new task context and never reuses pending approval', async t => {
  const f = await setup(t);
  await f.select();
  const read = await f.queue({
    tool: 'github.personal.read',
    operation: { kind: 'repository.read', owner: 'octocat', repo: 'private' },
  });
  assert.equal(await f.executor.execute(read), 'completed');
  const proposal = await f.queue({ tool: 'github.personal.propose', actions: [change] });
  assert.equal(await f.executor.execute(proposal), 'waiting');
  const batch = (await f.batches.list(f.one.id, f.actor.userId, { taskId: f.task.id })).batches[0];
  const second = await f.connect(456);
  await assert.rejects(
    f.reads.select(f.one.id, f.actor.userId, { taskId: f.task.id }, { accountId: second, expectedVersion: 1 }),
    /selection-conflict/,
  );
  await f.tasks.pause(f.one.id, f.actor.userId, f.task.id, { expectedGeneration: 0 });
  assert.equal(
    (await f.reads.select(f.one.id, f.actor.userId, { taskId: f.task.id }, { accountId: second, expectedVersion: 1 }))
      .accountId,
    second,
  );
  assert.equal((await f.tasks.read(f.one.id, f.actor.userId, f.task.id)).generation, 1);
  const history = await f.tasks.history(f.one.id, f.actor.userId, f.task.id);
  assert.equal(history.messages.length, 1);
  assert.match(history.messages[0].text, /Earlier context and pending approvals cannot be reused/);
  await assert.rejects(
    f.decide(f.one.id, f.actor.userId, { taskId: f.task.id }, batch.snapshot.id, {
      digest: batch.digest,
      decision: 'approve',
    }),
  );
  assert.equal(f.effects.length, 0);
});

const accountReader = context =>
  !context.results.length
    ? { kind: 'tool', text: 'Read the repository.', call: repositoryRead }
    : {
        kind: 'clarify',
        text: context.history.some(message => message.text === resetText)
          ? 'Account B summary.'
          : 'Account A private roadmap.',
      };

for (const mcp of [undefined, unusedMcp])
  test(`a referenced task gives the model only its context after an account switch ${mcp ? 'with' : 'without'} an MCP factory`, async t => {
    const f = await setup(t);
    await readAccountAThenSwitch(f, f.engine(accountReader, mcp));
    const start = throughSequence =>
      f.tasks.start(f.one.id, f.actor.userId, {
        requestId: randomUUID(),
        agentId: f.agent.agentId,
        text: 'Continue from the referenced task.',
        sources: [{ kind: 'task', taskId: f.task.id, throughSequence }],
        limits: { toolCalls: 20, credits: 1000, activeMilliseconds: 600000 },
      });
    await assert.rejects(start(2), AccessDenied);
    const referencing = await start(3);
    const prompts = [];
    await f
      .engine(context => {
        prompts.push(context);
        return { kind: 'answer', text: 'Used the referenced task.' };
      }, mcp)
      .process(f.one.id, referencing.id);
    assert.deepEqual(
      prompts.map(prompt =>
        prompt.references.map(reference => reference.messages.map(message => `${message.sequence}:${message.text}`)),
      ),
      [[[`3:${resetText}`]]],
    );
    assert.equal((await f.tasks.read(f.one.id, f.actor.userId, referencing.id)).status, 'completed');
  });

for (const mcp of [undefined, unusedMcp])
  test(`fresh GitHub reads run after an account switch ${mcp ? 'with' : 'without'} an MCP factory`, async t => {
    const f = await setup(t);
    const prompts = [];
    const engine = f.engine(context => {
      prompts.push(context);
      return accountReader(context);
    }, mcp);
    const second = await readAccountAThenSwitch(f, engine);
    await f.tasks.continueTask(f.one.id, f.actor.userId, f.task.id, {
      requestId: randomUUID(),
      expectedGeneration: 1,
      expectedSequence: 3,
      text: 'Read it with the selected account.',
    });
    await engine.process(f.one.id, f.task.id);
    await engine.process(f.one.id, f.task.id);
    const calls = (
      await f.db.platform.query(
        `SELECT b.generation,c.status,c.result->'data'->>'accountId' AS account FROM ${f.table('tf_agent_tool_calls')} c JOIN ${f.table('tf_agent_task_runs')} b ON b.run_id=c.run_id WHERE b.task_id=$1 ORDER BY b.generation,c.sequence`,
        [f.task.id],
      )
    ).rows;
    assert.deepEqual(calls, [
      { generation: 0, status: 'completed', account: f.accountId },
      { generation: 1, status: 'completed', account: second },
    ]);
    await engine.process(f.one.id, f.task.id);
    const latest = (await f.tasks.history(f.one.id, f.actor.userId, f.task.id)).messages.at(-1);
    assert.equal(latest.text, 'Account B summary.');
    assert.deepEqual(
      prompts.map(prompt => [
        prompt.history.map(message => message.sequence),
        JSON.stringify(prompt).includes('Account A private roadmap'),
      ]),
      [
        [[0], false],
        [[0, 1], false],
        [[3, 4], false],
        [[3, 4, 5], false],
      ],
    );
    await f.tasks.continueTask(f.one.id, f.actor.userId, f.task.id, {
      requestId: randomUUID(),
      expectedGeneration: 1,
      expectedSequence: latest.sequence,
      text: 'Read it again.',
    });
    await f.service.disconnect(f.one.id, f.actor.userId, second);
    const run = (
      await f.db.platform.query(
        `SELECT run_id FROM ${f.table('tf_agent_task_runs')} WHERE task_id=$1 AND generation=1`,
        [f.task.id],
      )
    ).rows[0].run_id;
    const revoked = { workspaceId: f.one.id, runId: run, callId: randomUUID() };
    await f.executor.queueCall(f.one.id, f.actor, {
      runId: run,
      callId: revoked.callId,
      sequence: 1,
      call: repositoryRead,
    });
    assert.equal(await f.executor.execute(revoked), 'blocked');
  });

test('a task with MCP slots stays readable and runs fresh reads after an account switch', async t => {
  const f = await setup(t, [
    { id: 'fixture', serverIdentity: 'a'.repeat(64), tools: [{ name: 'lookup', revision: 'b'.repeat(64) }] },
  ]);
  const prompts = [];
  const engine = f.engine(context => {
    prompts.push(context);
    return accountReader(context);
  }, emptyCatalogMcp);
  const second = await readAccountAThenSwitch(f, engine);
  const recorded = (
    await f.db.platform.query(
      `SELECT step,jsonb_path_query_array(mcp_sources,'$[*].kind') AS kinds FROM ${f.table('tf_agent_task_steps')} WHERE task_id=$1 AND generation=0 ORDER BY step`,
      [f.task.id],
    )
  ).rows;
  assert.deepEqual(recorded, [
    { step: 0, kinds: ['private-task', 'agent-definition'] },
    { step: 1, kinds: ['private-task', 'agent-definition', 'github-personal'] },
  ]);
  assert.equal((await f.tasks.read(f.one.id, f.actor.userId, f.task.id)).status, 'waiting-clarification');
  await f.tasks.continueTask(f.one.id, f.actor.userId, f.task.id, {
    requestId: randomUUID(),
    expectedGeneration: 1,
    expectedSequence: 3,
    text: 'Read it with the selected account.',
  });
  for (let step = 0; step < 3; step++) await engine.process(f.one.id, f.task.id);
  const reads = (
    await f.db.platform.query(
      `SELECT b.generation,c.status,c.result->'data'->>'accountId' AS account FROM ${f.table('tf_agent_tool_calls')} c JOIN ${f.table('tf_agent_task_runs')} b ON b.run_id=c.run_id WHERE b.task_id=$1 ORDER BY b.generation,c.sequence`,
      [f.task.id],
    )
  ).rows;
  assert.deepEqual(reads, [
    { generation: 0, status: 'completed', account: f.accountId },
    { generation: 1, status: 'completed', account: second },
  ]);
  const latest = (await f.tasks.history(f.one.id, f.actor.userId, f.task.id)).messages.at(-1);
  assert.deepEqual(
    [latest.text, latest.sources.filter(source => source.kind === 'github-personal').map(source => source.accountId)],
    ['Account B summary.', [second]],
  );
  assert.deepEqual(
    prompts.map(prompt => [
      prompt.history.map(message => message.sequence),
      JSON.stringify(prompt).includes('Account A private roadmap'),
    ]),
    [
      [[0], false],
      [[0, 1], false],
      [[3, 4], false],
      [[3, 4, 5], false],
    ],
  );
});

test('task budget caps individual batch effects and a removed owner incarnation cannot inherit results', async t => {
  const f = await setup(t);
  await f.select();
  await f.db.platform.query(
    `UPDATE ${f.table('tf_agent_tasks')} SET limits=jsonb_set(limits,'{toolCalls}','2') WHERE id=$1`,
    [f.task.id],
  );
  const proposal = await f.queue({
    tool: 'github.personal.propose',
    actions: [change, { ...change, title: 'Over budget' }],
  });
  assert.equal(await f.executor.execute(proposal), 'waiting');
  const batch = (await f.batches.list(f.one.id, f.actor.userId, { taskId: f.task.id })).batches[0];
  await f.decide(f.one.id, f.actor.userId, { taskId: f.task.id }, batch.snapshot.id, {
    digest: batch.digest,
    decision: 'approve',
  });
  await f.executor.execute(proposal);
  assert.deepEqual(
    f.effects.map(effect => effect.title),
    ['Task issue'],
  );
  assert.equal((await f.tasks.read(f.one.id, f.actor.userId, f.task.id)).toolCalls, 2);
  await f.db.platform.query(`UPDATE ${f.table('tf_memberships')} SET removed_at=clock_timestamp() WHERE id=$1`, [
    f.actor.membershipId,
  ]);
  await f.db.platform.query(`INSERT INTO ${f.table('tf_memberships')} (id,user_id,role) VALUES ($1,$2,'admin')`, [
    randomUUID(),
    f.actor.userId,
  ]);
  await assert.rejects(f.tasks.read(f.one.id, f.actor.userId, f.task.id));
  await assert.rejects(f.batches.read(f.one.id, f.actor.userId, { taskId: f.task.id }, batch.snapshot.id));
});

const batchReporter = context => {
  const proposal = context.results.find(
    row => row.call.tool === 'github.personal.propose' && row.status === 'completed',
  );
  return proposal
    ? { kind: 'answer', text: `GitHub batch ${proposal.result.state}.` }
    : {
        kind: 'tool',
        text: 'Propose two issues.',
        call: { tool: 'github.personal.propose', actions: [change, { ...change, title: 'Over budget' }] },
      };
};

async function pauseAtToolLimit(f, engine) {
  await f.select();
  await f.db.platform.query(
    `UPDATE ${f.table('tf_agent_tasks')} SET limits=jsonb_set(limits,'{toolCalls}','2') WHERE id=$1`,
    [f.task.id],
  );
  await engine.process(f.one.id, f.task.id);
  await engine.process(f.one.id, f.task.id);
  const batch = (await f.batches.list(f.one.id, f.actor.userId, { taskId: f.task.id })).batches[0];
  assert.ok(
    batch,
    `Expected an approval batch, not a ${JSON.stringify((await f.tasks.read(f.one.id, f.actor.userId, f.task.id)).pauseReason)} pause`,
  );
  await f.decide(f.one.id, f.actor.userId, { taskId: f.task.id }, batch.snapshot.id, {
    digest: batch.digest,
    decision: 'approve',
  });
  await engine.process(f.one.id, f.task.id);
  const task = await f.tasks.read(f.one.id, f.actor.userId, f.task.id);
  const latest = (await f.tasks.history(f.one.id, f.actor.userId, f.task.id)).messages.at(-1);
  assert.deepEqual(
    [task.status, task.toolCalls, latest.text, f.effects.map(effect => effect.title)],
    [
      'paused',
      2,
      'The task reached its tool limit before every approved GitHub change ran. Increase the tool limit before the approved batch expires to run the remaining changes.',
      ['Task issue'],
    ],
  );
  assert.equal(task.pauseReason, 'limit.toolCalls');
  assert.deepEqual(
    (await f.batches.status(f.one.id, f.actor.userId, { taskId: f.task.id }, batch.snapshot.id)).actions.map(
      action => action.status,
    ),
    ['succeeded', 'unattempted'],
  );
  return batch;
}

async function raiseToolLimit(f) {
  const { generation } = await f.tasks.read(f.one.id, f.actor.userId, f.task.id);
  const latest = (await f.tasks.history(f.one.id, f.actor.userId, f.task.id)).messages.at(-1);
  await f.tasks.continueTask(f.one.id, f.actor.userId, f.task.id, {
    requestId: randomUUID(),
    expectedGeneration: generation,
    expectedSequence: latest.sequence,
    text: 'Continue with a higher tool limit.',
    limits: { toolCalls: 4, credits: 1000, activeMilliseconds: 600000 },
  });
}

test('task tool limit pauses an approved GitHub batch and a higher limit resumes only unattempted actions', async t => {
  const f = await setup(t);
  const engine = f.engine(batchReporter);
  const batch = await pauseAtToolLimit(f, engine);
  await raiseToolLimit(f);
  await engine.process(f.one.id, f.task.id);
  await engine.process(f.one.id, f.task.id);
  const task = await f.tasks.read(f.one.id, f.actor.userId, f.task.id);
  assert.deepEqual(
    [task.status, task.toolCalls, f.effects.map(effect => effect.title)],
    ['completed', 3, ['Task issue', 'Over budget']],
  );
  assert.equal(task.pauseReason, null);
  assert.equal(
    (await f.tasks.history(f.one.id, f.actor.userId, f.task.id)).messages.at(-1).text,
    'GitHub batch completed.',
  );
  assert.equal(
    await f.executor.execute({ workspaceId: f.one.id, runId: f.run.runId, callId: batch.snapshot.commandId }),
    'completed',
  );
  await engine.process(f.one.id, f.task.id);
  assert.deepEqual(
    f.effects.map(effect => effect.title),
    ['Task issue', 'Over budget'],
  );
});

test('an expired GitHub batch stays stopped after the task tool limit is raised', async t => {
  const f = await setup(t);
  const engine = f.engine(batchReporter);
  const batch = await pauseAtToolLimit(f, engine);
  await f.db.platform.query(
    `UPDATE ${f.table('tf_github_batches')} SET expires_at=clock_timestamp()-interval '1 second' WHERE id=$1`,
    [batch.snapshot.id],
  );
  await raiseToolLimit(f);
  await engine.process(f.one.id, f.task.id);
  await engine.process(f.one.id, f.task.id);
  assert.equal(
    (await f.tasks.history(f.one.id, f.actor.userId, f.task.id)).messages.at(-1).text,
    'GitHub batch failed.',
  );
  assert.deepEqual(
    f.effects.map(effect => effect.title),
    ['Task issue'],
  );
});

test('an account switch stops a GitHub batch paused at the task tool limit', async t => {
  const f = await setup(t);
  const engine = f.engine(batchReporter);
  const batch = await pauseAtToolLimit(f, engine);
  await f.reads.select(
    f.one.id,
    f.actor.userId,
    { taskId: f.task.id },
    { accountId: await f.connect(456), expectedVersion: 1 },
  );
  assert.equal((await f.tasks.read(f.one.id, f.actor.userId, f.task.id)).pauseReason, null);
  await raiseToolLimit(f);
  await engine.process(f.one.id, f.task.id);
  await engine.process(f.one.id, f.task.id);
  assert.equal((await f.tasks.read(f.one.id, f.actor.userId, f.task.id)).status, 'waiting-approval');
  assert.equal(
    await f.executor.execute({ workspaceId: f.one.id, runId: f.run.runId, callId: batch.snapshot.commandId }),
    'blocked',
  );
  assert.deepEqual(
    f.effects.map(effect => effect.title),
    ['Task issue'],
  );
});

test('provider permission loss hides retained task reads and prevents cross-audience publication', async t => {
  const f = await setup(t);
  await f.select();
  const read = await f.queue({
    tool: 'github.personal.read',
    operation: { kind: 'repository.read', owner: 'octocat', repo: 'private' },
  });
  assert.equal(await f.executor.execute(read), 'completed');
  const result = (await f.executor.readResult(read, f.actor)).result;
  assert.equal(result.data.data.name, 'private');
  await f.runtime.transaction(f.one.id, commonCompatibility, tx =>
    requireDraftSources(tx, f.actor, result.sources, new Set(), f.run.runId),
  );
  await assert.rejects(
    f.runtime.transaction(f.one.id, commonCompatibility, tx =>
      requireDraftSources(tx, f.actor, result.sources, new Set(), undefined, { publicOnly: true }),
    ),
  );
  await assert.rejects(
    f.runtime.transaction(f.one.id, commonCompatibility, tx =>
      requireDraftSources(
        tx,
        { kind: 'human', userId: f.one.userId, membershipId: f.one.membershipId },
        result.sources,
      ),
    ),
  );
  globalThis.fetch = async () => Response.json({}, { status: 403 });
  await assert.rejects(f.executor.readResult(read, f.actor));
  await assert.rejects(f.tasks.read(f.one.id, f.actor.userId, f.task.id));
});

test('GitHub source reverification separates unavailable GitHub from revoked access', async t => {
  const f = await setup(t);
  await f.select();
  const read = await f.queue({
    tool: 'github.personal.read',
    operation: { kind: 'repository.read', owner: 'octocat', repo: 'private' },
  });
  assert.equal(await f.executor.execute(read), 'completed');
  const failure = async (respond, code, unavailable) => {
    globalThis.fetch = async () => respond();
    await assert.rejects(
      f.executor.readResult(read, f.actor),
      error =>
        error instanceof AccessDenied &&
        error instanceof SourceAuthorizationUnavailable === unavailable &&
        error.code === code,
    );
  };
  await failure(
    () =>
      Response.json({ message: 'API rate limit exceeded' }, { status: 403, headers: { 'x-ratelimit-remaining': '0' } }),
    'github-rate-limited',
    true,
  );
  await failure(
    () => Response.json({}, { status: 403, headers: { 'retry-after': '60' } }),
    'github-rate-limited',
    true,
  );
  await failure(() => Response.json({}, { status: 429 }), 'github-rate-limited', true);
  await failure(() => Response.json({}, { status: 502 }), 'github-unavailable', true);
  await failure(
    () => {
      throw new TypeError('fetch failed');
    },
    'github-unavailable',
    true,
  );
  await failure(() => Response.json({}, { status: 403 }), 'source-access-revoked', false);
  await failure(() => Response.json({}, { status: 404 }), 'source-access-revoked', false);
  globalThis.fetch = async () => Response.json({ id: 1, name: 'private' });
  assert.equal((await f.executor.readResult(read, f.actor)).result.data.data.name, 'private');
});

test('deferred GitHub source reverification fetches with no database lock held and still denies revoked access', async t => {
  const f = await setup(t);
  await f.select();
  const read = await f.queue({
    tool: 'github.personal.read',
    operation: { kind: 'repository.read', owner: 'octocat', repo: 'private' },
  });
  assert.equal(await f.executor.execute(read), 'completed');
  let fetches = 0;
  globalThis.fetch = async () => {
    fetches++;
    return Response.json({ id: 1, name: 'private' });
  };
  await f.executor.readResult(read, f.actor);
  const inline = fetches;
  fetches = 0;

  const entered = Promise.withResolvers();
  const released = Promise.withResolvers();
  globalThis.fetch = async () => {
    fetches++;
    entered.resolve();
    await released.promise;
    return Response.json({ id: 1, name: 'private' });
  };
  const pending = deferRemoteSourceChecks(() => f.executor.readResult(read, f.actor));
  try {
    await entered.promise;
    let timer;
    await Promise.race([
      f.runtime.transaction(f.one.id, commonCompatibility, async tx => {
        await lockAuthorization(tx, 'write');
        await tx.client.query(`SELECT 1 FROM ${f.table('tf_github_accounts')} WHERE id=$1 FOR UPDATE`, [f.accountId]);
      }),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('a GitHub fetch held a database lock')), 1500);
      }),
    ]).finally(() => clearTimeout(timer));
  } finally {
    released.resolve();
  }
  assert.equal((await pending).result.data.data.name, 'private');
  assert.equal(fetches, inline, 'each source is fetched once, as inline');

  const failure = async (respond, code, unavailable) => {
    globalThis.fetch = async () => respond();
    await assert.rejects(
      deferRemoteSourceChecks(() => f.executor.readResult(read, f.actor)),
      error =>
        error instanceof AccessDenied &&
        error instanceof SourceAuthorizationUnavailable === unavailable &&
        (code === undefined || error.code === code),
    );
  };
  await failure(() => Response.json({}, { status: 429 }), 'github-rate-limited', true);
  await failure(() => Response.json({}, { status: 403 }), 'source-access-revoked', false);
  await failure(
    async () => {
      await f.service.disconnect(f.one.id, f.actor.userId, f.accountId);
      return Response.json({ id: 1, name: 'private' });
    },
    undefined,
    false,
  );
});

test('a repository list confirms its repositories in one request, or in parallel when that fails, once per memo', async t => {
  const repository = n => ({
    url: `https://api.github.com/repos/octocat/r${n}`,
    html_url: `https://github.com/octocat/r${n}`,
    full_name: `octocat/r${n}`,
    name: `r${n}`,
    owner: { login: 'octocat' },
    private: true,
    fork: false,
  });
  const list = async () => Response.json(Array.from({ length: 20 }, (_, n) => repository(n)));
  const f = await setup(t, undefined, { read: list });
  await f.select();
  const read = await f.queue({ tool: 'github.personal.read', operation: { kind: 'repository.list' } });
  assert.equal(await f.executor.execute(read), 'completed');
  let active = 0;
  let peak = 0;
  let rereads = 0;
  let batches = 0;
  let batchable = false;
  globalThis.fetch = async (url, init) => {
    if (new URL(url).pathname === '/user/repos') return list();
    if (new URL(url).pathname === '/graphql') {
      batches++;
      if (!batchable) return Response.json({ message: 'Bad gateway' }, { status: 502 });
      const { variables } = JSON.parse(init.body);
      return Response.json({
        data: Object.fromEntries(
          Array.from({ length: 20 }, (_, n) => [
            `target${n}`,
            { nameWithOwner: `${variables[`owner${n}`]}/${variables[`repo${n}`]}` },
          ]),
        ),
      });
    }
    rereads++;
    peak = Math.max(peak, ++active);
    await delay(5);
    active--;
    return Response.json({ id: 1 });
  };
  await withRemoteSourceCheckMemo(async () => {
    assert.equal((await f.executor.readResult(read, f.actor)).result.data.data.items.length, 20);
    assert.deepEqual([rereads, peak], [20, 8]);
    await f.executor.readResult(read, f.actor);
    assert.equal(rereads, 20, 'a passed check is not repeated within the memo');
  });
  await f.executor.readResult(read, f.actor);
  assert.equal(rereads, 40, 'outside a memo every check rereads GitHub');
  batchable = true;
  batches = 0;
  await withRemoteSourceCheckMemo(async () => {
    await f.executor.readResult(read, f.actor);
    await f.executor.readResult(read, f.actor);
  });
  assert.deepEqual([batches, rereads], [1, 40]);
});

test('a deferred batch source refreshes its credential once, outside the rolled-back transaction, with no lock held during GitHub reads', async t => {
  const f = await setup(t, undefined, { refreshable: true });
  await f.select();
  const read = await f.queue(repositoryRead);
  assert.equal(await f.executor.execute(read), 'completed');
  const proposal = await f.queue({ tool: 'github.personal.propose', actions: [change] });
  assert.equal(await f.executor.execute(proposal), 'waiting');
  const batch = (await f.batches.list(f.one.id, f.actor.userId, { taskId: f.task.id })).batches[0];
  await f.decide(f.one.id, f.actor.userId, { taskId: f.task.id }, batch.snapshot.id, {
    digest: batch.digest,
    decision: 'approve',
  });
  assert.equal(await f.executor.execute(proposal), 'completed');

  await f.db.platform.query(
    `UPDATE ${f.table('tf_github_accounts')} SET access_expires_at=clock_timestamp()-interval '1 minute' WHERE id=$1`,
    [f.accountId],
  );
  let grants = 0;
  let reads = 0;
  const locked = [];
  f.intercept(async (url, init, routed) => {
    if (String(url).endsWith('/access_token')) {
      grants++;
      const token = new URLSearchParams(init.body).get('refresh_token');
      return token === `refresh-${grants - 1}`
        ? Response.json(refreshTokens(grants))
        : Response.json({ error: 'bad_refresh_token' });
    }
    if (String(url).startsWith('https://api.github.com/') && (init?.method ?? 'GET') === 'GET') {
      reads++;
      try {
        await f.runtime.transaction(f.one.id, commonCompatibility, async tx => {
          await tx.client.query(`SET LOCAL lock_timeout='1000ms'`);
          await lockAuthorization(tx, 'write');
          await tx.client.query(`SELECT 1 FROM ${f.table('tf_github_accounts')} WHERE id=$1 FOR UPDATE`, [f.accountId]);
        });
      } catch (error) {
        locked.push(`${url}: ${error.code ?? error.message}`);
      }
    }
    return routed(url, init);
  });
  const result = await deferRemoteSourceChecks(() => f.executor.readResult(proposal, f.actor));
  assert.equal(result.result.data.actions[0].status, 'succeeded');
  assert.ok(reads > 0, 'the batch and its sources were checked with GitHub');
  assert.deepEqual(locked, [], 'no GitHub read ran while a database lock was held');
  assert.equal(grants, 1, 'the single-use refresh token was spent once');
  const account = (
    await f.db.platform.query(`SELECT state,access_expires_at FROM ${f.table('tf_github_accounts')} WHERE id=$1`, [
      f.accountId,
    ])
  ).rows[0];
  assert.equal(account.state, 'active', 'the refreshed credential was kept, so no reconnection is needed');
  assert.ok(account.access_expires_at.getTime() > Date.now() + 7 * 3600000);
  assert.equal(
    (await deferRemoteSourceChecks(() => f.executor.readResult(proposal, f.actor))).result.data.actions[0].status,
    'succeeded',
  );
  assert.equal(grants, 1);
});

test('a GitHub token replaced during every deferred check leaves the source unavailable, not revoked', async t => {
  const f = await setup(t, undefined, { refreshable: true });
  await f.select();
  const read = await f.queue(repositoryRead);
  assert.equal(await f.executor.execute(read), 'completed');
  const proposal = await f.queue({ tool: 'github.personal.propose', actions: [change] });
  assert.equal(await f.executor.execute(proposal), 'waiting');
  const batch = (await f.batches.list(f.one.id, f.actor.userId, { taskId: f.task.id })).batches[0];
  await f.decide(f.one.id, f.actor.userId, { taskId: f.task.id }, batch.snapshot.id, {
    digest: batch.digest,
    decision: 'approve',
  });
  assert.equal(await f.executor.execute(proposal), 'completed');
  const account = async () =>
    (
      await f.db.platform.query(`SELECT state,generation FROM ${f.table('tf_github_accounts')} WHERE id=$1`, [
        f.accountId,
      ])
    ).rows[0];
  const before = await account();

  let grants = 0;
  f.setBehavior(async (url, init) => {
    if (!url.endsWith('/access_token')) return f.defaultBehavior(url, init);
    if (new URLSearchParams(init.body).get('grant_type') !== 'refresh_token') return Response.json(refreshTokens(0));
    grants++;
    return Response.json(refreshTokens(grants));
  });
  f.intercept(async (url, init, routed) => {
    if (!String(url).startsWith('https://api.github.com/') || (init?.method ?? 'GET') !== 'GET')
      return routed(url, init);
    await f.db.platform.query(
      `UPDATE ${f.table('tf_github_accounts')} SET access_expires_at=clock_timestamp()-interval '1 minute' WHERE id=$1`,
      [f.accountId],
    );
    await f.service.withCredential(f.one.id, f.actor.userId, f.accountId, async () => {});
    return Response.json({ message: 'Bad credentials' }, { status: 401 });
  });
  for (const call of [read, proposal])
    await assert.rejects(
      deferRemoteSourceChecks(() => f.executor.readResult(call, f.actor)),
      error => error instanceof SourceAuthorizationUnavailable && error.code === 'github-unavailable',
    );
  assert.ok(grants > 0, 'the token was replaced during the checks');
  assert.deepEqual(await account(), before, 'a token replaced mid-request never forces reconnection');

  f.intercept(undefined);
  assert.equal(
    (await deferRemoteSourceChecks(() => f.executor.readResult(read, f.actor))).result.data.data.name,
    'private',
  );
  assert.equal(
    (await deferRemoteSourceChecks(() => f.executor.readResult(proposal, f.actor))).result.data.actions[0].status,
    'succeeded',
  );
});

test('a token GitHub rejects during a task marks the account for reconnection', async t => {
  const f = await setup(t, undefined, {
    read: () => Response.json({ message: 'Bad credentials' }, { status: 401 }),
  });
  await f.select();
  const read = await f.queue(repositoryRead);
  await f.executor.execute(read).catch(() => {});
  assert.equal(
    (await f.db.platform.query(`SELECT state FROM ${f.table('tf_github_accounts')} WHERE id=$1`, [f.accountId])).rows[0]
      .state,
    'reconnect-required',
  );
});

test('reconnect requires fresh task selection and invalidates the reviewed batch', async t => {
  const f = await setup(t);
  await f.select();
  const proposal = await f.queue({ tool: 'github.personal.propose', actions: [change] });
  assert.equal(await f.executor.execute(proposal), 'waiting');
  const batch = (await f.batches.list(f.one.id, f.actor.userId, { taskId: f.task.id })).batches[0];
  const started = await f.service.reconnect(f.one.id, f.actor.userId, 'test-session', f.accountId);
  await f.service.complete(
    { code: 'fixture-code', state: new URL(started.url).searchParams.get('state') },
    'test-session',
    f.actor.userId,
  );
  await assert.rejects(
    f.decide(f.one.id, f.actor.userId, { taskId: f.task.id }, batch.snapshot.id, {
      digest: batch.digest,
      decision: 'approve',
    }),
  );
  await f.tasks.pause(f.one.id, f.actor.userId, f.task.id, { expectedGeneration: 0 });
  const selected = await f.reads.select(
    f.one.id,
    f.actor.userId,
    { taskId: f.task.id },
    { accountId: f.accountId, expectedVersion: 1 },
  );
  assert.equal(selected.version, 2);
  assert.equal((await f.tasks.read(f.one.id, f.actor.userId, f.task.id)).generation, 1);
  assert.equal(f.effects.length, 0);
});

test('pause between task read admission and credential dispatch blocks provider IO', async t => {
  const f = await setup(t);
  await f.select();
  const admitted = Promise.withResolvers(),
    release = Promise.withResolvers();
  let calls = 0;
  const accounts = {
    ...f.options.accounts,
    withReadCredential: async (...args) => {
      admitted.resolve();
      await release.promise;
      return f.options.accounts.withReadCredential(...args);
    },
  };
  const reads = createGitHubReads({
    ...f.options,
    accounts,
    fetcher: async () => {
      calls++;
      return Response.json({ id: 1 });
    },
  });
  const pending = reads.read(
    f.one.id,
    f.actor,
    { taskId: f.task.id, generation: 0 },
    { kind: 'repository.read', owner: 'octocat', repo: 'private' },
  );
  await admitted.promise;
  assert.equal((await f.tasks.pause(f.one.id, f.actor.userId, f.task.id, { expectedGeneration: 0 })).status, 'paused');
  release.resolve();
  await assert.rejects(pending);
  assert.equal(calls, 0);
});

test('account selection cannot change while a task provider request is in flight', async t => {
  const f = await setup(t);
  await f.select();
  const second = await f.connect(456);
  const entered = Promise.withResolvers(),
    release = Promise.withResolvers();
  const executor = createAgentExecutor({
    runtime: f.runtime,
    github: runtime =>
      createGitHubTaskTools({
        ...f.options,
        runtime,
        accounts: f.makeService({ runtime }),
        fetcher: async () => {
          entered.resolve();
          await release.promise;
          return Response.json({ id: 1, name: 'private' });
        },
      }),
  });
  const ids = await f.queue({
    tool: 'github.personal.read',
    operation: { kind: 'repository.read', owner: 'octocat', repo: 'private' },
  });
  const pending = executor.execute(ids);
  await entered.promise;
  let changed = false;
  const selection = f.reads
    .select(f.one.id, f.actor.userId, { taskId: f.task.id }, { accountId: second, expectedVersion: 1 })
    .then(() => {
      changed = true;
    });
  const rejected = assert.rejects(selection, /selection-conflict/);
  release.resolve();
  assert.equal(await pending, 'completed');
  await rejected;
  assert.equal(changed, false);
  assert.equal((await executor.readResult(ids, f.actor)).result.data.accountId, f.accountId);
});

test('pausing a task during a read fetch completes immediately and discards the fetched result', async t => {
  const f = await setup(t);
  await f.select();
  const entered = Promise.withResolvers(),
    release = Promise.withResolvers();
  const executor = createAgentExecutor({
    runtime: f.runtime,
    github: runtime =>
      createGitHubTaskTools({
        ...f.options,
        runtime,
        accounts: f.makeService({ runtime }),
        fetcher: async () => {
          entered.resolve();
          await release.promise;
          return Response.json({ id: 1, name: 'must-not-persist' });
        },
      }),
  });
  const ids = await f.queue(repositoryRead);
  const pending = executor.execute(ids);
  let timer;
  try {
    await entered.promise;
    const paused = await Promise.race([
      f.tasks.pause(f.one.id, f.actor.userId, f.task.id, { expectedGeneration: 0 }),
      new Promise((_, reject) => {
        timer = setTimeout(() => reject(new Error('Pause blocked by provider read')), 1500);
      }),
    ]);
    assert.equal(paused.status, 'paused');
  } finally {
    clearTimeout(timer);
    release.resolve();
  }
  assert.equal(await pending, 'blocked');
  const stored = (
    await f.db.platform.query(`SELECT status,result FROM ${f.table('tf_agent_tool_calls')} WHERE id=$1`, [ids.callId])
  ).rows[0];
  assert.deepEqual(stored, { status: 'blocked', result: { code: 'access-denied' } });
});

test('task execution defers remote GitHub source checks outside transactions and deduplicates per step', async t => {
  const f = await setup(t);
  await f.select();
  const first = await f.queue(repositoryRead);
  assert.equal(await f.executor.execute(first), 'completed');

  const second = await f.queue({
    tool: 'github.personal.read',
    operation: { kind: 'repository.read', owner: 'octocat', repo: 'other' },
  });
  let priorRereads = 0;
  let lockChecked = false;
  f.intercept(async (url, init, routed) => {
    const pathname = new URL(String(url)).pathname;
    if (pathname === '/repos/octocat/other') return Response.json({ id: 2, name: 'other', private: true });
    if (pathname === '/repos/octocat/private') {
      priorRereads++;
      await Promise.race([
        f.runtime.transaction(f.one.id, commonCompatibility, async tx => {
          await lockAuthorization(tx);
        }),
        delay(500).then(() => {
          throw new Error('Authorization lock held during GitHub proof re-verification');
        }),
      ]);
      lockChecked = true;
    }
    return routed(url, init);
  });
  assert.equal(await f.executor.execute(second), 'completed');
  assert.equal(lockChecked, true);
  assert.equal(priorRereads, 1, 'prior task source is re-verified once across all transactions in a step');
});

test(
  'real Temporal task reads, waits for owner approval, resumes on a new worker, and accepts follow-up',
  { skip: !process.env.TASK_TEST_TEMPORAL_ADDRESS },
  async t => {
    const f = await setup(t);
    const require = createRequire(new URL('../../agents/package.json', import.meta.url));
    const { Worker, NativeConnection } = require('@temporalio/worker');
    const { Client, Connection } = require('@temporalio/client');
    const decide = context =>
      !context.results.some(row => row.call.tool === 'github.personal.read')
        ? { kind: 'tool', text: 'Read the repository.', call: repositoryRead }
        : !context.results.some(row => row.call.tool === 'github.personal.propose')
          ? {
              kind: 'tool',
              text: 'Propose the exact issue.',
              call: { tool: 'github.personal.propose', actions: [change] },
            }
          : {
              kind: 'answer',
              text: context.history.some(message => message.text === 'Follow up.')
                ? 'The retained issue was created.'
                : 'The approved issue was created.',
            };
    await f.select();
    const connection = await Connection.connect({ address: process.env.TASK_TEST_TEMPORAL_ADDRESS });
    const native = await NativeConnection.connect({ address: process.env.TASK_TEST_TEMPORAL_ADDRESS });
    const client = new Client({ connection }),
      taskQueue = `github-${randomUUID()}`,
      workflowId = randomUUID();
    const startWorker = async () => {
      const runtime = f.engine(decide);
      const progress = createTaskProgress(f.runtime);
      const worker = await Worker.create({
        connection: native,
        taskQueue,
        workflowsPath: fileURLToPath(new URL('../../../apps/worker/dist/task-workflows.js', import.meta.url)),
        activities: {
          processAgentTaskStep: async (workspaceId, taskId) => {
            await runtime.process(workspaceId, taskId);
            return progress(workspaceId, taskId);
          },
        },
      });
      const running = worker.run();
      return async () => {
        worker.shutdown();
        await running;
      };
    };
    let stop = await startWorker();
    try {
      const wakeUntil = async wanted => {
        await client.workflow.signalWithStart('agentTaskStep', {
          taskQueue,
          workflowId,
          args: [f.one.id, f.task.id],
          signal: 'wakeAgentTask',
          signalArgs: [],
          workflowIdConflictPolicy: 'USE_EXISTING',
        });
        const deadline = Date.now() + 30_000;
        for (;;) {
          const { status } = await f.tasks.read(f.one.id, f.actor.userId, f.task.id);
          if (status === wanted || status === 'failed' || Date.now() > deadline) return status;
          await delay(100);
        }
      };
      assert.equal(
        await wakeUntil('waiting-approval'),
        'waiting-approval',
        JSON.stringify(
          (
            await f.db.platform.query(`SELECT failure FROM ${f.table('tf_model_generations')} WHERE run_id=$1`, [
              f.run.runId,
            ])
          ).rows,
        ),
      );
      const batch = (await f.batches.list(f.one.id, f.actor.userId, { taskId: f.task.id })).batches[0];
      const active = (await f.tasks.read(f.one.id, f.actor.userId, f.task.id)).activeMilliseconds;
      await stop();
      stop = async () => {};
      await f.decide(f.one.id, f.actor.userId, { taskId: f.task.id }, batch.snapshot.id, {
        digest: batch.digest,
        decision: 'approve',
      });
      assert.equal((await f.tasks.read(f.one.id, f.actor.userId, f.task.id)).activeMilliseconds, active);
      stop = await startWorker();
      assert.equal(await wakeUntil('completed'), 'completed');
      assert.equal(f.effects.length, 1);
      assert.equal(
        (await f.tasks.history(f.one.id, f.actor.userId, f.task.id)).messages.at(-1).text,
        'The approved issue was created.',
      );
      await f.tasks.reopen(f.one.id, f.actor.userId, f.task.id, {
        requestId: randomUUID(),
        expectedGeneration: 0,
        text: 'Follow up.',
      });
      assert.equal(await wakeUntil('completed'), 'completed');
      assert.equal(
        (await f.tasks.history(f.one.id, f.actor.userId, f.task.id)).messages.at(-1).text,
        'The retained issue was created.',
      );
      assert.equal(f.effects.length, 1);
    } finally {
      await client.workflow
        .getHandle(workflowId)
        .terminate()
        .catch(() => {});
      await stop();
      await native.close();
      await connection.close();
    }
  },
);

test(
  'full worker bootstrap and API dispatcher resume the persisted GitHub task after SIGKILL',
  { skip: !process.env.TASK_TEST_TEMPORAL_ADDRESS, timeout: 180000 },
  async t => {
    const f = await setup(t);
    await f.select();
    const require = createRequire(new URL('../../agents/package.json', import.meta.url));
    const { Client, Connection } = require('@temporalio/client');
    const connection = await Connection.connect({ address: process.env.TASK_TEST_TEMPORAL_ADDRESS });
    const client = new Client({ connection }),
      taskQueue = `github-process-${randomUUID()}`;
    t.after(() => connection.close());
    const effects = [];
    let selections = 0;
    const server = createServer(async (request, response) => {
      const chunks = [];
      for await (const chunk of request) chunks.push(chunk);
      const body = chunks.length ? JSON.parse(Buffer.concat(chunks)) : null;
      let output;
      if (request.url === '/api.anthropic.com/v1/messages') {
        selections++;
        const results = JSON.parse(body.messages.at(-1).content).results.length;
        output = {
          model: body.model,
          ...anthropicChat(
            !results
              ? {
                  kind: 'tool',
                  text: 'Inspect the private repository.',
                  call: {
                    tool: 'github.personal.read',
                    operation: { kind: 'repository.read', owner: 'octocat', repo: 'private' },
                  },
                }
              : results === 1
                ? {
                    kind: 'tool',
                    text: 'Review this exact issue.',
                    call: { tool: 'github.personal.propose', actions: [change] },
                  }
                : { kind: 'answer', text: 'The issue was created after your approval.' },
          ),
        };
      } else if (request.method === 'GET') output = { id: 1, name: 'private' };
      else {
        output = { id: 10, number: 1, ...body, user: { id: 123 } };
        effects.push(output);
      }
      response.writeHead(request.method === 'POST' && request.url.startsWith('/api.github.com/') ? 201 : 200, {
        'content-type': 'application/json',
      });
      response.end(JSON.stringify(output));
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    t.after(() => new Promise(resolve => server.close(resolve)));
    const migrations = new URL('../../../apps/database/migrations/', import.meta.url);
    await f.db.platform.query('SET search_path TO app');
    for (const file of (await readdir(migrations)).filter(name => /^\d{4}_.*\.sql$/.test(name)).sort())
      if (!file.startsWith('0001_')) await f.db.platform.query(await readFile(new URL(file, migrations), 'utf8'));
    await f.db.platform.query(
      `INSERT INTO app.users (id,name,email,email_verified) VALUES ($1,'Local task owner',$2,true)`,
      [f.actor.userId, `${randomUUID()}@example.test`],
    );
    await f.db.platform.query(
      `INSERT INTO app.workspaces(id,request_id,created_by,name,slug) VALUES ($1,$2,$3,'GitHub bootstrap','github-bootstrap') ON CONFLICT (id) DO NOTHING`,
      [f.one.id, randomUUID(), f.actor.userId],
    );
    const runtimeKey = { keyId: 'test-runtime', key: Buffer.alloc(32, 9) };
    const envelope = encryptCredential(
      f.db.login(f.one),
      { workspaceId: f.one.id, generation: 1, capability: 'runtime' },
      runtimeKey,
    );
    await f.db.platform.query(
      `INSERT INTO app.workspace_storage(workspace_id,stage,runtime_credential,migration_credential,confirmation_credential) VALUES ($1,'ready',$2,'{}','{}')
       ON CONFLICT (workspace_id) DO UPDATE SET stage='ready',runtime_credential=EXCLUDED.runtime_credential,migration_credential='{}',confirmation_credential='{}'`,
      [f.one.id, envelope],
    );
    const registryRole = `github_registry_${randomUUID().replaceAll('-', '')}`,
      registryPassword = randomUUID();
    await provisionTableRegistry(f.db.platform, {
      capability: 'authoring',
      role: registryRole,
      password: registryPassword,
    });
    t.after(async () => {
      const { Client: DatabaseClient } = require('pg');
      const admin = new DatabaseClient({ connectionString: process.env.TEST_ADMIN_DATABASE_URL });
      try {
        await admin.connect();
        await admin.query(`DROP ROLE IF EXISTS "${registryRole}"`);
      } finally {
        await admin.end();
      }
    });
    const registryUrl = new URL(f.db.connectionString);
    registryUrl.username = registryRole;
    registryUrl.password = registryPassword;
    let child, dispatcher;
    let workerOutput = '';
    const env = {
      PATH: process.env.PATH,
      HOME: process.env.HOME,
      TEMPORAL_ADDRESS: process.env.TASK_TEST_TEMPORAL_ADDRESS,
      TEMPORAL_TASK_QUEUE: taskQueue,
      WORKSPACE_STORAGE_CAPABILITY: 'isolated-v1',
      WORKSPACE_AUTHORING_DATABASE_URL: registryUrl.href,
      WORKSPACE_RUNTIME_KEY_ID: runtimeKey.keyId,
      WORKSPACE_RUNTIME_KEY: runtimeKey.key.toString('hex'),
      WORKSPACE_RUNTIME_REPLICAS: '1',
      WORKSPACE_DATABASE_CONNECTION_BUDGET: '120',
      R2_ENDPOINT: process.env.R2_ENDPOINT,
      R2_ACCESS_KEY_ID: process.env.R2_ACCESS_KEY_ID,
      R2_SECRET_ACCESS_KEY: process.env.R2_SECRET_ACCESS_KEY,
      R2_SOUL_BUCKET: process.env.R2_SOUL_BUCKET,
      TEST_PROVIDER_ORIGIN: `http://127.0.0.1:${server.address().port}`,
      MODEL_CATALOG: modelCatalogOf(['claude-opus']),
      ANTHROPIC_API_KEY: 'synthetic-model-key',
      INTEGRATION_CREDENTIAL_KEY_ID: 'test',
      INTEGRATION_CREDENTIAL_KEY: f.keyring.keys.test,
      GITHUB_OAUTH_CLIENT_ID: f.configuration.clientId,
      GITHUB_OAUTH_CLIENT_SECRET: f.configuration.clientSecret,
      GITHUB_OAUTH_REDIRECT_URI: f.configuration.redirectUri,
    };
    const start = async () => {
      child = fork(fileURLToPath(new URL('../../../apps/worker/test/github-task-worker.ts', import.meta.url)), [], {
        stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
        env,
      });
      child.stdout.on('data', bytes => {
        workerOutput += bytes;
      });
      child.stderr.on('data', bytes => {
        workerOutput += bytes;
      });
      assert.equal(
        await Promise.race([
          once(child, 'message').then(([message]) => message),
          once(child, 'exit').then(() => 'exited'),
        ]),
        'ready',
      );
    };
    try {
      await start();
      dispatcher = fork(
        fileURLToPath(new URL('../../../apps/api/test/github-dispatch-process.ts', import.meta.url)),
        [],
        { stdio: ['ignore', 'ignore', 'ignore', 'ipc'], env },
      );
      assert.equal(
        await Promise.race([
          once(dispatcher, 'message').then(([message]) => message),
          once(dispatcher, 'exit').then(() => 'exited'),
        ]),
        'ready',
      );
      const wait = async status => {
        for (let attempt = 0; attempt < 600; attempt++) {
          assert.equal(child.exitCode, null, 'Full worker exited');
          assert.equal(child.signalCode, null, 'Full worker stopped');
          assert.equal(dispatcher.exitCode, null, 'API dispatcher exited');
          if ((await f.tasks.read(f.one.id, f.actor.userId, f.task.id)).status === status) return;
          await delay(100);
        }
        assert.fail(`Task did not reach ${status}`);
      };
      await wait('waiting-approval');
      assert.equal((await f.tasks.read(f.one.id, f.actor.userId, f.task.id)).status, 'waiting-approval');
      assert.equal(selections, 2);
      const batch = (await f.batches.list(f.one.id, f.actor.userId, { taskId: f.task.id })).batches[0];
      const stopped = once(child, 'exit');
      child.kill('SIGKILL');
      await stopped;
      await f.decide(f.one.id, f.actor.userId, { taskId: f.task.id }, batch.snapshot.id, {
        digest: batch.digest,
        decision: 'approve',
      });
      await start();
      await wait('completed');
      assert.equal((await f.tasks.read(f.one.id, f.actor.userId, f.task.id)).status, 'completed');
      assert.equal(
        (await f.tasks.history(f.one.id, f.actor.userId, f.task.id)).messages.at(-1).text,
        'The issue was created after your approval.',
      );
      assert.deepEqual(
        effects.map(effect => effect.title),
        ['Task issue'],
      );
      assert.equal(selections, 3);
      const history = await client.workflow.getHandle(`agent-task-v1-${f.one.id}-${f.task.id}`).fetchHistory();
      const historyText = JSON.stringify(history);
      for (const secret of [
        'synthetic-access-token',
        'synthetic-model-key',
        f.configuration.clientSecret,
        'Reviewed body',
      ]) {
        assert.equal(workerOutput.includes(secret), false);
        assert.equal(historyText.includes(secret), false);
      }
    } finally {
      if (dispatcher && dispatcher.exitCode === null && dispatcher.signalCode === null) {
        const stopped = once(dispatcher, 'exit');
        dispatcher.kill('SIGTERM');
        await stopped;
      }
      if (child && child.exitCode === null && child.signalCode === null) {
        const stopped = once(child, 'exit');
        child.kill('SIGTERM');
        await stopped;
      }
      const recovery = client.workflow.getHandle('agent-task-recovery-v1');
      const running = await recovery.describe().catch(() => null);
      if (running?.taskQueue === taskQueue && running.status.name === 'RUNNING') await recovery.terminate();
    }
  },
);
