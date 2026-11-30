import { spawn, type ChildProcess } from 'node:child_process';
import { existsSync } from 'node:fs';
import { createServer } from 'node:net';
import { once } from 'node:events';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { DEFAULT_TEST_AUTH_SECRET } from './auth.ts';

const repoRoot = resolve(fileURLToPath(new URL('../../..', import.meta.url)));

export function resolveRustApiBinary(): string {
  const fromEnv = process.env.TULIPFARM_API_BIN?.trim();
  if (fromEnv) {
    if (!existsSync(fromEnv)) throw new Error(`TULIPFARM_API_BIN not found: ${fromEnv}`);
    return fromEnv;
  }
  const candidates = [
    resolve(repoRoot, 'target/debug/tulipfarm-api'),
    resolve(repoRoot, 'target/release/tulipfarm-api'),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  throw new Error(
    `tulipfarm-api binary not found (checked ${candidates.join(', ')}). Run 'cargo build --bin tulipfarm-api' first.`,
  );
}

export async function findFreePort(): Promise<number> {
  const server = createServer();
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  await new Promise<void>((resolveClose, rejectClose) =>
    server.close(err => (err ? rejectClose(err) : resolveClose())),
  );
  if (!port) throw new Error('Failed to allocate ephemeral port');
  return port;
}

export interface InjectOptions {
  method?: string;
  url: string;
  headers?: Record<string, string | undefined>;
  payload?: unknown;
}

export interface InjectResponse {
  statusCode: number;
  headers: Record<string, string>;
  body: string;
  json: <T = unknown>() => T;
}

export interface RustApiServer {
  origin: string;
  port: number;
  process: ChildProcess;
  output: () => string;
  fetch: (path: string, init?: RequestInit) => Promise<Response>;
  inject: (options: InjectOptions | string) => Promise<InjectResponse>;
  close: () => Promise<void>;
}

export interface StartRustApiOptions {
  databaseUrl: string;
  port?: number;
  webOrigin?: string;
  betterAuthSecret?: string;
  temporalAddress?: string;
  turnstileSiteverifyUrl?: string;
  env?: Record<string, string | undefined>;
  readyTimeoutMs?: number;
}

export async function startRustApiServer(options: StartRustApiOptions): Promise<RustApiServer> {
  const binary = resolveRustApiBinary();
  const port = options.port ?? (await findFreePort());
  const origin = `http://127.0.0.1:${port}`;
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined) env[key] = value;
  }
  Object.assign(env, {
    HOST: '127.0.0.1',
    PORT: String(port),
    NODE_ENV: 'test',
    DATABASE_URL: options.databaseUrl,
    WEB_ORIGIN: options.webOrigin ?? 'http://localhost:5173',
    BETTER_AUTH_SECRET: options.betterAuthSecret ?? process.env.BETTER_AUTH_SECRET ?? DEFAULT_TEST_AUTH_SECRET,
    API_RATE_LIMIT_PER_MINUTE: '100000',
  });
  if (options.temporalAddress) env.TEMPORAL_ADDRESS = options.temporalAddress;
  if (options.turnstileSiteverifyUrl) env.TURNSTILE_SITEVERIFY_URL = options.turnstileSiteverifyUrl;
  if (options.env) {
    for (const [key, value] of Object.entries(options.env)) {
      if (value === undefined) delete env[key];
      else env[key] = value;
    }
  }

  let logs = '';
  const child = spawn(binary, [], {
    cwd: repoRoot,
    env,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  child.stdout.on('data', chunk => {
    logs = (logs + chunk.toString()).slice(-30000);
  });
  child.stderr.on('data', chunk => {
    logs = (logs + chunk.toString()).slice(-30000);
  });

  const deadline = Date.now() + (options.readyTimeoutMs ?? 15000);
  let ready = false;
  while (Date.now() < deadline) {
    if (child.exitCode !== null) {
      throw new Error(`tulipfarm-api exited early (${child.exitCode}):\n${logs}`);
    }
    try {
      const response = await globalThis.fetch(`${origin}/v1/health/live`);
      if (response.ok) {
        ready = true;
        break;
      }
    } catch {
      // Waiting for listener bind.
    }
    await delay(50);
  }
  if (!ready) {
    child.kill('SIGKILL');
    throw new Error(`tulipfarm-api did not become ready at ${origin} within timeout:\n${logs}`);
  }

  async function close(): Promise<void> {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const exited = once(child, 'exit');
    child.kill('SIGTERM');
    const race = await Promise.race([exited.then(() => 'exited'), delay(3000).then(() => 'timeout')]);
    if (race === 'timeout' && child.exitCode === null) {
      child.kill('SIGKILL');
      await exited;
    }
  }

  async function inject(input: InjectOptions | string): Promise<InjectResponse> {
    const req: InjectOptions = typeof input === 'string' ? { url: input } : input;
    const headers: Record<string, string> = {};
    if (req.headers) {
      for (const [k, v] of Object.entries(req.headers)) {
        if (v !== undefined) headers[k] = v;
      }
    }
    let body: string | undefined;
    if (req.payload !== undefined) {
      if (typeof req.payload === 'string') {
        body = req.payload;
      } else {
        body = JSON.stringify(req.payload);
        if (!Object.keys(headers).some(k => k.toLowerCase() === 'content-type')) {
          headers['content-type'] = 'application/json';
        }
      }
    }
    const response = await globalThis.fetch(`${origin}${req.url}`, {
      method: req.method ?? 'GET',
      headers,
      ...(body !== undefined ? { body } : {}),
      redirect: 'manual',
    });
    const text = await response.text();
    const outHeaders: Record<string, string> = {};
    response.headers.forEach((value, key) => {
      outHeaders[key.toLowerCase()] = value;
    });
    return {
      statusCode: response.status,
      headers: outHeaders,
      body: text,
      json: <T = unknown>() => JSON.parse(text) as T,
    };
  }

  return {
    origin,
    port,
    process: child,
    output: () => logs,
    fetch: (path, init) => globalThis.fetch(`${origin}${path}`, init),
    inject,
    close,
  };
}
