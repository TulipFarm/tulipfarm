import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { registerExtension } from '@tulipfarm/extensions';
import { readSavedRecommendations } from '@tulipfarm/recommendations';
import { creditAccountExtension } from '@tulipfarm/workspace-storage/credit-account';
import { recordRecommendationChange, recommendationCompatibility } from '@tulipfarm/workspace-storage/recommendations';
import { conversationFixture } from '../../../packages/conversations/test/fixture.ts';
import { createConversationActivities } from '../dist/conversation-activities.js';
import { createRecommendationComposition } from '../dist/recommendation-activities.js';
import { modelCatalogOf } from './model-catalog-fixture.ts';
import { completionReply, isCompletionRequest } from './native-chat-fixture.ts';

await registerExtension(creditAccountExtension, { app: 'worker', env: {} });

const usage = (input, output) => ({ prompt_tokens: input, completion_tokens: output, total_tokens: input + output });
const cost = ({ prompt_tokens, completion_tokens }) =>
  (BigInt(prompt_tokens) * 190_000n + BigInt(completion_tokens) * 510_000n).toString();

function reply(body, text, reported) {
  const base = { id: 'chatcmpl-1', created: 1, model: 'DeepSeek-V4-Flash' };
  if (!body.stream)
    return Response.json({
      ...base,
      object: 'chat.completion',
      choices: [{ index: 0, message: { role: 'assistant', content: text }, finish_reason: 'stop' }],
      usage: reported,
    });
  const events = [
    {
      ...base,
      object: 'chat.completion.chunk',
      choices: [{ index: 0, delta: { content: text }, finish_reason: null }],
    },
    {
      ...base,
      object: 'chat.completion.chunk',
      choices: [{ index: 0, delta: { content: '' }, finish_reason: 'stop' }],
      usage: reported,
    },
  ];
  return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join('') + 'data: [DONE]\n\n', {
    headers: { 'content-type': 'text/event-stream' },
  });
}

function environment(t, values) {
  const catalog = JSON.parse(modelCatalogOf(['deepseek-flash']));
  catalog.models[0].roles = ['title', 'recommendation'];
  const next = {
    AZURE_FOUNDRY_API_KEY: 'synthetic-only',
    AZURE_FOUNDRY_ENDPOINT: 'https://synthetic.services.ai.azure.com/',
    MODEL_CATALOG: JSON.stringify(catalog),
    MODEL_CATALOG_FILE: undefined,
    ...values,
  };
  const previous = Object.fromEntries(Object.keys(next).map(key => [key, process.env[key]]));
  const apply = entries => {
    for (const [key, value] of Object.entries(entries))
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
  };
  apply(next);
  t.after(() => apply(previous));
}

test(
  'a chat title is kept and charged when the model reports more output than requested',
  { timeout: 60000 },
  async t => {
    const f = await conversationFixture();
    t.after(() => f.close());
    environment(t, {});
    const reported = usage(281, 361);
    t.mock.method(globalThis, 'fetch', async (_url, options) => {
      const body = JSON.parse(options.body);
      if (isCompletionRequest(body)) return Response.json(completionReply('azure'));
      return String(body.messages?.[0]?.content ?? '').startsWith('Write a title for a new chat.')
        ? reply(body, 'Greeting', reported)
        : reply(body, 'Hello there.', usage(281, 75));
    });
    const { id: workspaceId, userId } = f.workspace;
    const chatId = randomUUID();
    await f.store.create(workspaceId, userId, { chatId, commandId: randomUUID() });
    const turn = await f.store.send(workspaceId, userId, chatId, {
      commandId: randomUUID(),
      messageId: randomUUID(),
      model: 'deepseek-flash',
      parts: [{ kind: 'text', text: 'Hello' }],
    });
    const work = { workspaceId, conversationId: chatId, turnId: turn.turnId, generation: 0 };
    const activities = createConversationActivities(f.runtime);
    const delivered = await activities.deliverConversationReply(work);
    assert.equal(
      await activities.generateConversationTitle({ ...work, ...delivered.title, attempt: 1, final: true }),
      'generated',
    );
    assert.equal((await f.store.read(workspaceId, userId, chatId)).title, 'Greeting');
    const [settled] = (
      await f.db.platform.query(
        `SELECT reserved::text,charged::text,provider_pico_usd::text AS cost FROM ${f.table('tf_credit_usage')} WHERE id LIKE $1`,
        [`chat-title:${turn.turnId}%`],
      )
    ).rows;
    assert.equal(settled.cost, cost(reported));
    assert.ok(BigInt(settled.charged) <= BigInt(settled.reserved));
  },
);

test(
  'suggestions are published and charged when the model reports more output than requested',
  { timeout: 60000 },
  async t => {
    const f = await conversationFixture();
    t.after(() => f.close());
    environment(t, {
      RECOMMENDATION_DATABASE_URL: f.db.connectionString,
      RECOMMENDATION_MAX_INPUT_BYTES: '100000',
      RECOMMENDATION_MAX_OUTPUT_TOKENS: '1024',
      RECOMMENDATION_TIMEOUT_MS: '30000',
      RECOMMENDATION_CONCURRENCY: '1',
      RECOMMENDATION_MAX_RUN_PICO_USD: '100000000000',
      RECOMMENDATION_WORKSPACE_PICO_USD: '1000000000000',
      RECOMMENDATION_PLATFORM_PICO_USD: '1000000000000',
      RECOMMENDATION_PERIOD_SECONDS: '3600',
    });
    const reported = usage(900, 1607);
    t.mock.method(globalThis, 'fetch', async (_url, options) => {
      const body = JSON.parse(options.body);
      const { context } = JSON.parse(body.messages.at(-1).content);
      return reply(
        body,
        JSON.stringify([
          {
            id: 'generated-fixture',
            kind: 'prompt',
            label: 'Plan a short checklist',
            brands: [],
            action: { kind: 'prompt', prompt: 'Help me plan a short checklist. Ask which process first.' },
            sources: context.entries.slice(0, 1).map(entry => entry.key),
          },
        ]),
        reported,
      );
    });
    const { id: workspaceId, membershipId } = f.workspace;
    await f.db.platform.query(
      `UPDATE app.workspace_storage SET stage='ready',runtime_credential='{}',migration_credential='{}',confirmation_credential='{}' WHERE workspace_id=$1`,
      [workspaceId],
    );
    await f.db.platform.query(`INSERT INTO ${f.table('tf_memberships')}(id,user_id,role) VALUES($1,$2,'member')`, [
      randomUUID(),
      randomUUID(),
    ]);
    await f.runtime.transaction(workspaceId, recommendationCompatibility, tx =>
      recordRecommendationChange(tx, {
        id: randomUUID(),
        kind: 'repair',
        sourceId: 'fixture',
        membershipIds: [membershipId],
      }),
    );
    await f.db.platform.query(
      `UPDATE ${f.table('tf_recommendation_refresh')} SET due_at=clock_timestamp()-interval '1 second'`,
    );
    const events = [];
    const composition = createRecommendationComposition(f.runtime, (event, _workspace, _member, detail) =>
      events.push([event, detail]),
    );
    t.after(() => composition.close());
    assert.equal(
      await composition.activities.generateRecommendations(workspaceId, membershipId),
      'published',
      JSON.stringify(events),
    );
    const saved = await f.runtime.transaction(workspaceId, recommendationCompatibility, tx =>
      readSavedRecommendations(tx, membershipId),
    );
    assert.ok(saved.items.some(item => item.id === 'generated-fixture'));
    const attempts = (
      await f.db.platform.query('SELECT state,provider_pico_usd FROM app.platform_recommendation_attempts')
    ).rows;
    assert.deepEqual(attempts, [{ state: 'settled', provider_pico_usd: cost(reported) }]);
  },
);
