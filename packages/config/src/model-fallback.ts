export const modelFallbackReasons = Object.freeze([
  'quota',
  'rate-limit',
  'outage',
  'timeout',
  'model-unavailable',
  'sign-in',
] as const);
export type ModelFallbackReason = (typeof modelFallbackReasons)[number];

export function modelFallbackReason(failure: string | undefined): ModelFallbackReason | undefined {
  if (!failure) return undefined;
  if (failure === 'quota' || failure.endsWith('-usage-limit')) return 'quota';
  if (failure === 'rate-limit') return 'rate-limit';
  if (failure === 'timeout') return 'timeout';
  if (failure === 'unavailable' || failure === 'overload' || failure === 'transport') return 'outage';
  if (failure === 'authentication' || failure.endsWith('-reconnect')) return 'sign-in';
  if (
    failure === 'configuration' ||
    failure === 'permission' ||
    failure.endsWith('-not-eligible') ||
    failure.endsWith('-member-required')
  )
    return 'model-unavailable';
  return undefined;
}

export const stickyFallbackReasons = Object.freeze([
  'quota',
  'model-unavailable',
  'sign-in',
] as const satisfies readonly ModelFallbackReason[]);
