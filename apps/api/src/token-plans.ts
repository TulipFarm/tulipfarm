import type { FastifyError, FastifyInstance } from 'fastify';
import { z } from 'zod';
import { AccessDenied, uuidSchema } from '@tulipfarm/access';
import { comparableProviderModel, planModelName, readModelCatalog } from '@tulipfarm/config';
import { integrationCredentialKeyring } from '@tulipfarm/integrations';
import {
  copilotGitHubClient,
  createTokenPlan,
  TokenPlanError,
  type TokenPlan,
  type TokenPlanProvider,
  type TokenPlanRuntime,
  type TokenPlanVerifier,
} from '@tulipfarm/integrations/token-plans';
import {
  checkClaudePlan,
  claudePlanModels,
  copilotPlanModels,
  PlanSessionError,
} from '@tulipfarm/agents/plan-sessions';
import { authenticateRoutes } from './authenticated-routes.ts';
import { authConfig, type registerAuth } from './auth.ts';
import { routeValidation } from './route-validation.ts';

const labels: Record<TokenPlanProvider, string> = { claude: 'Claude', copilot: 'GitHub Copilot' };

function vendorFailure(provider: TokenPlanProvider, error: unknown): 'limited' {
  if (error instanceof PlanSessionError) {
    if (error.code === 'plan_usage_limit') return 'limited';
    if (error.code === 'plan_reconnect') throw new TokenPlanError(provider, 'token-rejected');
    if (error.code === 'plan_not_eligible') throw new TokenPlanError(provider, 'not-eligible');
  }
  throw new TokenPlanError(provider, 'unavailable');
}

const isClaudeRoute = (route: { provider: string }) => route.provider === 'claude' || route.provider === 'anthropic';

function catalogModels(provider: TokenPlanProvider, env: NodeJS.ProcessEnv = process.env) {
  const { catalog } = readModelCatalog(env);
  const models: { slug: string; label: string }[] = [];
  const seen = new Set<string>();
  const add = (slug: string, label: string) => {
    if (seen.has(slug)) return;
    seen.add(slug);
    models.push({ slug, label });
  };
  const selectable = catalog.models.filter(model => model.selectable && !model.paused);
  if (provider === 'claude') {
    for (const model of selectable) {
      const route = model.routes.find(isClaudeRoute);
      if (route) add(route.model, model.name);
    }
    return models;
  }
  for (const model of selectable) {
    const route = model.routes.find(item => item.provider === 'copilot' || item.provider === 'github-copilot');
    if (route) add(route.model, model.name);
  }
  if (models.length) return models;
  for (const model of selectable) {
    const route = model.routes.find(
      item =>
        item.provider === 'anthropic' ||
        item.provider === 'openai' ||
        (item.provider === 'azure' && model.vendor === 'openai'),
    );
    if (route) add(route.model, model.name);
  }
  return models;
}

function claudeProbeModel(
  models: readonly { slug: string; label: string }[],
  env: NodeJS.ProcessEnv = process.env,
): string | undefined {
  const { catalog } = readModelCatalog(env);
  const preferred = catalog.models.filter(
    model => model.selectable && !model.paused && model.routes.some(isClaudeRoute),
  );
  const ordered = [
    ...preferred.filter(model => model.roles.includes('title')),
    ...preferred.filter(model => !model.roles.includes('title')),
  ];
  for (const candidate of ordered) {
    const route = candidate.routes.find(isClaudeRoute);
    if (!route) continue;
    const target = comparableProviderModel(route.model);
    const match = models.find(model => comparableProviderModel(model.slug) === target);
    if (match) return match.slug;
  }
  return models[0]?.slug;
}

export function claudeVerifier(
  check: (token: string, model: string) => Promise<void> = checkClaudePlan,
  list: (token: string) => Promise<readonly { id: string; name: string }[]> = claudePlanModels,
  env: NodeJS.ProcessEnv = process.env,
): TokenPlanVerifier {
  return async token => {
    const listed = await list(token).catch(error => vendorFailure('claude', error));
    const fallback = listed === 'limited' || !listed.length;
    const models = fallback
      ? catalogModels('claude', env)
      : listed.map(model => ({ slug: model.id, label: planModelName(model.id, model.name) }));
    const probe = claudeProbeModel(models, env);
    if (!probe) throw new TokenPlanError('claude', 'unavailable');
    await check(token, probe).catch(error => vendorFailure('claude', error));
    return { models, ...(fallback ? { fallback } : {}) };
  };
}

export function copilotVerifier(
  list: (token: string) => Promise<readonly (string | { id: string; name: string })[]> = copilotPlanModels,
  fetcher: typeof fetch = fetch,
  env: NodeJS.ProcessEnv = process.env,
): TokenPlanVerifier {
  return async token => {
    const listed = await list(token).catch(error => vendorFailure('copilot', error));
    const fallback = listed === 'limited';
    const models = fallback
      ? catalogModels('copilot', env)
      : listed
          .map(model => (typeof model === 'string' ? { id: model, name: '' } : model))
          .filter(model => model.id !== 'auto')
          .map(model => ({ slug: model.id, label: planModelName(model.id, model.name) }));
    const account = await fetcher('https://api.github.com/user', {
      headers: { authorization: `Bearer ${token}`, accept: 'application/vnd.github+json' },
      signal: AbortSignal.timeout(10_000),
    })
      .then(async response => (response.ok ? z.object({ login: z.string() }).parse(await response.json()).login : null))
      .catch(() => null);
    return { models, account, ...(fallback ? { fallback } : {}) };
  };
}

export function tokenPlan(
  provider: TokenPlanProvider,
  runtime: TokenPlanRuntime | undefined,
  env: NodeJS.ProcessEnv = process.env,
  verify: TokenPlanVerifier = provider === 'claude'
    ? claudeVerifier(undefined, undefined, env)
    : copilotVerifier(undefined, undefined, env),
  githubAccountToken?: (workspaceId: string, membershipId: string, accountId: string) => Promise<string>,
): TokenPlan | null {
  if (!runtime) return null;
  return createTokenPlan({
    provider,
    runtime,
    keyring: integrationCredentialKeyring(env),
    verify,
    ...(provider === 'copilot'
      ? { ...copilotGitHubClient(env), ...(githubAccountToken ? { githubAccountToken } : {}) }
      : {}),
  });
}

const errorSchema = z.object({ error: z.string() });
const workspaceParams = z.strictObject({ workspaceId: uuidSchema });
const attemptParams = workspaceParams.extend({ attemptId: uuidSchema });
const connectionParams = workspaceParams.extend({ connectionId: uuidSchema });
const connectionSchema = z.object({
  connections: z.array(
    z.object({
      connectionId: z.uuid(),
      state: z.enum(['not-connected', 'connected', 'reconnect-required', 'signed-out']),
      account: z.string().nullable(),
      githubAccountId: z.uuid().nullable().optional(),
      planUsage: z.boolean(),
      models: z.array(z.object({ slug: z.string(), label: z.string() })),
      createdAt: z.string(),
    }),
  ),
  deviceSignIn: z.boolean(),
});
const targetBody = z.strictObject({ connectionId: uuidSchema.optional() });
const tokenBody = z.strictObject({ token: z.string().min(1).max(1000), connectionId: uuidSchema.optional() });
const codeBody = z.strictObject({ code: z.string().min(1).max(4096) });
const signInSchema = z.object({ attemptId: z.uuid(), authorizeUrl: z.string(), expiresInSeconds: z.number() });
const githubAccountBody = z.strictObject({ accountId: uuidSchema });
const deviceSchema = z.object({
  attemptId: z.uuid(),
  userCode: z.string(),
  verificationUri: z.string(),
  intervalSeconds: z.number(),
  expiresInSeconds: z.number(),
});
const attemptSchema = z.object({
  status: z.enum(['pending', 'completed', 'failed']),
  errorCode: z.string().nullable(),
});
const disconnectSchema = z.object({ revoked: z.boolean() });
const statuses: Record<string, number> = {
  'attempt-not-found': 404,
  'attempt-expired': 410,
  'token-invalid': 400,
  'not-connected': 409,
  'reconnect-required': 409,
  'token-rejected': 409,
  'not-eligible': 409,
  'device-sign-in-unavailable': 409,
  'too-many-accounts': 409,
  'code-invalid': 400,
  'authorization-declined': 409,
  'authorization-failed': 409,
  'rate-limited': 429,
  unavailable: 503,
};

export function registerTokenPlan(
  app: FastifyInstance,
  auth: { api: Pick<ReturnType<typeof registerAuth>['auth']['api'], 'getSession'> },
  provider: TokenPlanProvider,
  plan: TokenPlan | null,
) {
  const label = labels[provider];
  const tag = provider === 'claude' ? 'Claude' : 'Copilot';
  const validation = routeValidation({
    target: 'openapi-3.0',
    missing: `Missing ${label} plan validator`,
    invalid: () => new Error('invalid-request'),
  });
  const { json } = validation;
  const schema = (operation: string, response: z.ZodType) => {
    const error = json(errorSchema);
    return {
      operationId: `${operation.replace('$', tag)}V1`,
      tags: [`${label} plan`],
      response: {
        200: json(response),
        400: error,
        401: error,
        403: error,
        404: error,
        409: error,
        410: error,
        429: error,
        503: error,
      },
    };
  };
  app.register(async routes => {
    validation.install(routes, true);
    const user = authenticateRoutes(routes, auth, { origin: () => authConfig().webOrigin });
    routes.addHook('onRequest', async (_request, reply) => {
      reply.header('Referrer-Policy', 'no-referrer');
      reply.header('Cache-Control', 'no-store');
    });
    routes.setErrorHandler<FastifyError>((error, _request, reply) => {
      if (error instanceof AccessDenied) return reply.code(404).send({ error: `${provider}-connection-not-found` });
      if (error instanceof TokenPlanError) return reply.code(statuses[error.code] ?? 409).send({ error: error.code });
      if (error.statusCode === 400 || error.validation || error instanceof z.ZodError)
        return reply.code(400).send({ error: 'invalid-request' });
      return reply.code(503).send({ error: 'unavailable' });
    });
    const base = `/workspaces/:workspaceId/${provider}/connection`;
    const statusRoute = { schema: { ...schema('get$Connection', connectionSchema), params: json(workspaceParams) } };
    if (!plan) {
      routes.get(base, statusRoute, async (_request, reply) =>
        reply.code(404).send({ error: `${provider}-plan-disabled` }),
      );
      return;
    }
    const withDevice = <T extends object>(status: T) => ({ ...status, deviceSignIn: plan.deviceSignIn });
    routes.get(base, statusRoute, async request =>
      withDevice(await plan.status(workspaceParams.parse(request.params).workspaceId, user(request))),
    );
    routes.post(
      `${base}/token`,
      {
        schema: {
          ...schema('connect$Token', connectionSchema),
          params: json(workspaceParams),
          body: json(tokenBody),
        },
      },
      async request => {
        const { workspaceId } = workspaceParams.parse(request.params);
        const { token, connectionId } = tokenBody.parse(request.body);
        return withDevice(await plan.connectToken(workspaceId, user(request), token, connectionId));
      },
    );
    if (provider === 'claude') {
      routes.post(
        `${base}/begin`,
        {
          schema: {
            ...schema('begin$SignIn', signInSchema),
            params: json(workspaceParams),
            body: json(targetBody),
          },
        },
        async request => {
          const { workspaceId } = workspaceParams.parse(request.params);
          return plan.beginSignIn(workspaceId, user(request), targetBody.parse(request.body ?? {}).connectionId);
        },
      );
      routes.post(
        `${base}/complete`,
        {
          schema: {
            ...schema('complete$SignIn', connectionSchema),
            params: json(workspaceParams),
            body: json(codeBody),
          },
        },
        async request => {
          const { workspaceId } = workspaceParams.parse(request.params);
          return withDevice(await plan.completeSignIn(workspaceId, user(request), codeBody.parse(request.body).code));
        },
      );
    }
    if (provider === 'copilot') {
      routes.post(
        `${base}/github-account`,
        {
          schema: {
            ...schema('use$GitHubAccount', connectionSchema),
            params: json(workspaceParams),
            body: json(githubAccountBody),
          },
        },
        async request => {
          const { workspaceId } = workspaceParams.parse(request.params);
          const { accountId } = githubAccountBody.parse(request.body);
          await plan.useGitHubAccount(workspaceId, user(request), accountId);
          return withDevice(await plan.status(workspaceId, user(request)));
        },
      );
      routes.post(
        `${base}/device`,
        {
          schema: {
            ...schema('begin$DeviceSignIn', deviceSchema),
            params: json(workspaceParams),
            body: json(targetBody),
          },
        },
        async request =>
          plan.beginDevice(
            workspaceParams.parse(request.params).workspaceId,
            user(request),
            targetBody.parse(request.body ?? {}).connectionId,
          ),
      );
      routes.get(
        `${base}/attempts/:attemptId`,
        { schema: { ...schema('get$ConnectionAttempt', attemptSchema), params: json(attemptParams) } },
        async request => {
          const { workspaceId, attemptId } = attemptParams.parse(request.params);
          return plan.attempt(workspaceId, user(request), attemptId);
        },
      );
    }
    routes.post(
      `${base}/:connectionId/disconnect`,
      { schema: { ...schema('disconnect$', disconnectSchema), params: json(connectionParams) } },
      async request => {
        const { workspaceId, connectionId } = connectionParams.parse(request.params);
        return plan.disconnect(workspaceId, user(request), connectionId);
      },
    );
  });
}
