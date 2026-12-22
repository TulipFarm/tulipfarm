import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import test from 'node:test';
import { taskCodingRunResultSchema } from '@tulipfarm/agents/coding-run-contracts';
import { TokenPlanError } from '@tulipfarm/integrations/token-plans';
import { codingRunServices, taskCodingRunResult, shippingDecision, humanShippingDecision } from '../src/coding-runs.ts';
import { executeSubscribedReview } from '../src/subscribed-review.ts';

test('repairs only use the original base or the pinned fork, never a replacement', async () => {
  const { repairRepository } = await import('../src/coding-runs.ts');
  const pin = { id: 71, fullName: 'ada/app' };
  const head = { id: 71, full_name: 'Ada/app' };
  assert.equal(repairRepository('octo/app', 42, head, pin), 'ada/app');
  assert.equal(repairRepository('octo/app', 42, head), null);
  assert.equal(repairRepository('octo/app', 42, { ...head, id: 72 }, pin), null);
  assert.equal(repairRepository('octo/app', 42, { ...head, full_name: 'eve/app' }, pin), null);
  assert.equal(repairRepository('octo/app', 42, { id: 42, full_name: 'octo/app' }), 'octo/app');
  assert.equal(repairRepository('octo/app', 42, null, pin), null);
});

test('subscribed review pins the CLI, forwards procedures and separately authorizes approval', async () => {
  const headSha = 'a'.repeat(40);
  const target = { owner: 'org', repo: 'app', repositoryId: 42, pullRequestId: 123, pullNumber: 7, headSha };
  const input = { target, reviewerId: '81', authorId: '82', reviewedHeads: [], findings: [] };
  const writes = [];
  let runs = 0;
  const services = {
    allowed: async action => action === 'review',
    run: async job => {
      runs++;
      assert.deepEqual(job.review, { number: 7, headSha });
      assert.match(job.task, /Check invariants/);
      return JSON.stringify({ headSha, verdict: 'APPROVE', body: 'Verified', decisions: [] });
    },
    publish: async batch => writes.push(batch),
  };
  const context = { procedures: ['Check invariants'], baseSha: 'b'.repeat(40) };
  assert.equal(await executeSubscribedReview(input, context, services), 'blocked');
  assert.equal(writes.length, 0);
  assert.equal(await executeSubscribedReview({ ...input, reviewedHeads: [headSha] }, context, services), 'skipped');
  assert.equal(await executeSubscribedReview({ ...input, authorId: '81' }, context, services), 'blocked');
  assert.equal(runs, 1);
  assert.equal(await executeSubscribedReview(input, context, { ...services, allowed: async () => true }), 'published');
  assert.equal(writes[0].actions[0].reviewerId, '81');
  assert.equal(writes[0].actions[0].event, 'APPROVE');
});

test('read-only shipping waits for checks but hands repairs and merges to a person', () => {
  const pull = {
    headRefName: 'feature',
    headRefOid: 'a'.repeat(40),
    state: 'OPEN',
    mergeable: 'MERGEABLE',
    reviewDecision: 'APPROVED',
    mergeStateStatus: 'CLEAN',
    author: { id: 'author' },
    reviewThreads: { nodes: [], pageInfo: { hasNextPage: false } },
    latestOpinionatedReviews: {
      nodes: [{ state: 'APPROVED', author: { id: 'other' }, commit: { oid: 'a'.repeat(40) } }],
      pageInfo: { hasNextPage: false },
    },
    commits: { nodes: [{ commit: { statusCheckRollup: { state: 'SUCCESS' } } }] },
  };
  assert.equal(humanShippingDecision(pull, 'feature', 'merge').status, 'blocked');
  assert.equal(humanShippingDecision(pull, 'feature', 'ready').status, 'ready');
  pull.commits.nodes[0].commit.statusCheckRollup.state = 'PENDING';
  assert.equal(humanShippingDecision(pull, 'feature', 'merge'), null);
  pull.commits.nodes[0].commit.statusCheckRollup.state = 'FAILURE';
  assert.equal(humanShippingDecision(pull, 'feature', 'ready').status, 'blocked');
});

test('ready requires an independent approval of the latest commit and complete review evidence', () => {
  const headRefOid = 'a'.repeat(40);
  const author = { id: 'author' };
  const approval = { author: { id: 'reviewer' }, state: 'APPROVED', commit: { oid: headRefOid } };
  const decide = (nodes, hasNextPage = false, changes = {}) =>
    shippingDecision(
      {
        headRefName: 'feature',
        headRefOid,
        author,
        state: 'OPEN',
        merged: false,
        isDraft: false,
        mergeable: 'MERGEABLE',
        mergeStateStatus: 'CLEAN',
        reviewDecision: 'APPROVED',
        reviewThreads: { nodes: [], pageInfo: { hasNextPage: false } },
        latestOpinionatedReviews: { nodes, pageInfo: { hasNextPage } },
        commits: { nodes: [{ commit: { oid: headRefOid, statusCheckRollup: { state: 'SUCCESS' } } }] },
        ...changes,
      },
      'feature',
      'ready',
    );
  assert.deepEqual(decide([approval]), { status: 'ready' });
  assert.equal(
    decide([approval], false, { reviewThreads: { nodes: [{ isResolved: false }], pageInfo: { hasNextPage: false } } }),
    null,
  );
  assert.equal(decide([approval], false, { reviewThreads: { nodes: [], pageInfo: { hasNextPage: true } } }), null);
  assert.equal(decide([]), null);
  assert.equal(decide([{ ...approval, author }]), null);
  assert.equal(decide([{ ...approval, author: null }]), null);
  assert.equal(decide([{ ...approval, commit: { oid: 'b'.repeat(40) } }]), null);
  assert.equal(decide([approval], true), null);
  assert.equal(decide([approval], false, { author: null }), null);
  assert.equal(decide([approval, { ...approval, author: { id: 'other' }, state: 'CHANGES_REQUESTED' }]), null);
});

test('task settlement distinguishes missing PR evidence from ordinary no-change runs and actual failures', () => {
  const outcome = {
    status: 'completed',
    message: 'Done',
    files: [],
    diff: '',
    diffTruncated: false,
    fullDiff: '',
    pushed: false,
    base: 'main',
  };
  assert.equal(taskCodingRunResult(outcome).status, 'completed');
  const missing = taskCodingRunResultSchema.parse(taskCodingRunResult(outcome, { missingPullRequest: true }));
  assert.equal(missing.status, 'pull-request-failed');
  assert.match(missing.message, /No pull request was opened/);
  assert.equal(
    taskCodingRunResult({ ...outcome, status: 'timed-out' }, { missingPullRequest: true }).status,
    'timed-out',
  );
});

function services(candidates, tokens) {
  const used = [];
  const asked = [];
  return {
    used,
    asked,
    value: codingRunServices(
      {},
      {
        subscriptions: {
          eligible: async (_workspaceId, provider, membershipId, use, preferred) => (
            asked.push([provider, membershipId, use, preferred]),
            candidates
          ),
          markUsed: async (_workspaceId, connectionId) => void used.push(connectionId),
        },
        credentials: () => ({
          accessToken: async (_workspaceId, connectionId) => {
            const token =
              tokens[candidates.find(candidate => candidate.connectionId === connectionId).ownerMembershipId];
            if (token instanceof Error) throw token;
            return token;
          },
          requireReconnect: async () => undefined,
        }),
        github: async () => null,
      },
    ),
  };
}

test('a coding run uses the first eligible plan that gives a token, in the resolver order', async () => {
  const [own, shared] = [randomUUID(), randomUUID()];
  const candidates = [
    { connectionId: 'own', ownerMembershipId: own, models: [], disabled: [] },
    { connectionId: 'shared', ownerMembershipId: shared, models: [], disabled: [] },
  ];
  const member = randomUUID();
  const { value, used, asked } = services(candidates, {
    [own]: new TokenPlanError('claude', 'reconnect-required'),
    [shared]: 'token',
  });
  assert.deepEqual(await value.plan(randomUUID(), member, 'claude', 'own'), {
    connectionId: 'shared',
    ownerMembershipId: shared,
    token: 'token',
  });
  assert.deepEqual(used, ['shared']);
  assert.deepEqual(asked, [['claude', member, 'coding', 'own']]);
  assert.equal(await value.hasPlan(randomUUID(), member, 'claude'), true);
});

test('a coding run has no plan while no plan gives a token', async () => {
  const owner = randomUUID();
  const candidate = { connectionId: 'c', ownerMembershipId: owner, models: [], disabled: [] };
  const signedOut = services([candidate], { [owner]: new TokenPlanError('copilot', 'reconnect-required') });
  assert.equal(await signedOut.value.plan(randomUUID(), randomUUID(), 'copilot'), null);
  assert.deepEqual(signedOut.used, []);
});

test('taskCodingRunResult strips internal git fields so task settlement parses strictly', () => {
  const parsed = taskCodingRunResultSchema.parse(
    taskCodingRunResult({
      status: 'completed',
      exitCode: 0,
      message: 'Reviewed PR.',
      files: [],
      diff: '',
      diffTruncated: false,
      fullDiff: 'diff --git a/a.ts b/a.ts\n',
      base: 'abc123',
      pushed: false,
    }),
  );
  assert.deepEqual(parsed, {
    status: 'completed',
    exitCode: 0,
    message: 'Reviewed PR.',
    files: [],
    diff: '',
    diffTruncated: false,
  });
  const pushFailed = taskCodingRunResultSchema.parse(
    taskCodingRunResult({
      status: 'push-failed',
      exitCode: 0,
      message: 'Push rejected.',
      files: ['a.ts'],
      diff: 'diff',
      diffTruncated: false,
      fullDiff: 'diff',
      base: 'abc123',
      pushed: false,
    }),
  );
  assert.equal(pushFailed.status, 'failed');
  const preservedPushFailed = taskCodingRunResultSchema.parse({
    ...taskCodingRunResult(
      {
        status: 'push-failed',
        exitCode: 0,
        message: 'Push rejected.',
        files: ['a.ts'],
        diff: 'diff',
        diffTruncated: false,
        fullDiff: 'diff',
        base: 'abc123',
        pushed: false,
      },
      { preservePushFailed: true },
    ),
    branch: null,
    pullRequest: null,
  });
  assert.equal(preservedPushFailed.status, 'push-failed');
  const withPr = taskCodingRunResultSchema.parse({
    ...taskCodingRunResult(
      {
        status: 'completed',
        exitCode: 0,
        message: 'Opened PR.',
        files: ['README.md'],
        diff: 'diff',
        diffTruncated: false,
        fullDiff: 'diff',
        base: 'main',
        pushed: true,
      },
      { preservePushFailed: true },
    ),
    branch: 'tulipfarm/claude-code-12345678',
    pullRequest: { number: 42, url: 'https://github.com/octo/awesome/pull/42' },
  });
  assert.equal(withPr.status, 'completed');
  assert.deepEqual(withPr.pullRequest, { number: 42, url: 'https://github.com/octo/awesome/pull/42' });
});
