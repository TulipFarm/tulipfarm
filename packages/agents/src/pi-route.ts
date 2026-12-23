const keyHeaders = {
  'anthropic-messages': { header: 'x-api-key', format: '{value}' },
  'openai-completions': { header: 'Authorization', format: 'Bearer {value}' },
  'openai-responses': { header: 'Authorization', format: 'Bearer {value}' },
  'google-generative-ai': { header: 'x-goog-api-key', format: '{value}' },
} as const;

export type PiApi = keyof typeof keyHeaders;
export type PiRoute = {
  readonly api: PiApi;
  readonly baseUrl: string;
  readonly model: string;
  readonly maxInputTokens: number;
  readonly maxOutputTokens: number;
  readonly imageInput: boolean;
};

const completionsCompat = {
  maxTokensField: 'max_completion_tokens',
  supportsStore: false,
  supportsDeveloperRole: false,
  supportsReasoningEffort: false,
} as const;

export const piKeyEnv = 'TULIPFARM_MODEL_KEY';
export const piProvider = 'tulipfarm';

export function piEndpointReachable(endpoint: string): boolean {
  if (!URL.canParse(endpoint)) return false;
  const url = new URL(endpoint);
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  return (
    url.protocol === 'https:' &&
    url.port === '' &&
    host.includes('.') &&
    !host.startsWith('[') &&
    !/^[\d.]+$/.test(host) &&
    !/\.(?:local|internal|localhost)$/.test(host)
  );
}

export function piSecret(route: PiRoute, token: string, name: string) {
  return {
    name,
    value: token,
    env: piKeyEnv,
    hosts: [new URL(route.baseUrl).hostname],
    ...keyHeaders[route.api],
  };
}

export const piModelArgument = (route: PiRoute) => `${piProvider}/${route.model}`;

export function piModelsFile(route: PiRoute): string {
  return JSON.stringify({
    providers: {
      [piProvider]: {
        baseUrl: route.baseUrl,
        api: route.api,
        apiKey: `$${piKeyEnv}`,
        models: [
          {
            id: route.model,
            contextWindow: route.maxInputTokens,
            maxTokens: route.maxOutputTokens,
            input: route.imageInput ? ['text', 'image'] : ['text'],
            ...(route.api === 'openai-completions' ? { compat: completionsCompat } : {}),
          },
        ],
      },
    },
  });
}

export function piModelsCommand(route: PiRoute): string {
  const file = piModelsFile(route).replaceAll("'", `'\\''`);
  return `mkdir -p "$PI_CODING_AGENT_DIR" && printf %s '${file}' >"$PI_CODING_AGENT_DIR/models.json"`;
}
