import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import { z } from 'zod';
import { AccessDenied, lockAndResolveHuman, WorkspaceMembershipDenied } from '@tulipfarm/access';
import { StorageUnavailableError, commonCompatibility } from '@tulipfarm/workspace-storage/runtime';
import { referralResponseSchema } from '@tulipfarm/workspaces/contracts';
import { openReferral } from '@tulipfarm/workspaces/referrals';
import type { WorkspaceRuntime } from '@tulipfarm/workspaces/storage';
import { authConfig, type registerAuth } from './auth.ts';
import { authenticateRoutes } from './authenticated-routes.ts';
import { requestBoundaryError } from './security.ts';

export function registerReferrals(
  app: FastifyInstance,
  dependencies: {
    runtime: WorkspaceRuntime;
    auth: Pick<ReturnType<typeof registerAuth>['auth'], 'api'>;
    identity: Pick<Pool, 'query'>;
  },
) {
  const failure = { type: 'object', properties: { error: { type: 'string' } }, required: ['error'] };
  app.register(async routes => {
    const { webOrigin } = authConfig();
    const user = authenticateRoutes(routes, dependencies.auth, { origin: webOrigin });
    routes.setErrorHandler((error, request, reply) => {
      if (requestBoundaryError(error, reply)) return;
      if (typeof error === 'object' && error !== null && 'validation' in error)
        return reply.code(400).send({ error: 'invalid-request' });
      if (error instanceof WorkspaceMembershipDenied) return reply.code(404).send({ error: 'not-found' });
      if (error instanceof AccessDenied) return reply.code(404).send({ error: 'workspace-not-found' });
      if (error instanceof StorageUnavailableError) return reply.code(503).send({ error: 'referral-unavailable' });
      request.log.error({ err: error }, 'referral read failed');
      return reply.code(500).send({ error: 'referral-read-failed' });
    });
    routes.post(
      '/workspaces/:workspaceId/referral',
      {
        schema: {
          operationId: 'openWorkspaceReferralV1',
          summary: 'Create the caller’s referral link if needed and read what it has earned',
          tags: ['Workspace settings'],
          params: {
            type: 'object',
            properties: { workspaceId: { type: 'string', format: 'uuid' } },
            required: ['workspaceId'],
          },
          response: {
            200: z.toJSONSchema(referralResponseSchema),
            400: failure,
            401: failure,
            403: failure,
            404: failure,
            500: failure,
            503: failure,
          },
        },
      },
      async request => {
        const userId = user(request);
        const { workspaceId } = z.object({ workspaceId: z.uuid() }).parse(request.params);
        await dependencies.runtime.transaction(workspaceId, commonCompatibility, tx => lockAndResolveHuman(tx, userId));
        return { referral: await openReferral(dependencies.identity, webOrigin, workspaceId, userId) };
      },
    );
  });
}
