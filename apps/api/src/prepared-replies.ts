import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { AccessDenied } from '@tulipfarm/access';
import { GoogleWorkspaceError } from '@tulipfarm/google-workspace/contracts';
import { GoogleLifecycleError } from '@tulipfarm/google-workspace/operations';
import {
  approveReplySchema,
  dismissReplySchema,
  PreparedReplyError,
  replyOutcomeSchema,
  replySettingsCommandSchema,
  replySettingsViewSchema,
} from '@tulipfarm/google-workspace/replies-contracts';
import type { createPreparedReplies } from '@tulipfarm/google-workspace/replies';
import { proactivitySchema } from '@tulipfarm/workspace-storage/proactivity-contracts';
import { authConfig, type registerAuth } from './auth.ts';
import { authenticateRoutes } from './authenticated-routes.ts';
import { routeValidation } from './route-validation.ts';
import { requestBoundaryError } from './security.ts';

type Replies = ReturnType<typeof createPreparedReplies>;

export function registerPreparedReplies(
  app: FastifyInstance,
  dependencies: {
    auth: Pick<ReturnType<typeof registerAuth>['auth'], 'api'>;
    service: Replies;
    sending: Parameters<Replies['approve']>[4];
  },
) {
  const { service } = dependencies;
  app.register(async routes => {
    const validation = routeValidation({
      missing: 'Missing prepared reply validator',
      invalid: () => new Error('invalid-request'),
    });
    validation.install(routes, true);
    const user = authenticateRoutes(routes, dependencies.auth, { origin: authConfig().webOrigin });
    routes.addHook('onRequest', async (_request, reply) => {
      reply.header('Cache-Control', 'no-store').header('Referrer-Policy', 'no-referrer');
    });
    routes.setErrorHandler((error, _request, reply) => {
      if (requestBoundaryError(error, reply)) return;
      if (error instanceof AccessDenied) return reply.code(404).send({ error: 'not-found' });
      if (error instanceof z.ZodError) return reply.code(400).send({ error: 'invalid-request' });
      if (
        error instanceof PreparedReplyError ||
        error instanceof GoogleWorkspaceError ||
        error instanceof GoogleLifecycleError
      )
        return reply.code(409).send({ error: error.code });
      return reply.code(503).send({ error: 'prepared-replies-unavailable' });
    });
    const workspace = z.strictObject({ workspaceId: z.uuid() });
    const item = workspace.extend({ itemId: z.uuid() });
    const errors = Object.fromEntries(
      [400, 401, 403, 404, 409, 413, 415, 429, 503].map(code => [
        code,
        validation.json(z.strictObject({ error: z.string() })),
      ]),
    );
    const route = (operationId: string, params: z.ZodType, response: z.ZodType, body?: z.ZodType) => ({
      logLevel: 'silent' as const,
      bodyLimit: 131_072,
      schema: {
        operationId,
        tags: ['Prepared replies'],
        params: validation.json(params),
        ...(body ? { body: validation.json(body) } : {}),
        response: { 200: validation.json(response), ...errors },
      },
    });
    const base = '/workspaces/:workspaceId/google-workspace/prepared-replies';
    routes.get(base, route('getPreparedReplySettings', workspace, replySettingsViewSchema), request =>
      service.read(workspace.parse(request.params).workspaceId, user(request)),
    );
    routes.post(
      base,
      route('configurePreparedReplies', workspace, replySettingsViewSchema, replySettingsCommandSchema),
      request =>
        service.configure(
          workspace.parse(request.params).workspaceId,
          user(request),
          replySettingsCommandSchema.parse(request.body),
        ),
    );
    routes.post(
      `${base}/proactivity`,
      route('setProactivity', workspace, replySettingsViewSchema, proactivitySchema),
      request =>
        service.setProactivity(
          workspace.parse(request.params).workspaceId,
          user(request),
          proactivitySchema.parse(request.body),
        ),
    );
    routes.post(
      `${base}/:itemId/approve`,
      route('approvePreparedReply', item, replyOutcomeSchema, approveReplySchema),
      request => {
        const { workspaceId, itemId } = item.parse(request.params);
        return service.approve(
          workspaceId,
          user(request),
          itemId,
          approveReplySchema.parse(request.body),
          dependencies.sending,
        );
      },
    );
    routes.post(
      `${base}/:itemId/dismiss`,
      route('dismissPreparedReply', item, replyOutcomeSchema, dismissReplySchema),
      request => {
        const { workspaceId, itemId } = item.parse(request.params);
        return service.dismiss(workspaceId, user(request), itemId, dismissReplySchema.parse(request.body));
      },
    );
  });
}
