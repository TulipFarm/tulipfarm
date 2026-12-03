import type { Brand } from '@tulipfarm/sprout/brand-icon';

const vendorBrands = {
  anthropic: 'claude',
  openai: 'openai',
  deepseek: 'deepseek',
  xai: 'grok',
  moonshot: 'kimi',
  google: 'google',
} as const satisfies Record<string, Brand>;
export type ModelBrand = (typeof vendorBrands)[keyof typeof vendorBrands];

export function modelBrand(vendor: string | undefined): ModelBrand | null {
  return vendor && Object.hasOwn(vendorBrands, vendor) ? vendorBrands[vendor as keyof typeof vendorBrands] : null;
}

const planVendors: [RegExp, keyof typeof vendorBrands][] = [
  [/^claude/, 'anthropic'],
  [/^(gpt|o\d|codex)/, 'openai'],
  [/^gemini/, 'google'],
  [/^grok/, 'xai'],
];

export function planModelVendor(slug: string) {
  return planVendors.find(([pattern]) => pattern.test(slug))?.[1];
}

export function matchesModel(name: string, query: string) {
  return name.toLowerCase().includes(query.trim().toLowerCase());
}
