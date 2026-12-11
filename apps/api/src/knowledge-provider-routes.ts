import type { FastifyInstance, FastifyRequest } from 'fastify';
import { z } from 'zod';
import { AccessDenied, SourceAuthorizationUnavailable } from '@tulipfarm/access';
import { KnowledgeError } from '@tulipfarm/knowledge';
import { knowledgeCitationSchema } from '@tulipfarm/knowledge/contracts';
import { StorageUnavailableError } from '@tulipfarm/workspace-storage/runtime';
import { authenticateRoutes } from './authenticated-routes.ts';
import { authConfig } from './auth.ts';
import { routeValidation } from './route-validation.ts';
import { requestBoundaryError } from './security.ts';
import { sendKnowledgeOriginal } from './knowledge-original.ts';

export const knowledgeWorkspaceParams = z.strictObject({ workspaceId: z.uuid() });
export const knowledgeSourceParams = knowledgeWorkspaceParams.extend({ sourceId: z.uuid() });
export const knowledgeDocumentParams = knowledgeWorkspaceParams.extend({ documentId: z.uuid() });
const originalQuery = z.strictObject({ revisionId: z.uuid() });

export const knowledgeMembersSchema = z.strictObject({
  members: z.array(z.strictObject({ id: z.uuid(), name: z.string(), email: z.email() })),
});

export function knowledgeDocumentsResponseSchema<Item extends z.ZodRawShape, NextCursor extends z.ZodType>(
  documentsSchema: z.ZodObject<{
    items: z.ZodArray<z.ZodObject<Item>>;
    nextCursor: NextCursor;
  }>,
) {
  return documentsSchema.extend({
    items: z.array(documentsSchema.shape.items.element.extend({ validUntil: z.iso.datetime() })).max(20),
  });
}

const knowledgeErrorStatus: Record<KnowledgeError['code'], number> = {
  conflict: 409,
  quota: 413,
  superseded: 409,
  'permission-expired': 404,
  'adapter-required': 503,
  incomplete: 409,
  integrity: 502,
};

export type KnowledgeProviderService = {
  list: (workspaceId: string, userId: string) => Promise<unknown>;
  configure: (workspaceId: string, userId: string, body: unknown) => Promise<unknown>;
  manage: (workspaceId: string, userId: string, sourceId: string, body: unknown) => Promise<unknown>;
  refresh: (workspaceId: string, userId: string, sourceId: string) => Promise<unknown>;
  status: (workspaceId: string, userId: string, documentId: string) => Promise<unknown>;
  evidence: (workspaceId: string, userId: string, body: unknown) => Promise<unknown>;
  original: (
    workspaceId: string,
    userId: string,
    documentId: string,
    revisionId: string,
  ) => Promise<Parameters<typeof sendKnowledgeOriginal>[1]>;
};

export type KnowledgeRouteSchemaBuilder = (
  operationId: string,
  params: z.ZodType,
  response: z.ZodType,
  body?: z.ZodType,
  query?: z.ZodType,
) => {
  operationId: string;
  tags: string[];
  params: unknown;
  body?: unknown;
  querystring?: unknown;
  response: Record<number, unknown>;
};

export type KnowledgeProviderRouteContext = {
  routes: FastifyInstance;
  base: string;
  user: (request: FastifyRequest) => string;
  schema: KnowledgeRouteSchemaBuilder;
};

export function registerKnowledgeProviderRoutes<DiscoverQuery extends z.ZodType>(
  app: FastifyInstance,
  config: {
    provider: 'google' | 'slack' | 'github' | 'atlassian';
    label: 'Google' | 'Slack' | 'GitHub' | 'Atlassian';
    include415?: boolean;
    auth: Parameters<typeof authenticateRoutes>[1];
    service: KnowledgeProviderService;
    members: (workspaceId: string, userId: string) => Promise<z.infer<typeof knowledgeMembersSchema>>;
    documents: (workspaceId: string, userId: string, sourceId: string, cursor?: string) => Promise<unknown>;
    discover: (workspaceId: string, userId: string, query: z.infer<DiscoverQuery>) => Promise<unknown>;
    providerError: (error: unknown) => { status: number; error: string } | null;
    schemas: {
      discoverQuery: DiscoverQuery;
      discovery: z.ZodType;
      list: z.ZodType;
      documentsQuery: z.ZodType<{ cursor?: string | undefined }>;
      documentsResponse: z.ZodType;
      source: z.ZodType;
      configure: z.ZodType;
      manage: z.ZodType;
      refresh: z.ZodType;
      status: z.ZodType;
      evidence: z.ZodType;
    };
    extraRoutes?: (context: KnowledgeProviderRouteContext) => void;
  },
) {
  const { provider, label, service, schemas } = config;
  app.register(async routes => {
    const validation = routeValidation({
      missing: `Missing ${label} Knowledge validator`,
      invalid: () => new Error('invalid-request'),
    });
    validation.install(routes);
    const user = authenticateRoutes(routes, config.auth, { origin: authConfig().webOrigin });
    const { json } = validation;
    const errorSchema = json(z.strictObject({ error: z.string() }));
    routes.setErrorHandler((error, _request, reply) => {
      if (requestBoundaryError(error, reply)) return;
      if (error instanceof SourceAuthorizationUnavailable || error instanceof StorageUnavailableError)
        return reply.code(503).send({ error: 'knowledge-unavailable' });
      if (error instanceof AccessDenied) return reply.code(404).send({ error: 'knowledge-not-found' });
      if (error instanceof KnowledgeError)
        return reply.code(knowledgeErrorStatus[error.code]).send({ error: `knowledge-${error.code}` });
      const mapped = config.providerError(error);
      if (mapped) return reply.code(mapped.status).send({ error: mapped.error });
      if (error instanceof z.ZodError || (typeof error === 'object' && error !== null && 'validation' in error))
        return reply.code(400).send({ error: 'invalid-request' });
      return reply.code(500).send({ error: 'knowledge-operation-failed' });
    });
    const schema: KnowledgeRouteSchemaBuilder = (operationId, params, response, body, query) => ({
      operationId,
      tags: ['Knowledge'],
      params: json(params),
      ...(body ? { body: json(body) } : {}),
      ...(query ? { querystring: json(query) } : {}),
      response: {
        200: json(response),
        400: errorSchema,
        401: errorSchema,
        403: errorSchema,
        404: errorSchema,
        409: errorSchema,
        413: errorSchema,
        ...(config.include415 ? { 415: errorSchema } : {}),
        429: errorSchema,
        500: errorSchema,
        502: errorSchema,
        503: errorSchema,
      },
    });
    const base = `/workspaces/:workspaceId/knowledge/${provider}`;
    routes.get(
      `${base}/members`,
      {
        logLevel: 'silent',
        schema: schema(`list${label}KnowledgeMembersV1`, knowledgeWorkspaceParams, knowledgeMembersSchema),
      },
      request => config.members(knowledgeWorkspaceParams.parse(request.params).workspaceId, user(request)),
    );
    routes.get(
      `${base}/discover`,
      {
        logLevel: 'silent',
        schema: schema(
          `discover${label}KnowledgeV1`,
          knowledgeWorkspaceParams,
          schemas.discovery,
          undefined,
          schemas.discoverQuery,
        ),
      },
      request =>
        config.discover(
          knowledgeWorkspaceParams.parse(request.params).workspaceId,
          user(request),
          schemas.discoverQuery.parse(request.query),
        ),
    );
    config.extraRoutes?.({ routes, base, user, schema });
    routes.get(
      `${base}/sources`,
      { logLevel: 'silent', schema: schema(`list${label}KnowledgeV1`, knowledgeWorkspaceParams, schemas.list) },
      request => service.list(knowledgeWorkspaceParams.parse(request.params).workspaceId, user(request)),
    );
    routes.get(
      `${base}/sources/:sourceId/documents`,
      {
        logLevel: 'silent',
        schema: schema(
          `list${label}KnowledgeDocumentsV1`,
          knowledgeSourceParams,
          schemas.documentsResponse,
          undefined,
          schemas.documentsQuery,
        ),
      },
      request => {
        const { workspaceId, sourceId } = knowledgeSourceParams.parse(request.params);
        return config.documents(
          workspaceId,
          user(request),
          sourceId,
          schemas.documentsQuery.parse(request.query).cursor,
        );
      },
    );
    routes.post(
      `${base}/sources`,
      {
        logLevel: 'silent',
        schema: schema(`configure${label}KnowledgeV1`, knowledgeWorkspaceParams, schemas.source, schemas.configure),
      },
      request =>
        service.configure(knowledgeWorkspaceParams.parse(request.params).workspaceId, user(request), request.body),
    );
    routes.post(
      `${base}/sources/:sourceId/manage`,
      {
        logLevel: 'silent',
        schema: schema(`manage${label}KnowledgeV1`, knowledgeSourceParams, schemas.source, schemas.manage),
      },
      request => {
        const { workspaceId, sourceId } = knowledgeSourceParams.parse(request.params);
        return service.manage(workspaceId, user(request), sourceId, request.body);
      },
    );
    routes.post(
      `${base}/sources/:sourceId/refresh`,
      { logLevel: 'silent', schema: schema(`refresh${label}KnowledgeV1`, knowledgeSourceParams, schemas.refresh) },
      request => {
        const { workspaceId, sourceId } = knowledgeSourceParams.parse(request.params);
        return service.refresh(workspaceId, user(request), sourceId);
      },
    );
    routes.get(
      `${base}/documents/:documentId`,
      { logLevel: 'silent', schema: schema(`status${label}KnowledgeV1`, knowledgeDocumentParams, schemas.status) },
      request => {
        const { workspaceId, documentId } = knowledgeDocumentParams.parse(request.params);
        return service.status(workspaceId, user(request), documentId);
      },
    );
    routes.post(
      `${base}/evidence`,
      {
        logLevel: 'silent',
        schema: schema(
          `evidence${label}KnowledgeV1`,
          knowledgeWorkspaceParams,
          schemas.evidence,
          knowledgeCitationSchema,
        ),
      },
      request =>
        service.evidence(knowledgeWorkspaceParams.parse(request.params).workspaceId, user(request), request.body),
    );
    const originalSchema = schema(
      `original${label}KnowledgeV1`,
      knowledgeDocumentParams,
      z.string(),
      undefined,
      originalQuery,
    );
    routes.get(
      `${base}/documents/:documentId/original`,
      {
        logLevel: 'silent',
        schema: {
          ...originalSchema,
          response: { ...originalSchema.response, 200: { type: 'string', format: 'binary' } },
        },
      },
      async (request, reply) => {
        const { workspaceId, documentId } = knowledgeDocumentParams.parse(request.params);
        return sendKnowledgeOriginal(
          reply,
          await service.original(workspaceId, user(request), documentId, originalQuery.parse(request.query).revisionId),
        );
      },
    );
  });
}
