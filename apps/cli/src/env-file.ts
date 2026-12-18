import { randomBytes } from 'node:crypto';
import type { DetectedLocalServer } from './types.ts';

export const MANAGED_SECRET_KEYS = [
  'POSTGRES_PASSWORD',
  'OBJECT_STORAGE_ACCESS_KEY_ID',
  'OBJECT_STORAGE_SECRET_ACCESS_KEY',
  'BETTER_AUTH_SECRET',
  'APP_SECRET_KEY',
  'WORKSPACE_SECRET_KEY',
  'SEARXNG_SECRET',
] as const;

export function maskSecret(value: string): string {
  const trimmed = value.trim();
  if (trimmed.length <= 8) return '****';
  return `${trimmed.slice(0, 6)}...${trimmed.slice(-4)}`;
}

export function generateSecrets(): Record<(typeof MANAGED_SECRET_KEYS)[number], string> {
  return {
    POSTGRES_PASSWORD: randomBytes(24).toString('hex'),
    OBJECT_STORAGE_ACCESS_KEY_ID: `tf_${randomBytes(12).toString('hex')}`,
    OBJECT_STORAGE_SECRET_ACCESS_KEY: randomBytes(24).toString('hex'),
    BETTER_AUTH_SECRET: randomBytes(32).toString('base64url'),
    APP_SECRET_KEY: randomBytes(32).toString('base64url'),
    WORKSPACE_SECRET_KEY: randomBytes(32).toString('base64url'),
    SEARXNG_SECRET: randomBytes(32).toString('hex'),
  };
}

export function parseEnvFile(content: string): Record<string, string> {
  const result: Record<string, string> = {};
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const idx = line.indexOf('=');
    if (idx <= 0) continue;
    const key = line.slice(0, idx).trim();
    let val = line.slice(idx + 1).trim();
    if (val.startsWith("'") && val.endsWith("'")) {
      val = val.slice(1, -1);
    } else if (val.startsWith('"') && val.endsWith('"')) {
      val = val.slice(1, -1).replaceAll('\\n', '\n').replaceAll('\\"', '"').replaceAll('\\\\', '\\');
    }
    result[key] = val;
  }
  return result;
}

function encodeEnvValue(value: string): string {
  if (/^[A-Za-z0-9_./:@+-]+$/.test(value)) return value;
  const escaped = value.replaceAll('\\', '\\\\').replaceAll('"', '\\"').replaceAll('\n', '\\n');
  return `"${escaped}"`;
}

export function formatEnvFile(entries: Readonly<Record<string, string | undefined>>): string {
  const lines: string[] = [];
  for (const key of Object.keys(entries).sort()) {
    const value = entries[key];
    if (value === undefined || value === '') continue;
    lines.push(`${key}=${encodeEnvValue(value)}`);
  }
  return `${lines.join('\n')}\n`;
}

function slugifyModelId(prefix: string, rawName: string): string {
  const normalized = rawName
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  return `${prefix}-${normalized || 'model'}`;
}

export function buildLocalModelCatalog(servers: readonly DetectedLocalServer[]): {
  readonly modelCatalogJson: string;
  readonly modelEndpointHosts: string;
  readonly dummyKeyEnv: Record<string, string>;
} {
  const providers: Record<
    string,
    { readonly type: 'openai-compatible'; readonly apiKeyEnv: string; readonly endpoint: string }
  > = {};
  const models: Array<{
    readonly id: string;
    readonly name: string;
    readonly vendor: string;
    readonly default?: boolean;
    readonly routes: readonly [{ readonly provider: string; readonly model: string }];
    readonly pricing: 'unmetered';
  }> = [];
  const hostRules: string[] = [];
  const dummyKeyEnv: Record<string, string> = {};

  for (const server of servers) {
    const providerKey = `local-${server.kind}`;
    const apiKeyEnv = server.kind === 'ollama' ? 'LOCAL_OLLAMA_API_KEY' : 'LOCAL_LMSTUDIO_API_KEY';
    providers[providerKey] = {
      type: 'openai-compatible',
      apiKeyEnv,
      endpoint: `http://${server.endpointHost}:${server.port}/v1/`,
    };
    hostRules.push(`${server.endpointHost}:${server.port};http`);
    dummyKeyEnv[apiKeyEnv] = 'local-no-key-required';

    const seen = new Set<string>();
    for (const modelName of server.models) {
      const id = slugifyModelId(server.kind, modelName);
      if (seen.has(id)) continue;
      seen.add(id);
      models.push({
        id,
        name: `${modelName} (${server.label})`,
        vendor: server.kind,
        ...(models.length === 0 ? { default: true } : {}),
        routes: [{ provider: providerKey, model: modelName }],
        pricing: 'unmetered',
      });
    }
  }

  return {
    modelCatalogJson: JSON.stringify({
      version: 1,
      missingKeys: 'skip',
      providers,
      models,
      imageModels: [],
    }),
    modelEndpointHosts: hostRules.join(','),
    dummyKeyEnv,
  };
}
