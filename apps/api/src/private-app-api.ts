import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import {
  isAllowedPrivateAppApiPath,
  normalizePrivateAppApiSubpath,
  privateAppViewerHeader,
  verifyPrivateAppViewer,
  type PrivateAppViewerClaim,
} from '@tulipfarm/apps';
import { requestBoundaryError } from './security.ts';
import { appRole, readApp, type AppTransaction } from '@tulipfarm/apps/store';
import { qualified } from '@tulipfarm/workspace-storage/runtime';
import { lockAuthorization } from '@tulipfarm/access';

export async function resolvePrivateAppViewer(
  tx: AppTransaction,
  claim: PrivateAppViewerClaim,
): Promise<ResolvedPrivateAppViewer | null> {
  await lockAuthorization(tx);
  const { rows } = await tx.client.query<{ user_id: string; role: string }>(
    `SELECT user_id,role FROM ${qualified(tx.schema, 'tf_memberships')} WHERE id=$1 AND removed_at IS NULL`,
    [claim.membershipId],
  );
  const member = rows[0];
  if (!member) return null;
  const app = await readApp(tx, claim.appId);
  if (!app || app.archivedAt) return null;
  const role = member.role === 'admin' ? 'edit' : await appRole(tx, claim.appId, claim.membershipId);
  if (!role) return null;
  return {
    userId: member.user_id,
    membershipId: claim.membershipId,
    workspaceId: claim.workspaceId,
    appId: claim.appId,
    appRole: role,
    mode: claim.mode,
  };
}

export type ResolvedPrivateAppViewer = {
  readonly userId: string;
  readonly membershipId: string;
  readonly workspaceId: string;
  readonly appId: string;
  readonly appRole: 'use' | 'edit';
  readonly mode: 'draft' | 'live';
};

export type PrivateAppApiDependencies = {
  readonly secret: Buffer;
  readonly resolveViewer: (claim: PrivateAppViewerClaim) => Promise<ResolvedPrivateAppViewer | null>;
  readonly forward?: (input: {
    readonly method: string;
    readonly subpath: string;
    readonly query: string;
    readonly headers: Record<string, string | undefined>;
    readonly body: unknown;
    readonly viewer: ResolvedPrivateAppViewer;
  }) => Promise<{ status: number; headers?: Record<string, string>; body: unknown }>;
};

function readViewerToken(request: FastifyRequest): string | null {
  const raw = request.headers[privateAppViewerHeader.toLowerCase()];
  const value = Array.isArray(raw) ? raw[0] : raw;
  return typeof value === 'string' && value.length > 0 ? value : null;
}

export function registerPrivateAppApi(app: FastifyInstance, dependencies: PrivateAppApiDependencies) {
  app.all(
    '/private-app-api/*',
    { schema: { hide: true } },
    async (request: FastifyRequest<{ Params: { '*': string } }>, reply: FastifyReply) => {
      reply.header('Cache-Control', 'no-store');
      const token = readViewerToken(request);
      if (!token) return reply.code(404).send({ error: 'not-found' });
      const claim = verifyPrivateAppViewer(dependencies.secret, token);
      if (!claim) return reply.code(404).send({ error: 'not-found' });
      const rawTail = request.params['*'] ?? '';
      const subpath = normalizePrivateAppApiSubpath(`/_tulipfarm/v1/${rawTail}`);
      if (!subpath || !isAllowedPrivateAppApiPath(request.method, subpath)) {
        return reply.code(403).send({ error: 'capability-not-allowed' });
      }
      try {
        const viewer = await dependencies.resolveViewer(claim);
        if (!viewer) return reply.code(403).send({ error: 'forbidden' });
        if (claim.mode === 'draft' && viewer.appRole !== 'edit') {
          return reply.code(403).send({ error: 'forbidden' });
        }
        if (request.method === 'GET' && subpath === '/me') {
          return reply.code(200).send({
            userId: viewer.userId,
            membershipId: viewer.membershipId,
            workspaceId: viewer.workspaceId,
            appId: viewer.appId,
            appRole: viewer.appRole,
            mode: viewer.mode,
          });
        }
        if (!dependencies.forward) {
          return reply.code(501).send({ error: 'private-app-api-unconfigured' });
        }
        const queryIndex = request.url.indexOf('?');
        const query = queryIndex === -1 ? '' : request.url.slice(queryIndex + 1);
        const forwardedHeaders: Record<string, string | undefined> = {};
        for (const [key, value] of Object.entries(request.headers)) {
          if (key === 'cookie' || key === 'authorization' || key === 'host' || key.startsWith('tulipfarm-')) continue;
          forwardedHeaders[key] = Array.isArray(value) ? value[0] : value;
        }
        const upstream = await dependencies.forward({
          method: request.method,
          subpath,
          query,
          headers: forwardedHeaders,
          body: request.body,
          viewer,
        });
        for (const [key, value] of Object.entries(upstream.headers ?? {})) {
          if (key.toLowerCase() === 'set-cookie') continue;
          reply.header(key, value);
        }
        return reply.code(upstream.status).send(upstream.body);
      } catch (error) {
        if (requestBoundaryError(error, reply)) return reply;
        throw error;
      }
    },
  );
}
