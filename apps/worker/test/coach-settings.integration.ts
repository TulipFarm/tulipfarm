import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { AccessDenied } from '@tulipfarm/access';
import { createCoachSettingsService } from '@tulipfarm/agents/coach-settings';
import { integrationCredentialKeyring } from '@tulipfarm/integrations';
import { createByokPlans } from '@tulipfarm/integrations/byok-plans';
import { createSubscriptions } from '@tulipfarm/integrations/subscriptions';
import { readSavedRecommendations } from '@tulipfarm/recommendations';
import { recommendationModelLimits } from '@tulipfarm/recommendations/configuration';
import { coachRefreshSourcePrefix, createRecommendationWork } from '@tulipfarm/recommendations/work';
import { createRecommendationBudget } from '@tulipfarm/recommendations/budget';
import { recordRecommendationChange, recommendationCompatibility } from '@tulipfarm/workspace-storage/recommendations';
import { createWorkspaceRuntime, qualified } from '@tulipfarm/workspace-storage/runtime';
import { Pool } from 'pg';
import { conversationFixture } from '../../../packages/conversations/test/fixture.ts';
import { workspaceTableMigrations } from '../../../packages/workspaces/src/table-migrations.ts';
import { createRecommendationComposition } from '../src/recommendation-activities.ts';

const model = (id, extra = {}) => ({
  id,
  name: id,
  vendor: 'local',
  routes: [{ provider: 'azure', model: `${id}-1` }],
  limits: { maxInputTokens: 200000, maxOutputTokens: 8192 },
  pricing: [{ usdPerMillionTokens: { input: 0.5, output: 1 } }],
  ...extra,
});
const catalog = {
  version: 1,
  models: [
    model('standard', { default: true, roles: ['recommendation'] }),
    model('chosen'),
    model('pricey', { pricing: [{ usdPerMillionTokens: { input: 5, output: 10 } }] }),
    model('short-reader', { limits: { maxInputTokens: 50000, maxOutputTokens: 8192 } }),
    model('short-writer', { limits: { maxInputTokens: 200000, maxOutputTokens: 512 } }),
    model('unpriced', { pricing: 'unmetered' }),
  ],
};
const maximumPicoUsd = 150_000_000_000n;
const limits = {
  RECOMMENDATION_MAX_INPUT_BYTES: '100000',
  RECOMMENDATION_MAX_OUTPUT_TOKENS: '1024',
  RECOMMENDATION_TIMEOUT_MS: '30000',
  RECOMMENDATION_CONCURRENCY: '1',
  RECOMMENDATION_MAX_RUN_PICO_USD: String(maximumPicoUsd),
  RECOMMENDATION_WORKSPACE_PICO_USD: '10000000000000',
  RECOMMENDATION_PLATFORM_PICO_USD: '10000000000000',
  RECOMMENDATION_PERIOD_SECONDS: '3600',
};
const code = expected => error => error.code === expected;

function setEnvironment(t, values) {
  const previous = Object.fromEntries(Object.keys(values).map(key => [key, process.env[key]]));
  const apply = entries => {
    for (const [key, value] of Object.entries(entries))
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
  };
  apply(values);
  const restore = () => apply(previous);
  t.after(restore);
  return restore;
}

test('a workspace chooses the model that writes Coach recommendations', { timeout: 900000 }, async t => {
  const f = await conversationFixture();
  t.after(() => f.close());
  setEnvironment(t, {
    AZURE_FOUNDRY_API_KEY: 'deployment-key',
    AZURE_FOUNDRY_ENDPOINT: 'https://synthetic.services.ai.azure.com/',
    INTEGRATION_CREDENTIAL_KEY: randomBytes(32).toString('hex'),
    INTEGRATION_CREDENTIAL_KEY_ID: 'test',
    MODEL_CATALOG: JSON.stringify(catalog),
    MODEL_CATALOG_FILE: undefined,
    RECOMMENDATION_DATABASE_URL: f.db.connectionString,
    ...limits,
  });
  const other = await f.db.create(await workspaceTableMigrations());
  const workspaces = [f.workspace, other];
  const runtime = createWorkspaceRuntime({
    replicaCount: 1,
    maxPools: 2,
    connectionsPerPool: 4,
    reservedConnections: 2,
    databaseConnectionBudget: 20,
    resolveCredential: async id => ({
      workspaceId: id,
      generation: 1,
      connectionString: f.db.login(workspaces.find(item => item.id === id)),
    }),
  });
  t.after(() => runtime.close());
  const table = (workspace, name) => qualified(workspace.names.schema, name);
  const member = { userId: randomUUID(), membershipId: randomUUID() };
  await f.db.platform.query(
    `UPDATE app.workspace_storage SET stage='ready',runtime_credential='{}',migration_credential='{}',confirmation_credential='{}'`,
  );
  for (const workspace of workspaces)
    await f.db.platform.query(
      `INSERT INTO ${table(workspace, 'tf_memberships')}(id,user_id,role) VALUES($1,$2,'member')`,
      [member.membershipId, member.userId],
    );

  const sent = [];
  let failing = new Set();
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const text = String(options?.body ?? '');
    if (String(url).endsWith('/models')) return Response.json({ data: [{ id: 'gpt-private' }] });
    const body = JSON.parse(text);
    const { context } = JSON.parse(body.messages.at(-1).content);
    sent.push({ model: body.model, headers: JSON.stringify([...new Headers(options.headers)]) });
    if (failing.has(body.model)) return Response.json({ error: { message: 'unavailable' } }, { status: 400 });
    return Response.json({
      id: 'chatcmpl-1',
      created: 1,
      model: body.model,
      object: 'chat.completion',
      choices: [
        {
          index: 0,
          finish_reason: 'stop',
          message: {
            role: 'assistant',
            content: JSON.stringify([
              {
                id: `generated-${sent.length}`,
                kind: 'prompt',
                label: `Plan checklist ${sent.length}`,
                brands: [],
                action: { kind: 'prompt', prompt: `Help me plan checklist ${sent.length}.` },
                sources: context.entries.slice(0, 1).map(entry => entry.key),
              },
            ]),
          },
        },
      ],
      usage: { prompt_tokens: 900, completion_tokens: 200, total_tokens: 1100 },
    });
  });

  const events = [];
  const compose = () => {
    const composition = createRecommendationComposition(runtime, (event, _workspace, _member, detail) =>
      events.push([event, detail]),
    );
    t.after(() => composition.close());
    return composition;
  };
  const composition = compose();
  const due = async workspace => {
    await runtime.transaction(workspace.id, recommendationCompatibility, tx =>
      recordRecommendationChange(tx, {
        id: randomUUID(),
        kind: 'repair',
        sourceId: `${coachRefreshSourcePrefix}${workspace.membershipId}`,
        membershipIds: [workspace.membershipId],
      }),
    );
    await f.db.platform.query(
      `UPDATE ${table(workspace, 'tf_recommendation_refresh')} SET due_at=clock_timestamp()-interval '1 second'`,
    );
  };
  const run = async (workspace = f.workspace, worker = composition) => {
    await due(workspace);
    const before = sent.length;
    events.length = 0;
    const outcome = await worker.activities.generateRecommendations(workspace.id, workspace.membershipId);
    return { outcome, models: sent.slice(before).map(call => call.model) };
  };
  const published = (...models) => ({ outcome: 'published', models });
  const settings = createCoachSettingsService(runtime, recommendationModelLimits);
  const admin = f.workspace;
  const read = (actor = admin) => settings.read(admin.id, actor.userId);
  const save = async (modelId, { actor = admin, revision, requestId = randomUUID() } = {}) =>
    settings.save(admin.id, actor.userId, {
      requestId,
      expectedRevision: revision ?? (await read()).revision,
      modelId,
    });
  const reasons = async (actor = admin) =>
    Object.fromEntries((await read(actor)).models.map(item => [item.id, item.unavailableReason]));

  await t.test('existing workspaces keep the deployment model until an admin chooses', async () => {
    const initial = await read(member);
    assert.deepEqual(
      [initial.modelId, initial.revision, initial.deploymentModelName, initial.limitsSet],
      [null, 0, 'standard', true],
    );
    assert.deepEqual(await run(), published('standard-1'));
  });

  await t.test('models that cannot meet the limits are listed with a reason and cannot be saved', async () => {
    assert.deepEqual(await reasons(), {
      standard: null,
      chosen: null,
      pricey: 'spend-limit',
      'short-reader': 'input-limit',
      'short-writer': 'output-limit',
      unpriced: 'price-unknown',
    });
    for (const id of ['pricey', 'short-reader', 'short-writer', 'unpriced', 'missing'])
      await assert.rejects(save(id), code('model-family-unavailable'));
  });

  await t.test('only admins save, and a repeated or stale save is safe', async () => {
    await assert.rejects(save('chosen', { actor: member }), AccessDenied);
    const requestId = randomUUID();
    const first = await save('chosen', { revision: 0, requestId });
    assert.deepEqual(await save('chosen', { revision: 0, requestId }), first);
    await assert.rejects(save('standard', { revision: 0, requestId }), code('idempotency-conflict'));
    await assert.rejects(save('standard', { revision: 0 }), code('coach-settings-revision-conflict'));
    assert.equal((await read(member)).modelId, 'chosen');
    assert.deepEqual(await settings.commandStatus(admin.id, admin.userId, requestId), first);
  });

  await t.test('the running worker uses the choice next time, in that workspace only', async () => {
    assert.deepEqual(await run(), published('chosen-1'));
    assert.deepEqual(await run(other), published('standard-1'));
  });

  await t.test('a failed call falls back within the spend limit of one run', async () => {
    failing = new Set(['chosen-1']);
    assert.deepEqual(await run(), published('chosen-1', 'standard-1'));
    assert.ok(events.some(([event]) => event === 'chosen-model-failed'));
    const attempts = (
      await f.db.platform.query(
        `SELECT id,model_id,state,maximum_pico_usd::text AS maximum FROM app.platform_recommendation_attempts ORDER BY created_at DESC LIMIT 2`,
      )
    ).rows.reverse();
    assert.equal(attempts[1].id, `${attempts[0].id}:fallback`);
    assert.equal(attempts[1].state, 'settled');
    assert.ok(attempts.every(row => row.state !== 'dispatched'));
    assert.ok(BigInt(attempts[0].maximum) + BigInt(attempts[1].maximum) <= maximumPicoUsd);
    const saved = await runtime.transaction(admin.id, recommendationCompatibility, tx =>
      readSavedRecommendations(tx, admin.membershipId),
    );
    assert.ok(saved.items.some(item => item.id === `generated-${sent.length}`));
    failing = new Set(['standard-1']);
    assert.deepEqual(await run(other), { outcome: 'failed', models: ['standard-1'] });
    failing = new Set();
  });

  await t.test('an interrupted fallback call is not sent again', async () => {
    const pool = new Pool({ connectionString: f.db.connectionString, max: 1 });
    try {
      await due(admin);
      const claim = await createRecommendationWork(runtime).claim(admin.id, admin.membershipId);
      const budget = createRecommendationBudget(pool, {
        workspacePicoUsd: limits.RECOMMENDATION_WORKSPACE_PICO_USD,
        platformPicoUsd: limits.RECOMMENDATION_PLATFORM_PICO_USD,
        periodSeconds: 3600,
      });
      const id = `${claim.attemptId}:fallback`;
      await budget.reserve({
        id,
        workspaceId: admin.id,
        membershipId: admin.membershipId,
        modelId: 'standard',
        maximumPicoUsd: '10',
      });
      await budget.markDispatched(id);
      const before = sent.length;
      assert.equal(await composition.activities.generateRecommendations(admin.id, admin.membershipId), 'failed');
      assert.equal(sent.length, before);
      assert.equal((await budget.getAttempt(id)).state, 'unknown');
    } finally {
      await pool.end();
    }
  });

  await t.test('a choice over a lowered spend limit falls back', async () => {
    const restore = setEnvironment(t, { RECOMMENDATION_MAX_RUN_PICO_USD: '60000000000' });
    const lowered = compose();
    assert.equal((await reasons()).chosen, 'spend-limit');
    restore();
    assert.deepEqual(await run(admin, lowered), published('standard-1'));
    assert.deepEqual(events[0], ['chosen-model-unavailable', 'spend-limit']);
  });

  await t.test('a turned-off or removed choice falls back', async () => {
    const availability = enabled =>
      f.db.platform.query(
        `INSERT INTO ${table(admin, 'tf_model_availability')}(family_id,enabled,revision,last_disabled_revision,editor_membership_id)
         VALUES('chosen',$1,1,1,$2) ON CONFLICT (family_id) DO UPDATE SET enabled=EXCLUDED.enabled`,
        [enabled, admin.membershipId],
      );
    await availability(false);
    assert.equal((await reasons()).chosen, 'turned-off');
    assert.deepEqual(await run(), published('standard-1'));
    await availability(true);
    const restore = setEnvironment(t, {
      MODEL_CATALOG: JSON.stringify({ ...catalog, models: catalog.models.filter(item => item.id !== 'chosen') }),
    });
    assert.equal((await reasons()).chosen, 'not-served');
    assert.deepEqual(await run(), published('standard-1'));
    restore();
    assert.deepEqual(await run(), published('chosen-1'));
  });

  await t.test('a private or shared key is never used', async () => {
    const byok = createByokPlans({ runtime, keyring: integrationCredentialKeyring() });
    await byok.connect(admin.id, admin.userId, 'byok-openai', { apiKey: 'sk-admin-private', label: 'Private' });
    const listed = (await read()).models.find(item => item.source === 'byok');
    assert.equal(listed.unavailableReason, 'personal-plan');
    assert.ok(!(await read(member)).models.some(item => item.source === 'byok'));
    await assert.rejects(save(listed.id), code('model-family-unavailable'));
    const subscriptions = createSubscriptions({ runtime });
    const [connection] = await subscriptions.eligible(admin.id, 'byok-openai', admin.membershipId, 'chat');
    await subscriptions.share(admin.id, admin.userId, connection.connectionId, [
      { grantee: { kind: 'workspace' }, role: 'use' },
    ]);
    await assert.rejects(save(listed.id), code('model-family-unavailable'));
    await f.db.platform.query(`UPDATE ${table(admin, 'tf_coach_settings')} SET model_id=$1`, [listed.id]);
    assert.deepEqual(await run(), published('standard-1'));
    assert.ok(sent.every(call => call.headers.includes('deployment-key') && !call.headers.includes('sk-admin')));
    await save('chosen');
  });

  await t.test('without a deployment model, only a workspace that chose one uses a model', async () => {
    const [standard, ...rest] = catalog.models;
    const restore = setEnvironment(t, {
      MODEL_CATALOG: JSON.stringify({ ...catalog, models: [{ ...standard, roles: [] }, ...rest] }),
    });
    const worker = compose();
    assert.deepEqual(await run(other, worker), published());
    assert.deepEqual(await run(admin, worker), published('chosen-1'));
    failing = new Set(['chosen-1']);
    assert.deepEqual(await run(admin, worker), published('chosen-1'));
    failing = new Set();
    assert.ok(events.some(([event]) => event === 'chosen-model-failed'));
    const attempt = (
      await f.db.platform.query(
        `SELECT model_id,state FROM app.platform_recommendation_attempts ORDER BY created_at DESC LIMIT 1`,
      )
    ).rows[0];
    assert.deepEqual(attempt, { model_id: 'chosen-1', state: 'unknown' });
    const saved = await runtime.transaction(admin.id, recommendationCompatibility, tx =>
      readSavedRecommendations(tx, admin.membershipId),
    );
    assert.ok(saved.items.length > 0);
    assert.ok(!saved.items.some(item => item.id.startsWith('generated-')));
    restore();
  });

  await t.test('cards that need no model work when no limits are set', async () => {
    const restore = setEnvironment(
      t,
      Object.fromEntries(['RECOMMENDATION_DATABASE_URL', ...Object.keys(limits)].map(key => [key, undefined])),
    );
    const worker = compose();
    assert.ok(Object.values(await reasons()).every(reason => reason !== null));
    assert.equal((await read()).limitsSet, false);
    assert.deepEqual(await run(admin, worker), published());
    restore();
  });
});
