import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:net';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Client, Connection } from '@temporalio/client';
import { NativeConnection, Worker } from '@temporalio/worker';
import { codeSession, codeSessionSignal } from '../src/code-session-workflows.ts';

const verifiedHead = 'b'.repeat(40);
const answers = {
  'plan-approval': { kind: 'plan-approval', decision: 'approve' },
  'pr-approval': { kind: 'pr-approval', decision: 'open-pr' },
  'merge-approval': { kind: 'merge-approval', decision: 'merge' },
  stuck: { kind: 'stuck', decision: 'stop' },
};

function sessionActivities(options, answer) {
  const seen = { requests: [], drafts: [], merges: [] };
  const requests = new Map();
  let session = {
    stage: 'brainstorm',
    title: 'Fix login',
    summary: null,
    repository: 'octo/site',
    baseBranch: 'main',
    sessionBranch: 'tulipfarm/fix-login',
    agent: 'claude-code',
    reviewers: [],
    githubAccount: null,
    activeMs: 0,
    budgetMs: 3_600_000,
    openPullRequests: false,
    openAsDraft: true,
    pullRequestNumber: null,
    pullRequestUrl: null,
  };
  return {
    seen,
    stage: () => session.stage,
    activities: {
      loadCodeSession: async () => session,
      advanceCodeSession: async (_workspaceId, _sessionId, { stage, summary, pullRequestNumber, pullRequestUrl }) => {
        session = {
          ...session,
          stage,
          ...(summary === undefined ? {} : { summary }),
          ...(pullRequestNumber === undefined ? {} : { pullRequestNumber }),
          ...(pullRequestUrl === undefined ? {} : { pullRequestUrl }),
        };
        return session;
      },
      runCodeSessionStage: async (_workspaceId, _sessionId, stage) => ({
        activeMs: 0,
        ...(stage === 'verify' ? { headSha: verifiedHead } : {}),
        outcome:
          stage === 'brainstorm' || stage === 'plan'
            ? { kind: 'plan', title: 'Fix login', summary: 'Fix it', markdown: '# Fix it' }
            : { kind: 'done', summary: 'Done', changedFiles: [], checks: [], screenshots: [] },
      }),
      openCodeSessionInboxRequest: async (_workspaceId, _sessionId, payload) => {
        seen.requests.push(payload.kind);
        const request = {
          id: randomUUID(),
          decisionDigest: 'd'.repeat(64),
          payload: payload.kind === 'merge-approval' ? { ...payload, headSha: 'a'.repeat(40) } : payload,
          answer: null,
        };
        requests.set(request.id, request);
        await answer(request.id, options[payload.kind] ?? answers[payload.kind]);
        return request;
      },
      readCodeSessionRequestState: async (_workspaceId, _sessionId, id) => ({
        stage: session.stage,
        request: requests.get(id) ?? null,
      }),
      openCodeSessionPullRequest: async (_workspaceId, _sessionId, draft) => {
        seen.drafts.push(draft);
        return { status: 'opened', number: 7, url: 'https://github.com/octo/site/pull/7' };
      },
      runCodeSessionReviews: async () => ({ verdicts: [], approved: true, activeMs: 0 }),
      codeSessionAutoMode: async () => options.auto(session.stage),
      mergeCodeSessionPullRequest: async (_workspaceId, _sessionId, approval) => {
        seen.merges.push(approval.auto ? `auto:${approval.headSha === verifiedHead}` : typeof approval);
        const status = approval.auto ? (options.merge ?? 'merged') : 'merged';
        return { status, message: status };
      },
    },
  };
}

test('a coding session asks at each step only while the workspace asks', { timeout: 120_000 }, async t => {
  assert.ok(process.env.TEST_TEMPORAL_CLI);
  const reservation = createServer().listen(0, '127.0.0.1');
  await once(reservation, 'listening');
  const { port } = reservation.address();
  await new Promise(resolve => reservation.close(resolve));
  const temporal = spawn(
    process.env.TEST_TEMPORAL_CLI,
    ['server', 'start-dev', '--ip', '127.0.0.1', '--port', String(port), '--headless', '--log-level', 'error'],
    { stdio: 'ignore' },
  );
  t.after(() => temporal.kill());
  const address = `127.0.0.1:${port}`;
  let connection;
  for (let attempt = 0; !connection && attempt < 100; attempt += 1) {
    connection = await Connection.connect({ address, connectTimeout: '1 second' }).catch(() => undefined);
    if (!connection) await new Promise(resolve => setTimeout(resolve, 100));
  }
  assert.ok(connection);
  const native = await NativeConnection.connect({ address });
  t.after(async () => {
    await connection.close();
    await native.close();
  });

  const run = async options => {
    const taskQueue = randomUUID();
    const client = new Client({ connection });
    const fake = sessionActivities(options, (requestId, answer) =>
      client.workflow.getHandle(taskQueue).signal(codeSessionSignal, { kind: 'answer', requestId, answer }),
    );
    const worker = await Worker.create({
      connection: native,
      taskQueue,
      workflowsPath: fileURLToPath(new URL('../src/code-session-workflows.ts', import.meta.url)),
      activities: fake.activities,
    });
    await worker.runUntil(async () => {
      await client.workflow.execute(codeSession, {
        taskQueue,
        workflowId: taskQueue,
        args: [{ workspaceId: randomUUID(), sessionId: randomUUID() }],
        workflowExecutionTimeout: '60 seconds',
      });
    });
    return { ...fake.seen, stage: fake.stage() };
  };

  await t.test('Auto plans, opens a ready pull request and merges without a request', async () => {
    assert.deepEqual(await run({ auto: () => true }), {
      requests: [],
      drafts: [false],
      merges: ['auto:true'],
      stage: 'merged',
    });
  });
  await t.test('Ask waits for the plan, the pull request and the merge', async () => {
    assert.deepEqual(await run({ auto: () => false }), {
      requests: ['plan-approval', 'pr-approval', 'merge-approval'],
      drafts: [true],
      merges: ['object'],
      stage: 'merged',
    });
  });
  await t.test('switching to Ask during a session makes the merge ask', async () => {
    assert.deepEqual(await run({ auto: stage => stage !== 'awaiting-merge-approval' }), {
      requests: ['merge-approval'],
      drafts: [false],
      merges: ['object'],
      stage: 'merged',
    });
  });
  await t.test('Auto stops and asks for help after three conflicts', async () => {
    assert.deepEqual(await run({ auto: () => true, merge: 'conflict' }), {
      requests: ['stuck'],
      drafts: [false],
      merges: ['auto:true', 'auto:true', 'auto:true'],
      stage: 'stopped',
    });
  });
  await t.test('Auto asks for the merge after the pull request changed since verification', async () => {
    assert.deepEqual(await run({ auto: () => true, merge: 'blocked', stuck: { kind: 'stuck', decision: 'retry' } }), {
      requests: ['stuck', 'merge-approval'],
      drafts: [false],
      merges: ['auto:true', 'object'],
      stage: 'merged',
    });
  });
});
