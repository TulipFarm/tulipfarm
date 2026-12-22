import type { FastifyBaseLogger, FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import { z } from 'zod';
import { AccessDenied, lockAndResolveHuman, WorkspaceMembershipDenied } from '@tulipfarm/access';
import {
  answerCoachQuestion,
  classifyEmailDomain,
  dismissCoachCard,
  readCoachState,
  refreshCoachRecommendations,
  restoreCoachCard,
  setCoachStarterCollapsed,
  snoozeCoach,
} from '@tulipfarm/recommendations/coach';
import {
  coachAnswerSchema,
  coachDismissSchema,
  coachRestoreSchema,
  coachSnoozeSchema,
  coachStarterSchema,
  coachStateSchema,
} from '@tulipfarm/recommendations/coach-contracts';
import { StorageUnavailableError, commonCompatibility } from '@tulipfarm/workspace-storage/runtime';
import { referralOffer } from '@tulipfarm/workspaces/referrals';
import type { WorkspaceRuntime } from '@tulipfarm/workspaces/storage';
import { authConfig, type registerAuth } from './auth.ts';
import { authenticateRoutes } from './authenticated-routes.ts';
import { routeValidation } from './route-validation.ts';
import { requestBoundaryError } from './security.ts';

const paramsSchema = z.strictObject({ workspaceId: z.uuid() });
const validation = routeValidation({
  missing: 'Missing Coach request validator',
  invalid: () => new Error('invalid-request'),
});
const failure = {
  type: 'object',
  properties: { error: { type: 'string' } },
  required: ['error'],
  additionalProperties: false,
};

async function readIdentity(
  identity: Pick<Pool, 'query'> | undefined,
  userId: string,
  log: Pick<FastifyBaseLogger, 'error'>,
) {
  if (!identity) {
    return {
      signals: { signedInWithGoogle: false, emailDomainKind: 'business' as const },
      referral: null,
    };
  }
  const row = z
    .object({ email: z.string().nullable(), signed_in_with_google: z.boolean() })
    .optional()
    .parse(
      (
        await identity
          .query(
            `SELECT u.email,
              EXISTS(SELECT 1 FROM app.accounts a WHERE a.user_id=u.id AND a.provider_id='google') AS signed_in_with_google
            FROM app.users u WHERE u.id=$1`,
            [userId],
          )
          .catch(() => ({ rows: [] }))
      ).rows[0],
    );
  return {
    signals: {
      signedInWithGoogle: row?.signed_in_with_google ?? false,
      emailDomainKind: classifyEmailDomain(row?.email),
    },
    referral: await referralOffer(identity, userId).catch((error: unknown) => {
      log.error({ err: error }, 'referral offer read failed');
      return null;
    }),
  };
}

export function registerCoach(
  app: FastifyInstance,
  dependencies: {
    runtime: WorkspaceRuntime;
    auth: Pick<ReturnType<typeof registerAuth>['auth'], 'api'>;
    identity?: Pick<Pool, 'query'>;
    dispatch?: (workspaceId: string, membershipId: string) => Promise<void>;
  },
) {
  const responseSchema = {
    200: validation.json(coachStateSchema),
    400: failure,
    401: failure,
    403: failure,
    404: failure,
    500: failure,
    503: failure,
  };

  app.register(async routes => {
    validation.install(routes);
    const user = authenticateRoutes(routes, dependencies.auth, { origin: authConfig().webOrigin });
    routes.addHook('onSend', async (_request, reply) => {
      reply.header('Cache-Control', 'no-store');
    });
    routes.setErrorHandler((error, request, reply) => {
      if (requestBoundaryError(error, reply)) return;
      if (error instanceof z.ZodError || (typeof error === 'object' && error !== null && 'validation' in error))
        return reply.code(400).send({ error: 'invalid-request' });
      if (error instanceof WorkspaceMembershipDenied) return reply.code(404).send({ error: 'not-found' });
      if (error instanceof AccessDenied) return reply.code(404).send({ error: 'workspace-not-found' });
      if (error instanceof StorageUnavailableError) return reply.code(503).send({ error: 'coach-unavailable' });
      app.log.error({ err: error, url: request.url }, 'Sidebar coach operation failed');
      return reply.code(500).send({ error: 'coach-operation-failed' });
    });

    routes.get(
      '/workspaces/:workspaceId/coach',
      {
        logLevel: 'silent',
        schema: {
          operationId: 'getWorkspaceCoachV1',
          summary: 'Read dynamic post-signup and ongoing sidebar coach state',
          tags: ['Bud'],
          params: validation.json(paramsSchema),
          response: responseSchema,
        },
      },
      async request => {
        const userId = user(request);
        const { workspaceId } = paramsSchema.parse(request.params);
        const { signals, referral } = await readIdentity(dependencies.identity, userId, request.log);
        return dependencies.runtime.transaction(workspaceId, commonCompatibility, async tx => {
          const actor = await lockAndResolveHuman(tx, userId);
          return readCoachState({ ...tx, workspaceId }, actor, signals, referral);
        });
      },
    );

    routes.post(
      '/workspaces/:workspaceId/coach/dismiss',
      {
        logLevel: 'silent',
        schema: {
          operationId: 'dismissWorkspaceCoachCardV1',
          tags: ['Bud'],
          params: validation.json(paramsSchema),
          body: validation.json(coachDismissSchema),
          response: responseSchema,
        },
      },
      async request => {
        const userId = user(request);
        const { workspaceId } = paramsSchema.parse(request.params);
        const body = coachDismissSchema.parse(request.body);
        const { signals, referral } = await readIdentity(dependencies.identity, userId, request.log);
        return dependencies.runtime.transaction(workspaceId, commonCompatibility, async tx => {
          const actor = await lockAndResolveHuman(tx, userId);
          const ctx = { ...tx, workspaceId };
          await dismissCoachCard(ctx, actor, body);
          return readCoachState(ctx, actor, signals, referral);
        });
      },
    );

    routes.post(
      '/workspaces/:workspaceId/coach/restore',
      {
        logLevel: 'silent',
        schema: {
          operationId: 'restoreWorkspaceCoachCardV1',
          tags: ['Bud'],
          params: validation.json(paramsSchema),
          body: validation.json(coachRestoreSchema),
          response: responseSchema,
        },
      },
      async request => {
        const userId = user(request);
        const { workspaceId } = paramsSchema.parse(request.params);
        const body = coachRestoreSchema.parse(request.body);
        const { signals, referral } = await readIdentity(dependencies.identity, userId, request.log);
        return dependencies.runtime.transaction(workspaceId, commonCompatibility, async tx => {
          const actor = await lockAndResolveHuman(tx, userId);
          const ctx = { ...tx, workspaceId };
          await restoreCoachCard(ctx, actor, body);
          return readCoachState(ctx, actor, signals, referral);
        });
      },
    );

    routes.post(
      '/workspaces/:workspaceId/coach/refresh',
      {
        logLevel: 'silent',
        schema: {
          operationId: 'refreshWorkspaceCoachRecommendationsV1',
          tags: ['Bud'],
          params: validation.json(paramsSchema),
          response: responseSchema,
        },
      },
      async request => {
        const userId = user(request);
        const { workspaceId } = paramsSchema.parse(request.params);
        const { signals, referral } = await readIdentity(dependencies.identity, userId, request.log);
        const { membershipId, state } = await dependencies.runtime.transaction(
          workspaceId,
          commonCompatibility,
          async tx => {
            const actor = await lockAndResolveHuman(tx, userId);
            const ctx = { ...tx, workspaceId };
            await refreshCoachRecommendations(ctx, actor);
            return { membershipId: actor.membershipId, state: await readCoachState(ctx, actor, signals, referral) };
          },
        );
        if (dependencies.dispatch) {
          await dependencies.dispatch(workspaceId, membershipId).catch(() => {
            request.log.warn({ workspaceId, membershipId }, 'Immediate coach recommendation dispatch will retry');
          });
        }
        return state;
      },
    );

    routes.post(
      '/workspaces/:workspaceId/coach/snooze',
      {
        logLevel: 'silent',
        schema: {
          operationId: 'snoozeWorkspaceCoachV1',
          tags: ['Bud'],
          params: validation.json(paramsSchema),
          body: validation.json(coachSnoozeSchema),
          response: responseSchema,
        },
      },
      async request => {
        const userId = user(request);
        const { workspaceId } = paramsSchema.parse(request.params);
        const body = coachSnoozeSchema.parse(request.body);
        const { signals, referral } = await readIdentity(dependencies.identity, userId, request.log);
        return dependencies.runtime.transaction(workspaceId, commonCompatibility, async tx => {
          const actor = await lockAndResolveHuman(tx, userId);
          const ctx = { ...tx, workspaceId };
          await snoozeCoach(ctx, actor, body.hours);
          return readCoachState(ctx, actor, signals, referral);
        });
      },
    );

    routes.post(
      '/workspaces/:workspaceId/coach/answer',
      {
        logLevel: 'silent',
        schema: {
          operationId: 'answerWorkspaceCoachQuestionV1',
          tags: ['Bud'],
          params: validation.json(paramsSchema),
          body: validation.json(coachAnswerSchema),
          response: responseSchema,
        },
      },
      async request => {
        const userId = user(request);
        const { workspaceId } = paramsSchema.parse(request.params);
        const body = coachAnswerSchema.parse(request.body);
        const { signals, referral } = await readIdentity(dependencies.identity, userId, request.log);
        return dependencies.runtime.transaction(workspaceId, commonCompatibility, async tx => {
          const actor = await lockAndResolveHuman(tx, userId);
          const ctx = { ...tx, workspaceId };
          await answerCoachQuestion(ctx, actor, body);
          return readCoachState(ctx, actor, signals, referral);
        });
      },
    );

    routes.post(
      '/workspaces/:workspaceId/coach/starter',
      {
        logLevel: 'silent',
        schema: {
          operationId: 'updateWorkspaceCoachStarterV1',
          tags: ['Bud'],
          params: validation.json(paramsSchema),
          body: validation.json(coachStarterSchema),
          response: responseSchema,
        },
      },
      async request => {
        const userId = user(request);
        const { workspaceId } = paramsSchema.parse(request.params);
        const body = coachStarterSchema.parse(request.body);
        const { signals, referral } = await readIdentity(dependencies.identity, userId, request.log);
        return dependencies.runtime.transaction(workspaceId, commonCompatibility, async tx => {
          const actor = await lockAndResolveHuman(tx, userId);
          const ctx = { ...tx, workspaceId };
          await setCoachStarterCollapsed(ctx, actor, body.collapsed);
          return readCoachState(ctx, actor, signals, referral);
        });
      },
    );
  });
}
