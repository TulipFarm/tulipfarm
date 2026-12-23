import { planModelDefaultLimits, planModelOfFamily } from '@tulipfarm/config';
import { anthropicKey, googleKey, inferenceRouteSchema, openAiWire, routeCapabilities } from './inference-protocol.ts';
import { modelEnvironment } from './model-environment.ts';
import { piEndpointReachable, type PiRoute } from './pi-route.ts';

const piApis = {
  'anthropic-messages': 'anthropic-messages',
  'chat-completions': 'openai-completions',
  responses: 'openai-responses',
  gemini: 'google-generative-ai',
} as const;

export type PiModelResolution =
  | { readonly status: 'ready'; readonly route: PiRoute; readonly token: string }
  | { readonly status: 'unavailable'; readonly reason: 'private-endpoint' | 'unsupported-provider' };

export type PiConnection = {
  readonly token: string;
  readonly endpoint: string | null;
  readonly model: string;
  readonly maxInputTokens?: number | undefined;
  readonly maxOutputTokens?: number | undefined;
  readonly imageInput?: boolean | undefined;
};

export function resolvePiModel(
  familyId: string,
  connection?: PiConnection,
  env: NodeJS.ProcessEnv = process.env,
): PiModelResolution | null {
  const environment = modelEnvironment(env);
  const configured = environment.route(familyId);
  if (!configured) return null;
  if (configured.provider === 'chatgpt' || configured.provider === 'claude' || configured.provider === 'copilot')
    return null;
  if (configured.provider === 'github-copilot') return { status: 'unavailable', reason: 'unsupported-provider' };
  const endpoint = connection?.endpoint ?? configured.endpoint;
  if (!piEndpointReachable(endpoint)) return { status: 'unavailable', reason: 'private-endpoint' };
  const checked = inferenceRouteSchema.safeParse({
    ...configured,
    endpoint,
    ...(connection ? { model: connection.model, accessToken: connection.token } : {}),
  });
  if (!checked.success) return { status: 'unavailable', reason: 'unsupported-provider' };
  const parsed = checked.data;
  const capabilities = routeCapabilities(parsed);
  const api = piApis[capabilities.api];
  const limits = environment.catalog.model(familyId)?.limits;
  const plan = planModelOfFamily(familyId);
  const defaults = plan ? planModelDefaultLimits[plan.provider] : null;
  const target =
    parsed.provider === 'anthropic' || parsed.provider === 'byok-anthropic'
      ? { baseUrl: parsed.endpoint, token: anthropicKey(parsed)['x-api-key'] }
      : parsed.provider === 'google' || parsed.provider === 'byok-google'
        ? { baseUrl: googleBase(parsed.endpoint), token: googleKey(parsed) }
        : parsed.provider === 'claude'
          ? null
          : openAiTarget(openAiWire(parsed));
  if (!target?.token) return null;
  return {
    status: 'ready',
    token: target.token,
    route: {
      api,
      baseUrl: target.baseUrl.replace(/\/+$/, ''),
      model: parsed.model,
      maxInputTokens: connection?.maxInputTokens ?? limits?.maxInputTokens ?? defaults?.maxInputTokens ?? 128_000,
      maxOutputTokens: connection?.maxOutputTokens ?? limits?.maxOutputTokens ?? defaults?.maxOutputTokens ?? 16_384,
      imageInput: connection?.imageInput ?? capabilities.imageInput,
    },
  };
}

function googleBase(endpoint: string) {
  const base = endpoint.replace(/\/+$/, '');
  return base.endsWith('/v1beta') ? base : `${base}/v1beta`;
}

function openAiTarget(wire: ReturnType<typeof openAiWire>) {
  const token = 'api-key' in wire.auth ? wire.auth['api-key'] : (wire.auth.authorization ?? '').replace(/^Bearer /, '');
  return { baseUrl: wire.base, token };
}
