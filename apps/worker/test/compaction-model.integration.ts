import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { AccessDenied } from '@tulipfarm/access';
import { createCompactionPolicyService, effectiveCompactionPolicy } from '@tulipfarm/agents/compaction-policy';
import { PlanSessionError, planSessionsForTest } from '@tulipfarm/agents/plan-sessions';
import { registerExtension } from '@tulipfarm/extensions';
import { integrationCredentialKeyring } from '@tulipfarm/integrations';
import { createSubscriptions } from '@tulipfarm/integrations/subscriptions';
import { createTokenPlan } from '@tulipfarm/integrations/token-plans';
import { creditAccountExtension } from '@tulipfarm/workspace-storage/credit-account';
import { commonCompatibility } from '@tulipfarm/workspace-storage/runtime';
import { conversationFixture } from '../../../packages/conversations/test/fixture.ts';
import { createConversationActivities } from '../src/conversation-activities.ts';
import { useModelCatalog } from './model-catalog-fixture.ts';

await registerExtension(creditAccountExtension, { app: 'worker', env: {} });

const sameAsChat = 'same-as-chat';
const planModel = 'claude-plan-claude-sonnet-5';
const summaryText = JSON.stringify({ goal: 'Plan the supplier order', state: 'Drafted', decisions: [], openWork: [] });
const code = expected => error => error.code === expected;

async function chatWorkspace(t) {
  const values = {
    ANTHROPIC_API_KEY: 'synthetic-only',
    INTEGRATION_CREDENTIAL_KEY: randomBytes(32).toString('hex'),
    INTEGRATION_CREDENTIAL_KEY_ID: 'compaction-model',
  };
  const previous = Object.fromEntries(Object.keys(values).map(key => [key, process.env[key]]));
  Object.assign(process.env, values);
  t.after(() => {
    for (const [key, value] of Object.entries(previous))
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
  });
  t.after(useModelCatalog(['claude-haiku', 'claude-sonnet', 'claude-opus']));
  const written = [];
  const state = { failing: new Set(), limited: new Set() };
  const purpose = text =>
    text.includes('You maintain the working summary of a long business chat')
      ? 'summary'
      : text.includes('Write a handoff for a person or agent continuing')
        ? 'handoff'
        : null;
  t.mock.method(globalThis, 'fetch', async (url, init) => {
    assert.match(String(url), /anthropic/u);
    const body = JSON.parse(init.body);
    const system = JSON.stringify(body.system ?? '');
    const kind = body.tools?.length ? null : purpose(system);
    if (kind) {
      written.push({ kind, model: body.model, token: null });
      if (state.failing.has(body.model))
        return Response.json({ type: 'error', error: { type: 'api_error', message: 'down' } }, { status: 500 });
    }
    return Response.json({
      id: randomUUID(),
      type: 'message',
      role: 'assistant',
      model: body.model,
      content: [{ type: 'text', text: kind === 'summary' ? summaryText : 'Noted.' }],
      stop_reason: 'end_turn',
      usage: { input_tokens: 40, output_tokens: 10, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
    });
  });
  planSessionsForTest.useVendors(async (_provider, token, model, system, tools) => ({
    send: async () => {
      const usage = { input: 40, output: 10, cacheRead: 0, cacheWrite: 0 };
      const kind = tools.length ? null : purpose(JSON.stringify(system));
      if (kind) written.push({ kind, model, token });
      if (kind && state.limited.has(token))
        throw new PlanSessionError(429, 'plan_usage_limit', 'Claude usage limit reached', 60);
      const select = tools.find(tool => tool.name === 'select_action');
      if (select)
        return {
          kind: 'calls',
          text: '',
          calls: [
            { id: 'check', name: select.name, input: { decision: { status: 'completed', reason: 'Answered.' } } },
          ],
          usage,
        };
      return { kind: 'answer', text: kind === 'summary' ? summaryText : 'Noted.', usage };
    },
    resume: async () => assert.fail('no tool rounds'),
    close: () => {},
  }));
  t.after(() => {
    planSessionsForTest.useVendors();
    planSessionsForTest.sessions.clear();
  });

  const f = await conversationFixture();
  t.after(() => f.close());
  const w = f.workspace;
  const member = { userId: randomUUID(), membershipId: randomUUID() };
  await f.db.platform.query(`INSERT INTO ${f.table('tf_memberships')} (id,user_id,role) VALUES ($1,$2,'member')`, [
    member.membershipId,
    member.userId,
  ]);
  const policy = createCompactionPolicyService(f.runtime, () => true);
  const activities = createConversationActivities(f.runtime);
  const save = async (values, userId = w.userId) => {
    const { revision } = await policy.read(w.id, userId);
    return policy.save(w.id, userId, {
      requestId: randomUUID(),
      expectedRevision: revision,
      automatic: true,
      triggerPercent: 70,
      targetPercent: 30,
      modelFamilyId: sameAsChat,
      fallbackFamilyId: null,
      outputPrompt: null,
      ...values,
    });
  };
  const exchange = async (userId, chatId, part, model) => {
    const sent = await f.store.send(w.id, userId, chatId, {
      commandId: randomUUID(),
      messageId: randomUUID(),
      parts: [part],
      ...(model ? { model } : {}),
    });
    return activities.processConversationReply({
      workspaceId: w.id,
      conversationId: chatId,
      turnId: sent.turnId,
      generation: 0,
    });
  };
  const say = (userId, chatId, text, model) => exchange(userId, chatId, { kind: 'text', text }, model);
  const newChat = async (userId, model, turns = 3) => {
    const chatId = randomUUID();
    await f.store.create(w.id, userId, { chatId, commandId: randomUUID() });
    for (let turn = 0; turn < turns; turn++)
      assert.equal(await say(userId, chatId, `Request ${turn}`, model), 'completed');
    return chatId;
  };
  const compact = async (userId, chatId, model) => {
    written.length = 0;
    await exchange(userId, chatId, { kind: 'compact' }, model);
    const { messages } = await f.store.history(w.id, userId, chatId);
    const status = messages.flatMap(message => message.parts).findLast(part => part.kind === 'compaction');
    return { messages, status, detail: await f.store.compaction(w.id, userId, chatId, status.compactionId) };
  };
  const connect = async (userId, token) => {
    const { connections } = await createTokenPlan({
      provider: 'claude',
      runtime: f.runtime,
      keyring: integrationCredentialKeyring(),
      verify: async () => ({ models: [{ slug: 'claude-sonnet-5', label: 'Claude Sonnet' }] }),
    }).connectToken(w.id, userId, token);
    return connections[0].connectionId;
  };
  const usage = async chatId =>
    (
      await f.db.platform.query(
        `SELECT model_id, model_provider, paid_by, connection_id, membership_id, input_tokens, output_tokens, fallback, fallback_from_model
        FROM ${f.table('tf_model_usage')} WHERE flow_id=$1 AND id LIKE 'compact:%' ORDER BY occurred_at, id`,
        [chatId],
      )
    ).rows;
  return { f, w, member, policy, save, say, newChat, compact, connect, usage, written, state };
}

const models = written => [...new Set(written.map(call => call.model))];
const tokens = written => [...new Set(written.map(call => call.token))];

test('the summary model defaults to the chat’s model, keeps saved choices and is admin-only', async t => {
  const { f, w, member, policy, save } = await chatWorkspace(t);
  const initial = await policy.read(w.id, member.userId);
  assert.equal(initial.modelFamilyId, sameAsChat);
  assert.equal(initial.revision, 0);
  assert.deepEqual(
    initial.budgetFamilies.map(family => [family.id, family.source, family.enabled]).sort(),
    [
      ['claude-haiku', 'workspace', true],
      ['claude-opus', 'workspace', true],
      ['claude-sonnet', 'workspace', true],
    ],
    'every chat model of the workspace is offered',
  );
  await assert.rejects(save({ modelFamilyId: 'claude-opus' }, member.userId), AccessDenied);
  await assert.rejects(save({ modelFamilyId: 'claude-opus', fallbackFamilyId: sameAsChat }));
  await assert.rejects(save({ modelFamilyId: 'not-a-model' }), code('model-family-unavailable'));

  const saved = await save({ modelFamilyId: 'claude-opus' });
  assert.equal(saved.modelFamilyId, 'claude-opus');
  const seen = await policy.read(w.id, member.userId);
  assert.equal(seen.modelFamilyId, 'claude-opus');
  assert.equal(seen.fallbackFamilyId, null);
  const effective = chat =>
    f.runtime.transaction(w.id, commonCompatibility, tx => effectiveCompactionPolicy(tx, chat)).then(p => p.families);
  assert.deepEqual(await effective('claude-haiku'), ['claude-opus'], 'a saved model does not follow the chat');
  await save({ modelFamilyId: sameAsChat, fallbackFamilyId: 'claude-haiku' });
  assert.deepEqual(await effective('claude-opus'), ['claude-opus', 'claude-haiku']);
  assert.deepEqual(await effective('claude-haiku'), ['claude-haiku']);
  await save({ modelFamilyId: sameAsChat, fallbackFamilyId: 'claude-opus' });
  assert.deepEqual(
    await effective(undefined),
    ['claude-haiku', 'claude-opus'],
    'tasks have no chat model to follow, so the deployment’s compaction model is used',
  );
});

test('/compact and automatic compaction follow the chat’s current model after it switches', async t => {
  const { w, save, say, newChat, compact, usage, written, f } = await chatWorkspace(t);
  const chatId = await newChat(w.userId, 'claude-haiku');
  const first = await compact(w.userId, chatId);
  assert.equal(first.status.state, 'compacted');
  assert.deepEqual(models(written), ['claude-haiku-4-5']);
  assert.equal(first.detail.modelFamilyId, 'claude-haiku');
  assert.equal(first.detail.fallbackFromFamilyId, null);

  await say(w.userId, chatId, 'Now with another model', 'claude-opus');
  await say(w.userId, chatId, 'And once more', 'claude-opus');
  const second = await compact(w.userId, chatId);
  assert.equal(second.detail.modelFamilyId, 'claude-opus');
  assert.deepEqual(
    (await usage(chatId)).map(row => [row.model_id, row.paid_by, row.input_tokens, row.fallback]),
    [first, second].flatMap(({ detail }) =>
      Array(2).fill([
        detail.modelFamilyId === 'claude-opus' ? models(written)[0] : 'claude-haiku-4-5',
        'credits',
        '40',
        false,
      ]),
    ),
    'the summary and handoff are recorded against the model that wrote them',
  );

  const long = await newChat(w.userId, 'claude-haiku', 1);
  for (let turn = 0; turn < 5; turn++) await say(w.userId, long, 'x'.repeat(12_000), 'claude-haiku');
  await save({ triggerPercent: 2, targetPercent: 1 });
  written.length = 0;
  await say(w.userId, long, 'Continue on another model', 'claude-opus');
  assert.deepEqual([models(written).length, models(written).includes('claude-haiku-4-5')], [1, false]);
  const automatic = (await f.store.history(w.id, w.userId, long)).messages
    .flatMap(message => message.parts)
    .find(part => part.kind === 'compaction');
  assert.deepEqual([automatic.trigger, automatic.state], ['automatic', 'compacted']);
  assert.equal((await f.store.compaction(w.id, w.userId, long, automatic.compactionId)).modelFamilyId, 'claude-opus');
});

test('a plan chat is summarized on that plan and its usage names the plan', async t => {
  const { w, compact, connect, newChat, usage, written } = await chatWorkspace(t);
  const token = `sk-ant-oat01-${'adm1n_T0ken-'.repeat(4)}`;
  const connectionId = await connect(w.userId, token);
  const chatId = await newChat(w.userId, planModel);
  const { status, detail } = await compact(w.userId, chatId);
  assert.equal(status.state, 'compacted');
  assert.equal(detail.modelFamilyId, planModel);
  assert.deepEqual(models(written), ['claude-sonnet-5']);
  assert.deepEqual(tokens(written), [token]);
  const rows = await usage(chatId);
  assert.equal(rows.length, 2);
  for (const row of rows)
    assert.deepEqual(row, {
      model_id: 'claude-sonnet-5',
      model_provider: 'claude',
      paid_by: 'plan',
      connection_id: connectionId,
      membership_id: w.membershipId,
      input_tokens: '40',
      output_tokens: '10',
      fallback: false,
      fallback_from_model: null,
    });
});

test('a chosen plan model runs on another member’s chat only once it is shared with them', async t => {
  const { f, w, member, compact, connect, newChat, policy, save, usage, written } = await chatWorkspace(t);
  const token = `sk-ant-oat01-${'pr1vate_T0ken-'.repeat(4)}`;
  const connectionId = await connect(w.userId, token);
  assert.ok((await policy.read(w.id, w.userId)).budgetFamilies.some(family => family.id === planModel));
  assert.ok(!(await policy.read(w.id, member.userId)).budgetFamilies.some(family => family.id === planModel));
  await save({ modelFamilyId: planModel, fallbackFamilyId: 'claude-haiku' });
  const seen = (await policy.read(w.id, member.userId)).budgetFamilies.find(family => family.id === planModel);
  assert.match(seen.name, /Sonnet/u, 'a member still reads the name of the chosen model');

  const chatId = await newChat(member.userId, 'claude-opus');
  const unshared = await compact(member.userId, chatId);
  assert.equal(unshared.status.state, 'compacted');
  assert.deepEqual(tokens(written), [null], 'the private plan is never called for another member');
  assert.equal(unshared.detail.modelFamilyId, 'claude-haiku');
  assert.equal(unshared.detail.fallbackFromFamilyId, planModel);
  assert.deepEqual(
    (await usage(chatId)).map(row => [row.paid_by, row.connection_id, row.membership_id, row.fallback]),
    Array(2).fill(['credits', null, member.membershipId, true]),
  );

  await createSubscriptions({ runtime: f.runtime }).share(w.id, w.userId, connectionId, [
    { grantee: { kind: 'member', membershipId: member.membershipId }, role: 'use' },
  ]);
  const second = await newChat(member.userId, 'claude-opus');
  const shared = await compact(member.userId, second);
  assert.equal(shared.detail.modelFamilyId, planModel);
  assert.deepEqual(tokens(written), [token]);
  assert.deepEqual(
    (await usage(second)).map(row => [row.paid_by, row.connection_id, row.membership_id]),
    Array(2).fill(['plan', connectionId, member.membershipId]),
  );
});

test('a project chat never summarizes on a member’s private plan', async t => {
  const { f, w, compact, connect, newChat, save, written } = await chatWorkspace(t);
  await connect(w.userId, `sk-ant-oat01-${'pr0ject_T0ken-'.repeat(4)}`);
  await save({ modelFamilyId: planModel, fallbackFamilyId: 'claude-haiku' });
  const projectId = randomUUID();
  const chatId = await newChat(w.userId, 'claude-opus');
  await f.db.platform.query(
    `INSERT INTO ${f.table('tf_projects')} (id,name,creator_membership_id) VALUES ($1,'Order',$2)`,
    [projectId, w.membershipId],
  );
  await f.db.platform.query(
    `INSERT INTO ${f.table('tf_project_members')} (project_id,membership_id,role) VALUES ($1,$2,'manager')`,
    [projectId, w.membershipId],
  );
  await f.db.platform.query(`UPDATE ${f.table('tf_conversations')} SET project_id=$2 WHERE id=$1`, [chatId, projectId]);
  const { detail } = await compact(w.userId, chatId);
  assert.deepEqual(tokens(written), [null]);
  assert.equal(detail.modelFamilyId, 'claude-haiku');
});

test('a failing summary model uses the fallback; when both fail the chat says so and keeps every message', async t => {
  const { w, compact, connect, newChat, save, say, state, usage, written } = await chatWorkspace(t);
  const token = `sk-ant-oat01-${'l1mited_T0ken-'.repeat(4)}`;
  await connect(w.userId, token);
  await save({ fallbackFamilyId: 'claude-haiku' });
  const chatId = await newChat(w.userId, planModel);
  state.limited.add(token);
  const fallback = await compact(w.userId, chatId);
  assert.equal(fallback.status.state, 'compacted');
  assert.equal(fallback.detail.modelFamilyId, 'claude-haiku');
  assert.equal(fallback.detail.fallbackFromFamilyId, planModel);
  assert.ok((await usage(chatId)).every(row => row.model_id === 'claude-haiku-4-5' && row.fallback));

  state.limited.clear();
  const failing = await newChat(w.userId, 'claude-opus');
  const before = (await say(w.userId, failing, 'Keep me', 'claude-opus')) === 'completed';
  assert.ok(before);
  written.length = 0;
  state.failing.add('claude-haiku-4-5');
  const opus = await compact(w.userId, failing);
  assert.equal(opus.detail.modelFamilyId, 'claude-opus');
  state.failing.add(models(written)[0]);
  const chat = await newChat(w.userId, 'claude-opus');
  const { status, messages } = await compact(w.userId, chat);
  assert.equal(status.state, 'failed');
  assert.equal(status.errorCode, 'compaction-model-failed');
  assert.deepEqual(
    messages.filter(message => message.author === 'human').map(message => message.parts[0].text ?? '/compact'),
    ['Request 0', 'Request 1', 'Request 2', '/compact'],
  );
  assert.equal(models(written).length, 2, 'both models were tried');
});
