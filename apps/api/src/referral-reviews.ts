import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import { z } from 'zod';
import { referralReviewer, type ReferralReviewOutcome } from '@tulipfarm/extensions';

const bodyLimit = 256 * 1024;
const failure = { type: 'object', properties: { error: { type: 'string' } }, required: ['error'] };
const statusSchema = z.object({ status: z.string() });

async function decide(
  identity: Pick<Pool, 'query'>,
  input: { referralId: string; decision: 'approved' | 'declined'; reviewer: string },
): Promise<ReferralReviewOutcome> {
  if (!z.uuid().safeParse(input.referralId).success) return { recorded: false, status: null };
  const updated = await identity.query(
    `UPDATE app.referrals SET reward_status = $2, reviewed_at = now(), reviewed_by = $3
     WHERE id = $1 AND reward_status = 'review'`,
    [input.referralId, input.decision, input.reviewer],
  );
  if (updated.rowCount) return { recorded: true, status: input.decision };
  const { rows } = await identity.query('SELECT reward_status AS status FROM app.referrals WHERE id = $1', [
    input.referralId,
  ]);
  return { recorded: false, status: rows[0] ? statusSchema.parse(rows[0]).status : null };
}

export function registerReferralReviews(app: FastifyInstance, identity: Pick<Pool, 'query'>) {
  app.register(async routes => {
    routes.addContentTypeParser(
      'application/x-www-form-urlencoded',
      { parseAs: 'buffer', bodyLimit },
      (_request, body, done) => done(null, body),
    );
    routes.post(
      '/referral-reviews',
      {
        bodyLimit,
        schema: {
          operationId: 'receiveReferralReviewV1',
          summary: 'Record a signed decision to approve or decline a referral reward',
          tags: ['Workspace settings'],
          response: {
            200: { type: 'object', properties: {} },
            400: failure,
            401: failure,
            413: failure,
            415: failure,
            503: failure,
          },
        },
      },
      async (request, reply) => {
        const reviewer = referralReviewer();
        if (!reviewer) return reply.code(503).send({ error: 'referral-reviews-disabled' });
        if (!Buffer.isBuffer(request.body)) return reply.code(400).send({ error: 'invalid-request' });
        const review = await reviewer.read({ body: request.body, headers: request.headers });
        if (review.kind === 'unsigned') return reply.code(401).send({ error: 'signature-invalid' });
        if (review.kind === 'ignored') return reply.send({});
        let outcome: ReferralReviewOutcome;
        try {
          outcome = await decide(identity, review);
        } catch (error) {
          request.log.error({ err: error }, 'referral decision was not recorded');
          return reply.code(503).send({ error: 'referral-review-unavailable' });
        }
        reply.send({});
        try {
          await review.finish(outcome);
        } catch (error) {
          request.log.error({ err: error, referralId: review.referralId }, 'referral decision was not shown');
        }
        return reply;
      },
    );
  });
}
