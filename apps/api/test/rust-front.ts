import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { apiBinary } from '../src/api-binary.ts';
import type { FastifyInstance } from 'fastify';

const http = globalThis.fetch;

export async function rustFront(app: FastifyInstance, databaseUrl?: string) {
  if (databaseUrl) {
    app.get('/v1/internal/auth-options', () => ({ turnstileSiteKey: null, google: false, magicLink: true }));
    app.get('/v1/internal/guide-options', (_, reply) =>
      reply.header('access-control-allow-origin', process.env.WEB_ORIGIN!).send({
        enabled: true,
        modelAvailable: false,
        turnstileSiteKey: null,
        appOrigin: process.env.WEB_ORIGIN,
        googleAvailable: false,
        messageCharacters: 1200,
      }),
    );
  }
  const fallback = await app.listen({ host: '127.0.0.1', port: 0 });
  const child = spawn(apiBinary(), [], {
    env: {
      ...process.env,
      ...(databaseUrl ? { DATABASE_URL: databaseUrl } : {}),
      TULIPFARM_API_BIND: '127.0.0.1',
      TULIPFARM_API_PORT: '0',
      TULIPFARM_API_FALLBACK: fallback,
      TULIPFARM_API_ORIGIN: 'http://127.0.0.1',
    },
    stdio: ['ignore', 'pipe', 'inherit'],
  });
  const closed = once(child, 'close');
  const lines = createInterface({ input: child.stdout });
  const logs: string[] = [];
  lines.on('line', line => logs.push(line));
  const close = async () => {
    child.kill('SIGTERM');
    await closed;
  };
  try {
    const [address] = await Promise.race([
      once(lines, 'line', { signal: AbortSignal.timeout(10000) }),
      closed.then(() => {
        throw new Error('Rust API exited before readiness');
      }),
    ]);
    if (!/^http:\/\/127\.0\.0\.1:\d+$/.test(address)) throw new Error('Unexpected Rust listener address');
    return {
      address,
      close,
      logs,
      async inject({
        url,
        method = 'GET',
        headers = {},
        payload,
      }: {
        url: string;
        method?: string;
        headers?: Record<string, string>;
        payload?: unknown;
      }) {
        const response = await http(address + url, {
          method,
          headers: { ...headers, ...(payload ? { 'content-type': 'application/json' } : {}) },
          body: JSON.stringify(payload),
        });
        const body = await response.text();
        return {
          statusCode: response.status,
          headers: Object.fromEntries(response.headers),
          body,
          json: () => JSON.parse(body),
        };
      },
    };
  } catch (error) {
    await close();
    throw error;
  }
}
