import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { z } from 'zod';
import { AccessDenied, lockAndResolveHuman } from '@tulipfarm/access';
import { FileError, type createFiles } from '@tulipfarm/files';
import { fileNameSchema, newFileSchema } from '@tulipfarm/files/contracts';
import type { createGoogleWorkspaceService } from '@tulipfarm/google-workspace';
import {
  callbackSchema,
  GoogleCallbackError,
  GoogleWorkspaceError,
  sessionPrincipalSchema,
} from '@tulipfarm/google-workspace/contracts';
import type { createGmailHeartbeat } from '@tulipfarm/google-workspace/heartbeat';
import {
  heartbeatCommandSchema,
  HeartbeatError,
  heartbeatPageSchema,
  heartbeatRetrySchema,
} from '@tulipfarm/google-workspace/heartbeat-contracts';
import type { createGoogleApproval } from '@tulipfarm/google-workspace/operation-approval';
import { GoogleOperationError } from '@tulipfarm/google-workspace/operation-contracts';
import { GoogleLifecycleError, type createGoogleOperations } from '@tulipfarm/google-workspace/operations';
import {
  approvalDecisionSchema,
  googleAppSchema,
  googleBeginOptionsSchema,
  googleCallbackOutcomeSchema,
  googleExportFormatSchema,
  GoogleFileError,
  googleFileReferenceSchema,
  googleGrantsUpdateSchema,
  googleOperationCatalog,
  googleProposalListQuerySchema,
  operationRequestSchema,
  proposalRequestSchema,
} from '@tulipfarm/google-workspace/public-contracts';
import { commonCompatibility, StorageUnavailableError } from '@tulipfarm/workspace-storage/runtime';

const copyBodySchema = z.strictObject({
  name: fileNameSchema,
  parentId: z.uuid().nullable(),
  source: googleFileReferenceSchema,
  format: z.enum(['original', ...googleExportFormatSchema.options]),
});

const fileErrorStatus: Record<string, number> = {
  'not-found': 404,
  conflict: 409,
  'quota-exceeded': 409,
  'too-large': 413,
  'invalid-name': 400,
  'invalid-request': 400,
  'unsupported-media-type': 415,
  unavailable: 503,
};

export interface GoogleTestSession {
  user: { id: string; name?: string; email?: string };
  session: { id: string; userId?: string };
}

export interface GoogleTestApiOptions {
  origin: string;
  auth: { api: { getSession: (input: { headers: Headers }) => Promise<GoogleTestSession | null> } };
  runtime: Parameters<typeof createGoogleOperations>[0]['runtime'];
  service: ReturnType<typeof createGoogleWorkspaceService>;
  operations?: ReturnType<typeof createGoogleOperations>;
  approve?: ReturnType<typeof createGoogleApproval>;
  heartbeat?: ReturnType<typeof createGmailHeartbeat>;
  files?: ReturnType<typeof createFiles>;
  onRequest?: (req: {
    method: string;
    url: string;
    headers: IncomingMessage['headers'];
  }) => Promise<{ status: number; body?: unknown } | undefined> | { status: number; body?: unknown } | undefined;
  onMutation?: (info: { path: string; method: string; body: unknown }) => void;
  onResponse?: (info: { path: string; method: string; status: number; payload: string }) => string | undefined;
}

async function readBody(req: IncomingMessage): Promise<Buffer> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  return Buffer.concat(chunks);
}

function setCors(res: ServerResponse, origin: string) {
  res.setHeader('access-control-allow-origin', origin);
  res.setHeader('access-control-allow-credentials', 'true');
  res.setHeader('access-control-allow-methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
  res.setHeader('access-control-allow-headers', 'content-type, authorization, x-requested-with');
  res.setHeader('vary', 'Origin');
}

function queryObject(url: URL): Record<string, string> {
  const out: Record<string, string> = {};
  url.searchParams.forEach((value, key) => {
    out[key] = value;
  });
  return out;
}

export async function startGoogleTestApi(options: GoogleTestApiOptions) {
  const { origin, auth, runtime, service, operations, approve, heartbeat, files, onRequest, onMutation, onResponse } =
    options;

  const server = createServer(async (req, res) => {
    setCors(res, origin);
    res.setHeader('cache-control', 'no-store');
    res.setHeader('referrer-policy', 'no-referrer');

    const method = (req.method ?? 'GET').toUpperCase();
    const rawUrl = req.url ?? '/';
    const parsed = new URL(rawUrl, 'http://127.0.0.1');
    const path = parsed.pathname;
    const rel = path.replace(/^\/v1/, '');

    if (method === 'OPTIONS') {
      res.statusCode = 204;
      res.end();
      return;
    }

    const send = (status: number, body?: unknown, contentType = 'application/json') => {
      let payload = body === undefined ? '' : typeof body === 'string' ? body : JSON.stringify(body);
      if (onResponse) {
        const replaced = onResponse({ path: rawUrl, method, status, payload });
        if (replaced !== undefined) payload = replaced;
      }
      res.statusCode = status;
      if (contentType) res.setHeader('content-type', contentType);
      res.end(payload);
    };

    const redirectCallback = (outcome: string, workspaceId?: string) => {
      const target = new URL('/google-workspace/callback', origin);
      target.searchParams.set('outcome', outcome);
      if (workspaceId) target.searchParams.set('workspaceId', workspaceId);
      if (onResponse) onResponse({ path: rawUrl, method, status: 303, payload: '' });
      res.statusCode = 303;
      res.setHeader('location', target.href);
      res.end();
    };

    try {
      if (onRequest) {
        const override = await onRequest({ method, url: rawUrl, headers: req.headers });
        if (override) {
          send(override.status, override.body);
          return;
        }
      }

      const isCallback = method === 'GET' && rel === '/google-workspace/callback';
      if (!['GET', 'HEAD', 'OPTIONS'].includes(method) && req.headers.origin !== origin) {
        send(403, { error: 'untrusted-origin' });
        return;
      }

      const headers = new Headers();
      for (const [key, val] of Object.entries(req.headers)) {
        if (typeof val === 'string') headers.set(key, val);
        else if (Array.isArray(val)) headers.set(key, val.join('; '));
      }
      const session = await auth.api.getSession({ headers });
      if (!session) {
        if (isCallback) redirectCallback('sign-in-required');
        else send(401, { error: 'sign-in-required' });
        return;
      }
      const principal = sessionPrincipalSchema.parse({ userId: session.user.id, sessionId: session.session.id });

      const rawBody = method === 'GET' || method === 'HEAD' ? Buffer.alloc(0) : await readBody(req);
      const parsedBody =
        rawBody.length > 0 && (req.headers['content-type'] ?? '').includes('application/json')
          ? JSON.parse(rawBody.toString('utf8'))
          : undefined;
      if (onMutation && ['POST', 'DELETE'].includes(method)) {
        onMutation({ path: rawUrl, method, body: parsedBody });
      }

      let m: RegExpMatchArray | null;

      if (method === 'GET' && rel === '/google-workspace/availability') {
        send(200, await service.availability());
        return;
      }
      if (isCallback) {
        const cb = callbackSchema.parse(queryObject(parsed));
        await service.complete(principal, cb);
        redirectCallback('connected', cb.state.split('.')[0]);
        return;
      }

      if ((m = rel.match(/^\/workspaces\/([^/]+)\/google-workspace$/))) {
        const workspaceId = m[1];
        if (method === 'GET') {
          const status = await service.status(workspaceId, principal.userId);
          const accounts = await service.list(workspaceId, principal.userId);
          send(
            200,
            accounts.length > 1 || accounts.some(account => account.ownership === 'shared')
              ? { ...status, accounts }
              : status,
          );
          return;
        }
        if (method === 'DELETE') {
          send(200, await service.disconnect(workspaceId, principal.userId));
          return;
        }
      }

      if ((m = rel.match(/^\/workspaces\/([^/]+)\/google-workspace\/begin$/)) && method === 'POST') {
        const appParam = parsed.searchParams.get('app');
        const app = appParam ? googleAppSchema.parse(appParam) : undefined;
        const beginOptions = parsedBody !== undefined ? googleBeginOptionsSchema.parse(parsedBody) : undefined;
        send(200, await service.begin(m[1], principal, app, beginOptions));
        return;
      }

      if ((m = rel.match(/^\/workspaces\/([^/]+)\/google-workspace\/accounts$/)) && method === 'GET') {
        send(200, { accounts: await service.list(m[1], principal.userId) });
        return;
      }
      if ((m = rel.match(/^\/workspaces\/([^/]+)\/google-workspace\/accounts\/([^/]+)$/)) && method === 'DELETE') {
        send(200, await service.disconnect(m[1], principal.userId, m[2]));
        return;
      }
      if ((m = rel.match(/^\/workspaces\/([^/]+)\/google-workspace\/accounts\/([^/]+)\/grants$/))) {
        if (method === 'GET') {
          send(200, await service.listGrants(m[1], principal.userId, m[2]));
          return;
        }
        if (method === 'PUT') {
          send(200, await service.setGrants(m[1], principal.userId, m[2], googleGrantsUpdateSchema.parse(parsedBody)));
          return;
        }
      }

      if (heartbeat) {
        if ((m = rel.match(/^\/workspaces\/([^/]+)\/google-workspace\/heartbeat$/))) {
          if (method === 'GET') {
            send(200, await heartbeat.read(m[1], principal.userId));
            return;
          }
          if (method === 'POST') {
            send(200, await heartbeat.configure(m[1], principal.userId, heartbeatCommandSchema.parse(parsedBody)));
            return;
          }
        }
        if ((m = rel.match(/^\/workspaces\/([^/]+)\/google-workspace\/heartbeat\/results$/)) && method === 'GET') {
          send(200, await heartbeat.results(m[1], principal.userId, heartbeatPageSchema.parse(queryObject(parsed))));
          return;
        }
        if ((m = rel.match(/^\/workspaces\/([^/]+)\/google-workspace\/heartbeat\/retry$/)) && method === 'POST') {
          send(200, await heartbeat.retry(m[1], principal.userId, heartbeatRetrySchema.parse(parsedBody)));
          return;
        }
      }

      if (operations) {
        if ((m = rel.match(/^\/workspaces\/([^/]+)\/google-workspace\/operations\/catalog$/)) && method === 'GET') {
          await runtime.transaction(m[1], commonCompatibility, async tx => {
            await lockAndResolveHuman(tx, principal.userId);
          });
          send(200, { operations: googleOperationCatalog });
          return;
        }
        if ((m = rel.match(/^\/workspaces\/([^/]+)\/google-workspace\/operations\/read$/)) && method === 'POST') {
          send(200, await operations.read(m[1], principal.userId, operationRequestSchema.parse(parsedBody)));
          return;
        }
        if ((m = rel.match(/^\/workspaces\/([^/]+)\/google-workspace\/operations\/proposals$/))) {
          if (method === 'GET') {
            send(
              200,
              await operations.proposals(
                m[1],
                principal.userId,
                googleProposalListQuerySchema.parse(queryObject(parsed)),
              ),
            );
            return;
          }
          if (method === 'POST') {
            send(200, await operations.propose(m[1], principal.userId, proposalRequestSchema.parse(parsedBody)));
            return;
          }
        }
        if (
          (m = rel.match(/^\/workspaces\/([^/]+)\/google-workspace\/operations\/proposals\/([^/]+)$/)) &&
          method === 'GET'
        ) {
          send(200, await operations.proposal(m[1], principal.userId, m[2]));
          return;
        }
        if (
          (m = rel.match(/^\/workspaces\/([^/]+)\/google-workspace\/operations\/proposals\/([^/]+)\/decision$/)) &&
          method === 'POST'
        ) {
          if (!approve) {
            send(503, { error: 'operation-unavailable' });
            return;
          }
          send(200, await approve(m[1], principal.userId, m[2], approvalDecisionSchema.parse(parsedBody)));
          return;
        }
        if (
          (m = rel.match(/^\/workspaces\/([^/]+)\/google-workspace\/operations\/proposals\/([^/]+)\/execute$/)) &&
          method === 'POST'
        ) {
          send(200, await operations.execute(m[1], principal.userId, m[2]));
          return;
        }
        if (
          (m = rel.match(/^\/workspaces\/([^/]+)\/google-workspace\/operations\/files\/list$/)) &&
          method === 'POST'
        ) {
          send(200, await operations.listFiles(m[1], principal.userId, parsedBody));
          return;
        }
        if (
          (m = rel.match(/^\/workspaces\/([^/]+)\/google-workspace\/operations\/files\/metadata$/)) &&
          method === 'POST'
        ) {
          send(200, await operations.fileMetadata(m[1], principal.userId, parsedBody));
          return;
        }
        if (
          (m = rel.match(/^\/workspaces\/([^/]+)\/google-workspace\/operations\/files\/content$/)) &&
          method === 'POST'
        ) {
          const result = await operations.fileContent(m[1], principal.userId, parsedBody);
          if (result.kind === 'sheet-range') {
            send(200, result);
            return;
          }
          res.statusCode = 200;
          res.setHeader('content-type', result.mimeType);
          res.setHeader('x-content-type-options', 'nosniff');
          res.setHeader('content-security-policy', "sandbox; default-src 'none'");
          res.setHeader('content-disposition', 'attachment');
          res.setHeader('content-length', String(result.byteLength));
          res.end(Buffer.from(result.bytes.buffer, result.bytes.byteOffset, result.bytes.byteLength));
          return;
        }
      }

      if (files) {
        if ((m = rel.match(/^\/workspaces\/([^/]+)\/files\/library$/)) && method === 'GET') {
          const q = queryObject(parsed);
          send(200, await files.library(m[1], principal.userId, q as Parameters<typeof files.library>[2]));
          return;
        }
        if ((m = rel.match(/^\/workspaces\/([^/]+)\/files\/usage$/)) && method === 'GET') {
          send(200, await files.usage(m[1], principal.userId));
          return;
        }
        if ((m = rel.match(/^\/workspaces\/([^/]+)\/files\/recent$/)) && method === 'GET') {
          send(200, await files.recent(m[1], principal.userId));
          return;
        }
        if ((m = rel.match(/^\/workspaces\/([^/]+)\/files\/suggestions$/)) && method === 'GET') {
          send(200, await files.suggestions(m[1], principal.userId, queryObject(parsed) as never));
          return;
        }
        if ((m = rel.match(/^\/workspaces\/([^/]+)\/files$/)) && method === 'GET') {
          const q = queryObject(parsed);
          send(
            200,
            await files.list(m[1], principal.userId, {
              ...(q.parentId !== undefined ? { parentId: q.parentId === 'null' ? null : q.parentId } : {}),
              ...(q.query !== undefined ? { query: q.query } : {}),
              ...(q.trash !== undefined ? { trash: q.trash === 'true' } : {}),
              ...(q.after !== undefined ? { after: q.after } : {}),
            }),
          );
          return;
        }
        if ((m = rel.match(/^\/workspaces\/([^/]+)\/files\/([^/]+)$/)) && method === 'GET') {
          send(200, await files.read(m[1], principal.userId, m[2]));
          return;
        }
        if ((m = rel.match(/^\/workspaces\/([^/]+)\/files\/([^/]+)\/details$/)) && method === 'GET') {
          send(200, await files.details(m[1], principal.userId, m[2]));
          return;
        }
        if ((m = rel.match(/^\/workspaces\/([^/]+)\/files\/([^/]+)\/recent-use$/)) && method === 'POST') {
          await files.recordRecentUse(m[1], principal.userId, m[2]);
          send(200, { ok: true });
          return;
        }
        if ((m = rel.match(/^\/workspaces\/([^/]+)\/files\/([^/]+)\/content$/)) && method === 'GET') {
          const download = await files.download(m[1], principal.userId, m[2]);
          res.statusCode = 200;
          res.setHeader('content-type', download.mediaType);
          res.setHeader('x-content-type-options', 'nosniff');
          res.setHeader('content-disposition', `attachment; filename="${download.name}"`);
          res.end(download.bytes);
          return;
        }
        if (operations && (m = rel.match(/^\/workspaces\/([^/]+)\/files\/([^/]+)\/google-copy$/)) && method === 'PUT') {
          const input = copyBodySchema.parse(parsedBody);
          const { fileId: sourceId, expectedIntegration } = input.source;
          const source = {
            provider: 'google-drive' as const,
            accountId: expectedIntegration.accountId,
            fileId: sourceId,
            format: input.format,
          };
          const imported = await files.importFile(
            m[1],
            principal.userId,
            m[2],
            { name: input.name, parentId: input.parentId },
            source,
            async () => {
              const read = await operations.fileContent(
                m[1],
                principal.userId,
                input.format === 'original'
                  ? { kind: 'download', fileId: sourceId, expectedIntegration }
                  : { kind: 'export', format: input.format, fileId: sourceId, expectedIntegration },
              );
              if (read.kind !== 'binary') throw new GoogleFileError('unsupported-representation');
              const mediaType = newFileSchema.shape.mediaType.safeParse(read.mimeType.toLowerCase());
              return {
                content: read.bytes,
                mediaType: mediaType.success ? mediaType.data : 'application/octet-stream',
                version: read.version,
              };
            },
          );
          send(200, imported);
          return;
        }
      }

      send(404, { error: 'not-found' });
    } catch (error) {
      if (method === 'GET' && rel === '/google-workspace/callback') {
        if (error instanceof GoogleCallbackError) {
          redirectCallback(error.outcome, error.workspaceId);
          return;
        }
        const mapped =
          error instanceof GoogleWorkspaceError
            ? googleCallbackOutcomeSchema.safeParse(error.code)
            : { success: false as const };
        const outcome =
          mapped.success && mapped.data !== 'connected'
            ? mapped.data
            : error instanceof AccessDenied
              ? 'integration-not-found'
              : error instanceof StorageUnavailableError
                ? 'integrations-unavailable'
                : error instanceof z.ZodError
                  ? 'invalid-request'
                  : 'integration-operation-failed';
        redirectCallback(outcome);
        return;
      }
      if (error instanceof AccessDenied) {
        send(
          404,
          rel.includes('/heartbeat')
            ? { error: 'heartbeat-not-found' }
            : rel.includes('/operations')
              ? { error: 'operation-not-found' }
              : rel.includes('/files')
                ? { error: 'file-not-found' }
                : { error: 'integration-not-found' },
        );
        return;
      }
      if (error instanceof FileError) {
        send(fileErrorStatus[error.code] ?? 500, { error: `file-${error.code}` });
        return;
      }
      if (error instanceof GoogleFileError) {
        send(error.code === 'transfer-busy' ? 429 : error.code === 'transfer-timeout' ? 504 : 409, {
          error: error.code,
        });
        return;
      }
      if (
        error instanceof HeartbeatError ||
        error instanceof GoogleLifecycleError ||
        error instanceof GoogleOperationError
      ) {
        send(409, { error: error.code });
        return;
      }
      if (error instanceof GoogleWorkspaceError) {
        const statuses: Record<string, number> = {
          'not-configured': 503,
          'invalid-state': 400,
          'consent-denied': 400,
          'reconnect-required': 409,
          'insufficient-scope': 409,
          'stale-integration': 409,
          'provider-unavailable': 502,
          'credential-unavailable': 503,
          'account-limit': 409,
          'grants-conflict': 409,
          'invalid-grant': 400,
        };
        send(statuses[error.code] ?? 409, { error: error.code });
        return;
      }
      if (error instanceof StorageUnavailableError) {
        send(503, { error: rel.includes('/files') ? 'files-unavailable' : 'integrations-unavailable' });
        return;
      }
      if (error instanceof z.ZodError) {
        send(400, { error: 'invalid-request' });
        return;
      }
      send(500, { error: 'integration-operation-failed' });
    }
  });

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => resolve());
  });
  const address = server.address();
  const port = typeof address === 'object' && address ? address.port : 0;
  const listeningOrigin = `http://127.0.0.1:${port}`;

  return {
    listeningOrigin,
    close: async () => {
      server.closeAllConnections();
      await new Promise<void>(resolve => server.close(() => resolve()));
    },
  };
}
