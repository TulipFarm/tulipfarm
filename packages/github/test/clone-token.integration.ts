import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { AccessDenied } from '@tulipfarm/access';
import { createGitHubReads } from '@tulipfarm/github/reads';
import { createConversations } from '../../conversations/dist/index.js';
import { savedTaskAgent } from '../../agents/test/task-fixture.ts';
import { createAgentTasks } from '../../agents/dist/tasks.js';
import { createTaskApprovals } from '../../agents/dist/task-approvals.js';
import { createAgentExecutor, settleTaskCodingRun } from '../../agents/dist/executor.js';
import { githubFixture } from './fixture.ts';

test('an approved coding run gets its clone token while its turn waits on it', async t => {
  const f = await githubFixture();
  try {
    const actor = { kind: 'human', ...f.member };
    const store = createConversations(f.runtime);
    const conversationId = randomUUID();
    await store.create(f.one.id, actor.userId, { chatId: conversationId, commandId: randomUUID() });
    const accountId = await f.connect();
    let requests = 0;
    let failure = false;
    let denied = false;
    let actionsRunId = 91;
    const jobs = [];
    const check = {
      conclusion: 'FAILURE',
      detailsUrl: 'https://github.com/octocat/hello/actions/runs/91/job/81',
      checkSuite: { app: { slug: 'github-actions' }, commit: { oid: 'a'.repeat(40) } },
    };
    const reads = createGitHubReads({
      runtime: f.runtime,
      accounts: f.service,
      fetcher: async url => {
        if (new URL(url).pathname !== '/graphql') {
          jobs.push(new URL(url).pathname);
          if (new URL(url).pathname.endsWith('/jobs/81'))
            return Response.json({
              id: 81,
              run_id: actionsRunId,
              head_sha: 'a'.repeat(40),
              status: 'completed',
              conclusion: 'failure',
            });
          return denied
            ? new Response(null, { status: 403 })
            : new Response('x'.repeat(70000) + '\nAssertionError: expected valid result\nTOKEN=never-print-this');
        }
        requests++;
        return Response.json({
          data: {
            target: {
              nameWithOwner: 'octocat/hello',
              pullRequest: {
                number: 7,
                fullDatabaseId: '5000000001',
                author: null,
                latestOpinionatedReviews: null,
                repository: { databaseId: 42 },
                headRefOid: 'a'.repeat(40),
                headRefName: 'feature',
                baseRefName: 'main',
                state: failure ? 'OPEN' : 'MERGED',
                merged: !failure,
                mergedAt: failure ? null : '2026-01-02T00:00:00Z',
                mergeCommit: failure ? null : { oid: 'b'.repeat(40) },
                isDraft: false,
                mergeable: 'UNKNOWN',
                mergeStateStatus: 'UNKNOWN',
                reviewDecision: null,
                commits: {
                  nodes: [
                    {
                      commit: {
                        oid: 'a'.repeat(40),
                        statusCheckRollup: failure
                          ? {
                              state: 'FAILURE',
                              contexts: {
                                nodes: [
                                  { ...check, checkSuite: { ...check.checkSuite, app: { slug: 'external' } } },
                                  { ...check, checkSuite: { ...check.checkSuite, commit: { oid: 'b'.repeat(40) } } },
                                  { ...check, detailsUrl: check.detailsUrl.replace('hello', 'other') },
                                  check,
                                  check,
                                ],
                              },
                            }
                          : null,
                      },
                    },
                  ],
                },
              },
            },
          },
        });
      },
    });
    await reads.select(f.one.id, actor.userId, conversationId, { accountId, expectedVersion: 0 });
    const { turnId } = await store.send(f.one.id, actor.userId, conversationId, {
      commandId: randomUUID(),
      messageId: randomUUID(),
      model: 'claude-sonnet',
      parts: [{ kind: 'text', text: 'Fix the README.' }],
    });
    await f.db.platform.query(`UPDATE ${f.table('tf_conversation_turns')} SET status='waiting' WHERE id=$1`, [turnId]);
    const runId = randomUUID();
    await f.db.platform.query(
      `INSERT INTO ${f.table('tf_coding_runs')} (id,membership_id,user_id,conversation_id,turn_id,generation,agent,repository,task,plan_owner_membership_id,digest,expires_at)
       VALUES ($1,$2,$3,$4,$5,0,'claude-code','octocat/hello','Fix the README.',$2,$6,clock_timestamp()+interval '1 day')`,
      [runId, actor.membershipId, actor.userId, conversationId, turnId, 'a'.repeat(64)],
    );
    const origin = { conversationId, turnId, runId };
    const shipping = () => reads.codingShipping(f.one.id, actor, origin);
    const setRun = (sets, where = '') =>
      f.db.platform.query(`UPDATE ${f.table('tf_coding_runs')} SET ${sets} WHERE id=$1 ${where}`, [runId]);

    await t.test('a waiting turn without a run is refused', async () => {
      await assert.rejects(reads.cloneToken(f.one.id, actor, { conversationId, turnId }), AccessDenied);
    });
    await t.test('an undecided run is refused', async () => {
      await assert.rejects(reads.cloneToken(f.one.id, actor, origin), AccessDenied);
    });
    await t.test('the approved run, once running, gets the token', async () => {
      await setRun(
        `decision='approved',decision_command_id=gen_random_uuid(),decided_at=clock_timestamp(),status='running',started_at=clock_timestamp(),deadline_at=clock_timestamp()+interval '1 hour'`,
      );
      const result = await reads.cloneToken(f.one.id, actor, origin);
      assert.deepEqual(result, { token: 'synthetic-access-token', login: 'person-123' });
    });
    await t.test('a run of another turn is refused', async () => {
      await assert.rejects(reads.cloneToken(f.one.id, actor, { ...origin, turnId: randomUUID() }), AccessDenied);
    });
    await t.test('only an approved checkpoint can read the exact PR while the turn waits', async () => {
      await assert.rejects(shipping());
      assert.equal(requests, 0);
      await setRun(
        `pull_request=true,completion='merge',github_login='person-123',pull_checkpoint='{"pullRequest":{"number":7,"repositoryId":42,"pullRequestId":5000000001,"headSha":"${'a'.repeat(40)}"}}'`,
      );
      const pull = await shipping();
      assert.equal(pull.mergeCommit.oid, 'b'.repeat(40));
      assert.equal(requests, 1);
      failure = true;
      const failed = await shipping();
      assert.deepEqual(jobs, ['/repos/octocat/hello/actions/jobs/81', '/repos/octocat/hello/actions/jobs/81/logs']);
      assert.match(failed.failures[0].summary, /AssertionError/);
      assert.doesNotMatch(JSON.stringify(failed.failures), /never-print-this/);
      denied = true;
      assert.equal((await shipping()).failures[0].status, 'read-forbidden');
      actionsRunId = 92;
      assert.deepEqual((await shipping()).failures, []);
      assert.equal(jobs.length, 5);
      assert.equal(requests, 4);
      requests = 1;
      await setRun(`pull_checkpoint=jsonb_set(pull_checkpoint,'{pullRequest,repositoryId}','43')`);
      await assert.rejects(shipping(), AccessDenied);
      assert.equal(jobs.length, 5);
      assert.equal(requests, 2);
      await setRun(`github_login='different'`);
      await assert.rejects(shipping());
      assert.equal(requests, 2);
    });
    await t.test('a finished run is refused', async () => {
      await setRun(`status='interrupted',finished_at=clock_timestamp()`);
      await assert.rejects(reads.cloneToken(f.one.id, actor, origin), AccessDenied);
      await assert.rejects(shipping());
      assert.equal(requests, 2);
    });
  } finally {
    await f.close();
  }
});

test('an active code session gets its clone token and refuses terminal or foreign sessions', async t => {
  const f = await githubFixture();
  try {
    const actor = { kind: 'human', ...f.member };
    await f.connect();
    const reads = createGitHubReads({
      runtime: f.runtime,
      accounts: f.service,
      fetcher: async () => Response.json({}),
    });
    const sessionId = randomUUID();
    await f.db.platform.query(
      `INSERT INTO ${f.table('tf_code_sessions')} (id, owner_membership_id, title, request, agent, repository, base_branch, session_branch, stage, reviewers, open_pull_requests, open_as_draft, budget_ms, workflow_id)
       VALUES ($1,$2,'Fix border','Change border to purple','copilot','octocat/hello','main','tulipfarm/fix-border','brainstorm','[]'::jsonb,true,false,14400000,$3)`,
      [sessionId, actor.membershipId, `code-session-${sessionId}`],
    );

    await t.test('an active code session gets the token even without a conversation origin', async () => {
      const result = await reads.codeSessionToken(f.one.id, actor, sessionId);
      assert.deepEqual(result, { token: 'synthetic-access-token', login: 'person-123' });
    });

    await t.test('an unknown session is refused', async () => {
      await assert.rejects(reads.codeSessionToken(f.one.id, actor, randomUUID()), AccessDenied);
    });

    await t.test('a terminal code session is refused', async () => {
      await f.db.platform.query(`UPDATE ${f.table('tf_code_sessions')} SET stage='failed' WHERE id=$1`, [sessionId]);
      await assert.rejects(reads.codeSessionToken(f.one.id, actor, sessionId), AccessDenied);
    });
  } finally {
    await f.close();
  }
});

test('a waiting task coding.run gets its clone token and refuses non-waiting or mismatched calls', async t => {
  const f = await githubFixture();
  try {
    const actor = { kind: 'human', ...f.member };
    await f.connect();
    let requests = 0;
    const reads = createGitHubReads({
      runtime: f.runtime,
      accounts: f.service,
      fetcher: async () => {
        requests++;
        return Response.json({
          data: {
            target: {
              nameWithOwner: 'octocat/hello',
              pullRequest: {
                number: 7,
                fullDatabaseId: '5000000001',
                author: null,
                latestOpinionatedReviews: null,
                repository: { databaseId: 42 },
                headRefOid: 'a'.repeat(40),
                headRefName: 'feature',
                baseRefName: 'main',
                state: 'MERGED',
                merged: true,
                mergedAt: '2026-01-02T00:00:00Z',
                mergeCommit: { oid: 'b'.repeat(40) },
                isDraft: false,
                mergeable: 'UNKNOWN',
                mergeStateStatus: 'UNKNOWN',
                reviewDecision: null,
                commits: { nodes: [{ commit: { oid: 'a'.repeat(40), statusCheckRollup: null } }] },
              },
            },
          },
        });
      },
    });
    const agent = await savedTaskAgent(
      f.db,
      f.one,
      f.runtime,
      actor.userId,
      actor.membershipId,
      [],
      ['coding.run', 'github.personal.read'],
    );
    const executor = createAgentExecutor({ runtime: f.runtime });
    await executor.configure(
      f.one.id,
      { kind: 'human', userId: f.one.userId, membershipId: f.one.membershipId },
      { agentId: agent.agentId, version: 0, enabled: true, teamIds: [agent.teamId], limits: [] },
    );
    const task = await createAgentTasks(f.runtime).start(f.one.id, actor.userId, {
      requestId: randomUUID(),
      agentId: agent.agentId,
      scope: [],
      text: 'Review the pull request.',
    });
    const run = await createTaskApprovals(f.runtime).bindRun(f.one.id, actor.userId, task.id, { generation: 0 });
    const callId = randomUUID();
    await executor.queueCall(f.one.id, actor, {
      runId: run.runId,
      callId,
      sequence: 0,
      call: {
        tool: 'coding.run',
        repository: 'octocat/hello',
        task: 'Review PR',
        agent: 'copilot',
        pullRequest: true,
        completion: 'merge',
      },
    });
    await f.db.platform.query(`UPDATE ${f.table('tf_agent_tool_calls')} SET status='waiting' WHERE id=$1`, [callId]);

    const origin = { taskId: task.id, runId: run.runId, callId };
    const shipping = (change = {}) =>
      reads.taskCodingShipping(f.one.id, actor, {
        ...origin,
        generation: 0,
        login: 'person-123',
        number: 7,
        repositoryId: 42,
        pullRequestId: 5000000001,
        headSha: 'a'.repeat(40),
        ...change,
      });
    await t.test('only a current waiting coding call can resume its shipping read', async () => {
      assert.equal((await shipping()).mergeCommit.oid, 'b'.repeat(40));
      await assert.rejects(shipping({ generation: 1 }));
      await assert.rejects(shipping({ callId: randomUUID() }));
      await assert.rejects(shipping({ login: 'other' }));
      assert.equal(requests, 1);
      await assert.rejects(shipping({ pullRequestId: 5000000002 }), AccessDenied);
      assert.equal(requests, 2);
    });
    await t.test('a waiting task coding.run gets the clone token', async () => {
      const result = await reads.cloneToken(f.one.id, actor, origin);
      assert.deepEqual(result, { token: 'synthetic-access-token', login: 'person-123' });
    });
    await t.test('a mismatched callId is refused', async () => {
      await assert.rejects(reads.cloneToken(f.one.id, actor, { ...origin, callId: randomUUID() }), AccessDenied);
    });
    await t.test('a completed tool call is refused', async () => {
      const settle = () =>
        settleTaskCodingRun(f.runtime, {
          workspaceId: f.one.id,
          ...origin,
          result: {
            status: 'failed',
            message: 'PR closed without merging.',
            files: [],
            diff: '',
            diffTruncated: false,
          },
        });
      await f.db.platform.query(`UPDATE ${f.table('tf_agent_tasks')} SET generation=1 WHERE id=$1`, [task.id]);
      assert.equal(await settle(), false);
      await f.db.platform.query(
        `UPDATE ${f.table('tf_agent_tasks')} SET generation=0,status='waiting-approval' WHERE id=$1`,
        [task.id],
      );
      assert.equal(await settle(), true);
      assert.equal(await settle(), false);
      assert.equal((await createAgentTasks(f.runtime).read(f.one.id, actor.userId, task.id)).status, 'pending');
      await assert.rejects(reads.cloneToken(f.one.id, actor, origin), AccessDenied);
      await assert.rejects(shipping());
      assert.equal(requests, 2);
    });
  } finally {
    await f.close();
  }
});
