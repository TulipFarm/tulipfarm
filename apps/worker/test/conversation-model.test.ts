import assert from 'node:assert/strict';
import { test } from 'node:test';
import { readFileSync } from 'node:fs';
import { isPlanProvider, loadModelCatalog, servedModelBundle, shippedModelCatalogPath } from '@tulipfarm/config';
import { modelEnvironment } from '@tulipfarm/agents/model-environment';
import {
  chatFallbackModel,
  chatReplyModel,
  conversationModel,
  fastRouteModel,
  roleModel,
} from '../src/conversation-model.ts';
import { chatTitleRoute, meteredReply } from '../src/conversation-activities.ts';
import { customSample, cappedSampleCost, sampleReceipt } from '../src/operation-sample-model.ts';

test('custom sample values are durable and generated text cannot override the rule', () => {
  const definition = {
    kind: 'custom',
    title: 'Flag late deliveries',
    threshold: 5,
    metric: 'Days late',
    action: 'Escalate',
  };
  const cases = [
    { record: 'Juniper order', value: 5, draft: 'Check with shipping.' },
    { record: 'Oak order', value: 3, draft: 'No follow-up.' },
  ];
  const result = customSample(definition, JSON.stringify({ ...definition, cases }));
  assert.deepEqual(
    result.cases.map(item => item.outcome),
    ['Escalate', 'No action'],
  );
  const changed = customSample({ ...definition, threshold: 6 }, undefined, result);
  assert.deepEqual(
    changed.cases.map(item => item.value),
    [5, 3],
  );
  assert.deepEqual(
    changed.cases.map(item => item.outcome),
    ['No action', 'No action'],
  );
  assert.equal(changed.cases[0].draft, undefined);
  assert.throws(() => customSample(definition, JSON.stringify({ ...definition, cases: [cases[0]] })));
  assert.throws(() => customSample(definition, JSON.stringify({ ...definition, cases: [cases[0], cases[0]] })));
});

test('sample settlement never substitutes a maximum for missing usage or exceeds the approved cost', () => {
  assert.equal(cappedSampleCost(null, '25'), '0');
  assert.equal(cappedSampleCost('11', '25'), '11');
  assert.equal(cappedSampleCost('300', '25'), '25');
  assert.deepEqual(sampleReceipt(null, '25'), { actual: '0', usageUnavailable: true });
  assert.deepEqual(sampleReceipt('0', '25'), { actual: '0', usageUnavailable: false });
  assert.deepEqual(sampleReceipt('11', '25'), { actual: '11', usageUnavailable: false });
  assert.deepEqual(sampleReceipt('300', '25'), { actual: '25', usageUnavailable: false });
});

const runtime = { transaction: async () => assert.fail('An unavailable model must not reach storage') };
const shippedCatalog = JSON.parse(readFileSync(shippedModelCatalogPath, 'utf8'));
const planOff = {
  MODEL_CATALOG: JSON.stringify({
    ...shippedCatalog,
    models: shippedCatalog.models.filter(model => !model.routes.some(route => isPlanProvider(route.provider))),
  }),
};
const keys = {
  ...planOff,
  ANTHROPIC_API_KEY: 'synthetic-key',
  AZURE_FOUNDRY_API_KEY: 'synthetic-key',
  AZURE_FOUNDRY_ENDPOINT: 'https://example.services.ai.azure.com/',
};
const shipped = { ...planOff, ANTHROPIC_API_KEY: 'synthetic-key' };
const catalogModels = JSON.parse(readFileSync(shippedModelCatalogPath, 'utf8')).models;
const servedBundle = servedModelBundle(loadModelCatalog(keys)).bundle;
const claudeCatalog = roles =>
  JSON.stringify({
    version: 1,
    models: catalogModels
      .filter(model => ['claude-haiku', 'claude-sonnet'].includes(model.id))
      .map(model => ({ ...model, roles: roles[model.id] ?? [] })),
  });

function environment(t, values) {
  const previous = process.env;
  process.env = { ...planOff, SLACK_OUTBOUND_ENABLED: 'false', ...values };
  t.after(() => {
    process.env = previous;
  });
}

function previousModel(family, env = keys) {
  const bundle = env === keys ? servedBundle : servedModelBundle(loadModelCatalog(env)).bundle;
  const model = bundle.models.find(item => item.familyId === family);
  const bundleRoute = bundle.routes.find(item => item.modelId === model.id);
  const common = {
    endpoint: model.provider === 'anthropic' ? 'https://api.anthropic.com/' : keys.AZURE_FOUNDRY_ENDPOINT,
    model: bundleRoute.deployment,
  };
  const route =
    model.provider === 'anthropic'
      ? { provider: 'anthropic', ...common, apiKey: keys.ANTHROPIC_API_KEY }
      : { provider: 'azure', ...common, auth: { kind: 'api-key', value: keys.AZURE_FOUNDRY_API_KEY } };
  const maxOutputTokens = Math.min(16384, model.maxOutputTokens);
  const capabilities = catalogModels.find(item => item.id === family).capabilities;
  return {
    route: { ...route, timeoutMs: 120000, maxOutputTokens, ...(capabilities ? { capabilities } : {}) },
    price: {
      familyId: family,
      modelId: model.id,
      pricingRevision: bundle.mapping.pricingRevision,
      rates: model.rates,
      maxInputTokens: model.maxInputTokens,
      maxOutputTokens,
    },
  };
}

test('every enabled family keeps the route and price chat used before, and tasks use the same route', () => {
  const families = catalogModels
    .filter(family => family.vendor !== 'google' && family.routes.every(route => !isPlanProvider(route.provider)))
    .map(family => family.id);
  const env = keys;
  for (const family of families) {
    assert.deepEqual(conversationModel(family, env), previousModel(family), family);
    assert.deepEqual(conversationModel(family, env).route, modelEnvironment(env).route(family), family);
  }
});

test('a family the catalog does not serve has no model, and chat replies move to the default model', () => {
  assert.equal(conversationModel('gpt-sol', shipped), null, 'skipped without an Azure or OpenAI key');
  assert.equal(conversationModel('unknown-family', shipped), null);
  for (const family of ['gpt-sol', 'unknown-family'])
    assert.deepEqual(chatReplyModel(family, shipped), previousModel('claude-sonnet', shipped), family);
  assert.deepEqual(chatReplyModel('claude-opus', shipped).price.familyId, 'claude-opus');
});

test('roles without a model: titles use the chat model, other roles the default model', () => {
  const env = { ...shipped, MODEL_CATALOG: claudeCatalog({}) };
  assert.equal(chatTitleRoute(env), undefined);
  assert.equal(roleModel('title', env), null);
  assert.equal(roleModel('completion-check', env), null, 'the active chat route is retained, not the default model');
  for (const role of ['compaction', 'review', 'plan', 'heartbeat'])
    assert.equal(roleModel(role, env).price.familyId, 'claude-sonnet', role);
  const assigned = {
    ...shipped,
    MODEL_CATALOG: claudeCatalog({ 'claude-haiku': ['review', 'title', 'completion-check'] }),
  };
  assert.equal(roleModel('review', assigned).price.familyId, 'claude-haiku');
  assert.equal(chatTitleRoute(assigned).model, 'claude-haiku-4-5');
  assert.equal(roleModel('completion-check', assigned).price.familyId, 'claude-haiku');
});

test('the chat fallback is off without a fallback-role model and never the chat model itself', () => {
  assert.equal(chatFallbackModel('claude-sonnet', { ...shipped, MODEL_CATALOG: claudeCatalog({}) }), undefined);
  const env = { ...shipped, MODEL_CATALOG: claudeCatalog({ 'claude-haiku': ['fallback'] }) };
  assert.equal(chatFallbackModel('claude-sonnet', env).price.familyId, 'claude-haiku');
  assert.equal(chatFallbackModel('claude-haiku', env), undefined);
});

test("a chat model's own fallback comes before the fallback-role model", () => {
  const catalog = JSON.parse(claudeCatalog({ 'claude-haiku': ['fallback'] }));
  catalog.models.push({
    ...catalogModels.find(model => model.id === 'claude-opus'),
    roles: [],
    featureFlag: null,
    fallback: 'claude-sonnet',
  });
  const env = { ...shipped, MODEL_CATALOG: JSON.stringify(catalog) };
  assert.equal(chatFallbackModel('claude-opus', env).price.familyId, 'claude-sonnet');
  assert.equal(chatFallbackModel('claude-sonnet', env).price.familyId, 'claude-haiku');
});

test('a skipped completion-check role keeps the active chat model instead of selecting the default', () => {
  const catalog = JSON.parse(claudeCatalog({}));
  catalog.missingKeys = 'skip';
  catalog.models.push({
    ...catalogModels.find(model => model.id === 'deepseek-flash'),
    roles: ['completion-check'],
  });
  assert.equal(roleModel('completion-check', { ...shipped, MODEL_CATALOG: JSON.stringify(catalog) }), null);
});

test('chat rejects a reply when no model can serve it', async t => {
  environment(t, {});
  const reply = meteredReply(runtime, { mcp: null });
  await assert.rejects(
    reply({ model: 'claude-opus', messages: [], executeTool: () => assert.fail('No tool may run'), fence: {} }),
    /no model has a route with its key set/,
  );
});

const providerKeys = {
  openai: { ...planOff, OPENAI_API_KEY: 'synthetic-key' },
  xai: { ...planOff, XAI_API_KEY: 'synthetic-key' },
  azure: { ...planOff, AZURE_FOUNDRY_API_KEY: 'synthetic-key', AZURE_FOUNDRY_ENDPOINT: keys.AZURE_FOUNDRY_ENDPOINT },
};

test('a family runs on the catalog-preferred provider when both of its providers have credentials', () => {
  const env = { ...providerKeys.openai, ...providerKeys.xai, ...providerKeys.azure };
  for (const family of ['gpt-luna', 'gpt-sol', 'gpt-astra', 'grok', 'grok-fast'])
    assert.equal(conversationModel(family, env).route.provider, 'azure', family);
  const direct = { ...providerKeys.openai, ...providerKeys.xai };
  assert.equal(conversationModel('gpt-luna', direct).price.modelId, 'gpt-6-luna');
  assert.equal(conversationModel('grok', direct).price.modelId, 'grok-4.6');
  assert.equal(conversationModel('grok', direct).route.provider, 'xai');
});

test('fastRouteModel picks a strictly cheaper non-paused heartbeat or completion-check model', () => {
  const env = {
    ...shipped,
    MODEL_CATALOG: claudeCatalog({ 'claude-haiku': ['heartbeat'] }),
  };
  const sonnet = conversationModel('claude-sonnet', env);
  const haiku = conversationModel('claude-haiku', env);
  assert.equal(fastRouteModel(sonnet, env)?.price.familyId, 'claude-haiku');
  assert.equal(fastRouteModel(haiku, env), null);
});
