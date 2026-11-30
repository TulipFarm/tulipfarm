import { AccessDenied } from '@tulipfarm/access';
import { conversationPage, conversationPages } from '@tulipfarm/conversations/pages';
import { GitHubAccountError, type createGitHubAccounts } from '@tulipfarm/github';
import { GitHubBatchError } from '@tulipfarm/github/batch-contracts';
import type { createGitHubBatchDecision } from '@tulipfarm/github/batch-approval';
import type { createGitHubBatches } from '@tulipfarm/github/batches';
import { accountUsesSchema } from '@tulipfarm/github/contracts';
import { GitHubReadError } from '@tulipfarm/github/read-contracts';
import type { createGitHubReads } from '@tulipfarm/github/reads';

export interface GitHubTestAppOptions {
  userId: string;
  sessionId?: string;
  accounts: ReturnType<typeof createGitHubAccounts>;
  reads?: ReturnType<typeof createGitHubReads>;
  batches?: ReturnType<typeof createGitHubBatches>;
  decide?: ReturnType<typeof createGitHubBatchDecision>;
  conversations?: {
    list: (workspaceId: string, userId: string, query?: Record<string, unknown>) => Promise<unknown>;
    create: (workspaceId: string, userId: string, body: unknown) => Promise<unknown>;
    read: (workspaceId: string, userId: string, chatId: string) => Promise<unknown>;
    history: (
      workspaceId: string,
      userId: string,
      chatId: string,
      opts?: Record<string, unknown>,
    ) => Promise<Record<string, unknown>>;
    send: (workspaceId: string, userId: string, chatId: string, input: unknown) => Promise<unknown>;
    rename?: (workspaceId: string, userId: string, chatId: string, title: string) => Promise<unknown>;
    remove?: (workspaceId: string, userId: string, chatId: string) => Promise<unknown>;
  };
}

export interface GitHubTestInjectRequest {
  method?: string;
  url: string;
  headers?: Record<string, string | undefined>;
  payload?: unknown;
}

export interface GitHubTestInjectResponse {
  statusCode: number;
  headers: Record<string, string>;
  body: string;
  rawPayload: Buffer;
  json: <T = unknown>() => T;
}

function jsonResponse(
  statusCode: number,
  data: unknown,
  extraHeaders: Record<string, string> = {},
): GitHubTestInjectResponse {
  const body = JSON.stringify(data);
  return {
    statusCode,
    headers: {
      'content-type': 'application/json',
      'cache-control': 'no-store',
      'referrer-policy': 'no-referrer',
      ...extraHeaders,
    },
    body,
    rawPayload: Buffer.from(body),
    json: () => JSON.parse(body),
  };
}

function parseBody(payload: unknown): unknown {
  if (payload === undefined || payload === null || payload === '') return undefined;
  if (typeof payload === 'string') return JSON.parse(payload);
  if (Buffer.isBuffer(payload)) return JSON.parse(payload.toString('utf8'));
  return payload;
}

function mapError(error: unknown, fallback: string): GitHubTestInjectResponse {
  if (error instanceof GitHubReadError) return jsonResponse(409, { error: error.code });
  if (error instanceof GitHubBatchError) return jsonResponse(409, { error: error.code });
  if (error instanceof AccessDenied)
    return jsonResponse(404, { error: fallback === 'batch-unavailable' ? 'batch-unavailable' : 'account-not-found' });
  if (error instanceof GitHubAccountError) {
    const statuses: Record<string, number> = {
      'account-disabled': 503,
      'account-conflict': 409,
      'account-unavailable': 503,
      'account-reconnect-required': 409,
      'account-authorization-denied': 400,
      'account-limit-reached': 409,
    };
    return jsonResponse(statuses[error.code] ?? 409, { error: error.code });
  }
  return jsonResponse(503, { error: fallback });
}

export function createGitHubTestApp(options: GitHubTestAppOptions) {
  const { userId, sessionId = 'browser-session', accounts, reads, batches, decide, conversations } = options;

  async function inject(req: GitHubTestInjectRequest): Promise<GitHubTestInjectResponse> {
    const method = (req.method ?? 'GET').toUpperCase();
    const parsed = new URL(req.url, 'http://127.0.0.1');
    const path = parsed.pathname.replace(/^\/v1/, '');
    const body = parseBody(req.payload);

    let m: RegExpMatchArray | null;
    try {
      if (method === 'POST' && path === '/github/oauth/callback') {
        return jsonResponse(
          200,
          await accounts.complete(body as Parameters<typeof accounts.complete>[0], sessionId, userId),
        );
      }

      if ((m = path.match(/^\/workspaces\/([^/]+)\/github\/accounts$/)) && method === 'GET') {
        return jsonResponse(200, await accounts.list(m[1], userId));
      }
      if ((m = path.match(/^\/workspaces\/([^/]+)\/github\/accounts\/begin$/)) && method === 'POST') {
        return jsonResponse(200, await accounts.begin(m[1], userId, sessionId));
      }
      if ((m = path.match(/^\/workspaces\/([^/]+)\/github\/accounts\/([^/]+)$/)) && method === 'GET') {
        return jsonResponse(200, await accounts.status(m[1], userId, m[2]));
      }
      if ((m = path.match(/^\/workspaces\/([^/]+)\/github\/accounts\/([^/]+)\/reconnect$/)) && method === 'POST') {
        return jsonResponse(200, await accounts.reconnect(m[1], userId, sessionId, m[2]));
      }
      if ((m = path.match(/^\/workspaces\/([^/]+)\/github\/accounts\/([^/]+)\/disconnect$/)) && method === 'POST') {
        return jsonResponse(200, await accounts.disconnect(m[1], userId, m[2]));
      }
      if ((m = path.match(/^\/workspaces\/([^/]+)\/github\/accounts\/([^/]+)\/uses$/)) && method === 'PUT') {
        return jsonResponse(200, await accounts.setUses(m[1], userId, m[2], accountUsesSchema.parse(body)));
      }

      if ((m = path.match(/^\/workspaces\/([^/]+)\/github\/chats\/([^/]+)\/selection$/))) {
        if (!reads) throw new GitHubAccountError('account-disabled');
        if (method === 'GET') return jsonResponse(200, await reads.selection(m[1], userId, m[2]));
        if (method === 'PUT')
          return jsonResponse(200, await reads.select(m[1], userId, m[2], body as Parameters<typeof reads.select>[3]));
      }

      if ((m = path.match(/^\/workspaces\/([^/]+)\/github\/chats\/([^/]+)\/downloads\/([^/]+)$/)) && method === 'GET') {
        if (!reads) throw new GitHubAccountError('account-disabled');
        const file = await reads.download(m[1], userId, m[2], m[3]);
        const buf = Buffer.from(file.bytes);
        return {
          statusCode: 200,
          headers: {
            'content-type': 'application/octet-stream',
            'content-disposition': `attachment; filename="${file.filename}"`,
            'access-control-expose-headers': 'Content-Disposition',
            'x-content-type-options': 'nosniff',
            'cache-control': 'no-store',
          },
          body: buf.toString('utf8'),
          rawPayload: buf,
          json: () => JSON.parse(buf.toString('utf8')),
        };
      }

      if ((m = path.match(/^\/workspaces\/([^/]+)\/github\/chats\/([^/]+)\/batches$/)) && method === 'GET') {
        if (!batches) return jsonResponse(503, { error: 'batch-unavailable' });
        return jsonResponse(200, await batches.list(m[1], userId, m[2]));
      }
      if ((m = path.match(/^\/workspaces\/([^/]+)\/github\/chats\/([^/]+)\/batches\/([^/]+)$/)) && method === 'GET') {
        if (!batches) return jsonResponse(503, { error: 'batch-unavailable' });
        return jsonResponse(200, await batches.read(m[1], userId, m[2], m[3]));
      }
      if (
        (m = path.match(/^\/workspaces\/([^/]+)\/github\/chats\/([^/]+)\/batches\/([^/]+)\/status$/)) &&
        method === 'GET'
      ) {
        if (!batches) return jsonResponse(503, { error: 'batch-unavailable' });
        return jsonResponse(200, await batches.status(m[1], userId, m[2], m[3]));
      }
      if (
        (m = path.match(/^\/workspaces\/([^/]+)\/github\/chats\/([^/]+)\/batches\/([^/]+)\/reconcile-status$/)) &&
        method === 'POST'
      ) {
        if (!batches) return jsonResponse(503, { error: 'batch-unavailable' });
        return jsonResponse(200, await batches.reconcileStatus(m[1], userId, m[2], m[3]));
      }
      if (
        (m = path.match(
          /^\/workspaces\/([^/]+)\/github\/chats\/([^/]+)\/batches\/([^/]+)\/(decision|execute|reconcile)$/,
        )) &&
        method === 'POST'
      ) {
        if (!batches) return jsonResponse(503, { error: 'batch-unavailable' });
        const [, workspaceId, conversationId, batchId, action] = m;
        if (action === 'decision') {
          if (!decide) return jsonResponse(503, { error: 'batch-unavailable' });
          const decided = await decide(
            workspaceId,
            userId,
            conversationId,
            batchId,
            body as Parameters<typeof decide>[4],
          );
          return jsonResponse(
            200,
            decided.decision === 'approve'
              ? await batches.execute(workspaceId, userId, conversationId, batchId)
              : decided,
          );
        }
        return jsonResponse(
          200,
          action === 'execute'
            ? await batches.execute(workspaceId, userId, conversationId, batchId)
            : await batches.reconcile(workspaceId, userId, conversationId, batchId),
        );
      }

      if (conversations) {
        if ((m = path.match(/^\/workspaces\/([^/]+)\/conversations$/))) {
          if (method === 'GET') return jsonResponse(200, await conversations.list(m[1], userId));
          if (method === 'POST') return jsonResponse(200, await conversations.create(m[1], userId, body));
        }
        if ((m = path.match(/^\/workspaces\/([^/]+)\/conversations\/([^/]+)$/))) {
          if (method === 'GET') return jsonResponse(200, await conversations.read(m[1], userId, m[2]));
          if (method === 'PATCH' && conversations.rename) {
            return jsonResponse(200, await conversations.rename(m[1], userId, m[2], (body as { title: string }).title));
          }
          if (method === 'DELETE' && conversations.remove) {
            return jsonResponse(200, await conversations.remove(m[1], userId, m[2]));
          }
        }
        if ((m = path.match(/^\/workspaces\/([^/]+)\/conversations\/([^/]+)\/events$/)) && method === 'GET') {
          await conversations.read(m[1], userId, m[2]);
          return jsonResponse(503, { error: 'conversation-events-unavailable' });
        }
        if ((m = path.match(/^\/workspaces\/([^/]+)\/conversations\/([^/]+)\/messages\/pages$/)) && method === 'POST') {
          const input = body as {
            count: number;
            before: number | null;
            known?: Record<string, string>;
          };
          const [chat, result] = await Promise.all([
            input.before === null ? conversations.read(m[1], userId, m[2]) : undefined,
            conversationPages(
              input.count,
              input.before,
              input.known ?? {},
              before =>
                conversations.history(m[1], userId, m[2], before === null ? {} : { before }) as Promise<{
                  messages: unknown[];
                  nextBefore: number | null;
                }>,
              value => value.nextBefore,
            ),
          ]);
          return jsonResponse(200, { ...(chat ? { chat } : {}), ...result });
        }
        if ((m = path.match(/^\/workspaces\/([^/]+)\/conversations\/([^/]+)\/messages$/)) && method === 'GET') {
          const before = parsed.searchParams.get('before');
          const value = await conversations.history(m[1], userId, m[2], before ? { before: Number(before) } : {});
          return jsonResponse(200, {
            ...value,
            digest: conversationPage(value as Parameters<typeof conversationPage>[0]).digest,
          });
        }
        if (
          (m = path.match(/^\/workspaces\/([^/]+)\/conversations\/([^/]+)\/messages\/([^/]+)$/)) &&
          method === 'PUT'
        ) {
          const input =
            body && typeof body === 'object'
              ? { ...(body as Record<string, unknown>), messageId: m[3] }
              : { messageId: m[3] };
          return jsonResponse(200, await conversations.send(m[1], userId, m[2], input));
        }
      }

      return jsonResponse(404, { error: 'not-found' });
    } catch (error) {
      return mapError(error, path.includes('/batches') ? 'batch-unavailable' : 'account-unavailable');
    }
  }

  return {
    inject,
    close: async () => {},
  };
}
