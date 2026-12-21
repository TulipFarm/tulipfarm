import assert from 'node:assert/strict';
import test from 'node:test';
import { planIndependentReview } from '../dist/batches.js';
import { findingProof, threadWrite } from '../dist/review-threads.js';
import { dispatchGitHubWrite } from '../dist/write-provider.js';

const target = { owner: 'a', repo: 'b', repositoryId: 1, pullNumber: 2, pullRequestId: 3, headSha: 'a'.repeat(40) };
const batchId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const comment = { path: 'x.ts', line: 3, side: 'RIGHT', body: 'Missing guard' };
const review = {
  ...target,
  kind: 'pull.review',
  event: 'REQUEST_CHANGES',
  body: `Guard\n\n<!-- tulipfarm:${batchId}:0 -->`,
  comments: [comment],
};
const result = { id: 4, findingIds: [5] };
const snapshot = { id: batchId, accountId: 'a', generation: 1, actions: [review] };
const prior = { snapshot, actions: [{ ordinal: 0, status: 'succeeded', result }] };
const finding = { batchId, ordinal: 0, commentId: 5, threadId: 'thread' };
const operation = { ...target, ...finding, headSha: 'b'.repeat(40), kind: 'pull.thread-resolve' };

test('only verified inline receipts authorize a later head on the same account', () => {
  for (const change of [{ accountId: 'b' }, { generation: 2 }])
    assert.throws(() => findingProof(operation, { ...snapshot, ...change }, prior));
  for (const change of [{ status: 'unknown' }, { result: { id: 4 } }, { result: { id: 4, findingIds: [6] } }])
    assert.throws(() => findingProof(operation, snapshot, { ...prior, actions: [{ ...prior.actions[0], ...change }] }));
});

test('normal review success records all finding ids or remains uncertain', async () => {
  const run = comments =>
    dispatchGitHubWrite({
      operation: review,
      bindings: [],
      credential: { accessToken: 'token', identity: { id: '7' } },
      authorize: async () => true,
      fetcher: async (_, init) => Response.json(init.method === 'POST' ? { id: 4 } : comments),
    });
  assert.equal((await run([])).status, 'unknown');
  assert.deepEqual(
    (
      await run([
        {
          ...comment,
          id: 5,
          user: { id: 7 },
          original_line: 3,
          original_commit_id: target.headSha,
          pull_request_review_id: 4,
          body: `${comment.body}\n\n<!-- tulipfarm:${batchId}:0:0 -->`,
        },
      ])
    ).result,
    result,
  );
});

test('recheck deduplicates prior findings and requires independent, current verdict', async () => {
  const input = {
    target: { ...target, headSha: operation.headSha },
    reviewerId: '7',
    authorId: '8',
    reviewedHeads: [],
    findings: [{ ...finding, resolved: false, comment }],
  };
  const assess = async () => ({
    headSha: operation.headSha,
    verdict: 'REQUEST_CHANGES',
    body: 'Still missing',
    comments: [comment],
    decisions: [{ commentId: 5, fixed: false }],
  });

  test('a new reply on a reviewed head only answers its own finding once', async () => {
    const input = {
      target,
      reviewerId: '7',
      authorId: '8',
      reviewedHeads: [target.headSha],
      findings: [{ ...finding, resolved: false, comment }],
      reply: { id: 99, replyToId: 5, body: 'Please clarify' },
      answeredReplies: [],
    };
    const plan = await planIndependentReview(input, async () => ({
      headSha: target.headSha,
      verdict: 'COMMENT',
      body: 'Reviewed',
      decisions: [{ commentId: 5, fixed: false, reply: 'Add the guard' }],
    }));
    assert.deepEqual(
      plan.actions.map(action => action.kind),
      ['pull.thread-reply'],
    );
    assert.equal(plan.actions[0].replyId, 99);
    for (const change of [{ answeredReplies: [99] }, { reply: { ...input.reply, replyToId: 10 } }])
      assert.equal(await planIndependentReview({ ...input, ...change }, async () => assert.fail()), null);
  });
  const plan = await planIndependentReview(input, assess);
  assert.equal(plan.actions.length, 1);
  assert.equal(plan.actions[0].comments, undefined);
  assert.equal(
    await planIndependentReview({ ...input, reviewedHeads: [operation.headSha] }, async () => assert.fail()),
    null,
  );
  await assert.rejects(planIndependentReview({ ...input, reviewerId: '8' }, assess));
  await assert.rejects(planIndependentReview(input, async () => ({ ...(await assess()), headSha: target.headSha })));
  const fixed = await planIndependentReview(input, async () => ({
    headSha: operation.headSha,
    verdict: 'APPROVE',
    body: 'Fixed',
    decisions: [{ commentId: 5, fixed: true, reply: 'Verified' }],
  }));
  assert.deepEqual(
    fixed.actions.map(item => item.kind),
    ['pull.thread-reply', 'pull.thread-resolve', 'pull.review'],
  );
});

test('thread writes reject stale or foreign roots; recovery never repeats a mutation or infers reopening', async () => {
  const proof = findingProof(operation, snapshot, prior);
  const root = {
    fullDatabaseId: '5',
    author: { databaseId: 7 },
    originalCommit: { oid: target.headSha },
    pullRequestReview: { fullDatabaseId: '4' },
    replyTo: null,
  };
  const node = {
    id: 'thread',
    isResolved: false,
    viewerCanResolve: true,
    viewerCanReply: true,
    viewerCanUnresolve: true,
    pullRequest: {
      fullDatabaseId: '3',
      headRefOid: operation.headSha,
      repository: { databaseId: 1 },
      author: { databaseId: 8 },
      state: 'OPEN',
    },
    comments: { pageInfo: { hasNextPage: false }, nodes: [root] },
  };
  let mutations = 0;
  const run = (action, data, recover = false) =>
    threadWrite(
      action,
      proof,
      '7',
      async query => {
        if (query.startsWith('mutation')) {
          mutations++;
          return { data: { resolveReviewThread: { thread: { id: 'thread', isResolved: true } } } };
        }
        return { data: { node: data } };
      },
      recover ? undefined : async () => true,
    );
  for (const data of [
    { ...node, pullRequest: { ...node.pullRequest, headRefOid: target.headSha } },
    { ...node, comments: { ...node.comments, nodes: [{ ...root, author: { databaseId: 9 } }] } },
  ])
    assert.equal((await run(operation, data)).status, 'rejected');
  assert.equal(mutations, 0);
  assert.equal((await run(operation, node)).status, 'succeeded');
  assert.equal((await run({ ...operation, kind: 'pull.thread-reopen' }, node, true)).status, 'unknown');
  const reply = { ...operation, kind: 'pull.thread-reply', body: `Verified\n\n<!-- tulipfarm:${batchId}:1 -->` };
  const posted = { fullDatabaseId: '9', body: reply.body, author: root.author, replyTo: { fullDatabaseId: '5' } };
  for (const replies of [[], [posted, posted], [posted]])
    assert.equal(
      (await run(reply, { ...node, comments: { ...node.comments, nodes: [root, ...replies] } }, true)).status,
      replies.length === 1 ? 'succeeded' : 'unknown',
    );
  assert.equal(mutations, 1);
});
