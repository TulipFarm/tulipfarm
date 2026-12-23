import { createBackgroundJob } from '@tulipfarm/observability';
import { APIError } from 'better-auth/api';
import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { createWorkspaceSchema, workspaceSchema, type Workspace } from '@tulipfarm/workspaces/contracts';
import {
  saveOnboardingSchema,
  resumeOnboardingSchema,
  completeOnboardingSchema,
  onboardingDraftSchema,
  onboardingProfileSchema,
  workspaceUrlAvailabilitySchema,
} from '@tulipfarm/workspaces/onboarding-contracts';
import { needsQuotePercentage, operationInputSchema } from '@tulipfarm/workspaces/operation-contracts';
import {
  saveOnboarding,
  resumeOnboarding,
  expireOnboarding,
  keepOnboardingProfile,
  pickWorkspaceSlug,
  OnboardingConflict,
  OnboardingUnavailable,
  workspaceUrlAvailable,
} from '@tulipfarm/workspaces/onboarding';
import {
  createWorkspace,
  WorkspaceConflict,
  WorkspaceLimitReached,
  WorkspaceNotFound,
} from '@tulipfarm/workspaces/store';
import type { WorkspaceStore } from '@tulipfarm/workspaces/storage';
import { authConfig, type registerAuth } from './auth.ts';
import { createTurnstileVerifier, turnstileConfig } from './turnstile.ts';
import { routeValidation } from './route-validation.ts';
import { workspaceUpdatingError } from './security.ts';
import { workspaceLimitOptions } from './workspaces.ts';
import { requestSession } from './request-session.ts';
import { saveOperation } from './operation-drafts.ts';

const validation = routeValidation({
  target: 'openapi-3.0',
  missing: 'Missing onboarding validator',
  invalid: error => error,
});
const json = validation.json;
const errorSchema = json(z.object({ error: z.string() }));

export function registerOnboarding(
  app: FastifyInstance,
  { auth, pool }: ReturnType<typeof registerAuth>,
  store: WorkspaceStore | undefined,
  dispatch: (id: string) => Promise<void>,
) {
  const verify = createTurnstileVerifier(turnstileConfig(), authConfig().webOrigin, 'create_workspace');
  let cleanup: Promise<void> | undefined;
  const cleanupJob = createBackgroundJob('onboarding-expiry', 60);
  const timer = setInterval(() => {
    cleanup ??= cleanupJob
      .run(() => expireOnboarding(pool))
      .catch(error => app.log.error({ err: error }, 'Onboarding draft cleanup failed'))
      .finally(() => {
        cleanup = undefined;
      });
  }, 60_000);
  timer.unref();
  app.addHook('onClose', async () => {
    clearInterval(timer);
    await cleanup;
    cleanupJob.close();
  });
  app.register(async routes => {
    validation.install(routes);
    routes.addHook('onRequest', async (_request, reply) => {
      reply.header('Cache-Control', 'no-store');
    });
    routes.setErrorHandler((error, _request, reply) => {
      if (workspaceUpdatingError(error, reply)) return;
      if (error instanceof z.ZodError)
        return reply.code(400).send({ error: error.issues[0]?.message ?? 'Invalid request.' });
      if (error instanceof OnboardingUnavailable || error instanceof WorkspaceNotFound)
        return reply.code(404).send({ error: error.message });
      if (error instanceof OnboardingConflict || error instanceof WorkspaceConflict)
        return reply.code(409).send({ error: error.message });
      if (error instanceof WorkspaceLimitReached) return reply.code(403).send({ error: error.message });
      if (error instanceof APIError)
        return reply.code(error.statusCode === 503 ? 503 : 403).send({ error: error.message });
      throw error;
    });
    const availabilityRequest = createWorkspaceSchema.pick({ slug: true });
    routes.post(
      '/onboarding/availability',
      {
        schema: {
          operationId: 'checkOnboardingUrlV1',
          tags: ['Onboarding'],
          summary: 'Check whether a workspace URL is available',
          body: json(availabilityRequest),
          response: { 200: json(workspaceUrlAvailabilitySchema), 400: errorSchema, 429: errorSchema },
        },
      },
      async (request, reply) => {
        const input = availabilityRequest.safeParse(request.body);
        if (!input.success) return reply.code(400).send({ error: 'Enter a valid, unreserved workspace URL.' });
        return { available: await workspaceUrlAvailable(pool, input.data.slug) };
      },
    );
    routes.post(
      '/onboarding/drafts',
      {
        bodyLimit: 96_000,
        schema: {
          operationId: 'saveOnboardingV1',
          tags: ['Onboarding'],
          summary: 'Save a temporary onboarding draft before signing in',
          body: json(saveOnboardingSchema),
          response: { 200: json(onboardingDraftSchema), 400: errorSchema, 404: errorSchema, 409: errorSchema },
        },
      },
      async (request, reply) => {
        const input = saveOnboardingSchema.safeParse(request.body);
        if (!input.success)
          return reply.code(400).send({ error: 'Enter valid workspace details and a secure draft token.' });
        return saveOnboarding(pool, input.data.token, input.data.details);
      },
    );
    routes.post(
      '/onboarding/resume',
      {
        schema: {
          operationId: 'resumeOnboardingV1',
          tags: ['Onboarding'],
          summary: 'Claim and read an onboarding draft after signing in',
          body: json(resumeOnboardingSchema),
          response: { 200: json(onboardingDraftSchema), 401: errorSchema, 404: errorSchema },
        },
      },
      async (request, reply) => {
        const session = await requestSession(request, auth);
        if (!session) return reply.code(401).send({ error: 'Sign in to resume onboarding.' });
        return resumeOnboarding(pool, resumeOnboardingSchema.parse(request.body).token, session.user.id);
      },
    );
    const preferences = resumeOnboardingSchema.extend({
      workspaceId: z.uuid(),
      operation: operationInputSchema.optional(),
      profile: onboardingProfileSchema.optional(),
    });
    routes.post<{ Body: z.infer<typeof preferences> }>(
      '/onboarding/preferences',
      {
        schema: {
          operationId: 'saveOnboardingPreferencesV1',
          tags: ['Onboarding'],
          summary: 'Finish personalizing a workspace created from a signed-in draft',
          body: json(preferences),
          response: {
            200: json(z.object({ saved: z.boolean() })),
            400: errorSchema,
            401: errorSchema,
            404: errorSchema,
          },
        },
      },
      async (request, reply) => {
        const session = await requestSession(request, auth);
        if (!session) return reply.code(401).send({ error: 'Sign in to save your preferences.' });
        const input = request.body;
        if (!input.operation && !input.profile) return reply.code(400).send({ error: 'Choose what to personalize.' });
        const draft = await resumeOnboarding(pool, input.token, session.user.id);
        const workspace = await pool.query(
          'SELECT id FROM app.workspaces WHERE id = $1 AND created_by = $2 AND request_id = $3',
          [input.workspaceId, session.user.id, draft.id],
        );
        if (!workspace.rowCount) return reply.code(404).send({ error: 'Workspace unavailable.' });
        if (input.operation) {
          const result = await saveOperation(pool, session.user.id, input.workspaceId, {
            id: draft.id,
            revision: 0,
            definition: input.operation,
            preview: true,
          });
          if (result === 'conflict') throw new OnboardingConflict();
        }
        if (input.profile)
          await keepOnboardingProfile(pool, input.workspaceId, session.user.id, {
            ...draft.details,
            profile: input.profile,
          });
        return { saved: true };
      },
    );
    routes.post(
      '/onboarding/complete',
      {
        schema: {
          operationId: 'completeOnboardingV1',
          tags: ['Onboarding'],
          summary: 'Create a workspace from the signed-in user and saved draft',
          body: json(completeOnboardingSchema),
          response: {
            200: json(workspaceSchema),
            202: json(workspaceSchema),
            401: errorSchema,
            403: errorSchema,
            404: errorSchema,
            409: errorSchema,
            503: errorSchema,
          },
        },
      },
      async (request, reply) => {
        const session = await requestSession(request, auth);
        if (!session) return reply.code(401).send({ error: 'Sign in to create a workspace.' });
        if (!session.user.name.trim())
          return reply.code(403).send({ error: 'Complete your profile before creating a workspace.' });
        if (!store) return reply.code(503).send({ error: 'Workspace storage is unavailable.' });
        const input = completeOnboardingSchema.parse(request.body);
        const saved = await resumeOnboarding(pool, input.token, session.user.id);
        let verified = false;
        const verifyOnce = async () => {
          if (verified) return;
          await verify(input.challengeToken ?? null);
          verified = true;
        };
        const attemptCreate = (slug: string) =>
          createWorkspace(
            store,
            session.user.id,
            {
              requestId: saved.id,
              name: saved.details.name,
              slug,
            },
            verifyOnce,
            workspaceLimitOptions(session.user.email),
          );
        let workspace: Workspace;
        if (!saved.details.autoSlug) {
          workspace = await attemptCreate(saved.details.slug);
        } else {
          const chooseSlug = async () => {
            const existing = await pool.query(
              'SELECT slug FROM app.workspaces WHERE request_id = $1 AND created_by = $2',
              [saved.id, session.user.id],
            );
            if (existing.rows[0]) return z.string().parse(existing.rows[0].slug);
            return (await workspaceUrlAvailable(pool, saved.details.slug))
              ? saved.details.slug
              : pickWorkspaceSlug(pool, saved.details.name);
          };
          let created: Workspace | null = null;
          for (let attempt = 0; attempt < 3; attempt++) {
            try {
              created = await attemptCreate(await chooseSlug());
              break;
            } catch (error) {
              if (!(error instanceof WorkspaceConflict) || attempt === 2) throw error;
            }
          }
          workspace = created!;
        }
        if (saved.details.operation) {
          const result = await saveOperation(pool, session.user.id, workspace.id, {
            id: saved.id,
            revision: 0,
            definition: saved.details.operation,
            preview: !needsQuotePercentage(saved.details.operation),
          });
          if (result === 'conflict') throw new OnboardingConflict();
        }
        await keepOnboardingProfile(pool, workspace.id, session.user.id, saved.details).catch((error: unknown) =>
          request.log.error({ err: error }, 'Onboarding profile could not be kept'),
        );
        if (workspace.status === 'provisioning') {
          try {
            await dispatch(workspace.id);
          } catch (error) {
            request.log.error({ err: error }, 'Onboarding workspace setup queued for dispatch retry');
          }
        }
        return reply.code(workspace.status === 'ready' ? 200 : 202).send(workspace);
      },
    );
  });
}
