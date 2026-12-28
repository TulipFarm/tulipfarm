import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { AccessDenied, lockAndResolveHuman, uuidSchema } from '@tulipfarm/access';
import type { KnowledgeAccessRenewal } from '@tulipfarm/knowledge';
import { commonCompatibility } from '@tulipfarm/workspace-storage/runtime';
import type { WorkspaceRuntime } from '@tulipfarm/workspaces/storage';
import { requireWorkspaceAdapter } from './workspace-adapter.ts';

const renewalMilliseconds = 5000;
const requestSchema = z.strictObject({
  workspaceId: uuidSchema,
  userId: z.string().min(1).max(200),
  membershipId: uuidSchema,
  documentIds: z.array(uuidSchema).min(1).max(200),
});

export function registerKnowledgeAccess(
  app: FastifyInstance,
  runtime: WorkspaceRuntime,
  renewal: KnowledgeAccessRenewal,
) {
  app.post(
    '/internal/knowledge-access',
    { onRequest: requireWorkspaceAdapter, schema: { hide: true } },
    async (request, reply) => {
      const parsed = requestSchema.safeParse(request.body);
      if (!parsed.success) return reply.code(400).send({ error: 'invalid-request' });
      const { workspaceId, userId, membershipId, documentIds } = parsed.data;
      const deadlineAt = Date.now() + renewalMilliseconds;
      const actor = await runtime
        .transaction(workspaceId, commonCompatibility, tx => lockAndResolveHuman(tx, userId))
        .catch((error: unknown) => {
          if (error instanceof AccessDenied) return null;
          throw error;
        });
      if (actor?.membershipId !== membershipId) return reply.code(403).send({ error: 'access-denied' });
      const outcomes = await renewal.renew({ workspaceId, actor, documentIds, deadlineAt });
      return { unavailable: documentIds.filter(id => outcomes.get(id) === 'unavailable') };
    },
  );
}
