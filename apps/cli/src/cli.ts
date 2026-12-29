#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const PACKAGE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_RELEASE_BASE = 'https://github.com/TulipFarm/tulipfarm/releases/download';

export function packageVersion(): string {
  const pkgPath = join(PACKAGE_ROOT, 'package.json');
  const parsed = JSON.parse(readFileSync(pkgPath, 'utf8')) as { version?: string };
  return parsed.version ?? '0.1.8';
}

export function rustTargetTriple(platform: NodeJS.Platform, arch: string): string | null {
  if (platform === 'darwin' && arch === 'arm64') return 'aarch64-apple-darwin';
  if (platform === 'darwin' && arch === 'x64') return 'x86_64-apple-darwin';
  if (platform === 'linux' && arch === 'x64') return 'x86_64-unknown-linux-musl';
  if (platform === 'linux' && arch === 'arm64') return 'aarch64-unknown-linux-musl';
  if (platform === 'win32' && arch === 'x64') return 'x86_64-pc-windows-msvc';
  return null;
}

export function binaryFileName(platform: NodeJS.Platform): string {
  return platform === 'win32' ? 'tulipfarm.exe' : 'tulipfarm';
}

export function cachedBinaryPath(
  env: NodeJS.ProcessEnv,
  homeDir: string,
  version: string,
  platform: NodeJS.Platform,
): string {
  const tfHome = env.TULIPFARM_HOME?.trim() ? resolve(env.TULIPFARM_HOME.trim()) : join(homeDir, '.tulipfarm');
  return join(tfHome, 'bin', version, binaryFileName(platform));
}

export function findLocalBinary(options: {
  readonly env: NodeJS.ProcessEnv;
  readonly homeDir: string;
  readonly platform: NodeJS.Platform;
  readonly version: string;
  readonly packageRoot?: string | undefined;
}): string | null {
  const envBin = options.env.TULIPFARM_CLI_BIN?.trim();
  if (envBin && existsSync(envBin)) return envBin;

  const pkgRoot = options.packageRoot ?? PACKAGE_ROOT;
  const binName = binaryFileName(options.platform);
  const candidates = [
    join(pkgRoot, 'bin', binName),
    resolve(pkgRoot, '../../target/release', binName),
    resolve(pkgRoot, '../../target/debug', binName),
    cachedBinaryPath(options.env, options.homeDir, options.version, options.platform),
  ];

  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return null;
}

async function downloadReleaseBinary(options: {
  readonly env: NodeJS.ProcessEnv;
  readonly homeDir: string;
  readonly platform: NodeJS.Platform;
  readonly arch: string;
  readonly version: string;
}): Promise<string> {
  const target = rustTargetTriple(options.platform, options.arch);
  if (!target) {
    throw new Error(`Unsupported platform ${options.platform}/${options.arch} for TulipFarm CLI.`);
  }
  const baseUrl = (options.env.TULIPFARM_CLI_RELEASE_BASE_URL?.trim() || DEFAULT_RELEASE_BASE).replace(/\/$/, '');
  const archiveExt = options.platform === 'win32' ? 'zip' : 'tar.gz';
  const assetName = `tulipfarm-${target}.${archiveExt}`;
  const release = `${baseUrl}/cli-v${options.version}`;
  const url = `${release}/${assetName}`;

  const response = await fetch(url);
  if (!response.ok) {
    throw new Error(`Failed to download ${url} (HTTP ${response.status}).`);
  }

  const bytes = Buffer.from(await response.arrayBuffer());
  const sums = await fetch(`${release}/SHA256SUMS.txt`);
  if (!sums.ok) throw new Error(`Failed to download SHA256SUMS.txt (HTTP ${sums.status}).`);
  const matches = (await sums.text()).split(/\r?\n/).filter(line => line.trim().split(/\s+/).includes(assetName));
  const digest = createHash('sha256').update(bytes).digest('hex');
  if (matches.length !== 1 || matches[0]?.toLowerCase() !== `${digest}  ${assetName}`) {
    throw new Error(`SHA256 verification failed for ${assetName}.`);
  }

  const destPath = cachedBinaryPath(options.env, options.homeDir, options.version, options.platform);
  mkdirSync(dirname(destPath), { recursive: true, mode: 0o700 });
  const destDir = mkdtempSync(join(dirname(destPath), '.download-'));
  const archivePath = join(destDir, assetName);
  const binary = join(destDir, binaryFileName(options.platform));
  try {
    writeFileSync(archivePath, bytes);
    if (options.platform === 'win32') {
      const extract = spawnSync(
        'powershell',
        ['-NoProfile', '-Command', `Expand-Archive -Force -Path '${archivePath}' -DestinationPath '${destDir}'`],
        { stdio: 'pipe' },
      );
      if (extract.status !== 0) {
        throw new Error(`Failed to extract ${assetName}.`);
      }
    } else {
      const extract = spawnSync('tar', ['-xzf', archivePath, '-C', destDir], { stdio: 'pipe' });
      if (extract.status !== 0) {
        throw new Error(`Failed to extract ${assetName}: ${extract.stderr?.toString() ?? ''}`);
      }
    }
    if (!existsSync(binary)) {
      throw new Error(`Downloaded archive did not contain ${binaryFileName(options.platform)}.`);
    }
    if (options.platform !== 'win32') chmodSync(binary, 0o755);
    renameSync(binary, destPath);
  } finally {
    rmSync(destDir, { recursive: true, force: true });
  }
  return destPath;
}

export async function resolveBinary(options?: {
  readonly env?: NodeJS.ProcessEnv | undefined;
  readonly homeDir?: string | undefined;
  readonly platform?: NodeJS.Platform | undefined;
  readonly arch?: string | undefined;
  readonly version?: string | undefined;
  readonly packageRoot?: string | undefined;
}): Promise<string> {
  const env = options?.env ?? process.env;
  const homeDir = options?.homeDir ?? homedir();
  const platform = options?.platform ?? process.platform;
  const arch = options?.arch ?? process.arch;
  const version = options?.version ?? packageVersion();

  const local = findLocalBinary({ env, homeDir, platform, version, packageRoot: options?.packageRoot });
  if (local) return local;

  return downloadReleaseBinary({ env, homeDir, platform, arch, version });
}

export async function runWrapper(argv: readonly string[]): Promise<number> {
  const binPath = await resolveBinary();
  const result = spawnSync(binPath, [...argv], {
    stdio: 'inherit',
    env: { ...process.env, TULIPFARM_LAUNCHER_PATH: PACKAGE_ROOT },
  });
  if (result.error) {
    console.error(`Failed to execute ${binPath}: ${result.error.message}`);
    return 1;
  }
  return result.status ?? 1;
}

function isDirectInvocation(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return realpathSync(entry) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return entry.endsWith('/tulipfarm') || entry.endsWith('/cli.js');
  }
}

if (isDirectInvocation()) {
  runWrapper(process.argv.slice(2))
    .then(code => {
      process.exitCode = code;
    })
    .catch(error => {
      console.error(error instanceof Error ? error.message : String(error));
      process.exitCode = 1;
    });
}
