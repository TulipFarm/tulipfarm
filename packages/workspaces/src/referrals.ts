import { randomBytes } from 'node:crypto';
import type { Pool } from 'pg';
import { z } from 'zod';
import { referralProgram } from '@tulipfarm/extensions';
import { referralSchema, type Referral } from './contracts.ts';

type Identity = Pick<Pool, 'query'>;

export async function referralLinkPays(identity: Identity, code: string) {
  const program = referralProgram();
  if (!program) return false;
  return Boolean(
    (
      await identity.query(
        `SELECT 1 FROM app.referral_links l WHERE l.code = $1 AND (
          SELECT count(*) FROM app.referrals r WHERE r.referrer_user_id = l.user_id AND r.reward_status = 'paid'
        ) < $2`,
        [code, program.rewardLimit],
      )
    ).rowCount,
  );
}

async function rewardsEarned(identity: Identity, userId: string) {
  return z.object({ rewards: z.coerce.number().int(), credits: z.coerce.number().int() }).parse(
    (
      await identity.query(
        `SELECT count(*) AS rewards, COALESCE(sum(reward_credits), 0) AS credits
          FROM app.referrals WHERE referrer_user_id = $1 AND reward_status = 'paid'`,
        [userId],
      )
    ).rows[0],
  );
}

export async function referralOffer(identity: Identity, userId: string) {
  const program = referralProgram();
  if (!program || (await rewardsEarned(identity, userId)).rewards >= program.rewardLimit) return null;
  return program;
}

export async function openReferral(
  identity: Identity,
  webOrigin: string,
  workspaceId: string,
  userId: string,
): Promise<Referral> {
  const program = referralProgram();
  if (!program) return null;
  await identity.query(
    'INSERT INTO app.referral_links (code, user_id, workspace_id) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING',
    [randomBytes(12).toString('base64url'), userId, workspaceId],
  );
  const { code } = z
    .object({ code: z.string() })
    .parse(
      (
        await identity.query('SELECT code FROM app.referral_links WHERE user_id = $1 AND workspace_id = $2', [
          userId,
          workspaceId,
        ])
      ).rows[0],
    );
  const earned = await rewardsEarned(identity, userId);
  const url = new URL('/register', webOrigin);
  url.searchParams.set('ref', code);
  return referralSchema.parse({
    url: url.href,
    rewardsEarned: earned.rewards,
    creditsEarned: earned.credits,
    rewardLimit: program.rewardLimit,
    newUserCredits: program.newUserCredits,
    linkReward: program.linkReward,
    teammateReward: program.teammateReward,
  });
}

export async function recordTeammateReferral(
  identity: Identity,
  input: { workspaceId: string; invitationId: string; referrerId: string; userId: string; invitedAt: Date },
) {
  if (!referralProgram()) return;
  await identity.query(
    `INSERT INTO app.referrals (person_key, referred_user_id, referrer_user_id, workspace_id, kind, invitation_id)
    SELECT encode(sha256(convert_to(u.canonical_email, 'UTF8')), 'hex'), u.id, $2, $3, 'teammate', $4
    FROM app.users u WHERE u.id = $1 AND u.created_at > $5 AND u.canonical_email IS NOT NULL
    ON CONFLICT (person_key) DO NOTHING`,
    [input.userId, input.referrerId, input.workspaceId, input.invitationId, input.invitedAt],
  );
}
