import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { AccessDenied } from '@tulipfarm/access';
import { createWorkspaceRuntime } from '@tulipfarm/workspace-storage/runtime';
import { workspaceTableMigrations } from '@tulipfarm/workspaces/table-migrations';
import { fixture, loadPlatformBaseline } from '../../workspace-storage/test/integration/fixture.ts';
import { savedTaskAgent } from './task-fixture.ts';
import { repositoryGrants } from '../src/repository-grants.ts';
import { createAgentTasks } from '../src/tasks.ts';
import { createTaskApprovals } from '../src/task-approvals.ts';
import { createAgentExecutor } from '../src/executor.ts';

test('unattended actions require explicit live member, agent revision, account, repository and action consent', async t => {
  const db = await fixture();
  let runtime;
  t.after(async () => {
    await runtime?.close();
    await db.close();
  });
  await loadPlatformBaseline(db.platform);
  const w = await db.create(await workspaceTableMigrations());
  runtime = createWorkspaceRuntime({
    replicaCount: 1,
    reservedConnections: 2,
    databaseConnectionBudget: 20,
    resolveCredential: async id => ({ workspaceId: id, generation: 1, connectionString: db.login(w) }),
  });
  const agent = await savedTaskAgent(db, w, runtime, w.userId, w.membershipId, [], ['coding.run']);
  const grants = repositoryGrants(runtime);
  const target = { agentId: agent.agentId, revision: agent.revision, repositoryId: '42', identityId: '81' };
  const allowed = (action, scope = target) => grants.allowed(w.id, w.userId, scope, action);
  assert.equal(await allowed('repair'), false);
  await grants.replace(w.id, w.userId, target, ['repair']);
  assert.equal(await allowed('repair'), true);
  assert.equal(await allowed('merge'), false);
  assert.equal(await allowed('repair', { ...target, repositoryId: '43' }), false);
  assert.equal(await allowed('repair', { ...target, identityId: '82' }), false);
  const actor = { kind: 'human' as const, userId: w.userId, membershipId: w.membershipId };
  const executor = createAgentExecutor({ runtime });
  await executor.configure(w.id, actor, {
    agentId: agent.agentId,
    version: 0,
    enabled: true,
    teamIds: [agent.teamId],
    limits: [],
  });
  const task = await createAgentTasks(runtime).start(w.id, w.userId, {
    requestId: randomUUID(),
    agentId: agent.agentId,
    scope: [],
    text: 'Ship the fix.',
  });
  const { runId } = await createTaskApprovals(runtime).bindRun(w.id, w.userId, task.id, { generation: 0 });
  const callId = randomUUID();
  await executor.queueCall(w.id, actor, {
    runId,
    callId,
    sequence: 0,
    call: { tool: 'coding.run', repository: 'octocat/hello', task: 'Fix bug', agent: 'copilot' },
  });
  const binding = { taskId: task.id, generation: 0, runId, callId, repositoryId: 42, identityId: '81' };
  const check = (changes = {}) => grants.allowedForTask(w.id, actor, { ...binding, action: 'repair', ...changes });
  assert.equal(await check(), false);
  const table = name => `"${w.names.schema}".${name}`;
  await db.platform.query(`UPDATE ${table('tf_agent_runs')} SET status='waiting' WHERE id=$1`, [runId]);
  await db.platform.query(`UPDATE ${table('tf_agent_tool_calls')} SET status='waiting' WHERE id=$1`, [callId]);
  assert.equal(await check(), true);
  for (const change of [
    { taskId: randomUUID() },
    { runId: randomUUID() },
    { callId: randomUUID() },
    { generation: 1 },
    { repositoryId: 43 },
    { identityId: '82' },
    { action: 'merge' },
  ])
    assert.equal(await check(change), false);

  const headSha = 'a'.repeat(40);
  const mergeSha = 'b'.repeat(40);
  const pull = { id: 123, number: 7, base: { repo: { id: 42 } }, head: { sha: headSha } };
  const open = { ...pull, state: 'open', draft: false, merged: false, mergeable: true, mergeable_state: 'clean' };
  const merged = { ...pull, state: 'closed', merged: true, merge_commit_sha: mergeSha };
  const writes = [];
  let claimed = false;
  const provider = {
    readRepository: async () => ({ id: 42, allow_squash_merge: true }),
    readPull: async () => open,
    claimOnce: async () => {
      if (claimed) return false;
      claimed = true;
      return true;
    },
    merge: async body => {
      writes.push(body);
      throw new Error('response lost');
    },
  };
  const merge = (changes = {}) =>
    grants.mergeForTask(
      w.id,
      actor,
      { ...binding, pullRequestId: 123, number: 7, headSha },
      { ...provider, ...changes },
    );
  assert.equal((await merge()).status, 'blocked');
  await grants.replace(w.id, actor, target, ['repair', 'merge']);
  assert.equal((await merge({ readRepository: async () => ({ id: 42 }) })).status, 'blocked');
  assert.equal((await merge({ readPull: async () => ({ ...open, head: { sha: mergeSha } }) })).status, 'blocked');
  assert.equal((await merge({ readPull: async () => ({ ...open, mergeable_state: 'blocked' }) })).status, 'blocked');
  assert.equal(claimed, false);
  assert.equal((await merge()).status, 'uncertain');
  assert.equal((await merge()).status, 'uncertain');
  assert.deepEqual(await merge({ readPull: async () => merged }), { status: 'merged', headSha, mergeSha });
  assert.deepEqual(writes, [{ sha: headSha, merge_method: 'squash' }]);
  claimed = false;
  assert.equal((await merge({ merge: async () => ({ merged: true, sha: mergeSha }) })).status, 'uncertain');
  claimed = false;
  let reads = 0;
  assert.deepEqual(await merge({ readPull: async () => (++reads === 1 ? open : merged) }), {
    status: 'merged',
    headSha,
    mergeSha,
  });
  await grants.replace(w.id, w.userId, target, []);
  assert.equal(await check(), false);
  assert.equal(await allowed('repair'), false);
  await grants.replace(w.id, w.userId, target, ['repair']);
  await agent.activate();
  assert.equal(await check(), false);
  assert.equal(await allowed('repair'), false);
  await assert.rejects(grants.replace(w.id, w.userId, target, ['merge']), AccessDenied);
});
