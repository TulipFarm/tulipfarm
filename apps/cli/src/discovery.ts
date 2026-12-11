import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { maskSecret } from './env-file.ts';
import type {
  ApiKeyProviderId,
  DetectedApiKey,
  DetectedCopilot,
  DetectedLocalServer,
  DiscoveryReport,
  ExecFn,
  FetchFn,
} from './types.ts';

const API_KEY_PROVIDERS: readonly {
  readonly provider: ApiKeyProviderId;
  readonly label: string;
  readonly envVar: string;
}[] = [
  { provider: 'anthropic', label: 'Anthropic', envVar: 'ANTHROPIC_API_KEY' },
  { provider: 'openai', label: 'OpenAI', envVar: 'OPENAI_API_KEY' },
  { provider: 'google', label: 'Google Gemini', envVar: 'GEMINI_API_KEY' },
  { provider: 'xai', label: 'xAI', envVar: 'XAI_API_KEY' },
];

export function detectEnvApiKeys(env: NodeJS.ProcessEnv): readonly DetectedApiKey[] {
  const detected: DetectedApiKey[] = [];
  for (const item of API_KEY_PROVIDERS) {
    const raw = env[item.envVar]?.trim();
    if (!raw) continue;
    detected.push({
      provider: item.provider,
      label: item.label,
      envVar: item.envVar,
      value: raw,
      masked: maskSecret(raw),
    });
  }
  return detected;
}

export async function detectGitHubCopilot(exec: ExecFn): Promise<DetectedCopilot> {
  try {
    const result = await exec('gh', ['auth', 'status']);
    if (result.code !== 0) return { available: false };
    const combined = `${result.stdout}\n${result.stderr}`;
    const match = /Logged in to [^\s]+ account ([^\s(]+)/i.exec(combined);
    return { available: true, account: match?.[1] };
  } catch {
    return { available: false };
  }
}

export async function readGitHubCopilotToken(exec: ExecFn): Promise<string | null> {
  try {
    const result = await exec('gh', ['auth', 'token']);
    if (result.code !== 0) return null;
    const token = result.stdout.trim();
    return token || null;
  } catch {
    return null;
  }
}

export function detectCodexHint(homeDir: string): boolean {
  return existsSync(join(homeDir, '.codex', 'auth.json'));
}

async function probeOllama(fetchFn: FetchFn): Promise<DetectedLocalServer | null> {
  try {
    const versionRes = await fetchFn('http://127.0.0.1:11434/api/version', {
      signal: AbortSignal.timeout(1500),
    });
    if (!versionRes.ok) return null;
    const tagsRes = await fetchFn('http://127.0.0.1:11434/api/tags', {
      signal: AbortSignal.timeout(1500),
    });
    const models: string[] = [];
    if (tagsRes.ok) {
      const payload = (await tagsRes.json()) as { models?: Array<{ name?: string }> };
      for (const entry of payload.models ?? []) {
        if (entry.name?.trim()) models.push(entry.name.trim());
      }
    }
    return {
      kind: 'ollama',
      label: 'Ollama',
      port: 11434,
      endpointHost: 'host.docker.internal',
      models,
    };
  } catch {
    return null;
  }
}

async function probeLmStudio(fetchFn: FetchFn): Promise<DetectedLocalServer | null> {
  try {
    const modelsRes = await fetchFn('http://127.0.0.1:1234/v1/models', {
      signal: AbortSignal.timeout(1500),
    });
    if (!modelsRes.ok) return null;
    const payload = (await modelsRes.json()) as { data?: Array<{ id?: string }> };
    const models: string[] = [];
    for (const entry of payload.data ?? []) {
      if (entry.id?.trim()) models.push(entry.id.trim());
    }
    return {
      kind: 'lmstudio',
      label: 'LM Studio',
      port: 1234,
      endpointHost: 'host.docker.internal',
      models,
    };
  } catch {
    return null;
  }
}

export async function detectLocalModelServers(fetchFn: FetchFn): Promise<readonly DetectedLocalServer[]> {
  const results = await Promise.all([probeOllama(fetchFn), probeLmStudio(fetchFn)]);
  return results.filter((entry): entry is DetectedLocalServer => entry !== null);
}

export async function discoverHostCredentials(deps: {
  readonly env: NodeJS.ProcessEnv;
  readonly homeDir: string;
  readonly exec: ExecFn;
  readonly fetch: FetchFn;
}): Promise<DiscoveryReport> {
  const [copilot, localServers] = await Promise.all([
    detectGitHubCopilot(deps.exec),
    detectLocalModelServers(deps.fetch),
  ]);
  return {
    apiKeys: detectEnvApiKeys(deps.env),
    copilot,
    codexHint: detectCodexHint(deps.homeDir),
    localServers,
  };
}
