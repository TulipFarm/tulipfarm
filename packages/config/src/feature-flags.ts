export type FeatureFlagDefault = boolean | 'development';
export type FeatureFlagScope = 'user' | 'workspace' | 'global';

export type FeatureFlagDefinition = {
  readonly description: string;
  readonly default: FeatureFlagDefault;
  readonly scope: FeatureFlagScope;
  readonly env: `FEATURE_FLAG_${string}`;
};

export const featureFlags = {
  'external-access': {
    description: 'Personal access tokens, the public REST API and the TulipFarm MCP server for outside tools.',
    default: 'development',
    scope: 'workspace',
    env: 'FEATURE_FLAG_EXTERNAL_ACCESS',
  },
  'openai-models': {
    description:
      'Model catalog entries with "featureFlag": "openai-models", such as GPT models on the OpenAI API. Off hides them from the picker and workspace settings and refuses work on them.',
    default: 'development',
    scope: 'workspace',
    env: 'FEATURE_FLAG_OPENAI_MODELS',
  },
  'anthropic-models': {
    description:
      'Model catalog entries with "featureFlag": "anthropic-models", such as Claude models on the Anthropic API. Off hides them from the picker and workspace settings and refuses work on them.',
    default: 'development',
    scope: 'workspace',
    env: 'FEATURE_FLAG_ANTHROPIC_MODELS',
  },
  'openai-image-models': {
    description:
      'Image model catalog entries with "featureFlag": "openai-image-models", such as GPT Image on the OpenAI API. Off hides them from workspace image settings and generates no image with them.',
    default: 'development',
    scope: 'workspace',
    env: 'FEATURE_FLAG_OPENAI_IMAGE_MODELS',
  },
  'code-sessions': {
    description:
      'Code mode in chat and end-to-end coding agent sessions (brainstorm, plan, code, verify, pull request, review, merge) orchestrated through Tasks and Inbox.',
    default: 'development',
    scope: 'workspace',
    env: 'FEATURE_FLAG_CODE_SESSIONS',
  },
  'knowledge-retention-purge': {
    description:
      'Deletes removed Knowledge for good once its 30-day retention has passed: tombstoned documents with their revisions, originals and chunks, then removed sources with no documents left. Off keeps them, as a kill switch.',
    default: true,
    scope: 'workspace',
    env: 'FEATURE_FLAG_KNOWLEDGE_RETENTION_PURGE',
  },
} as const satisfies Record<string, FeatureFlagDefinition>;

export type FeatureFlag = keyof typeof featureFlags;
export type FeatureFlagSnapshot = Record<FeatureFlag, boolean>;

type Env = Readonly<Record<string, string | undefined>>;

export const featureFlagNames = Object.keys(featureFlags) as FeatureFlag[];

export function isFeatureFlag(flag: string): flag is FeatureFlag {
  return Object.hasOwn(featureFlags, flag);
}

export function parseFlagsOff(value: string | undefined) {
  return new Set(
    (value ?? '')
      .split(',')
      .map(flag => flag.trim())
      .filter(Boolean),
  );
}

export function parseFlagOverride(value: string | undefined): boolean | undefined {
  const normalized = value?.trim().toLowerCase();
  return normalized === 'true' ? true : normalized === 'false' ? false : undefined;
}

export function configuredFeatureFlag(flag: string, env: Env): boolean {
  if (!isFeatureFlag(flag)) return false;
  const definition: FeatureFlagDefinition = featureFlags[flag];
  const override = parseFlagOverride(env[definition.env]);
  if (override !== undefined) return override;
  if (parseFlagsOff(env.FEATURE_FLAGS_OFF).has(flag)) return false;
  return definition.default === 'development' ? env.NODE_ENV !== 'production' : definition.default;
}

export function configuredFeatureFlags(env: Env): FeatureFlagSnapshot {
  return Object.fromEntries(
    featureFlagNames.map(flag => [flag, configuredFeatureFlag(flag, env)]),
  ) as FeatureFlagSnapshot;
}
