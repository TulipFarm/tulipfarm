import type { Pool } from 'pg';
import { z } from 'zod';
import { takeOnboardingProfile, type SavedOnboardingProfile } from '@tulipfarm/workspaces/onboarding';
import { onboardingSeed, onboardingWebsiteIds, onboardingWebsiteNote } from './onboarding-continuation.ts';
import { crawlBusinessKnowledge } from './onboarding-business.ts';
import type { AssistantNaming } from './assistant-naming.ts';
import type { FastifyInstance } from 'fastify';
import { AccessDenied } from '@tulipfarm/access';
import type { createLocalKnowledge } from '@tulipfarm/knowledge';
import { StorageUnavailableError } from '@tulipfarm/workspace-storage/runtime';
import { BudConflict, type createBudAssistant } from '@tulipfarm/conversations/bud-assistant';
import { budCommandSchema, budStateSchema, type BudState } from '@tulipfarm/conversations/bud-contracts';
import { PersonalMemoryConflict, PersonalMemoryUnavailable } from '@tulipfarm/conversations/personal-memory';
import { ConversationConflict } from '@tulipfarm/conversations';
import { authConfig, type registerAuth } from './auth.ts';
import { authenticateRoutes } from './authenticated-routes.ts';
import { routeValidation } from './route-validation.ts';
import { requestBoundaryError } from './security.ts';

const personCommands = new Set<string>(['open', 'ask-name', 'name', 'example-names']);
const onboardingCrawlTimeoutMs = 25_000;

const params = z.strictObject({ workspaceId: z.uuid() });
const validation = routeValidation({
  missing: 'Missing Bud request validator',
  invalid: () => new Error('invalid-request'),
});
const failure = {
  type: 'object',
  properties: { error: { type: 'string' } },
  required: ['error'],
  additionalProperties: false,
};
const schema = (operationId: string, body?: z.ZodType) => ({
  operationId,
  tags: ['Bud'],
  params: validation.json(params),
  ...(body ? { body: validation.json(body) } : {}),
  response: {
    200: validation.json(
      operationId === 'getBudV1'
        ? z.union([budStateSchema, z.strictObject({ initialized: z.literal(false) })])
        : budStateSchema,
    ),
    400: failure,
    401: failure,
    403: failure,
    404: failure,
    409: failure,
    500: failure,
    503: failure,
  },
});
export function registerBud(
  app: FastifyInstance,
  dependencies: {
    auth: Pick<ReturnType<typeof registerAuth>['auth'], 'api'>;
    service: ReturnType<typeof createBudAssistant>;
    naming?: AssistantNaming;
    pool?: Pool;
    knowledge?: Pick<ReturnType<typeof createLocalKnowledge>, 'save'>;
    crawlWebsite?: typeof crawlBusinessKnowledge;
  },
) {
  const shutdown = new AbortController();
  const pendingKnowledge = new Set<Promise<void>>();
  const crawlWebsite = dependencies.crawlWebsite ?? crawlBusinessKnowledge;

  app.addHook('onClose', async () => {
    shutdown.abort();
    await Promise.allSettled(pendingKnowledge);
  });

  function withNameIdeas(workspaceId: string, userId: string, state: BudState) {
    const waiting = state.naming === 'pending' || state.naming === 'asked';
    if (waiting && !state.nameSuggestions)
      void dependencies.naming?.suggest(workspaceId, userId).catch(error => {
        app.log.warn({ err: error, workspaceId }, 'Assistant name suggestions did not start');
      });
    return state;
  }

  function scheduleOnboardingKnowledge(workspaceId: string, userId: string, saved: SavedOnboardingProfile) {
    const knowledge = dependencies.knowledge;
    if (!knowledge || shutdown.signal.aborted || (!saved.profile.website && !saved.profile.site)) return;
    const work = (async () => {
      try {
        const task =
          saved.profile.goal?.text ?? saved.messages.find(message => message.role === 'user')?.content.trim();
        let crawled: Awaited<ReturnType<typeof crawlWebsite>> | null = null;
        if (saved.profile.website && !saved.profile.site) {
          const crawlController = new AbortController();
          const onShutdown = () => crawlController.abort();
          shutdown.signal.addEventListener('abort', onShutdown, { once: true });
          const timer = setTimeout(() => crawlController.abort(), onboardingCrawlTimeoutMs);
          timer.unref();
          try {
            crawled = await crawlWebsite(
              { name: saved.workspaceName, website: saved.profile.website, ...(task ? { task } : {}) },
              crawlController.signal,
            ).catch(() => null);
          } finally {
            clearTimeout(timer);
            shutdown.signal.removeEventListener('abort', onShutdown);
          }
        }
        if (shutdown.signal.aborted) return;
        const note = onboardingWebsiteNote(saved, crawled);
        if (!note) return;
        const { documentId, commandId } = onboardingWebsiteIds(
          workspaceId,
          saved.profile.website ?? saved.workspaceName,
        );
        await knowledge.save(workspaceId, userId, {
          commandId,
          documentId,
          expectedRevisionId: null,
          title: note.title,
          input: { kind: 'note', text: note.text },
        });
      } catch (error) {
        if (!shutdown.signal.aborted) {
          app.log.warn({ err: error, workspaceId }, 'Onboarding website knowledge seed failed');
        }
      }
    })();
    pendingKnowledge.add(work);
    void work.finally(() => pendingKnowledge.delete(work));
  }

  app.register(async routes => {
    validation.install(routes);
    const user = authenticateRoutes(routes, dependencies.auth, { origin: authConfig().webOrigin });
    routes.addHook('onSend', async (_request, reply) => {
      reply.header('Cache-Control', 'no-store');
    });
    routes.setErrorHandler((error, _request, reply) => {
      if (requestBoundaryError(error, reply)) return;
      if (error instanceof AccessDenied) return reply.code(404).send({ error: 'bud-not-found' });
      if (error instanceof BudConflict || error instanceof PersonalMemoryConflict)
        return reply.code(409).send({ error: error.message });
      if (error instanceof ConversationConflict) return reply.code(409).send({ error: error.code });
      if (error instanceof StorageUnavailableError || error instanceof PersonalMemoryUnavailable)
        return reply.code(503).send({ error: 'bud-unavailable' });
      if (error instanceof z.ZodError || (typeof error === 'object' && error !== null && 'validation' in error))
        return reply.code(400).send({ error: 'invalid-request' });
      app.log.error('Bud operation failed');
      return reply.code(500).send({ error: 'bud-operation-failed' });
    });
    routes.get('/workspaces/:workspaceId/bud', { logLevel: 'silent', schema: schema('getBudV1') }, async request => {
      try {
        const { workspaceId } = params.parse(request.params);
        const userId = user(request);
        return withNameIdeas(workspaceId, userId, await dependencies.service.read(workspaceId, userId));
      } catch (error) {
        if (error instanceof BudConflict && error.message === 'bud-not-initialized') return { initialized: false };
        throw error;
      }
    });
    routes.post(
      '/workspaces/:workspaceId/bud',
      { logLevel: 'silent', schema: schema('commandBudV1', budCommandSchema) },
      async request => {
        const { workspaceId } = params.parse(request.params);
        const userId = user(request);
        const command = budCommandSchema.parse(request.body);
        const person = personCommands.has(command.kind)
          ? await dependencies.naming?.person(workspaceId, userId, command.kind === 'example-names')
          : undefined;
        return withNameIdeas(
          workspaceId,
          userId,
          await dependencies.service.command(workspaceId, userId, command, person),
        );
      },
    );
    routes.post(
      '/workspaces/:workspaceId/bud/onboarding',
      { logLevel: 'silent', schema: schema('continueBudOnboardingV1') },
      async request => {
        const { workspaceId } = params.parse(request.params);
        const userId = user(request);
        let taken: SavedOnboardingProfile | null = null;
        const continued =
          dependencies.pool &&
          (await takeOnboardingProfile(dependencies.pool, workspaceId, userId, async saved => {
            if (saved.profile.sampleTask && !saved.profile.firstAgent) {
              return dependencies.service.skipOnboarding(workspaceId, userId, onboardingSeed(saved).memory);
            }
            taken = saved;
            return dependencies.service.continueOnboarding(workspaceId, userId, onboardingSeed(saved));
          }));
        if (taken) scheduleOnboardingKnowledge(workspaceId, userId, taken);
        return withNameIdeas(workspaceId, userId, continued || (await dependencies.service.read(workspaceId, userId)));
      },
    );
  });
}
