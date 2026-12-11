import { chmodSync, copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { formatEnvFile, generateSecrets, MANAGED_SECRET_KEYS, parseEnvFile } from './env-file.ts';
import type { LauncherConfig } from './types.ts';

export const DEFAULT_LOCAL_PORT = 3080;

export function resolveTulipfarmHome(env: NodeJS.ProcessEnv, homeDir: string): string {
  const override = env.TULIPFARM_HOME?.trim();
  if (override) return resolve(override);
  return join(homeDir, '.tulipfarm');
}

export function locateTemplatesDir(cwd: string): string {
  const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const bundled = join(packageRoot, 'templates');
  if (existsSync(join(bundled, 'compose.yaml'))) return bundled;
  const monorepoSelfHost = resolve(packageRoot, '../../self-host');
  if (existsSync(join(monorepoSelfHost, 'compose.yaml'))) return monorepoSelfHost;
  const cwdSelfHost = resolve(cwd, 'self-host');
  if (existsSync(join(cwdSelfHost, 'compose.yaml'))) return cwdSelfHost;
  throw new Error('Could not locate TulipFarm self-host compose templates.');
}

export function locateSourceRepoRoot(cwd: string): string | null {
  const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
  const monorepoRoot = resolve(packageRoot, '../..');
  if (existsSync(join(monorepoRoot, 'apps/api/Dockerfile'))) return monorepoRoot;
  if (existsSync(join(cwd, 'apps/api/Dockerfile'))) return cwd;
  return null;
}

export function readExistingEnv(tulipfarmHome: string): Record<string, string> {
  const envPath = join(tulipfarmHome, '.env');
  if (!existsSync(envPath)) return {};
  return parseEnvFile(readFileSync(envPath, 'utf8'));
}

export function readLauncherConfig(tulipfarmHome: string): LauncherConfig | null {
  const configPath = join(tulipfarmHome, 'config.json');
  if (!existsSync(configPath)) return null;
  try {
    return JSON.parse(readFileSync(configPath, 'utf8')) as LauncherConfig;
  } catch {
    return null;
  }
}

export function buildComposeOverrideYaml(config: LauncherConfig): string {
  const lines: string[] = ['services:'];
  lines.push('  web:');
  if (config.mode === 'local') {
    lines.push('    ports: !override');
    lines.push(`      - '127.0.0.1:${config.port}:80'`);
  } else {
    lines.push('    ports: !override');
    lines.push("      - '80:80'");
    lines.push("      - '443:443'");
    lines.push("      - '443:443/udp'");
  }
  if (config.buildFromSource && config.repoRoot) {
    lines.push('    build:');
    lines.push(`      context: ${JSON.stringify(config.repoRoot)}`);
    lines.push('      dockerfile: apps/web/Dockerfile');
  }

  const needsApiSection = config.mode === 'local' || (config.buildFromSource && config.repoRoot);
  if (needsApiSection) {
    lines.push('  api:');
    if (config.mode === 'local') {
      lines.push('    ports:');
      lines.push("      - '127.0.0.1:1455:1455'");
    }
    if (config.buildFromSource && config.repoRoot) {
      lines.push('    build:');
      lines.push(`      context: ${JSON.stringify(config.repoRoot)}`);
      lines.push('      dockerfile: apps/api/Dockerfile');
    }
  }

  if (config.buildFromSource && config.repoRoot) {
    lines.push('  worker:');
    lines.push('    build:');
    lines.push(`      context: ${JSON.stringify(config.repoRoot)}`);
    lines.push('      dockerfile: apps/worker/Dockerfile');
    lines.push('  storage-worker:');
    lines.push('    build:');
    lines.push(`      context: ${JSON.stringify(config.repoRoot)}`);
    lines.push('      dockerfile: apps/storage-worker-rs/Dockerfile');
    lines.push('  temporal-admin:');
    lines.push('    build:');
    lines.push(`      context: ${JSON.stringify(config.repoRoot)}`);
    lines.push('      dockerfile: infra/temporal/admin/Dockerfile');
  }

  return `${lines.join('\n')}\n`;
}

export function ensureSecrets(existing: Record<string, string>): Record<string, string> {
  const generated = generateSecrets();
  const merged: Record<string, string> = { ...existing };
  for (const key of MANAGED_SECRET_KEYS) {
    if (!merged[key]) merged[key] = generated[key];
  }
  return merged;
}

export function materializeHome(params: {
  readonly tulipfarmHome: string;
  readonly templatesDir: string;
  readonly config: LauncherConfig;
  readonly envEntries: Readonly<Record<string, string | undefined>>;
}): void {
  const { tulipfarmHome, templatesDir, config, envEntries } = params;
  mkdirSync(tulipfarmHome, { recursive: true, mode: 0o700 });
  mkdirSync(join(tulipfarmHome, 'searxng'), { recursive: true, mode: 0o700 });

  copyFileSync(join(templatesDir, 'compose.yaml'), join(tulipfarmHome, 'compose.yaml'));
  copyFileSync(join(templatesDir, 'Caddyfile'), join(tulipfarmHome, 'Caddyfile'));
  copyFileSync(join(templatesDir, 'searxng/settings.yml'), join(tulipfarmHome, 'searxng/settings.yml'));

  writeFileSync(join(tulipfarmHome, 'compose.override.yaml'), buildComposeOverrideYaml(config), { mode: 0o600 });

  const envPath = join(tulipfarmHome, '.env');
  writeFileSync(envPath, formatEnvFile(envEntries), { mode: 0o600 });
  chmodSync(envPath, 0o600);

  const configPath = join(tulipfarmHome, 'config.json');
  writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`, { mode: 0o600 });
  chmodSync(configPath, 0o600);
}
