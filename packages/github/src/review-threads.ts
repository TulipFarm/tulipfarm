import { z } from 'zod';
import { GitHubBatchError, type BatchSnapshot, type BatchView, type GitHubWrite } from './batch-contracts.ts';
import type { WriteOutcome } from './write-provider.ts';

type Thread = Extract<GitHubWrite, { kind: `pull.thread-${string}` }>;
export const isThread = (action: GitHubWrite): action is Thread => action.kind.startsWith('pull.thread-');
const id = z.number().int().positive();
const receipt = z.object({ id, findingIds: z.array(id) });

export function findingProof(action: Thread, current: BatchSnapshot, prior: BatchView) {
  const review = prior.snapshot.actions[action.ordinal];
  const outcome = prior.actions.find(item => item.ordinal === action.ordinal);
  const parsed = receipt.safeParse(outcome?.result);
  if (
    prior.snapshot.id !== action.batchId ||
    current.accountId !== prior.snapshot.accountId ||
    current.generation !== prior.snapshot.generation ||
    current.membershipId !== prior.snapshot.membershipId ||
    review?.kind !== 'pull.review' ||
    review.repositoryId !== action.repositoryId ||
    review.pullRequestId !== action.pullRequestId ||
    review.pullNumber !== action.pullNumber ||
    outcome?.status !== 'succeeded' ||
    !parsed.success ||
    review.comments?.length !== parsed.data.findingIds.length ||
    !parsed.data.findingIds.includes(action.commentId)
  )
    throw new GitHubBatchError('batch-conflict');
  return { reviewId: parsed.data.id, originalHead: review.headSha, commentId: action.commentId };
}

const actor = 'author { ... on User { databaseId } ... on Bot { databaseId } }';
const commentFields = `fullDatabaseId body ${actor} replyTo { fullDatabaseId }`;
const query = `query OwnedThread($id: ID!) {
  node(id:$id) { ... on PullRequestReviewThread {
    id isResolved resolvedBy { databaseId } viewerCanReply viewerCanResolve viewerCanUnresolve
    pullRequest { fullDatabaseId headRefOid state repository { databaseId } ${actor} }
    comments(first:100) { pageInfo { hasNextPage } nodes {
      ${commentFields} originalCommit { oid } pullRequestReview { fullDatabaseId }
    } }
  } }
}`;
const databaseId = z.union([id, z.string().regex(/^[1-9]\d*$/)]).transform(String);
const author = z.object({ databaseId: id });
const reference = z.object({ fullDatabaseId: databaseId });
const comment = reference.extend({
  author: author.nullish(),
  body: z.string().optional(),
  replyTo: reference.nullable(),
  originalCommit: z.object({ oid: z.string() }).nullish(),
  pullRequestReview: reference.nullish(),
});
const response = z.object({
  errors: z.never().optional(),
  data: z.object({
    node: z.object({
      id: z.string(),
      isResolved: z.boolean(),
      resolvedBy: author.nullish(),
      viewerCanReply: z.boolean(),
      viewerCanResolve: z.boolean(),
      viewerCanUnresolve: z.boolean(),
      pullRequest: reference.extend({ headRefOid: z.string(), state: z.literal('OPEN'), repository: author, author }),
      comments: z.object({ pageInfo: z.object({ hasNextPage: z.literal(false) }), nodes: z.array(comment) }),
    }),
  }),
});

export async function threadWrite(
  action: Thread,
  proof: ReturnType<typeof findingProof> | undefined,
  actorId: string,
  request: (query: string, variables: Record<string, string>) => Promise<unknown>,
  authorize?: () => Promise<boolean>,
): Promise<WriteOutcome> {
  const unknown = { status: 'unknown', result: null } as const;
  const denied = authorize ? ({ status: 'rejected', result: null } as const) : unknown;
  if (!proof || proof.commentId !== action.commentId || (action.reviewerId && actorId !== action.reviewerId))
    return denied;
  const variables = { id: action.threadId };
  const parsed = response.safeParse(await request(query, variables));
  if (!parsed.success) return denied;
  const node = parsed.data.data.node;
  const pull = node.pullRequest;
  const [root, ...replies] = node.comments.nodes;
  if (
    node.id !== action.threadId ||
    pull.headRefOid !== action.headSha ||
    pull.fullDatabaseId !== String(action.pullRequestId) ||
    pull.repository.databaseId !== action.repositoryId ||
    String(pull.author.databaseId) === actorId ||
    !root ||
    root.replyTo ||
    root.fullDatabaseId !== String(action.commentId) ||
    String(root.author?.databaseId) !== actorId ||
    root.originalCommit?.oid !== proof.originalHead ||
    root.pullRequestReview?.fullDatabaseId !== String(proof.reviewId)
  )
    return denied;
  if (action.kind === 'pull.thread-reply') {
    if (
      action.replyId &&
      !replies.some(
        item =>
          item.fullDatabaseId === String(action.replyId) &&
          item.replyTo?.fullDatabaseId === root.fullDatabaseId &&
          item.author &&
          String(item.author.databaseId) !== actorId,
      )
    )
      return denied;
    if (!/\n\n<!-- tulipfarm:[a-f0-9-]+:\d+ -->$/.test(action.body)) return denied;
    const matches = (item: z.infer<typeof comment>) =>
      item.body === action.body &&
      String(item.author?.databaseId) === actorId &&
      item.replyTo?.fullDatabaseId === root.fullDatabaseId;
    const found = replies.filter(matches);
    const success = (item: z.infer<typeof comment>): WriteOutcome => ({
      status: 'succeeded',
      result: { threadId: node.id, replyId: item.fullDatabaseId },
    });
    if (found.length === 1 && found[0]) return success(found[0]);
    if (found.length || !authorize) return unknown;
    if (!node.viewerCanReply || !(await authorize())) return denied;
    const result = await request(
      `mutation Reply($id:ID!, $body:String!) {
      addPullRequestReviewThreadReply(input:{pullRequestReviewThreadId:$id, body:$body}) { comment { ${commentFields} } }
    }`,
      { ...variables, body: action.body },
    );
    const reply = z
      .object({
        errors: z.never().optional(),
        data: z.object({ addPullRequestReviewThreadReply: z.object({ comment }) }),
      })
      .safeParse(result);
    const posted = reply.data?.data.addPullRequestReviewThreadReply.comment;
    return posted && matches(posted) ? success(posted) : unknown;
  }
  const resolve = action.kind === 'pull.thread-resolve';
  const success = { status: 'succeeded', result: { threadId: node.id, resolved: resolve } } as const;
  if (!authorize)
    return resolve && node.isResolved && String(node.resolvedBy?.databaseId) === actorId ? success : unknown;
  if (
    node.isResolved === resolve ||
    !(resolve ? node.viewerCanResolve : node.viewerCanUnresolve) ||
    !(await authorize())
  )
    return denied;
  const field = resolve ? 'resolveReviewThread' : 'unresolveReviewThread';
  const result = await request(
    `mutation SetResolution($id:ID!) { ${field}(input:{threadId:$id}) { thread { id isResolved } } }`,
    variables,
  );
  const payload = z.object({ thread: z.object({ id: z.literal(node.id), isResolved: z.literal(resolve) }) });
  return z.object({ errors: z.never().optional(), data: z.object({ [field]: payload }) }).safeParse(result).success
    ? success
    : unknown;
}
