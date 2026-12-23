import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { AccessDenied } from '@tulipfarm/access';
import { integrationCredentialKeyring } from '@tulipfarm/integrations';
import { fixture } from '../../../packages/integrations/test/fixture.ts';

Object.assign(process.env, {
  ANTHROPIC_API_KEY: 'deployment-key',
  INTEGRATION_CREDENTIAL_KEY: randomBytes(32).toString('hex'),
  INTEGRATION_CREDENTIAL_KEY_ID: 'test',
  MODEL_CATALOG: JSON.stringify({
    version: 1,
    models: ['workspace-coder', 'other-coder'].map((id, index) => ({
      id,
      name: id,
      vendor: 'anthropic',
      default: index === 0,
      routes: [{ provider: 'anthropic', model: `${id}-1` }],
      limits: { maxInputTokens: 1000, maxOutputTokens: 100 },
      pricing: [{ usdPerMillionTokens: { input: 1, output: 2 } }],
    })),
  }),
});
delete process.env.MODEL_CATALOG_FILE;

const { createCodingSettingsService } = await import('@tulipfarm/agents/coding-settings');
const { resolveCodingChoice } = await import('@tulipfarm/agents/coding-runs');
const { updateMemberCodeSettings } = await import('@tulipfarm/agents/code-session-store');
const { defaultMemberCodeSettings } = await import('@tulipfarm/agents/code-session-contracts');
const { createByokPlans } = await import('@tulipfarm/integrations/byok-plans');
const { createSubscriptions } = await import('@tulipfarm/integrations/subscriptions');
const { codingRunServices } = await import('../src/coding-runs.ts');

const agents = ['claude-code', 'codex', 'copilot', 'pi'];
const code = expected => error => error.code === expected;

test(
  'the workspace coding model is admin-only, safe to save, and never lends a private key',
  { timeout: 300000 },
  async () => {
    const db = await fixture();
    try {
      const settings = createCodingSettingsService(db.runtime);
      const services = codingRunServices(db.runtime);
      const byok = createByokPlans({
        runtime: db.runtime,
        keyring: integrationCredentialKeyring(),
        fetch: async () => Response.json({ data: [{ id: 'gpt-shared' }, { id: 'gpt-extra' }] }),
      });
      const save = (actor, defaultModelId, expectedRevision, requestId = randomUUID()) =>
        settings.save(db.workspaceId, actor.userId, { requestId, expectedRevision, defaultModelId });
      const choose = (actor, request = {}) =>
        resolveCodingChoice(services, {
          workspaceId: db.workspaceId,
          membershipId: actor.membershipId,
          agents,
          ...request,
        });
      const memberSettings = (actor, patch) =>
        updateMemberCodeSettings(db.runtime, db.workspaceId, actor, { ...defaultMemberCodeSettings, ...patch });

      const initial = await settings.read(db.workspaceId, db.member.userId);
      assert.equal(initial.defaultModelId, null);
      assert.equal(initial.revision, 0);
      await assert.rejects(save(db.member, 'workspace-coder', 0), AccessDenied);
      await assert.rejects(save(db.actor, 'missing-model', 0), code('model-family-unavailable'));

      const requestId = randomUUID();
      const [first, replayed] = await Promise.all([
        save(db.actor, 'workspace-coder', 0, requestId),
        save(db.actor, 'workspace-coder', 0, requestId),
      ]);
      assert.deepEqual(replayed, first);
      assert.deepEqual(await save(db.actor, 'workspace-coder', 0, requestId), first);
      await assert.rejects(save(db.actor, 'other-coder', 0, requestId), code('idempotency-conflict'));
      await assert.rejects(save(db.actor, 'other-coder', 0), code('coding-settings-revision-conflict'));
      assert.equal((await settings.read(db.workspaceId, db.member.userId)).revision, 1);

      const workspaceDefault = await choose(db.member);
      assert.equal(workspaceDefault.agent, 'pi');
      assert.equal(workspaceDefault.model, 'workspace-coder');
      assert.equal(workspaceDefault.plan.piRoute.model, 'workspace-coder-1');
      assert.equal(workspaceDefault.plan.token, 'deployment-key');

      await memberSettings(db.member, { agentModels: { pi: 'other-coder' } });
      assert.equal((await choose(db.member)).model, 'other-coder');
      assert.equal((await choose(db.member, { model: 'workspace-coder', agent: 'pi' })).model, 'workspace-coder');
      await memberSettings(db.member, {});

      await db.owner.query(
        `INSERT INTO ${db.table('tf_model_availability')}
         (family_id, enabled, revision, last_disabled_revision, editor_membership_id)
       VALUES ('workspace-coder', false, 1, 1, $1)`,
        [db.actor.membershipId],
      );
      assert.equal((await choose(db.member)).model, null);
      await assert.rejects(
        save(db.actor, 'workspace-coder', 1)
          .then(() => save(db.actor, null, 2))
          .then(() => save(db.actor, 'workspace-coder', 3)),
        code('model-family-unavailable'),
      );

      const connect = (actor, apiKey) =>
        byok.connect(db.workspaceId, actor.userId, 'byok-openai', { apiKey, label: apiKey });
      await connect(db.actor, 'sk-admin-private');
      const offered = (await settings.read(db.workspaceId, db.actor.userId)).models.find(
        model => model.source === 'byok' && model.name.toLowerCase().includes('shared'),
      );
      assert.equal(offered.agent, 'pi');
      assert.ok(!(await settings.read(db.workspaceId, db.member.userId)).models.some(model => model.source === 'byok'));
      const revision = (await settings.read(db.workspaceId, db.actor.userId)).revision;
      await save(db.actor, offered.id, revision);

      const admin = await choose(db.actor);
      assert.equal(admin.plan.token, 'sk-admin-private');
      assert.equal(admin.plan.piRoute.model, 'gpt-shared');
      const withoutKey = await choose(db.member);
      assert.equal(withoutKey.model, null);
      assert.equal(withoutKey.plan.token, 'deployment-key');
      assert.equal(withoutKey.plan.piRoute, undefined);
      assert.equal((await choose(db.member, { model: offered.id })).plan, null);
      const claudePlan = { connectionId: 'own-claude', ownerMembershipId: db.member.membershipId, token: 'own' };
      const withClaude = { ...services, plan: async (_w, _m, provider) => (provider === 'claude' ? claudePlan : null) };
      const ownPlan = await resolveCodingChoice(withClaude, {
        workspaceId: db.workspaceId,
        membershipId: db.member.membershipId,
        agents,
      });
      assert.equal(ownPlan.agent, 'claude-code');
      assert.deepEqual(ownPlan.plan, claudePlan);

      const subscriptions = createSubscriptions({ runtime: db.runtime });
      const [connection] = await subscriptions.eligible(db.workspaceId, 'byok-openai', db.actor.membershipId, 'coding');
      await subscriptions.share(db.workspaceId, db.actor.userId, connection.connectionId, [
        { grantee: { kind: 'workspace' }, role: 'use' },
      ]);
      const shared = await choose(db.member);
      assert.equal(shared.plan.token, 'sk-admin-private');
      assert.equal(shared.plan.ownerMembershipId, db.actor.membershipId);

      await subscriptions.setDisabledModels(db.workspaceId, db.actor.userId, connection.connectionId, ['gpt-shared']);
      assert.equal((await choose(db.member)).model, null);

      await subscriptions.setDisabledModels(db.workspaceId, db.actor.userId, connection.connectionId, []);
      await db.owner.query(
        `INSERT INTO ${db.table('tf_model_availability')}
         (family_id, enabled, revision, last_disabled_revision, editor_membership_id)
       VALUES ($2, false, 1, 1, $1)`,
        [db.actor.membershipId, offered.id],
      );
      const turnedOff = (await settings.read(db.workspaceId, db.actor.userId)).models.find(
        model => model.id === offered.id,
      );
      assert.equal(turnedOff.unavailableReason, 'turned-off');

      const last = (await settings.read(db.workspaceId, db.actor.userId)).revision;
      const raced = await Promise.allSettled([save(db.actor, 'other-coder', last), save(db.actor, null, last)]);
      assert.deepEqual(raced.map(result => result.status).sort(), ['fulfilled', 'rejected']);
    } finally {
      await db.close();
    }
  },
);
