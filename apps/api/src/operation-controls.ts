import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { AccessDenied, WorkspaceMembershipDenied } from '@tulipfarm/access';
import { getWorkspace } from '@tulipfarm/workspaces/store';
import type { WorkspaceStore } from '@tulipfarm/workspaces/storage';
import { controlCommandSchema } from '@tulipfarm/workspaces/operation-controls';
import { operationService, OperationConflict } from '@tulipfarm/workspaces/operation-service';
import type { registerAuth } from './auth.ts';
import { requestSession } from './request-session.ts';

export function registerOperationControls(
  app: FastifyInstance,
  { auth }: ReturnType<typeof registerAuth>,
  store: WorkspaceStore,
) {
  app.route<{ Params: { slug: string } }>({
    method: ['GET', 'POST'],
    url: '/workspaces/:slug/operation-controls',
    schema: { hide: true },
    async handler(request, reply) {
      reply.header('Cache-Control', 'private, no-store');
      const session = await requestSession(request, auth);
      if (!session) return reply.code(401).send({ error: 'Sign in to manage operations.' });
      const workspace = await getWorkspace(store, session.user.id, request.params.slug);
      if (!workspace) return reply.code(404).send({ error: 'Workspace unavailable.' });
      const input =
        request.method === 'GET'
          ? z.strictObject({ id: z.uuid().optional() }).safeParse(request.query)
          : controlCommandSchema.safeParse(request.body);
      if (!input.success) return reply.code(400).send({ error: 'Check your operation settings.' });
      try {
        const command = input.data;
        return await operationService(
          store,
          workspace.id,
          session.user.id,
          'action' in command ? { command } : command.id ? { id: command.id } : {},
        );
      } catch (e) {
        if (e instanceof AccessDenied || e instanceof WorkspaceMembershipDenied)
          return reply.code(404).send({ error: 'Operation or record unavailable.' });
        if (e instanceof OperationConflict) return reply.code(409).send({ error: e.message });
        throw e;
      }
    },
  });
}
