import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { createTestSession, startRustApiServer, type RustApiServer } from '@tulipfarm/test-harness';
import { encryptCredential } from '@tulipfarm/workspaces/credentials';

const runtimeKey = { keyId: 'test', key: Buffer.from('11'.repeat(32), 'hex') };
const migrationKey = { keyId: 'test', key: Buffer.from('22'.repeat(32), 'hex') };
const confirmationKey = { keyId: 'test', key: Buffer.from('33'.repeat(32), 'hex') };

export interface WorkflowTestRequest {
  method: string;
  url: string;
  headers: IncomingMessage['headers'];
  body: Buffer;
}

export interface WorkflowTestOverrideResponse {
  status: number;
  body?: unknown;
  headers?: Record<string, string>;
}

export interface WorkflowTestResponseInfo {
  method: string;
  url: string;
  requestBody: Buffer;
  status: number;
  responseBody: Buffer;
}

export interface StartWorkflowTestApiOptions {
  db: {
    platform: { query: (sql: string, params?: unknown[]) => Promise<{ rows: Record<string, unknown>[] }> };
    connectionString: string;
    registerPlatform: () => Promise<void>;
    login: (workspace: unknown, role?: string) => string;
  };
  workspaceRecord: { id: string; userId: string; membershipId: string };
  workspace: {
    id: string;
    name: string;
    slug: string;
    createdAt: string;
    status: string;
    soulCommit: string;
  };
  session: {
    session: { id: string; userId: string };
    user: { id: string; name: string; email: string };
  };
  origin: string;
  port: number;
  onRequest?: (
    request: WorkflowTestRequest,
  ) => Promise<WorkflowTestOverrideResponse | undefined> | WorkflowTestOverrideResponse | undefined;
  onResponse?: (info: WorkflowTestResponseInfo) => Promise<void> | void;
}

function setCorsHeaders(req: IncomingMessage, res: ServerResponse, origin: string) {
  res.setHeader('access-control-allow-origin', origin);
  res.setHeader('access-control-allow-credentials', 'true');
  res.setHeader('access-control-allow-methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
  const requested = req.headers['access-control-request-headers'];
  res.setHeader(
    'access-control-allow-headers',
    typeof requested === 'string' && requested.length > 0 ? requested : 'content-type, authorization, x-requested-with',
  );
  res.setHeader('vary', 'Origin');
}

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  return Buffer.concat(chunks);
}

export async function startWorkflowTestApi(options: StartWorkflowTestApiOptions) {
  const { db, workspaceRecord: w, workspace, session, origin, port, onRequest, onResponse } = options;

  const testSession = await createTestSession(db.platform, {
    userId: w.userId,
    email: session.user.email,
    name: session.user.name,
    emailVerified: true,
  });

  await db.registerPlatform();
  await db.platform.query(
    "UPDATE app.workspace_storage SET stage = 'ready', runtime_credential = $2, migration_credential = $3, confirmation_credential = $4 WHERE workspace_id = $1",
    [
      w.id,
      JSON.stringify(
        encryptCredential(db.login(w), { workspaceId: w.id, generation: 1, capability: 'runtime' }, runtimeKey),
      ),
      JSON.stringify(
        encryptCredential(
          db.login(w, 'migration'),
          { workspaceId: w.id, generation: 1, capability: 'migration' },
          migrationKey,
        ),
      ),
      JSON.stringify(
        encryptCredential(
          db.login(w, 'confirmation'),
          { workspaceId: w.id, generation: 1, capability: 'confirmation' },
          confirmationKey,
        ),
      ),
    ],
  );

  let api: RustApiServer | undefined;
  const proxy = createServer(async (req, res) => {
    try {
      setCorsHeaders(req, res, origin);
      if (req.method === 'OPTIONS') {
        res.statusCode = 204;
        res.end();
        return;
      }

      const method = req.method ?? 'GET';
      const url = req.url ?? '/';
      const parsed = new URL(url, `http://127.0.0.1:${port}`);
      const body = method === 'GET' || method === 'HEAD' ? Buffer.alloc(0) : await readBody(req);

      if (onRequest) {
        const override = await onRequest({ method, url, headers: req.headers, body });
        if (override) {
          res.statusCode = override.status;
          if (override.headers) {
            for (const [k, v] of Object.entries(override.headers)) res.setHeader(k, v);
          }
          if (override.body === undefined) {
            res.end();
          } else if (typeof override.body === 'string' || Buffer.isBuffer(override.body)) {
            res.end(override.body);
          } else {
            res.setHeader('content-type', 'application/json');
            res.end(JSON.stringify(override.body));
          }
          return;
        }
      }

      if (method === 'GET' && parsed.pathname === '/v1/auth/get-session') {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify(session));
        return;
      }
      if (method === 'GET' && parsed.pathname === '/v1/workspaces') {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify([workspace]));
        return;
      }
      if (method === 'GET' && parsed.pathname === `/v1/workspaces/${workspace.slug}`) {
        res.setHeader('content-type', 'application/json');
        res.end(JSON.stringify(workspace));
        return;
      }
      if (method === 'GET' && parsed.pathname === `/v1/workspaces/${w.id}/governance/me`) {
        res.setHeader('content-type', 'application/json');
        res.end(
          JSON.stringify({
            membershipId: w.membershipId,
            role: 'admin',
            teams: [],
            capabilities: { manageGovernance: true, canLeave: true },
          }),
        );
        return;
      }

      const forwardHeaders: Record<string, string> = {
        cookie: testSession.cookie,
        origin,
      };
      for (const [key, value] of Object.entries(req.headers)) {
        const lower = key.toLowerCase();
        if (
          lower === 'host' ||
          lower === 'connection' ||
          lower === 'content-length' ||
          lower === 'cookie' ||
          lower === 'origin'
        ) {
          continue;
        }
        if (typeof value === 'string') {
          forwardHeaders[lower] = value;
        } else if (Array.isArray(value)) {
          forwardHeaders[lower] = value.join(', ');
        }
      }

      const upstream = await fetch(`${api!.origin}${url}`, {
        method,
        headers: forwardHeaders,
        body: method === 'GET' || method === 'HEAD' ? undefined : new Uint8Array(body),
      });
      const responseBody = Buffer.from(await upstream.arrayBuffer());
      if (onResponse) {
        await onResponse({ method, url, requestBody: body, status: upstream.status, responseBody });
      }
      res.statusCode = upstream.status;
      upstream.headers.forEach((value, key) => {
        const lower = key.toLowerCase();
        if (lower === 'transfer-encoding' || lower === 'content-length' || lower.startsWith('access-control-')) return;
        res.setHeader(key, value);
      });
      res.end(responseBody);
    } catch (error) {
      res.statusCode = 500;
      res.setHeader('content-type', 'application/json');
      res.end(JSON.stringify({ error: { code: 'internal', message: String(error) } }));
    }
  });

  try {
    api = await startRustApiServer({
      databaseUrl: db.connectionString,
      webOrigin: origin,
      env: {
        WORKSPACE_RUNTIME_KEY_ID: runtimeKey.keyId,
        WORKSPACE_RUNTIME_KEY: runtimeKey.key.toString('hex'),
        WORKSPACE_MIGRATION_KEY_ID: migrationKey.keyId,
        WORKSPACE_MIGRATION_KEY: migrationKey.key.toString('hex'),
        WORKSPACE_CONFIRMATION_KEY_ID: confirmationKey.keyId,
        WORKSPACE_CONFIRMATION_KEY: confirmationKey.key.toString('hex'),
      },
    });
    await new Promise<void>((resolve, reject) => {
      proxy.once('error', reject);
      proxy.listen(port, '127.0.0.1', () => resolve());
    });
  } catch (error) {
    await api?.close();
    if (proxy.listening) await new Promise<void>(resolve => proxy.close(() => resolve()));
    throw error;
  }

  return {
    api,
    close: async () => {
      if (proxy.listening) await new Promise<void>(resolve => proxy.close(() => resolve()));
      await api?.close();
    },
  };
}
