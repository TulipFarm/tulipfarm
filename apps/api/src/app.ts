import Fastify from 'fastify';
import swagger from '@fastify/swagger';
import swaggerUi from '@fastify/swagger-ui';
import { registerLiveness } from './health.ts';
import { healthSchema, rootSchema } from './health-schema.ts';
import { authConfig, registerAuth } from './auth.ts';
import { createTemporalClient } from './temporal.ts';
import { registerWorkspaces, workspaceOperations } from './workspaces.ts';
import { z } from 'zod';
import { chatSchema } from '@tulipfarm/conversations/contracts';
import { planListItemSchema } from '@tulipfarm/agents/plan-contracts';
import { conversationErrorResponses } from './conversations.ts';
import { protectBusinessRequests, protectWorkspaceRequests } from './business.ts';
import { registerStorageComposition } from './storage-composition.ts';
import { registerObservability } from './observability.ts';
import type { ModelContinuity } from '@tulipfarm/agents/chat';
import type { ModelFamilyEligibility } from '@tulipfarm/agents/model-policy';
import { registerSecurity } from './security.ts';
import { apiServerOptions } from './server-options.ts';
import { registerAbuseProtection } from './abuse.ts';
import { registerModelCatalog, type ModelCatalogDependencies } from './model-catalog.ts';
import { createModelConfiguration } from './model-configuration.ts';
import { registerSlack } from './slack.ts';
import { defaultKnowledgeStarter } from './knowledge-defaults-dispatch.ts';
import { slackDependencies } from './slack-composition.ts';
import { registerAtlassianAccounts } from './atlassian-accounts.ts';
import { atlassianAccounts } from './atlassian-composition.ts';
import { registerSocialAccounts } from './social-accounts.ts';
import { socialAccounts, socialChannels, socialPosts } from './social-composition.ts';
import { githubAccounts } from './github-composition.ts';
import { registerGitHubAccounts } from './github-accounts.ts';
import { chatGptPlan, registerChatGptPlan } from './chatgpt-plan.ts';
import { registerTokenPlan, tokenPlan } from './token-plans.ts';
import { byokPlansFromEnvironment, registerByokPlans } from './byok-plans.ts';
import { createDevPlans } from './dev-plans.ts';
import type { TokenPlan, TokenPlanProvider } from '@tulipfarm/integrations/token-plans';
import { isByokProvider, planCatalogModel, readModelCatalog, type PlanProvider } from '@tulipfarm/config';
import { registerSubscriptions } from './subscriptions.ts';
import { createSubscriptions } from '@tulipfarm/integrations/subscriptions';
import { createPlanUsage } from './plan-usage.ts';
import { registerUsage } from './usage.ts';
import { registerGitHubInvestigation } from './github-investigation.ts';
import { createGitHubInvestigation } from '@tulipfarm/github/investigation';
import { createGitHubPostAsSettings } from '@tulipfarm/github/bot';
import { createGitHubReads } from '@tulipfarm/github/reads';
import { withGitHubSourceAuthorization } from '@tulipfarm/github/source-runtime';
import { createKnowledgeAccessRenewal, withKnowledgeSourceAuthorization } from '@tulipfarm/knowledge';
import { registerWorkspaceMcpClientMetadata } from './workspace-mcp-composition.ts';
import { registerUserVisits } from './user-visits.ts';
import { registerViewer } from './viewer.ts';
import { commonCompatibility } from '@tulipfarm/workspace-storage/runtime';
import { registerPublicGuide } from './public-guide.ts';
import { getLastWorkspace, getWorkspace } from '@tulipfarm/workspaces/store';
import { registerFlagSubjectResolver } from '@tulipfarm/observability';
import { apiFlagSubjects } from './flag-subjects.ts';
import { registerFeatureFlags } from './feature-flags.ts';
import { protectExpectedSession } from './authenticated-routes.ts';
import { registerApps } from './apps.ts';
import { appHostingFromEnvironment, temporalAppWorkflows } from './apps-hosting.ts';
import { routeAppSites } from './apps-sites.ts';
import { appBuilders, previewHosts } from '@tulipfarm/apps';
import { appKeyRoot, requestHandleKey } from '@tulipfarm/apps/store';
import { appBuilder, appHost } from '@tulipfarm/extensions';
import type { Pool } from 'pg';
import { registerPreviewTickets } from './app-preview-tickets.ts';
import { registerPrivateAppApi, resolvePrivateAppViewer } from './private-app-api.ts';
import { appDataLookupPool, registerAppData } from './app-data.ts';
import { createIdentityPool } from './identity-pool.ts';
import { createTableService } from '@tulipfarm/tables/service';
import { createAccessTokens, type AccessTokens } from './access-tokens.ts';
import { registerAccessTokenSettings } from './access-token-routes.ts';
import { createExternalApi } from './external-api.ts';
import { createTokenLimiter, registerPublicApi } from './public-api.ts';
import { registerPublicMcp } from './public-mcp.ts';
import { registerOfficialSkillsSync } from './official-skills-sync.ts';

function nativeOperation({
  response,
  body,
  responseDescription = 'Response',
  ...metadata
}: {
  response: Record<number, object>;
  body?: object;
  parameters?: { name: string; in: 'path' | 'query'; required: boolean; schema: object }[];
  responseDescription?: string;
  operationId: string;
  summary: string;
  tags: string[];
}) {
  const error = { type: 'object', properties: { error: { type: 'string' } }, required: ['error'] };
  const content = (schema: object) => ({ 'application/json': { schema } });
  const responses = Object.entries({
    400: error,
    413: error,
    415: error,
    429: error,
    500: error,
    503: error,
    ...response,
  }).map(([status, schema]) => [
    status,
    {
      description: 'description' in schema ? schema.description : responseDescription,
      content: content(schema),
    },
  ]);
  return {
    ...metadata,
    ...(body ? { requestBody: { required: true, content: content(body) } } : {}),
    responses: Object.fromEntries(responses),
  };
}

const pagedHistory = z.object({
  post: z.object({
    responses: z.object({
      200: z.object({
        content: z.object({
          'application/json': z.object({
            schema: z.object({
              properties: z.object({
                pages: z.object({
                  items: z.object({
                    properties: z.object({
                      digest: z.looseObject({}),
                      value: z.looseObject({ properties: z.looseObject({}), required: z.array(z.string()) }),
                    }),
                  }),
                }),
              }),
            }),
          }),
        }),
      }),
    }),
  }),
});

function conversationHistory(pages: unknown) {
  const { digest, value } =
    pagedHistory.parse(pages).post.responses[200].content['application/json'].schema.properties.pages.items.properties;
  return { ...value, properties: { ...value.properties, digest }, required: [...value.required, 'digest'] };
}

function conversationOperations(history: object) {
  const json = (schema: z.ZodType) => z.toJSONSchema(schema, { target: 'openapi-3.0', io: 'input' });
  const parameters = ['workspaceId', 'chatId'].map(name => ({
    name,
    in: 'path' as const,
    required: true,
    schema: json(z.uuid()),
  }));
  const list = z.toJSONSchema(z.object({ plans: z.array(planListItemSchema) }), { target: 'draft-7', io: 'input' });
  delete list.$schema;
  const error = { type: 'object', properties: { error: { type: 'string' } }, required: ['error'] };
  return {
    detail: nativeOperation({
      operationId: 'getConversationV1',
      summary: 'Read private chat metadata',
      tags: ['Conversations'],
      parameters,
      responseDescription: 'Default Response',
      response: {
        200: json(chatSchema),
        ...conversationErrorResponses,
      },
    }),
    messages: nativeOperation({
      operationId: 'getConversationMessagesV1',
      summary: 'Read ordered private messages',
      tags: ['Conversations'],
      parameters: [
        { name: 'before', in: 'query', required: false, schema: { type: 'string', pattern: '^[1-9]\\d{0,9}$' } },
        ...parameters,
      ],
      responseDescription: 'Default Response',
      response: {
        200: history,
        ...conversationErrorResponses,
      },
    }),
    plans: nativeOperation({
      operationId: 'listChatPlansV1',
      summary: 'List the plans of a chat, newest first',
      tags: ['Agent plans'],
      parameters,
      responseDescription: 'Default Response',
      response: {
        200: list,
        401: error,
        403: error,
        404: error,
      },
    }),
  };
}

export function buildApp(
  options: {
    agentModel?: ModelContinuity | null;
    consumeAdmission?: ReturnType<typeof registerAbuseProtection>;
    modelFamilyEligibility?: ModelFamilyEligibility;
    modelCatalog?: Pick<
      ModelCatalogDependencies,
      'modelFamilyEligibility' | 'modelFamilyResolution' | 'modelCatalogSnapshot'
    >;
    tokenPlans?: Partial<Record<TokenPlanProvider, TokenPlan | null>>;
  } = {},
) {
  const app = Fastify(apiServerOptions());
  let appPlatform: Pick<Pool, 'query'> | undefined;
  const appHosting = appHostingFromEnvironment(process.env, () => appPlatform);
  if (appHosting?.sites) routeAppSites(app, appHosting.sites);
  const previewDomain = appHosting && process.env.TULIPFARM_APP_PREVIEW_DOMAIN?.trim();
  const preview = previewDomain ? previewHosts(previewDomain, process.env.TULIPFARM_APP_SITES_DOMAIN) : undefined;
  registerObservability(app);
  const configureAdmission = registerSecurity(app, authConfig().webOrigin);
  const temporal = createTemporalClient();
  app.addHook('onClose', async () => {
    await temporal.connection.close();
  });

  app.register(swagger, {
    transform: ({ schema, url }) => ({
      schema,
      url: url === '/v1/internal/guide-options' ? '/v1/public/guide/options' : url,
    }),
    transformObject: document => {
      if ('swaggerObject' in document) return document.swaggerObject;
      const { openapiObject: openapi } = document;
      Object.assign((openapi.paths ??= {}), {
        '/': { get: nativeOperation(rootSchema) },
        '/v1/health': { get: nativeOperation(healthSchema) },
        '/v1/workspaces': {
          get: nativeOperation(workspaceOperations.get),
          post: nativeOperation(workspaceOperations.post),
        },
      });
      const chat = '/v1/workspaces/{workspaceId}/conversations/{chatId}';
      if (appPlatform) {
        const { detail, messages, plans } = conversationOperations(
          conversationHistory(openapi.paths[`${chat}/messages/pages`]),
        );
        const planRead = openapi.paths['/v1/workspaces/{workspaceId}/agent-plans/{planId}']?.get;
        const conflict = planRead?.responses?.[409];
        if (!conflict) throw new Error('Missing agent plan conflict response');
        plans.responses[409] = conflict;
        (openapi.paths[chat] ??= {}).get = detail;
        (openapi.paths[`${chat}/messages`] ??= {}).get = messages;
        (openapi.paths[`${chat}/plans`] ??= {}).get = plans;
      }
      return openapi;
    },
    openapi: {
      openapi: '3.0.3',
      info: {
        title: 'TulipFarm API',
        version: '1.0.0',
        description: 'Version 1 of the TulipFarm HTTP API. Breaking changes receive a new URL version.',
      },
      servers: [{ url: '/', description: 'Current API host' }],
      tags: [
        { name: 'Health', description: 'Service diagnostics and API liveness' },
        { name: 'Public API', description: 'Stable API for outside tools, authenticated with an access token' },
      ],
      components: {
        securitySchemes: {
          accessToken: {
            type: 'http',
            scheme: 'bearer',
            description: 'A TulipFarm access token (tfp_…) from Settings → API and MCP. Public API and MCP only.',
          },
        },
      },
    },
  });
  app.register(swaggerUi, {
    routePrefix: '/v1/docs',
    staticCSP: true,
    transformStaticCSP: header =>
      header.replace('upgrade-insecure-requests;', '').replace("frame-ancestors 'self'", "frame-ancestors 'none'"),
    uiConfig: { deepLinking: true, displayRequestDuration: true },
  });
  app.register(async routes => {
    registerWorkspaceMcpClientMetadata(routes);
  });
  app.register(
    async v1 => {
      registerLiveness(v1);
      const auth = registerAuth(v1);
      protectExpectedSession(v1, auth.auth);
      registerFlagSubjectResolver(apiFlagSubjects(auth.pool));
      let workspaceStorage: ReturnType<typeof registerWorkspaces>;
      let accessTokens: AccessTokens | undefined;
      let externalServices: ReturnType<typeof registerStorageComposition>;
      registerViewer(v1, auth.auth, userId => {
        if (!workspaceStorage) throw new Error('Workspace storage is unavailable');
        return getLastWorkspace({ pool: auth.pool, runtime: workspaceStorage }, userId);
      });
      registerUserVisits(v1, auth, authConfig().webOrigin);
      const models = createModelConfiguration({ pool: auth.pool, workspaces: () => workspaceStorage });
      if (options.agentModel === undefined) v1.addHook('onReady', models.registerModelBundle);
      registerOfficialSkillsSync(v1, auth.pool);
      const consume = registerAbuseProtection(v1, auth.auth);
      configureAdmission(auth.auth, options.consumeAdmission ?? consume);
      registerPublicGuide(v1, auth);
      v1.register(async business => {
        protectBusinessRequests(business);
        const storage = registerWorkspaces(business, auth, temporal);
        if (storage) protectWorkspaceRequests(business, auth.auth, storage);
        workspaceStorage = storage;
        if (storage) {
          accessTokens = createAccessTokens({ pool: auth.pool, runtime: storage });
          registerAccessTokenSettings(business, auth.auth, accessTokens);
          appPlatform = auth.pool;
          const start = temporalAppWorkflows(temporal);
          registerApps(business, {
            auth: auth.auth,
            runtime: storage,
            platform: auth.pool,
            start,
            repositories: appHosting?.repositories ?? null,
            publisher: () => appHosting?.publisher,
            builders: () => appBuilders(appBuilder(), appHost()),
            sitesDomain: appHosting?.domain ?? null,
          });
          if (preview)
            registerPreviewTickets(business, auth.auth, { pool: auth.pool, runtime: storage }, preview, start);
        }
        registerFeatureFlags(
          business,
          auth.auth,
          storage ? (userId, slug) => getWorkspace({ pool: auth.pool, runtime: storage }, userId, slug) : undefined,
        );
        const renewal = storage ? createKnowledgeAccessRenewal({ runtime: storage }) : undefined;
        const runtime = storage
          ? withKnowledgeSourceAuthorization(withGitHubSourceAuthorization(storage), renewal)
          : undefined;
        const defaultKnowledge = defaultKnowledgeStarter(business, temporal);
        const slack = slackDependencies(auth.pool, runtime, defaultKnowledge.hook);
        registerSlack(business, auth.auth, slack);
        registerAtlassianAccounts(business, auth.auth, atlassianAccounts(runtime, process.env, defaultKnowledge.hook));
        const social = socialAccounts(runtime);
        const channels = socialChannels(social, runtime);
        const posts = socialPosts(social, channels, runtime);
        if (posts) business.addHook('onClose', posts.close);
        registerSocialAccounts(business, auth.auth, social, channels, posts?.posts ?? null);
        const github = githubAccounts(runtime, process.env, defaultKnowledge.hook);
        const planFor = (provider: TokenPlanProvider) =>
          options.tokenPlans && provider in options.tokenPlans
            ? (options.tokenPlans[provider] ?? null)
            : tokenPlan(provider, runtime, process.env, undefined, github?.memberAccessToken);
        const tokenPlans = { claude: planFor('claude'), copilot: planFor('copilot') };
        const devPlans = createDevPlans(tokenPlans, business.log);
        const copilot = tokenPlans.copilot;
        registerGitHubAccounts(
          business,
          auth.auth,
          github,
          runtime && github ? createGitHubReads({ runtime, accounts: github }) : undefined,
          copilot
            ? (workspaceId, userId, accountId) => copilot.useGitHubAccount(workspaceId, userId, accountId, true)
            : undefined,
          runtime && github ? createGitHubPostAsSettings(runtime) : undefined,
        );
        const chatGpt = chatGptPlan(runtime, auth.pool);
        registerChatGptPlan(business, auth.auth, chatGpt, auth.pool);
        registerTokenPlan(business, auth.auth, 'claude', tokenPlans.claude);
        registerTokenPlan(business, auth.auth, 'copilot', tokenPlans.copilot);
        const byokPlans = byokPlansFromEnvironment(runtime ?? null);
        registerByokPlans(business, auth.auth, byokPlans);
        const subscriptions = runtime ? createSubscriptions({ runtime }) : null;
        const planUsage = createPlanUsage({ copilotToken: copilot?.accessToken });
        if (runtime) registerUsage(business, { runtime, auth: auth.auth, planUsage });
        registerSubscriptions(
          business,
          auth.auth,
          subscriptions,
          (provider, slug) => planCatalogModel(readModelCatalog().catalog, provider, slug) !== null,
        );
        if (runtime && github)
          registerGitHubInvestigation(business, auth.auth, createGitHubInvestigation({ runtime, accounts: github }));
        externalServices = registerStorageComposition(
          business,
          auth,
          temporal,
          runtime,
          options.agentModel === undefined ? models.modelContinuity : options.agentModel,
          options.modelFamilyEligibility ?? models.modelFamilyEligibility,
          slack?.channels
            ? { attachSlack: slack.channels.attachSetup, inspectSlack: slack.channels.inspectSetup }
            : undefined,
          defaultKnowledge,
          devPlans ? (workspaceId, userId) => devPlans.ensure(workspaceId, userId) : undefined,
          renewal,
        );
        if (runtime)
          registerModelCatalog(business, {
            auth: auth.auth,
            runtime,
            compatibility: commonCompatibility,
            ...(options.modelCatalog ?? { modelCatalogSnapshot: models.modelCatalogSnapshot }),
            ...(subscriptions && (chatGpt || tokenPlans.claude || tokenPlans.copilot || byokPlans)
              ? {
                  planModels: async (workspaceId: string, userId: string, providers: readonly PlanProvider[]) => {
                    await devPlans?.ensure(workspaceId, userId);
                    const on = providers.filter(provider =>
                      isByokProvider(provider)
                        ? Boolean(byokPlans)
                        : provider === 'chatgpt'
                          ? Boolean(chatGpt)
                          : Boolean(tokenPlans[provider]),
                    );
                    const models = on.length ? await subscriptions.modelsFor(workspaceId, userId, on) : new Map();
                    return new Map(
                      await Promise.all(
                        on.map(
                          async provider =>
                            [provider, await planUsage(workspaceId, provider, models.get(provider) ?? [])] as const,
                        ),
                      ),
                    );
                  },
                }
              : {}),
          });
      });
      v1.register(async external => {
        if (!accessTokens || !externalServices) return;
        const api = createExternalApi({
          runtime: externalServices.runtime,
          files: externalServices.files,
          wakeTask: externalServices.wakeTask,
          claimMcpSelection: externalServices.claimMcpSelection,
          appOrigin: authConfig().webOrigin,
          workspaceSlug: async id =>
            (await auth.pool.query<{ slug: string }>('SELECT slug FROM app.workspaces WHERE id = $1', [id])).rows[0]
              ?.slug ?? null,
        });
        const limiter = createTokenLimiter();
        external.register(async routes => registerPublicApi(routes, { tokens: accessTokens!, api, limiter }), {
          prefix: '/public',
        });
        registerPublicMcp(external, { tokens: accessTokens, api, limiter });
        const viewerSecret = (process.env.TULIPFARM_PRIVATE_APP_VIEWER_SECRET ?? '').trim();
        const { runtime, workflows } = externalServices;
        if (viewerSecret)
          registerPrivateAppApi(external, {
            secret: Buffer.from(viewerSecret, 'utf8'),
            resolveViewer: claim =>
              runtime.transaction(claim.workspaceId, commonCompatibility, tx => resolvePrivateAppViewer(tx, claim)),
            api,
            workflows,
          });
      });
      v1.register(async data => {
        if (!workspaceStorage) return;
        const tables = createTableService(
          workspaceStorage,
          { readableFiles: async () => new Set() },
          commonCompatibility,
        );
        registerAppData(data, {
          lookups: createIdentityPool(data, appDataLookupPool),
          handles: requestHandleKey(process.env),
          appKeys: appKeyRoot(process.env),
          tables,
        });
      });
    },
    { prefix: '/v1' },
  );

  return app;
}
