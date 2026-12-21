import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  equivalentPlanFamilyIds,
  planCatalogModel,
  planModelFamilyId,
  planModelOfFamily,
  readModelCatalog,
} from '../src/index.ts';

test('dynamic plan and BYOK family IDs round-trip and scope custom endpoints per connection', () => {
  const copilotId = planModelFamilyId('copilot', 'gemini-4-neon');
  assert.equal(copilotId, 'copilot-gemini-4-neon');
  assert.deepEqual(planModelOfFamily(copilotId), { provider: 'copilot', model: 'gemini-4-neon' });

  const connA = 'aaaaaaaa-1111-4222-8333-444444444444';
  const connB = 'bbbbbbbb-1111-4222-8333-444444444444';
  const idA = planModelFamilyId('byok-openai-compatible', 'anthropic/claude-sonnet-5', connA);
  const idB = planModelFamilyId('byok-openai-compatible', 'anthropic/claude-sonnet-5', connB);
  assert.notEqual(idA, idB);
  assert.deepEqual(planModelOfFamily(idA), {
    provider: 'byok-openai-compatible',
    model: 'anthropic/claude-sonnet-5',
    connectionPrefix: 'aaaaaaaa',
  });
  assert.deepEqual(planModelOfFamily(idB), {
    provider: 'byok-openai-compatible',
    model: 'anthropic/claude-sonnet-5',
    connectionPrefix: 'bbbbbbbb',
  });
});

test('equivalentPlanFamilyIds returns the requested family ID without hardcoded legacy aliases', () => {
  assert.deepEqual(equivalentPlanFamilyIds('chatgpt-sol'), ['chatgpt-sol']);
  assert.deepEqual(equivalentPlanFamilyIds('copilot-gemini-4-neon'), ['copilot-gemini-4-neon']);
});

test('planCatalogModel resolves vendor from catalog, then model-name prefix, then provider fallback', () => {
  const { catalog } = readModelCatalog();
  const known = planCatalogModel(catalog, 'copilot', 'claude-sonnet-5', 'Claude Sonnet 5');
  assert.ok(known);
  assert.equal(known.vendor, 'anthropic');

  const inferredCases: ReadonlyArray<readonly [string, string]> = [
    ['claude-sonnet-5.5', 'anthropic'],
    ['claude-haiku-5.5', 'anthropic'],
    ['gpt-6.1-sol', 'openai'],
    ['o3-mini', 'openai'],
    ['gemini-4-neon', 'google'],
    ['grok-4.6', 'xai'],
    ['deepseek-v4', 'deepseek'],
    ['kimi-k3', 'moonshot'],
  ];
  for (const [model, expectedVendor] of inferredCases) {
    const built = planCatalogModel(catalog, 'copilot', model);
    assert.ok(built, `expected model for ${model}`);
    assert.equal(built.vendor, expectedVendor, `expected ${model} -> ${expectedVendor}`);
  }

  const namespaced = planCatalogModel(catalog, 'byok-openai-compatible', 'anthropic/claude-custom-1', 'Claude Custom', {
    connectionId: '12345678-1111-4222-8333-444444444444',
  });
  assert.ok(namespaced);
  assert.equal(namespaced.vendor, 'anthropic');

  const unknown = planCatalogModel(catalog, 'copilot', 'custom-model-1', 'Custom Model 1');
  assert.ok(unknown);
  assert.equal(unknown.vendor, 'github');
});

test('planCatalogModel propagates provider-reported token limits and vision metadata', () => {
  const { catalog } = readModelCatalog();
  const built = planCatalogModel(catalog, 'byok-openai-compatible', 'openai/gpt-custom', 'GPT Custom', {
    maxInputTokens: 32000,
    maxOutputTokens: 4096,
    imageInput: true,
    connectionId: '12345678-1111-4222-8333-444444444444',
  });
  assert.ok(built);
  assert.equal(built.id, 'byok-compat-12345678-openai--sgpt-custom');
  assert.equal(built.limits.maxInputTokens, 32000);
  assert.equal(built.limits.maxOutputTokens, 4096);
  assert.equal(built.capabilities?.imageInput, true);
});

test('planDiscovery "catalog" filters subscription plans to catalog models while keeping BYOK open', () => {
  const { catalog } = readModelCatalog();
  const restricted = { ...catalog, planDiscovery: 'catalog' as const };

  const matched = planCatalogModel(restricted, 'copilot', 'claude-opus-5.5', 'Claude-Opus-5.5');
  assert.ok(matched);
  assert.equal(matched.name, 'Claude Opus 5.5');
  assert.equal(matched.vendor, 'anthropic');

  assert.equal(planCatalogModel(restricted, 'copilot', 'mai-code-2', 'MAI Code 2'), null);
  assert.equal(planCatalogModel(restricted, 'chatgpt', 'gpt-6.2-astra', 'GPT-6.2-Astra'), null);

  const byok = planCatalogModel(restricted, 'byok-openai-compatible', 'openai/gpt-custom', 'GPT Custom', {
    connectionId: '12345678-1111-4222-8333-444444444444',
  });
  assert.ok(byok);
});
