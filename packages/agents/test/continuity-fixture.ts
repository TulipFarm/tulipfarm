import { loadModelCatalog, modelBundleSchema, servedModelBundle } from '@tulipfarm/config';

const baseBundle = servedModelBundle(
  loadModelCatalog({
    ANTHROPIC_API_KEY: 'test',
    AZURE_FOUNDRY_API_KEY: 'test',
    AZURE_FOUNDRY_ENDPOINT: 'https://example.services.ai.azure.com',
  }),
).bundle;
const opusModel = { ...baseBundle.models.find(model => model.familyId === 'claude-opus')!, id: 'claude-opus-5-5' };
const astraModel = { ...baseBundle.models.find(model => model.familyId === 'gpt-astra')!, id: 'gpt-6-astra' };

export function syntheticOpusBundle(id: string, route: Record<string, unknown>) {
  return modelBundleSchema.parse({
    format: 1,
    id,
    mapping: {
      format: 1,
      revision: id,
      pricingRevision: baseBundle.mapping.pricingRevision,
      families: [{ id: 'claude-opus', modelId: opusModel.id }],
    },
    models: [opusModel],
    routes: [route],
  });
}

export const syntheticModelBundle = modelBundleSchema.parse({
  format: 1,
  id: 'synthetic-bundle',
  mapping: {
    format: 1,
    revision: 'synthetic-mapping',
    pricingRevision: baseBundle.mapping.pricingRevision,
    families: [
      { id: 'claude-opus', modelId: opusModel.id },
      { id: 'gpt-astra', modelId: astraModel.id },
    ],
  },
  models: [opusModel, astraModel],
  routes: [
    { id: 'primary', modelId: 'claude-opus-5-5', provider: 'anthropic', deployment: 'claude-opus-5-5' },
    { id: 'fallback', modelId: 'gpt-6-astra', provider: 'azure', deployment: 'synthetic-astra' },
  ].map(route => ({
    ...route,
    location: 'test',
    adapterVersion: 1,
    qualification: 'synthetic local protocol fixture only',
    lifecycle: 'current',
    maxInputTokens: 20000,
    maxOutputTokens: 4096,
    boundedDecision: true,
  })),
});

export function syntheticContinuity(model) {
  return {
    activeBundle: () => ({ bundle: syntheticModelBundle, activationRevision: 1 }),
    restrictions: () => ({ allowedProviders: ['anthropic', 'azure'], allowedLocations: ['test'] }),
    trustedBundle: id => {
      if (id !== syntheticModelBundle.id) throw new Error('Unknown test bundle');
      return syntheticModelBundle;
    },
    allowed: () => true,
    actualModelIds: resolution => [resolution.modelId],
    defaultFamily: () => 'claude-opus',
    budgetPicoUsd: () => '10000000000000',
    health: { claim: async () => true, finish: async () => {} },
    infer: async (resolution, input) => ({
      kind: 'success',
      decision: await model(input),
      actualModel: resolution.modelId,
      requestId: 'synthetic',
      usage: { kind: 'unknown' },
    }),
  };
}
