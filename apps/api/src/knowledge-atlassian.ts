import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { AtlassianCorpusError, type AtlassianKnowledge } from '@tulipfarm/knowledge';
import {
  atlassianKnowledgeConfigureSchema,
  atlassianKnowledgeManageSchema,
  atlassianKnowledgeDiscoverSchema,
  atlassianKnowledgeDiscoverySchema,
  atlassianKnowledgeSitesSchema,
  atlassianKnowledgeListSchema,
  atlassianKnowledgeSourceSchema,
  atlassianKnowledgeRefreshSchema,
  atlassianKnowledgeEvidenceSchema,
  atlassianKnowledgeStatusSchema,
  atlassianKnowledgeDocumentsQuerySchema,
  atlassianKnowledgeDocumentsSchema,
  type AtlassianCorpusErrorCode,
} from '@tulipfarm/knowledge/atlassian-contracts';
import type { authenticateRoutes } from './authenticated-routes.ts';
import {
  knowledgeDocumentsResponseSchema,
  knowledgeMembersSchema,
  knowledgeWorkspaceParams,
  registerKnowledgeProviderRoutes,
} from './knowledge-provider-routes.ts';

const accountQuery = z.strictObject({ account: z.uuid().optional() });
export const atlassianDocumentsResponseSchema = knowledgeDocumentsResponseSchema(atlassianKnowledgeDocumentsSchema);

const atlassianStatus: Record<AtlassianCorpusErrorCode, number> = {
  'not-configured': 503,
  'not-linked': 409,
  'stale-integration': 409,
  'reconnect-required': 409,
  'insufficient-scope': 409,
  unauthenticated: 409,
  forbidden: 404,
  'not-found': 404,
  'outside-selection': 404,
  'rate-limited': 429,
  transient: 503,
  'invalid-response': 502,
  'response-too-large': 413,
  'invalid-cursor': 400,
  'invalid-selection': 400,
  'source-changed': 409,
  'item-too-large': 413,
};

export function registerAtlassianKnowledge(
  app: FastifyInstance,
  dependencies: {
    auth: Parameters<typeof authenticateRoutes>[1];
    service: AtlassianKnowledge;
    members: (workspaceId: string, userId: string) => Promise<z.infer<typeof knowledgeMembersSchema>>;
    documents: (
      workspaceId: string,
      userId: string,
      sourceId: string,
      cursor?: string,
    ) => Promise<z.infer<typeof atlassianDocumentsResponseSchema>>;
  },
) {
  registerKnowledgeProviderRoutes(app, {
    provider: 'atlassian',
    label: 'Atlassian',
    ...dependencies,
    discover: (workspaceId, userId, { cloudId, kind, within, cursor, account }) =>
      dependencies.service.discover(
        workspaceId,
        userId,
        cloudId,
        kind,
        within,
        cursor,
        account ? { account } : undefined,
      ),
    providerError: error =>
      error instanceof AtlassianCorpusError
        ? { status: atlassianStatus[error.code], error: `atlassian-${error.code}` }
        : null,
    schemas: {
      discoverQuery: atlassianKnowledgeDiscoverSchema,
      discovery: atlassianKnowledgeDiscoverySchema,
      list: atlassianKnowledgeListSchema,
      documentsQuery: atlassianKnowledgeDocumentsQuerySchema,
      documentsResponse: atlassianDocumentsResponseSchema,
      source: atlassianKnowledgeSourceSchema,
      configure: atlassianKnowledgeConfigureSchema,
      manage: atlassianKnowledgeManageSchema,
      refresh: atlassianKnowledgeRefreshSchema,
      status: atlassianKnowledgeStatusSchema,
      evidence: atlassianKnowledgeEvidenceSchema,
    },
    extraRoutes: ({ routes, base, user, schema }) => {
      routes.get(
        `${base}/sites`,
        {
          logLevel: 'silent',
          schema: schema(
            'listAtlassianKnowledgeSitesV1',
            knowledgeWorkspaceParams,
            atlassianKnowledgeSitesSchema,
            undefined,
            accountQuery,
          ),
        },
        request => {
          const { account } = accountQuery.parse(request.query);
          return dependencies.service.sites(
            knowledgeWorkspaceParams.parse(request.params).workspaceId,
            user(request),
            account ? { account } : undefined,
          );
        },
      );
    },
  });
}
