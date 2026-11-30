import { createServer, type Server } from 'node:http';
import { once } from 'node:events';

export interface TurnstileStubRequest {
  secret: string | null;
  response: string | null;
}

export interface TurnstileStub {
  url: string;
  requests: TurnstileStubRequest[];
  close: () => Promise<void>;
}

export async function startTurnstileStub(
  handler?: (req: TurnstileStubRequest) => { status?: number; body: Record<string, unknown> },
): Promise<TurnstileStub> {
  const requests: TurnstileStubRequest[] = [];
  const server: Server = createServer(async (req, res) => {
    const chunks: Buffer[] = [];
    for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    const params = new URLSearchParams(Buffer.concat(chunks).toString('utf8'));
    const entry: TurnstileStubRequest = {
      secret: params.get('secret'),
      response: params.get('response'),
    };
    requests.push(entry);
    const result = handler
      ? handler(entry)
      : {
          status: 200,
          body: {
            success: true,
            hostname: 'localhost',
            action: 'create_workspace',
            metadata: { result_with_testing_key: true },
          },
        };
    res.writeHead(result.status ?? 200, { 'content-type': 'application/json' });
    res.end(JSON.stringify(result.body));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('Turnstile stub failed to bind');
  return {
    url: `http://127.0.0.1:${address.port}/turnstile/v0/siteverify`,
    requests,
    close: () => new Promise<void>((resolve, reject) => server.close(err => (err ? reject(err) : resolve()))),
  };
}
