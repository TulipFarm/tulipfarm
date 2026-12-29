import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import Fastify from 'fastify';
import { fileURLToPath } from 'node:url';
import { escapeIdentifier, Pool } from 'pg';
import { registerExtension, resetExtensions, type ReferralReviewOutcome } from '@tulipfarm/extensions';
import { migrate } from '../../database/src/migrations.ts';
import { connect } from '../../database/src/postgres.ts';
import { protectBusinessRequests } from '../src/business.ts';
import { registerReferralReviews } from '../src/referral-reviews.ts';

test('signed decisions are recorded once by the API login', { timeout: 60000 }, async t => {
  assert.ok(process.env.TEST_ADMIN_DATABASE_URL, 'Set TEST_ADMIN_DATABASE_URL to a disposable local PostgreSQL server');
  const name = `referral_reviews_${randomUUID().replaceAll('-', '')}`;
  const url = new URL(process.env.TEST_ADMIN_DATABASE_URL);
  const admin = await connect(url.href);
  await admin.query(`CREATE DATABASE ${escapeIdentifier(name)}`);
  url.pathname = `/${name}`;
  const db = await connect(url.href);
  const pool = new Pool({ connectionString: url.href, options: '-c role=tulipfarm' });
  const app = Fastify();
  t.after(async () => {
    resetExtensions();
    await app.close();
    await pool.end();
    await db.end();
    await admin.query(`DROP DATABASE ${escapeIdentifier(name)} WITH (FORCE)`);
    await admin.end();
  });
  await migrate(db, fileURLToPath(new URL('../../database/migrations/', import.meta.url)));
  protectBusinessRequests(app);
  registerReferralReviews(app, pool);
  const click = (referralId: string, decision: string, signature = 'good') =>
    app.inject({
      method: 'POST',
      url: '/referral-reviews',
      headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-signature': signature },
      payload: new URLSearchParams({ referralId, decision }).toString(),
    });
  const refer = async (status: string) => {
    const id = randomUUID();
    await db.query(
      `INSERT INTO app.referrals (id, person_key, referred_user_id, referrer_user_id, workspace_id, kind, reward_status)
       VALUES ($1::uuid, $1::text, $1::uuid, $1::uuid, $1::uuid, 'link', $2)`,
      [id, status],
    );
    return id;
  };
  const stored = async (id: string) =>
    (await db.query('SELECT reward_status, reviewed_by FROM app.referrals WHERE id = $1', [id])).rows[0];

  const waiting = await refer('review');
  assert.equal((await click(waiting, 'approved')).statusCode, 503);

  const outcomes: ReferralReviewOutcome[] = [];
  await registerExtension(
    {
      name: 'reviewer',
      register: slots =>
        slots.referralReviewer({
          read({ body, headers }) {
            if (headers['x-signature'] !== 'good') return { kind: 'unsigned' };
            const form = new URLSearchParams(Buffer.from(body).toString('utf8'));
            return {
              kind: 'decision',
              referralId: form.get('referralId') ?? '',
              decision: form.get('decision') === 'approved' ? 'approved' : 'declined',
              reviewer: 'U1',
              finish: async outcome => void outcomes.push(outcome),
            };
          },
        }),
    },
    { app: 'api', env: {} },
  );

  assert.equal((await click(waiting, 'approved', 'forged')).statusCode, 401);
  assert.deepEqual(await stored(waiting), { reward_status: 'review', reviewed_by: null });

  const pending = await refer('pending');
  for (const [id, decision] of [
    [waiting, 'approved'],
    [waiting, 'declined'],
    [pending, 'approved'],
    [randomUUID(), 'approved'],
    ['not-an-id', 'approved'],
  ] as const)
    assert.equal((await click(id, decision)).statusCode, 200);
  assert.deepEqual(outcomes, [
    { recorded: true, status: 'approved' },
    { recorded: false, status: 'approved' },
    { recorded: false, status: 'pending' },
    { recorded: false, status: null },
    { recorded: false, status: null },
  ]);
  assert.deepEqual(await stored(waiting), { reward_status: 'approved', reviewed_by: 'U1' });
  assert.deepEqual(await stored(pending), { reward_status: 'pending', reviewed_by: null });
  await assert.rejects(pool.query("UPDATE app.referrals SET reward_credits = 1000, reward_status = 'paid'"), {
    code: '42501',
  });
});
