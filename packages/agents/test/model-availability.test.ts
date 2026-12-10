import assert from 'node:assert/strict';
import { test } from 'node:test';
import { registerExtension, resetExtensions } from '@tulipfarm/extensions';
import {
  agentModelChoices,
  flaggedOffModels,
  modelAvailability,
  modelFamilyEnabled,
  stepFamilyAvailable,
} from '../src/model-availability.ts';

const model = (id, overrides = {}) => ({
  id,
  name: id,
  vendor: 'anthropic',
  routes: [{ provider: 'anthropic', model: `${id}-1` }],
  limits: { maxInputTokens: 200000, maxOutputTokens: 64000 },
  pricing: [{ usdPerMillionTokens: { input: 3, output: 15 } }],
  ...overrides,
});
const catalog = JSON.stringify({
  version: 1,
  models: [
    model('claude-sonnet', { default: true }),
    model('claude-opus', { featureFlag: 'anthropic-models' }),
    model('gpt-sol', {
      vendor: 'openai',
      routes: [{ provider: 'openai', model: 'gpt-sol-1' }],
      featureFlag: 'openai-models',
    }),
  ],
  imageModels: [
    {
      id: 'gpt-image',
      name: 'GPT Image',
      vendor: 'openai',
      routes: [{ provider: 'openai', model: 'gpt-image-1', api: 'openai-images' }],
      default: true,
      featureFlag: 'openai-image-models',
      aspects: { square: '1024x1024', portrait: '1024x1536', landscape: '1536x1024' },
      pricing: 'unmetered',
    },
  ],
});
const tx = {
  schema: 'ws_11111111111141118111111111111111',
  client: { query: async () => ({ rows: [] }) },
};

function withEnv(t, values) {
  const previous = Object.fromEntries(Object.keys(values).map(name => [name, process.env[name]]));
  Object.assign(process.env, values);
  t.after(() => {
    for (const [name, value] of Object.entries(previous))
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
  });
}

test('a model whose workspace flag is off is left out of availability and refused', async t => {
  withEnv(t, {
    MODEL_CATALOG: catalog,
    FEATURE_FLAG_OPENAI_MODELS: 'false',
    FEATURE_FLAG_ANTHROPIC_MODELS: 'true',
  });
  assert.deepEqual([...(await flaggedOffModels(tx))], ['gpt-sol']);
  assert.deepEqual(
    (await modelAvailability(tx)).map(row => row.familyId),
    ['claude-sonnet', 'claude-opus', 'gpt-image'],
  );
  assert.equal(await modelFamilyEnabled(tx, 'gpt-sol'), false);
  assert.equal(await modelFamilyEnabled(tx, 'claude-opus'), true);
});

test('models behind flags that are on stay available', async t => {
  withEnv(t, {
    MODEL_CATALOG: catalog,
    FEATURE_FLAG_OPENAI_MODELS: 'true',
    FEATURE_FLAG_ANTHROPIC_MODELS: 'true',
  });
  assert.deepEqual([...(await flaggedOffModels(tx))], []);
  assert.equal(await modelFamilyEnabled(tx, 'gpt-sol'), true);
});

test('an image model whose workspace flag is off is left out of availability', async t => {
  withEnv(t, {
    MODEL_CATALOG: catalog,
    FEATURE_FLAG_OPENAI_MODELS: 'true',
    FEATURE_FLAG_ANTHROPIC_MODELS: 'true',
    FEATURE_FLAG_OPENAI_IMAGE_MODELS: 'false',
  });
  assert.deepEqual([...(await flaggedOffModels(tx))], ['gpt-image']);
  assert.equal(await modelFamilyEnabled(tx, 'gpt-image'), false);
});

test('an image model whose workspace flag is on is available', async t => {
  withEnv(t, {
    MODEL_CATALOG: catalog,
    FEATURE_FLAG_OPENAI_MODELS: 'true',
    FEATURE_FLAG_ANTHROPIC_MODELS: 'true',
    FEATURE_FLAG_OPENAI_IMAGE_MODELS: 'true',
  });
  assert.equal(await modelFamilyEnabled(tx, 'gpt-image'), true);
});

test('agent model choices list enabled chat models with their price and mark the default', async t => {
  withEnv(t, {
    MODEL_CATALOG: catalog,
    ANTHROPIC_API_KEY: 'test-placeholder',
    OPENAI_API_KEY: 'test-placeholder',
    FEATURE_FLAG_OPENAI_MODELS: 'false',
    FEATURE_FLAG_ANTHROPIC_MODELS: 'true',
  });
  const choices = await agentModelChoices(tx);
  assert.deepEqual(
    choices.map(choice => [choice.id, choice.default]),
    [
      ['claude-sonnet', true],
      ['claude-opus', false],
    ],
  );
  assert.deepEqual(choices[0].usdPerMillionTokens, { input: 3, output: 15 });
});

test('a plan model the catalog offers is available, but never to a specialist step', async t => {
  const plans = JSON.stringify({
    ...JSON.parse(catalog),
    models: [
      ...JSON.parse(catalog).models,
      model('chatgpt-luna', {
        vendor: 'openai',
        routes: [{ provider: 'chatgpt', model: 'gpt-6-luna' }],
        pricing: 'unmetered',
      }),
    ],
  });
  withEnv(t, {
    MODEL_CATALOG: plans,
    ANTHROPIC_API_KEY: 'test-placeholder',
    OPENAI_API_KEY: 'test-placeholder',
  });
  const listed = 'chatgpt-gpt-6--1-sol';
  assert.equal(await modelFamilyEnabled(tx, 'chatgpt-luna'), true);
  assert.equal(await modelFamilyEnabled(tx, listed), true);
  assert.ok((await modelAvailability(tx, { familyIds: [listed] })).some(row => row.familyId === listed));
  assert.ok(!(await modelAvailability(tx)).some(row => row.familyId === listed));
  assert.equal(await stepFamilyAvailable(tx, 'chatgpt-luna'), false);
  assert.equal(await stepFamilyAvailable(tx, 'claude-sonnet'), true);
});

test('flaggedOffModels batches via evaluateMany and precomputed flaggedOff skips re-evaluation', async t => {
  withEnv(t, { MODEL_CATALOG: catalog });
  t.after(resetExtensions);
  const batchCalls: string[][] = [];
  const singleCalls: string[] = [];
  await registerExtension(
    {
      name: 'test-flag-batch',
      register(slots) {
        slots.flagProvider({
          isEnabled: async flag => {
            singleCalls.push(flag);
            return true;
          },
          evaluateMany: async flags => {
            batchCalls.push([...flags]);
            return {
              'anthropic-models': true,
              'openai-models': false,
              'openai-image-models': true,
            };
          },
        });
      },
    },
    { app: 'api', env: {} },
  );
  const flaggedOff = await flaggedOffModels('11111111-1111-4111-8111-111111111111');
  assert.deepEqual([...flaggedOff], ['gpt-sol']);
  assert.equal(batchCalls.length, 1);
  assert.equal(singleCalls.length, 0);
  assert.deepEqual(
    (await modelAvailability(tx, { flaggedOff })).map(row => row.familyId),
    ['claude-sonnet', 'claude-opus', 'gpt-image'],
  );
  assert.equal(batchCalls.length, 1);
  assert.equal(singleCalls.length, 0);
});
