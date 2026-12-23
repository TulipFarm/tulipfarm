import assert from 'node:assert/strict';
import { randomBytes, randomUUID, createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import Fastify from 'fastify';
import { Pool, escapeIdentifier } from 'pg';
import { readMigrations } from '../../database/src/migrations.ts';
import { createAuth } from '../src/auth.ts';
import { protectBusinessRequests } from '../src/business.ts';
import { createAbuseLimiter, registerAbuseHooks } from '../src/abuse.ts';
import { registerWorkspaces } from '../src/workspaces.ts';
import { rustFront } from './rust-front.ts';
import { expireOnboarding, takeOnboardingProfile } from '@tulipfarm/workspaces/onboarding';
import {
  operationDefinitionSchema,
  operationExamples,
  quoteRule,
  suggestedRule,
} from '@tulipfarm/workspaces/operation-contracts';
import { legacyBillKind } from '@tulipfarm/config/legacy-terms';
import { emptyOnboardingProfile } from '@tulipfarm/workspaces/onboarding-contracts';
import { saveOperation } from '../src/operation-drafts.ts';
import { onboardingSeed } from '../src/onboarding-continuation.ts';

test(
  'onboarding drafts survive authentication and restart, bind one account, and create one workspace',
  { timeout: 60000 },
  async t => {
    const oldEnv = { ...process.env };
    const admin = new Pool({ connectionString: process.env.TEST_ADMIN_DATABASE_URL });
    const database = `onboarding_${randomUUID().replaceAll('-', '')}`;
    await admin.query(
      `DO $$ BEGIN IF NOT EXISTS (SELECT FROM pg_roles WHERE rolname='tulipfarm') THEN CREATE ROLE tulipfarm; END IF; END $$`,
    );
    await admin.query(`CREATE DATABASE ${escapeIdentifier(database)}`);
    const url = new URL(admin.options.connectionString);
    url.pathname = `/${database}`;
    const pool = new Pool({ connectionString: url.href, options: '-c search_path=app' });
    const apps = [];
    t.after(async () => {
      await Promise.all(apps.map(app => app.close()));
      await pool.end();
      await admin.query(`DROP DATABASE ${escapeIdentifier(database)}`);
      await admin.end();
      process.env = oldEnv;
    });
    for (const migration of await readMigrations(fileURLToPath(new URL('../../database/migrations', import.meta.url))))
      await pool.query(migration.sql);
    Object.assign(process.env, {
      NODE_ENV: 'test',
      BETTER_AUTH_SECRET: randomUUID(),
      WORKSPACE_STORAGE_CAPABILITY: 'isolated-v1',
      WORKSPACE_RUNTIME_KEY_ID: 'test',
      WORKSPACE_RUNTIME_KEY: 'ab'.repeat(32),
      TURNSTILE_SITE_KEY: 'fixture-site',
      TURNSTILE_SECRET_KEY: 'fixture-secret',
      WEB_ORIGIN: 'http://localhost:5173',
      BETTER_AUTH_URL: 'http://localhost:3001',
    });
    const links = [];
    const auth = createAuth(
      pool,
      async ({ url }) => links.push(url),
      async () => {},
    );
    const publicHeaders = { origin: process.env.WEB_ORIGIN };
    async function signIn(callbackURL, email = `${randomUUID()}@example.com`) {
      await auth.api.signInMagicLink({
        headers: new Headers(publicHeaders),
        body: { email, name: 'Onboarding user', callbackURL, newUserCallbackURL: callbackURL },
      });
      const response = await auth.handler(new Request(links.pop()));
      assert.equal(response.headers.get('location'), callbackURL);
      return {
        ...publicHeaders,
        cookie: response.headers
          .getSetCookie()
          .map(value => value.split(';')[0])
          .join('; '),
      };
    }
    const dispatches = [];
    function replica() {
      const app = Fastify();
      protectBusinessRequests(app);
      registerAbuseHooks(app, createAbuseLimiter(pool, 'onboarding-test'), auth);
      app.register(
        async routes =>
          registerWorkspaces(
            routes,
            { auth, pool },
            {
              connection: { withDeadline: async (_deadline, operation) => operation() },
              client: { workflow: { start: async (_name, options) => dispatches.push(options.workflowId) } },
            },
          ),
        { prefix: '/v1' },
      );
      apps.push(app);
      return app;
    }
    const token = randomBytes(32).toString('hex');
    const details = {
      accountType: 'business',
      name: 'Sample business',
      slug: 'sample-business',
      operation: { kind: 'leads', ...operationExamples.leads },
      messages: [
        { role: 'user', content: 'Hello' },
        { role: 'assistant', content: 'What is your workspace name?' },
      ],
    };
    const body = { token, details };
    const post = (app, path, payload, headers = publicHeaders) =>
      app.inject({ method: 'POST', url: `/v1/onboarding/${path}`, headers, payload });
    const first = replica();
    const availability = (app, slug, remoteAddress = '192.0.2.1') =>
      app.inject({
        method: 'POST',
        url: '/v1/onboarding/availability',
        headers: publicHeaders,
        remoteAddress,
        payload: { slug },
      });
    const free = await availability(first, details.slug, '192.0.2.3');
    assert.equal(free.statusCode, 200);
    assert.deepEqual(free.json(), { available: true });
    assert.equal((await pool.query('SELECT * FROM app.workspaces')).rowCount, 0, 'Availability does not reserve a URL');
    assert.equal((await post(first, 'drafts', body, { origin: 'https://evil.example' })).statusCode, 403);
    assert.equal((await post(first, 'drafts', { ...body, token: 'guessable' })).statusCode, 400);
    assert.equal((await post(first, 'drafts', { ...body, details: { ...details, slug: 'login' } })).statusCode, 400);
    assert.equal(
      (
        await post(first, 'drafts', {
          ...body,
          details: { ...details, messages: [{ role: 'system', content: 'Untrusted' }] },
        })
      ).statusCode,
      400,
    );
    assert.equal(
      (
        await post(first, 'drafts', {
          ...body,
          details: {
            ...details,
            messages: Array.from({ length: 20 }, () => ({ role: 'user', content: 'a'.repeat(5000) })),
          },
        })
      ).statusCode,
      413,
    );
    const saved = await post(first, 'drafts', body);
    assert.equal(saved.statusCode, 200, saved.body);
    assert.deepEqual(saved.json().details, details);
    assert.ok(Date.parse(saved.json().expiresAt) > Date.now());
    assert.equal(saved.headers['cache-control'], 'no-store');
    assert.equal(saved.body.includes(token), false);
    assert.equal(
      (await pool.query('SELECT token_hash FROM app.onboarding_drafts')).rows[0].token_hash,
      createHash('sha256').update(token).digest('hex'),
    );
    assert.equal((await post(first, 'drafts', body)).json().id, saved.json().id);
    assert.equal((await post(first, 'drafts', { ...body, details: { ...details, name: 'Changed' } })).statusCode, 409);
    assert.equal((await post(first, 'resume', { token })).statusCode, 401);
    assert.equal((await post(first, 'complete', { token })).statusCode, 401);
    assert.equal((await pool.query('SELECT * FROM app.workspaces')).rowCount, 0);
    const collisionToken = randomBytes(32).toString('hex');
    assert.equal((await post(first, 'drafts', { token: collisionToken, details })).statusCode, 200);

    const callback = `${process.env.WEB_ORIGIN}/onboarding#token=${token}`;
    const email = `${randomUUID()}@example.com`;
    const headers = await signIn(callback, email);
    await first.close();
    const second = replica();
    assert.deepEqual((await post(second, 'resume', { token }, headers)).json(), saved.json());
    const sameUser = await signIn(callback, email);
    assert.equal(
      (await post(second, 'resume', { token }, sameUser)).statusCode,
      200,
      'Another browser signed in as the same person resumes',
    );
    const other = await signIn(callback);
    assert.equal((await post(second, 'resume', { token }, other)).statusCode, 404);
    assert.equal((await post(second, 'complete', { token }, other)).statusCode, 404);
    assert.equal(
      (await post(second, 'drafts', body)).statusCode,
      404,
      'Anonymous writes cannot replay a claimed draft',
    );

    let verified = 0;
    t.mock.method(globalThis, 'fetch', async (_url, options) => {
      verified++;
      return Response.json({
        success: options.body.get('response') === 'valid',
        hostname: 'localhost',
        action: 'create_workspace',
      });
    });
    assert.equal((await post(second, 'complete', { token }, headers)).statusCode, 403);
    await pool.query('DELETE FROM app.api_rate_limits');
    const concurrent = await Promise.all([
      post(second, 'complete', { token, challengeToken: 'valid' }, headers),
      post(second, 'complete', { token, challengeToken: 'valid' }, headers),
    ]);
    for (const response of concurrent) assert.equal(response.statusCode, 202, response.body);
    assert.equal(concurrent[0].json().id, concurrent[1].json().id);
    assert.equal(verified, 1, 'Durable replay skips the single-use challenge');
    const retry = await post(second, 'complete', { token }, headers);
    assert.equal(retry.statusCode, 202, retry.body);
    assert.equal(retry.json().id, concurrent[0].json().id);
    assert.equal((await pool.query('SELECT * FROM app.workspaces')).rowCount, 1);
    const workspaceId = retry.json().id;
    const draftId = saved.json().id;
    const initial = await pool.query(
      `SELECT owner_id, sample_result, free_runs FROM app.operation_drafts d
       JOIN app.operation_preview_usage u ON u.user_id=d.owner_id WHERE d.id=$1 AND d.workspace_id=$2`,
      [draftId, workspaceId],
    );
    assert.equal(initial.rowCount, 1);
    const { owner_id: owner, sample_result: firstResult, free_runs: runs } = initial.rows[0];
    assert.equal(runs, 1, 'Concurrent completion and replay consume one run together');
    assert.deepEqual(
      firstResult.cases.map(item => item.outcome),
      ['Route to sales', 'Needs review'],
    );
    const taken = await availability(second, details.slug);
    assert.equal(taken.statusCode, 200);
    assert.deepEqual(taken.json(), { available: false });
    for (let index = 1; index < 60; index++) assert.equal((await availability(second, 'free-studio')).statusCode, 200);
    const throttled = await availability(second, 'free-studio');
    assert.equal(throttled.statusCode, 429);
    assert.ok(Number(throttled.headers['retry-after']) > 0);
    assert.equal((await availability(second, 'free-studio', '192.0.2.2')).statusCode, 200);
    assert.ok(dispatches.length > 0);
    assert.equal((await post(second, 'complete', { token }, headers)).statusCode, 429);
    await pool.query('DELETE FROM app.api_rate_limits');
    assert.equal(
      (await post(second, 'complete', { token: collisionToken, challengeToken: 'valid' }, headers)).statusCode,
      409,
    );
    const backend = replica();
    const front = await rustFront(backend, url.href);
    apps.push(front);
    const recovered = await front.inject({
      method: 'POST',
      url: '/v1/workspaces',
      headers,
      payload: { requestId: randomUUID(), name: details.name, slug: 'sample-business-next', challengeToken: 'valid' },
    });
    assert.equal(recovered.statusCode, 202, recovered.body);
    assert.equal(recovered.json().slug, 'sample-business-next');
    await pool.query("UPDATE app.onboarding_drafts SET expires_at = now() - interval '1 second'");
    assert.equal((await post(second, 'resume', { token }, headers)).statusCode, 404);
    await expireOnboarding(pool);
    assert.equal((await pool.query('SELECT * FROM app.onboarding_drafts')).rowCount, 0);
    assert.equal((await pool.query('SELECT * FROM app.workspaces')).rowCount, 2, 'Expiry never deletes the workspaces');
    const secondWorkspace = recovered.json().id;
    const otherUser = (await pool.query('SELECT id FROM app.users WHERE id<>$1 LIMIT 1', [owner])).rows[0].id;
    const edit = { id: draftId, revision: 1, definition: { ...details.operation, threshold: 50 }, preview: true };
    assert.equal(await saveOperation(pool, otherUser, workspaceId, edit), 'conflict');
    assert.equal(await saveOperation(pool, owner, secondWorkspace, edit), 'conflict');
    assert.equal(await saveOperation(pool, owner, workspaceId, edit), 'saved');
    assert.equal(await saveOperation(pool, owner, workspaceId, edit), 'conflict');
    const changed = (
      await pool.query('SELECT sample_result, previous_preview FROM app.operation_drafts WHERE id=$1', [draftId])
    ).rows[0];
    assert.deepEqual(changed.previous_preview, firstResult);
    assert.deepEqual(
      changed.sample_result.cases.map(item => item.record),
      firstResult.cases.map(item => item.record),
    );
    assert.deepEqual(
      changed.sample_result.cases.map(item => item.outcome),
      ['Needs review', 'Needs review'],
    );
    const last = await Promise.all(
      [workspaceId, secondWorkspace].map(workspace =>
        saveOperation(pool, owner, workspace, { ...edit, id: randomUUID(), revision: 0 }),
      ),
    );
    assert.deepEqual(last.sort(), ['approval', 'saved']);
    const final = await pool.query('SELECT free_runs FROM app.operation_preview_usage WHERE user_id=$1', [owner]);
    assert.equal(final.rows[0].free_runs, 3);
    const held = await pool.query('SELECT id FROM app.operation_drafts WHERE owner_id=$1 AND sample_result IS NULL', [
      owner,
    ]);
    assert.equal(held.rowCount, 1, 'The fourth request saves the draft without running either case');
    const fourth = held.rows[0].id;
    const sample = async id =>
      (await pool.query('SELECT sample_job FROM app.operation_drafts WHERE id=$1', [id])).rows[0].sample_job;
    const pricing = await sample(fourth);
    assert.equal(pricing.status, 'pricing');
    const confirm = { ...edit, id: fourth, decision: 'confirm', quoteId: pricing.id };
    assert.equal(await saveOperation(pool, owner, workspaceId, confirm), 'conflict');
    const workspace = (await pool.query('SELECT workspace_id FROM app.operation_drafts WHERE id=$1', [fourth])).rows[0]
      .workspace_id;
    await pool.query(`UPDATE app.operation_drafts SET sample_job=$2 WHERE id=$1`, [
      fourth,
      { ...pricing, status: 'quoted', quote: { estimate: '100', maximum: '200', expires: Date.now() + 60_000 } },
    ]);
    const approve = confirm;
    assert.equal(
      await saveOperation(pool, owner, workspace, { ...confirm, definition: details.operation }),
      'conflict',
    );
    assert.equal(await saveOperation(pool, otherUser, workspace, approve), 'conflict');
    assert.equal(await saveOperation(pool, owner, workspace, { ...approve, quoteId: randomUUID() }), 'conflict');
    assert.equal(await saveOperation(pool, owner, workspace, approve), 'saved');
    assert.equal(await saveOperation(pool, owner, workspace, approve), 'conflict');
    assert.equal((await sample(fourth)).status, 'queued');
    const custom = {
      id: randomUUID(),
      revision: 0,
      preview: true,
      definition: {
        kind: 'custom',
        title: 'Escalate delayed shipments',
        metric: 'Days late',
        threshold: 5,
        action: 'Escalate',
      },
    };
    assert.equal(await saveOperation(pool, otherUser, workspaceId, custom), 'saved');
    const queued = await sample(custom.id);
    assert.equal(queued.status, 'queued');
    assert.equal(await saveOperation(pool, otherUser, workspaceId, custom), 'saved');
    assert.deepEqual(await sample(custom.id), queued);
    assert.equal(await saveOperation(pool, otherUser, workspaceId, { ...custom, revision: 1 }), 'conflict');

    const legacyToken = randomBytes(32).toString('hex');
    const legacy = await post(second, 'drafts', { token: legacyToken, details: { ...details, slug: 'purchasing' } });
    assert.equal(legacy.statusCode, 200, legacy.body);
    const id = legacy.json().id;
    const definition = { kind: 'custom', title: 'Review supplier quotes', ...suggestedRule };
    await pool.query(
      `UPDATE app.onboarding_drafts SET details=jsonb_set(details, '{operation}', $2::jsonb) WHERE id=$1`,
      [id, definition],
    );
    const completion = await post(second, 'complete', { token: legacyToken, challengeToken: 'valid' }, headers);
    assert.equal(completion.statusCode, 202, completion.body);
    const purchasing = completion.json().id;
    const savedQuote = await pool.query(
      'SELECT definition, sample_job, sample_result FROM app.operation_drafts WHERE id=$1 AND workspace_id=$2 AND owner_id=$3',
      [id, purchasing, owner],
    );
    assert.deepEqual(savedQuote.rows, [{ definition, sample_job: null, sample_result: null }]);
    const corrected = { id, preview: false, revision: 1, definition: { ...definition, ...quoteRule, threshold: 0 } };
    for (const change of [{ title: 'Review vendor quotes' }, { action: 'Send order' }, { metric: 'Price' }])
      assert.equal(
        await saveOperation(pool, owner, purchasing, {
          ...corrected,
          definition: { ...corrected.definition, ...change },
        }),
        'conflict',
      );
    assert.equal(await saveOperation(pool, otherUser, purchasing, corrected), 'conflict');
    assert.equal(await saveOperation(pool, owner, purchasing, corrected), 'saved');
    assert.equal(await saveOperation(pool, owner, purchasing, corrected), 'conflict');
    assert.equal(await sample(id), null);
    assert.equal(
      await saveOperation(pool, owner, purchasing, { ...corrected, revision: 2, preview: true }),
      'approval',
    );
    await pool.query('DELETE FROM app.onboarding_drafts WHERE id=$1', [id]);

    const renamed = {
      id: randomUUID(),
      revision: 1,
      definition: operationDefinitionSchema.parse({ kind: legacyBillKind, ...operationExamples.bills }),
    };
    const stored = { ...renamed.definition, kind: legacyBillKind };
    await pool.query('INSERT INTO app.operation_drafts(id,workspace_id,owner_id,definition) VALUES($1,$2,$3,$4)', [
      renamed.id,
      workspaceId,
      otherUser,
      stored,
    ]);
    const raised = { ...renamed.definition, threshold: renamed.definition.threshold + 1 };
    assert.equal(
      await saveOperation(pool, otherUser, workspaceId, { ...renamed, definition: { ...raised, title: 'Other' } }),
      'conflict',
    );
    assert.equal(await saveOperation(pool, otherUser, workspaceId, { ...renamed, definition: raised }), 'saved');
    const quoteId = randomUUID();
    await pool.query('UPDATE app.operation_drafts SET definition=$2, sample_job=$3 WHERE id=$1', [
      renamed.id,
      stored,
      { id: quoteId, status: 'quoted', quote: { estimate: '100', maximum: '200', expires: Date.now() + 60_000 } },
    ]);
    const confirmRenamed = { ...renamed, revision: 2, preview: true, decision: 'confirm', quoteId };
    assert.equal(await saveOperation(pool, otherUser, workspaceId, confirmRenamed), 'saved');

    await pool.query('DELETE FROM app.api_rate_limits');
    const guidedToken = randomBytes(32).toString('hex');
    const guided = { accountType: 'business', name: 'Guided business', messages: [] };
    assert.equal((await post(second, 'drafts', { token: guidedToken, details: guided })).statusCode, 200);
    const guidedWorkspace = await post(second, 'complete', { token: guidedToken, challengeToken: 'valid' }, other);
    assert.equal(guidedWorkspace.statusCode, 202, guidedWorkspace.body);
    const reloaded = await post(second, 'complete', { token: guidedToken }, other);
    assert.equal(reloaded.statusCode, 202, reloaded.body);
    assert.equal(reloaded.json().id, guidedWorkspace.json().id, 'Reloading returns the same workspace');
    const answers = {
      token: guidedToken,
      workspaceId: guidedWorkspace.json().id,
      profile: { ...emptyOnboardingProfile, workAreas: ['engineering'], tools: ['github'], sampleTask: true },
    };
    assert.equal(
      (await post(second, 'preferences', { token: guidedToken, workspaceId: answers.workspaceId }, other)).statusCode,
      400,
    );
    assert.equal((await post(second, 'preferences', answers)).statusCode, 401);
    assert.equal((await post(second, 'preferences', answers, headers)).statusCode, 404);
    assert.equal((await post(second, 'preferences', { ...answers, workspaceId }, other)).statusCode, 404);
    for (let attempt = 0; attempt < 2; attempt++) {
      const kept = await post(second, 'preferences', answers, other);
      assert.equal(kept.statusCode, 200, kept.body);
    }
    const seed = await takeOnboardingProfile(pool, answers.workspaceId, otherUser, async value =>
      onboardingSeed(value),
    );
    assert.match(seed?.memory ?? '', /Primary focus: Engineering/);
    assert.match(seed?.memory ?? '', /Everyday tools: GitHub/);

    await pool.query('DELETE FROM app.api_rate_limits; DELETE FROM app.onboarding_drafts');
    for (let i = 0; i < 20; i++)
      assert.equal((await post(second, 'drafts', { token: randomBytes(32).toString('hex'), details })).statusCode, 200);
    assert.equal((await post(second, 'drafts', { token: randomBytes(32).toString('hex'), details })).statusCode, 429);
    await pool.query('GRANT USAGE ON SCHEMA app TO tulipfarm; SET ROLE tulipfarm');
    assert.equal((await pool.query('SELECT count(*) FROM app.onboarding_drafts')).rows[0].count, '20');
    await pool.query('DELETE FROM app.onboarding_drafts; RESET ROLE');
  },
);
