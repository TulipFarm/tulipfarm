import assert from 'node:assert/strict';
import { test } from 'node:test';
import { modelFamilyIdSchema as identifier, modelIdentifierSchema } from '../src/model-identifier.ts';
import { modelCatalogFamilySchema } from '../src/model-catalog.ts';
import { loadModelCatalog } from '../src/model-catalog-loader.ts';
import { resolveModelBundle, servedModelBundle } from '../src/model-bundle.ts';
import { calculateModelCost } from '../src/model-cost.ts';

const allProvidersEnv = {
  ANTHROPIC_API_KEY: 'test-key',
  AZURE_FOUNDRY_API_KEY: 'test-key',
  AZURE_FOUNDRY_ENDPOINT: 'https://example.services.ai.azure.com',
  OPENAI_API_KEY: 'test-key',
  XAI_API_KEY: 'test-key',
  GEMINI_API_KEY: 'test-key',
};

function resolveShipped(familyId: string) {
  const served = loadModelCatalog(allProvidersEnv);
  const { bundle } = servedModelBundle(served);
  const model = served.model(familyId);
  assert.ok(model, `expected ${familyId} in shipped catalog`);
  const resolution = resolveModelBundle({
    bundle,
    familyId,
    allowedProviders: [model.route.type],
    allowedLocations: ['server'],
  });
  return { bundle, resolution };
}

const usage = (tokens: Record<string, number>) => ({
  kind: 'known' as const,
  tokens: {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    cacheWrite5m: 0,
    cacheWrite1h: 0,
    ...tokens,
  },
});

test('catalog identities use the same lightweight schema without changing accepted identifiers', () => {
  const family = {
    displayName: 'Model',
    vendor: 'acme',
    currentVersion: null,
    provider: 'azure',
    inputCreditsPerMillionTokens: null,
    outputCreditsPerMillionTokens: null,
    available: false,
    unavailableReason: 'model-family-unavailable',
    mappingRevision: null,
    pricingRevision: null,
    fallbackFor: [],
  };
  for (const id of ['gpt-sol', 'a'.repeat(100)]) {
    assert.equal(identifier.parse(id), id);
    assert.equal(modelCatalogFamilySchema.parse({ ...family, id }).id, id);
  }
  assert.equal(modelIdentifierSchema.parse('0model.v_1'), '0model.v_1');
  for (const id of ['', 'UPPER', '-model', '0model.v_1', 'a'.repeat(101), 'has space']) {
    assert.equal(identifier.safeParse(id).success, false);
    assert.equal(modelCatalogFamilySchema.safeParse({ ...family, id }).success, false);
  }
});

test('exact cost accounts for disjoint cache buckets and keeps missing usage unknown', () => {
  const { bundle, resolution } = resolveShipped('claude-opus');
  assert.equal(
    calculateModelCost({
      resolution,
      trustedBundle: bundle,
      date: '2026-09-28',
      usage: usage({
        input: 100,
        output: 10,
        cacheRead: 50,
        cacheWrite5m: 20,
        cacheWrite1h: 10,
      }),
    }).providerPicoUsd,
    '790000000',
  );
  assert.deepEqual(
    calculateModelCost({
      resolution,
      trustedBundle: bundle,
      date: '2026-09-28',
      usage: { kind: 'unknown', reason: 'missing' },
    }),
    { kind: 'unknown', reason: 'missing' },
  );
  assert.equal(
    calculateModelCost({ resolution, trustedBundle: bundle, date: '2026-09-28', usage: usage({}) }).providerPicoUsd,
    '0',
  );
  assert.throws(
    () =>
      calculateModelCost({
        resolution,
        trustedBundle: bundle,
        date: '2026-09-28',
        usage: usage({ cacheWrite: 1 }),
      }),
    /Unpriced usage/,
  );
  const tampered = JSON.parse(JSON.stringify(resolution));
  tampered.rates[0].usdPerMillionTokens.input = 99;
  assert.throws(
    () =>
      calculateModelCost({
        resolution: tampered,
        trustedBundle: bundle,
        date: '2026-09-28',
        usage: usage({ input: 1 }),
      }),
    /identity mismatch/,
  );
});

test('context tiers use cached prompt tokens and apply the selected rate to the whole request', () => {
  const { bundle, resolution } = resolveShipped('gpt-astra');
  assert.equal(
    calculateModelCost({
      resolution,
      trustedBundle: bundle,
      date: '2026-09-28',
      usage: usage({ input: 272000, output: 1 }),
    }).providerPicoUsd,
    '2720050000000',
  );
  assert.equal(
    calculateModelCost({
      resolution,
      trustedBundle: bundle,
      date: '2026-09-28',
      usage: usage({ input: 272000, cacheRead: 1, output: 1 }),
    }).providerPicoUsd,
    '5440077000000',
  );
});

test('dated price schedules retain both sides of the effective-date boundary', () => {
  const { bundle, resolution } = resolveShipped('gemini-flash');
  assert.equal(
    calculateModelCost({
      resolution,
      trustedBundle: bundle,
      date: '2026-12-31',
      usage: usage({ input: 1000000 }),
    }).providerPicoUsd,
    '750000000000',
  );
  assert.equal(
    calculateModelCost({
      resolution,
      trustedBundle: bundle,
      date: '2027-01-01',
      usage: usage({ input: 1000000 }),
    }).providerPicoUsd,
    '1500000000000',
  );
  assert.throws(() => calculateModelCost({ resolution, trustedBundle: bundle, date: 'not-a-date', usage: usage({}) }));
});
