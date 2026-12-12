import { createServer } from 'node:net';
import { join } from 'node:path';
import type { ExecFn, FetchFn, LauncherConfig } from './types.ts';

function canBindPort(port: number, host: string): Promise<boolean> {
  return new Promise(resolve => {
    const server = createServer();
    server.unref();
    server.once('error', () => resolve(false));
    server.listen({ port, host, exclusive: true }, () => {
      server.close(() => resolve(true));
    });
  });
}

export async function findAvailablePort(preferredPort: number, host = '127.0.0.1', maxOffset = 100): Promise<number> {
  for (let offset = 0; offset <= maxOffset; offset += 1) {
    const candidate = preferredPort + offset;
    if (candidate > 65535) break;
    if (await canBindPort(candidate, host)) return candidate;
  }
  return preferredPort;
}

export async function isServiceRunning(
  tulipfarmHome: string,
  config: LauncherConfig,
  service: string,
  exec: ExecFn,
): Promise<boolean> {
  try {
    const result = await exec(
      'docker',
      buildComposeArgs(tulipfarmHome, config, ['ps', '--status', 'running', '-q', service]),
    );
    return result.code === 0 && result.stdout.trim().length > 0;
  } catch {
    return false;
  }
}

export async function checkDocker(exec: ExecFn): Promise<{ readonly ok: boolean; readonly error?: string }> {
  try {
    const info = await exec('docker', ['info', '--format', '{{.ServerVersion}}']);
    if (info.code !== 0) {
      return {
        ok: false,
        error:
          'Docker daemon is not running. Start Docker Desktop, OrbStack, or Colima (Linux: sudo systemctl start docker) and retry.',
      };
    }
    const compose = await exec('docker', ['compose', 'version']);
    if (compose.code !== 0) {
      return {
        ok: false,
        error: 'Docker Compose v2 plugin is required (`docker compose version` failed). Update Docker and retry.',
      };
    }
    return { ok: true };
  } catch {
    return {
      ok: false,
      error:
        'Docker is not installed or not on PATH. Install Docker Desktop, OrbStack, or Docker Engine with Compose v2.',
    };
  }
}

export function buildComposeArgs(
  tulipfarmHome: string,
  config: LauncherConfig,
  subcommand: readonly string[],
): string[] {
  const args = [
    'compose',
    '-p',
    'tulipfarm-self-host',
    '-f',
    join(tulipfarmHome, 'compose.yaml'),
    '-f',
    join(tulipfarmHome, 'compose.override.yaml'),
    '--env-file',
    join(tulipfarmHome, '.env'),
  ];
  for (const profile of config.profiles) {
    args.push('--profile', profile);
  }
  args.push(...subcommand);
  return args;
}

export async function waitForHealth(
  baseUrl: string,
  timeoutMs: number,
  fetchFn: FetchFn,
  sleepFn: (ms: number) => Promise<void> = ms => new Promise(resolve => setTimeout(resolve, ms)),
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  const healthUrl = `${baseUrl.replace(/\/$/, '')}/v1/health`;
  while (Date.now() < deadline) {
    try {
      const response = await fetchFn(healthUrl, { signal: AbortSignal.timeout(2000) });
      if (response.ok) return true;
    } catch {
      void 0;
    }
    await sleepFn(1500);
  }
  return false;
}

export async function openBrowser(url: string, platform: NodeJS.Platform, exec: ExecFn): Promise<void> {
  try {
    if (platform === 'darwin') {
      await exec('open', [url]);
      return;
    }
    if (platform === 'win32') {
      await exec('cmd.exe', ['/c', 'start', '', url]);
      return;
    }
    await exec('xdg-open', [url]);
  } catch {
    void 0;
  }
}
