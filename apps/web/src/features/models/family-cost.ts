import type { ModelCatalogFamily } from '@tulipfarm/config/model-catalog';

export function familyCost(family: ModelCatalogFamily) {
  const { inputCreditsPerMillionTokens: input, outputCreditsPerMillionTokens: output } = family;
  return input === null || output === null ? undefined : input + output;
}
