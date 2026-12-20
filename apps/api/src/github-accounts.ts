import type { FastifyError, FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { AccessDenied } from '@tulipfarm/access';
import { GitHubAccountError, type createGitHubAccounts } from '@tulipfarm/github';
import {
  accountSchema,
  accountListSchema,
  authorizationSchema,
  beginSchema,
  callbackSchema,
  accountUsesSchema,
  completionSchema,
  disconnectionSchema,
  uuidSchema,
} from '@tulipfarm/github/contracts';
import { authConfig, type registerAuth } from './auth.ts';
import { routeValidation } from './route-validation.ts';
import type { createGitHubReads } from '@tulipfarm/github/reads';
import { GitHubReadError, selectAccountSchema, selectionSchema } from '@tulipfarm/github/read-contracts';
import {
  botGrantInputSchema,
  botGrantListSchema,
  githubPostAsInputSchema,
  githubPostAsViewSchema,
} from '@tulipfarm/github/batch-contracts';
import type { createGitHubBotGrants, createGitHubPostAsSettings } from '@tulipfarm/github/bot';
import { sourceCheckUnavailable, workspaceUpdatingError } from './security.ts';
import { requestSession } from './request-session.ts';

const errorSchema = {
  type: 'object',
  properties: { error: { type: 'string' } },
  required: ['error'],
  additionalProperties: false,
};
const workspaceParams = z.strictObject({ workspaceId: uuidSchema });
const accountParams = workspaceParams.extend({ accountId: uuidSchema });
const validation = routeValidation({
  target: 'openapi-3.0',
  missing: 'Missing GitHub account validator',
  invalid: () => new Error('invalid-request'),
});
const { json } = validation;
function schema(operationId: string, response: z.ZodType) {
  return {
    operationId,
    tags: ['GitHub personal accounts'],
    response: {
      200: json(response),
      400: errorSchema,
      401: errorSchema,
      403: errorSchema,
      404: errorSchema,
      409: errorSchema,
      413: errorSchema,
      415: errorSchema,
      503: errorSchema,
    },
  };
}
export function registerGitHubAccounts(
  app: FastifyInstance,
  auth: Pick<ReturnType<typeof registerAuth>['auth'], 'api'>,
  accounts: ReturnType<typeof createGitHubAccounts> | null,
  reads?: ReturnType<typeof createGitHubReads>,
  botGrants?: ReturnType<typeof createGitHubBotGrants>,
  onConnected?: (workspaceId: string, userId: string, accountId: string) => Promise<unknown>,
  postAsSettings?: ReturnType<typeof createGitHubPostAsSettings>,
) {
  app.register(async routes => {
    validation.install(routes, true);
    const sessions = new WeakMap<FastifyRequest, { userId: string; sessionId: string }>();
    routes.addHook('onRequest', async (request, reply) => {
      reply.header('Cache-Control', 'no-store');
      reply.header('Referrer-Policy', 'no-referrer');
      if (request.method !== 'GET' && request.headers.origin !== authConfig().webOrigin)
        return reply.code(403).send({ error: 'untrusted-origin' });
      const session = await requestSession(request, auth);
      if (!session) return reply.code(401).send({ error: 'sign-in-required' });
      sessions.set(request, { userId: session.user.id, sessionId: session.session.id });
      if (!accounts) return reply.code(503).send({ error: 'account-disabled' });
    });
    routes.setErrorHandler<FastifyError>((error, _request, reply) => {
      if (workspaceUpdatingError(error, reply)) return;
      if (error instanceof GitHubReadError) return reply.code(409).send({ error: error.code });
      if (sourceCheckUnavailable(error, reply, 'account-unavailable')) return;
      if (error instanceof AccessDenied) return reply.code(404).send({ error: 'account-not-found' });
      if (error.statusCode === 400 || error.validation || error instanceof z.ZodError)
        return reply.code(400).send({ error: 'invalid-request' });
      if (error.statusCode === 413 || error.statusCode === 415)
        return reply.code(error.statusCode).send({ error: 'invalid-request' });
      if (error instanceof GitHubAccountError) {
        const statuses = {
          'account-disabled': 503,
          'account-conflict': 409,
          'account-unavailable': 503,
          'account-reconnect-required': 409,
          'account-authorization-denied': 400,
          'account-limit-reached': 409,
        };
        return reply.code(statuses[error.code]).send({ error: error.code });
      }
      return reply.code(503).send({ error: 'account-unavailable' });
    });
    const context = (request: FastifyRequest) => {
      const session = sessions.get(request);
      if (!session || !accounts) throw new GitHubAccountError('account-disabled');
      return { ...session, accounts };
    };
    const base = '/workspaces/:workspaceId/github/accounts';
    const grantsPath = '/workspaces/:workspaceId/github/bot-grants';
    const grants = () => {
      if (!botGrants) throw new GitHubAccountError('account-disabled');
      return botGrants;
    };
    routes.get(
      grantsPath,
      {
        logLevel: 'silent',
        schema: { ...schema('listGitHubBotGrantsV1', botGrantListSchema), params: json(workspaceParams) },
      },
      async request => grants().list(workspaceParams.parse(request.params).workspaceId, context(request).userId),
    );
    for (const [path, action, operationId] of [
      [grantsPath, 'add', 'addGitHubBotGrantV1'],
      [`${grantsPath}/remove`, 'remove', 'removeGitHubBotGrantV1'],
    ] as const)
      routes.post(
        path,
        {
          logLevel: 'silent',
          schema: {
            ...schema(operationId, botGrantListSchema),
            params: json(workspaceParams),
            body: json(botGrantInputSchema),
          },
        },
        async request =>
          grants()[action](workspaceParams.parse(request.params).workspaceId, context(request).userId, request.body),
      );
    const postAsPath = '/workspaces/:workspaceId/github/post-as';
    const postAs = () => {
      if (!postAsSettings) throw new GitHubAccountError('account-disabled');
      return postAsSettings;
    };
    routes.get(
      postAsPath,
      {
        logLevel: 'silent',
        schema: { ...schema('getGitHubPostAsV1', githubPostAsViewSchema), params: json(workspaceParams) },
      },
      async request => postAs().get(workspaceParams.parse(request.params).workspaceId, context(request).userId),
    );
    routes.put(
      postAsPath,
      {
        logLevel: 'silent',
        schema: {
          ...schema('setGitHubPostAsV1', githubPostAsViewSchema),
          params: json(workspaceParams),
          body: json(githubPostAsInputSchema),
        },
      },
      async request =>
        postAs().set(workspaceParams.parse(request.params).workspaceId, context(request).userId, request.body),
    );
    const chatParams = workspaceParams.extend({ conversationId: uuidSchema });
    const selectionPath = '/workspaces/:workspaceId/github/chats/:conversationId/selection';
    const downloadParams = chatParams.extend({ downloadId: uuidSchema });
    routes.get(
      '/workspaces/:workspaceId/github/chats/:conversationId/downloads/:downloadId',
      {
        logLevel: 'silent',
        schema: {
          operationId: 'downloadGitHubFileV1',
          tags: ['GitHub personal accounts'],
          params: json(downloadParams),
          response: {
            200: { type: 'string', format: 'binary' },
            401: errorSchema,
            404: errorSchema,
            409: errorSchema,
            503: errorSchema,
          },
        },
      },
      async (request, reply) => {
        if (!reads) throw new GitHubAccountError('account-disabled');
        const { userId } = context(request);
        const { workspaceId, conversationId, downloadId } = downloadParams.parse(request.params);
        const file = await reads.download(workspaceId, userId, conversationId, downloadId);
        return reply
          .header('Content-Disposition', `attachment; filename="${file.filename}"`)
          .header('Access-Control-Expose-Headers', 'Content-Disposition')
          .header('X-Content-Type-Options', 'nosniff')
          .type('application/octet-stream')
          .send(file.bytes);
      },
    );
    routes.get(
      selectionPath,
      {
        logLevel: 'silent',
        schema: { ...schema('getGitHubChatSelectionV1', selectionSchema), params: json(chatParams) },
      },
      async request => {
        if (!reads) throw new GitHubAccountError('account-disabled');
        const { userId } = context(request);
        const { workspaceId, conversationId } = chatParams.parse(request.params);
        return reads.selection(workspaceId, userId, conversationId);
      },
    );
    routes.put(
      selectionPath,
      {
        logLevel: 'silent',
        schema: {
          ...schema('selectGitHubChatAccountV1', selectionSchema),
          params: json(chatParams),
          body: json(selectAccountSchema),
        },
      },
      async request => {
        if (!reads) throw new GitHubAccountError('account-disabled');
        const { userId } = context(request);
        const { workspaceId, conversationId } = chatParams.parse(request.params);
        return reads.select(workspaceId, userId, conversationId, request.body);
      },
    );
    routes.get(
      base,
      {
        logLevel: 'silent',
        schema: { ...schema('listGitHubAccountsV1', accountListSchema), params: json(workspaceParams) },
      },
      async request => {
        const { accounts, userId } = context(request);
        return accounts.list(workspaceParams.parse(request.params).workspaceId, userId);
      },
    );
    routes.post(
      `${base}/begin`,
      {
        logLevel: 'silent',
        schema: {
          ...schema('beginGitHubAccountV1', authorizationSchema),
          params: json(workspaceParams),
          body: json(beginSchema),
        },
      },
      async request => {
        const { accounts, userId, sessionId } = context(request);
        return accounts.begin(workspaceParams.parse(request.params).workspaceId, userId, sessionId);
      },
    );
    routes.get(
      `${base}/:accountId`,
      { logLevel: 'silent', schema: { ...schema('getGitHubAccountV1', accountSchema), params: json(accountParams) } },
      async request => {
        const { accounts, userId } = context(request);
        const { workspaceId, accountId } = accountParams.parse(request.params);
        return accounts.status(workspaceId, userId, accountId);
      },
    );
    for (const action of ['reconnect', 'disconnect'] as const)
      routes.post(
        `${base}/:accountId/${action}`,
        {
          logLevel: 'silent',
          schema: {
            ...schema(`${action}GitHubAccountV1`, action === 'reconnect' ? authorizationSchema : disconnectionSchema),
            params: json(accountParams),
          },
        },
        async request => {
          const { accounts, userId, sessionId } = context(request);
          const { workspaceId, accountId } = accountParams.parse(request.params);
          return action === 'reconnect'
            ? accounts.reconnect(workspaceId, userId, sessionId, accountId)
            : accounts.disconnect(workspaceId, userId, accountId);
        },
      );
    routes.put(
      `${base}/:accountId/uses`,
      {
        logLevel: 'silent',
        schema: {
          ...schema('setGitHubAccountUsesV1', accountListSchema),
          params: json(accountParams),
          body: json(accountUsesSchema),
        },
      },
      async request => {
        const { accounts, userId } = context(request);
        const { workspaceId, accountId } = accountParams.parse(request.params);
        return accounts.setUses(workspaceId, userId, accountId, accountUsesSchema.parse(request.body));
      },
    );
    routes.post(
      '/github/oauth/callback',
      {
        logLevel: 'silent',
        bodyLimit: 16384,
        schema: { ...schema('completeGitHubAccountV1', completionSchema), body: json(callbackSchema) },
      },
      async request => {
        const { accounts, userId, sessionId } = context(request);
        const completed = await accounts.complete(request.body, sessionId, userId);
        if (onConnected && completed.account.state === 'active')
          await onConnected(completed.workspaceId, userId, completed.account.id).catch(() => undefined);
        return completed;
      },
    );
  });
}
