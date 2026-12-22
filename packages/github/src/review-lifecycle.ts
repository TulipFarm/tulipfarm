import { z } from 'zod';
import { githubBatchInputSchema, GitHubBatchError, type GitHubWrite } from './batch-contracts.ts';
import { filePathSchema } from './file-contracts.ts';

type Review = Extract<GitHubWrite, { kind: 'pull.review' }>;
type Comment = NonNullable<Review['comments']>[number];
export type IndependentReviewInput = {
  target: Omit<Review, 'kind' | 'event' | 'body' | 'comments' | 'reviewerId'>;
  authorId: string;
  reviewerId: string;
  reviewedHeads: readonly string[];
  reply?: { id: number; replyToId: number; body: string };
  answeredReplies?: readonly number[];
  findings: readonly {
    batchId: string;
    ordinal: number;
    commentId: number;
    threadId: string;
    resolved: boolean;
    comment: Comment;
  }[];
};

const assessment = z.strictObject({
  headSha: z.string(),
  verdict: z.enum(['APPROVE', 'REQUEST_CHANGES', 'COMMENT']),
  body: z.string().trim().min(1),
  comments: z
    .array(
      z.strictObject({
        path: filePathSchema,
        line: z.number().int().positive(),
        side: z.enum(['LEFT', 'RIGHT']),
        body: z.string().trim().min(1).max(4000),
      }),
    )
    .max(30)
    .default([]),
  decisions: z.array(
    z.strictObject({
      commentId: z.number().int().positive(),
      fixed: z.boolean(),
      reply: z.string().trim().min(1).max(4000).optional(),
    }),
  ),
});

function fingerprint(comment: Comment) {
  return JSON.stringify([comment.path, comment.side, comment.line, comment.body.trim().replace(/\s+/g, ' ')]);
}

export async function planIndependentReview(
  input: IndependentReviewInput,
  assess: (input: IndependentReviewInput) => Promise<unknown>,
) {
  const { target, reviewerId, reply } = input;
  if (!/^[1-9]\d*$/.test(input.authorId) || !/^[1-9]\d*$/.test(reviewerId) || input.authorId === reviewerId)
    throw new GitHubBatchError('batch-conflict');
  const findings = reply ? input.findings.filter(item => item.commentId === reply.replyToId) : input.findings;
  if (
    reply ? !findings.length || input.answeredReplies?.includes(reply.id) : input.reviewedHeads.includes(target.headSha)
  )
    return null;
  const decision = assessment.parse(await assess(structuredClone({ ...input, findings })));
  const byId = new Map(decision.decisions.map(item => [item.commentId, item]));
  if (
    target.headSha !== decision.headSha ||
    byId.size !== findings.length ||
    byId.size !== decision.decisions.length ||
    new Set(findings.map(item => item.commentId)).size !== findings.length
  )
    throw new GitHubBatchError('batch-conflict');
  const seen = new Set(findings.map(item => fingerprint(item.comment)));
  const comments = decision.comments.filter(comment => {
    const key = fingerprint(comment);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  if (decision.verdict === 'APPROVE' && (decision.comments.length || decision.decisions.some(item => !item.fixed)))
    throw new GitHubBatchError('batch-conflict');
  const actions: GitHubWrite[] = [];
  for (const { commentId, threadId, batchId, ordinal, resolved } of findings) {
    const item = byId.get(commentId);
    if (!item) throw new GitHubBatchError('batch-conflict');
    const thread = { ...target, reviewerId, commentId, threadId, batchId, ordinal };
    if (reply && !item.reply) throw new GitHubBatchError('batch-conflict');
    if (item.reply)
      actions.push({ ...thread, kind: 'pull.thread-reply', body: item.reply, ...(reply ? { replyId: reply.id } : {}) });
    if (resolved !== item.fixed)
      actions.push({ ...thread, kind: item.fixed ? 'pull.thread-resolve' : 'pull.thread-reopen' });
  }
  if (!reply)
    actions.push({
      ...target,
      reviewerId,
      kind: 'pull.review',
      event: decision.verdict,
      body: decision.body,
      ...(comments.length ? { comments } : {}),
    });
  return githubBatchInputSchema.parse({ actions });
}
