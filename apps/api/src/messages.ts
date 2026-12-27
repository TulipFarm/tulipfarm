import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { AccessDenied } from '@tulipfarm/access';
import { GoogleWorkspaceError } from '@tulipfarm/google-workspace/contracts';
import { GoogleLifecycleError } from '@tulipfarm/google-workspace/operations';
import type { gmailSender } from '@tulipfarm/google-workspace/messages';
import type { Messages } from '@tulipfarm/messages';
import {
  approveMessageSchema,
  closeMessageSchema,
  draftMessageSchema,
  meetingHoursCommandSchema,
  messageAppSchema,
  MessageError,
  messageOutcomeSchema,
  messageSettingsCommandSchema,
  messageSettingsViewSchema,
  type MessageWork,
} from '@tulipfarm/messages/contracts';
import { proactivitySchema } from '@tulipfarm/workspace-storage/proactivity-contracts';
import { authConfig, type registerAuth } from './auth.ts';
import { authenticateRoutes } from './authenticated-routes.ts';
import { routeValidation } from './route-validation.ts';
import { requestBoundaryError } from './security.ts';

export function registerMessages(
  app: FastifyInstance,
  dependencies: {
    auth: Pick<ReturnType<typeof registerAuth>['auth'], 'api'>;
    service: Messages;
    senders: { gmail: ReturnType<typeof gmailSender> };
    start: (work: MessageWork) => Promise<unknown>;
  },
) {
  const { service } = dependencies;
  app.register(async routes => {
    const validation = routeValidation({
      missing: 'Missing message validator',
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
        error instanceof MessageError ||
        error instanceof GoogleWorkspaceError ||
        error instanceof GoogleLifecycleError
      )
        return reply.code(409).send({ error: error.code });
      return reply.code(503).send({ error: 'messages-unavailable' });
    });
    const source = z.strictObject({ workspaceId: z.uuid(), app: messageAppSchema });
    const item = z.strictObject({ workspaceId: z.uuid(), itemId: z.uuid() });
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
        tags: ['Messages'],
        params: validation.json(params),
        ...(body ? { body: validation.json(body) } : {}),
        response: { 200: validation.json(response), ...errors },
      },
    });
    const settings = '/workspaces/:workspaceId/messages/settings/:app';
    const items = '/workspaces/:workspaceId/messages/items/:itemId';
    routes.get(settings, route('getMessageSettings', source, messageSettingsViewSchema), request => {
      const { workspaceId, app: appId } = source.parse(request.params);
      return service.read(workspaceId, user(request), appId);
    });
    routes.post(
      settings,
      route('configureMessages', source, messageSettingsViewSchema, messageSettingsCommandSchema),
      request => {
        const { workspaceId, app: appId } = source.parse(request.params);
        return service.configure(workspaceId, user(request), appId, messageSettingsCommandSchema.parse(request.body));
      },
    );
    routes.post(
      `${settings}/proactivity`,
      route('setProactivity', source, messageSettingsViewSchema, proactivitySchema),
      request => {
        const { workspaceId, app: appId } = source.parse(request.params);
        return service.setProactivity(workspaceId, user(request), appId, proactivitySchema.parse(request.body));
      },
    );
    routes.post(
      `${settings}/meeting-hours`,
      route('setMeetingHours', source, messageSettingsViewSchema, meetingHoursCommandSchema),
      request => {
        const { workspaceId, app: appId } = source.parse(request.params);
        return service.setMeetingHours(
          workspaceId,
          user(request),
          appId,
          meetingHoursCommandSchema.parse(request.body),
        );
      },
    );
    routes.post(
      `${items}/draft`,
      route('draftMessageReply', item, messageOutcomeSchema, draftMessageSchema),
      async request => {
        const { workspaceId, itemId } = item.parse(request.params);
        const { work, outcome } = await service.requestDraft(
          workspaceId,
          user(request),
          itemId,
          draftMessageSchema.parse(request.body),
        );
        if (work)
          await dependencies.start(work).catch(() => {
            app.log.warn({ workspaceId }, 'Message check starts with the next sweep');
          });
        return { outcome };
      },
    );
    routes.post(
      `${items}/approve`,
      route('approveMessageReply', item, messageOutcomeSchema, approveMessageSchema),
      request => {
        const { workspaceId, itemId } = item.parse(request.params);
        const command = approveMessageSchema.parse(request.body);
        return service.approve(workspaceId, user(request), itemId, command, dependencies.senders);
      },
    );
    routes.post(`${items}/close`, route('closeMessage', item, messageOutcomeSchema, closeMessageSchema), request => {
      const { workspaceId, itemId } = item.parse(request.params);
      return service.close(workspaceId, user(request), itemId, closeMessageSchema.parse(request.body));
    });
  });
}
