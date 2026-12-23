import { z } from 'zod';
import { boundedJson } from '@tulipfarm/provider-mcp';
import { McpNetworkError, normalizeEndpoint } from './policy.ts';
import { publicHttpsFetch } from './public-https.ts';

const maximumRemotes = 64;
const maximumPackages = 16;
const maximumEnvironmentVariables = 1024;
const environmentSchema = z.object({
  name: z.string().max(128),
  description: z.string().max(4096).optional(),
  isRequired: z.boolean().optional(),
  isSecret: z.boolean().optional(),
});
const packageSchema = z.object({
  registryType: z.string().max(64).optional(),
  identifier: z.string().max(512).optional(),
  version: z.string().max(256).optional(),
  transport: z.object({ type: z.string().max(64) }).optional(),
  environmentVariables: z.array(environmentSchema).max(maximumEnvironmentVariables).optional(),
});
const headerSchema = z.object({
  name: z.string().max(64),
  description: z.string().max(4096).optional(),
  isRequired: z.boolean().optional(),
  isSecret: z.boolean().optional(),
  value: z.string().max(8192).optional(),
});
const officialSchema = z.object({
  'io.modelcontextprotocol.registry/official': z.object({
    status: z.enum(['active', 'deprecated', 'deleted']),
    updatedAt: z.string(),
    publishedAt: z.string().optional(),
    isLatest: z.literal(true),
  }),
});
const identitySchema = z.looseObject({
  server: z.looseObject({ name: z.string().min(1).max(512), version: z.string().min(1).max(256) }),
  _meta: officialSchema,
});
const serverSchema = z.object({
  server: z.object({
    name: z.string().min(1).max(512),
    version: z.string().min(1).max(256),
    description: z.string().max(16384),
    title: z.string().max(512).optional(),
    remotes: z
      .array(
        z.object({ type: z.string(), url: z.string().max(4096), headers: z.array(headerSchema).max(16).optional() }),
      )
      .max(maximumRemotes)
      .optional(),
    packages: z.array(packageSchema).max(maximumPackages).optional(),
  }),
  _meta: officialSchema,
});
const pageSchema = z.object({
  servers: z.array(identitySchema).max(100),
  metadata: z.object({ nextCursor: z.string().max(4096).nullish(), count: z.number().int().nonnegative().optional() }),
});
const maximumPageBytes = 2 * 1024 * 1024;

export type RegistryPackage = {
  registry: 'npm' | 'pypi';
  name: string;
  version: string;
  environment: Array<{ name: string; description: string; required: boolean; secret: boolean }>;
};
export type RegistryEntry = {
  id: string;
  name: string;
  version: string;
  title: string;
  description: string;
  endpoint: string;
  transport?: 'streamable-http' | 'sse';
  package?: RegistryPackage;
  status: 'active' | 'deprecated';
  compatibility: 'unverified' | 'template-required';
  authentication: 'unknown' | 'headers-required';
};
function remoteEntries(record: z.infer<typeof serverSchema>): RegistryEntry[] {
  const official = record._meta['io.modelcontextprotocol.registry/official'];
  if (official.status === 'deleted') return [];
  const entries: RegistryEntry[] = [];
  for (const [index, remote] of (record.server.remotes ?? []).entries()) {
    const transport = remote.type;
    if (transport !== 'streamable-http' && transport !== 'sse') continue;
    const template = /\{[^{}]+\}/.test(remote.url);
    try {
      normalizeEndpoint(template ? remote.url.replace(/\{[^{}]+\}/g, 'template') : remote.url);
    } catch {
      continue;
    }
    entries.push({
      id: `${record.server.name}@${record.server.version}:${index}`,
      name: record.server.name,
      version: record.server.version,
      title: record.server.title ?? record.server.name,
      description: record.server.description,
      endpoint: remote.url,
      transport,
      status: official.status,
      compatibility: template ? 'template-required' : 'unverified',
      authentication: remote.headers?.some(header => header.isRequired) ? 'headers-required' : 'unknown',
    });
  }
  return entries;
}

function packageEntries(record: z.infer<typeof serverSchema>): RegistryEntry[] {
  const official = record._meta['io.modelcontextprotocol.registry/official'];
  if (official.status === 'deleted') return [];
  const entries: RegistryEntry[] = [];
  for (const [index, item] of (record.server.packages ?? []).entries()) {
    const registry = item.registryType;
    if (
      (registry !== 'npm' && registry !== 'pypi') ||
      !item.identifier ||
      (item.transport?.type ?? 'stdio') !== 'stdio'
    )
      continue;
    const version = item.version ?? record.server.version;
    if (!/^[A-Za-z0-9][A-Za-z0-9.+!_-]*$/.test(version)) continue;
    const environment = (item.environmentVariables ?? [])
      .filter(variable => /^[A-Z_][A-Z0-9_]{0,127}$/.test(variable.name))
      .slice(0, 20)
      .map(variable => ({
        name: variable.name,
        description: variable.description ?? '',
        required: variable.isRequired === true,
        secret: variable.isSecret === true,
      }));
    entries.push({
      id: `${record.server.name}@${record.server.version}:package:${index}`,
      name: record.server.name,
      version: record.server.version,
      title: record.server.title ?? record.server.name,
      description: record.server.description,
      endpoint: '',
      package: { registry, name: item.identifier, version, environment },
      status: official.status,
      compatibility: 'unverified',
      authentication: environment.some(variable => variable.required && variable.secret)
        ? 'headers-required'
        : 'unknown',
    });
  }
  return entries;
}
function registryEntries(record: z.infer<typeof pageSchema>['servers'][number]): RegistryEntry[] | null {
  const parsed = serverSchema.safeParse(record);
  return parsed.success ? [...remoteEntries(parsed.data), ...packageEntries(parsed.data)] : null;
}

export async function searchRegistry(
  query: string,
  { fetcher = publicHttpsFetch, signal }: { fetcher?: typeof fetch; signal?: AbortSignal } = {},
): Promise<RegistryEntry[]> {
  const search = query.trim().replace(/\s+/g, '-').slice(0, 100);
  if (search.length < 3) return [];
  const url = new URL('https://registry.modelcontextprotocol.io/v0.1/servers');
  url.searchParams.set('search', search);
  url.searchParams.set('version', 'latest');
  url.searchParams.set('limit', '30');
  const response = await fetcher(url, {
    signal: AbortSignal.any([AbortSignal.timeout(15000), ...(signal ? [signal] : [])]),
    redirect: 'error',
    headers: { accept: 'application/json' },
  });
  if (!response.ok) {
    await response.body?.cancel();
    throw new McpNetworkError('catalog-http');
  }
  if (!/^application\/json(?:\s*;|$)/i.test(response.headers.get('content-type') ?? '') || !response.body) {
    await response.body?.cancel();
    throw new McpNetworkError('catalog-response');
  }
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let bytes = 0;
  try {
    while (true) {
      const chunk = await reader.read();
      if (chunk.done) break;
      bytes += chunk.value.length;
      if (bytes > maximumPageBytes) throw new McpNetworkError('catalog-byte-limit');
      chunks.push(chunk.value);
    }
  } finally {
    await reader.cancel().catch(() => undefined);
  }
  let page: z.infer<typeof pageSchema>;
  try {
    page = pageSchema.parse(boundedJson(JSON.parse(Buffer.concat(chunks).toString('utf8')), maximumPageBytes));
  } catch {
    throw new McpNetworkError('catalog-invalid-schema');
  }
  return page.servers.flatMap(record => registryEntries(record) ?? []);
}

export function resolveRegistryEndpoint(template: string, values: Readonly<Record<string, string>>): string {
  const resolved = template.replace(/\{([^{}]+)\}/g, (_match: string, name: string) => {
    const value = values[name];
    if (!value || value.length > 512 || !/^[A-Za-z0-9._~-]+$/.test(value)) throw new McpNetworkError('endpoint-denied');
    return value;
  });
  return normalizeEndpoint(resolved);
}
