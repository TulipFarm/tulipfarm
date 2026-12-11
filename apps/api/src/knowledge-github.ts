import type { FastifyInstance } from 'fastify';
import type { z } from 'zod';
import { GitHubCorpusError, type GitHubKnowledge } from '@tulipfarm/knowledge';
import {
  githubKnowledgeConfigureSchema,
  githubKnowledgeManageSchema,
  githubKnowledgeSettingsSchema,
  githubKnowledgeDiscoverSchema,
  githubKnowledgeDiscoverySchema,
  githubKnowledgeListSchema,
  githubKnowledgeSourceSchema,
  githubKnowledgeRefreshSchema,
  githubKnowledgeEvidenceSchema,
  githubKnowledgeStatusSchema,
  githubKnowledgeDocumentsQuerySchema,
  githubKnowledgeDocumentsSchema,
  type GitHubCorpusErrorCode,
} from '@tulipfarm/knowledge/github-contracts';
import type { authenticateRoutes } from './authenticated-routes.ts';
import {
  knowledgeDocumentsResponseSchema,
  knowledgeMembersSchema,
  knowledgeSourceParams,
  registerKnowledgeProviderRoutes,
} from './knowledge-provider-routes.ts';

export const githubDocumentsResponseSchema = knowledgeDocumentsResponseSchema(githubKnowledgeDocumentsSchema);

const githubStatus: Record<GitHubCorpusErrorCode, number> = {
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
  'too-large': 413,
  unsupported: 415,
};

export function registerGitHubKnowledge(
  app: FastifyInstance,
  dependencies: {
    auth: Parameters<typeof authenticateRoutes>[1];
    service: GitHubKnowledge;
    members: (workspaceId: string, userId: string) => Promise<z.infer<typeof knowledgeMembersSchema>>;
    documents: (
      workspaceId: string,
      userId: string,
      sourceId: string,
      cursor?: string,
    ) => Promise<z.infer<typeof githubDocumentsResponseSchema>>;
  },
) {
  registerKnowledgeProviderRoutes(app, {
    provider: 'github',
    label: 'GitHub',
    include415: true,
    ...dependencies,
    discover: (workspaceId, userId, { accountId, cursor }) =>
      dependencies.service.discover(workspaceId, userId, accountId, cursor),
    providerError: error =>
      error instanceof GitHubCorpusError ? { status: githubStatus[error.code], error: `github-${error.code}` } : null,
    schemas: {
      discoverQuery: githubKnowledgeDiscoverSchema,
      discovery: githubKnowledgeDiscoverySchema,
      list: githubKnowledgeListSchema,
      documentsQuery: githubKnowledgeDocumentsQuerySchema,
      documentsResponse: githubDocumentsResponseSchema,
      source: githubKnowledgeSourceSchema,
      configure: githubKnowledgeConfigureSchema,
      manage: githubKnowledgeManageSchema,
      refresh: githubKnowledgeRefreshSchema,
      status: githubKnowledgeStatusSchema,
      evidence: githubKnowledgeEvidenceSchema,
    },
    extraRoutes: ({ routes, base, user, schema }) => {
      routes.post(
        `${base}/sources/:sourceId/settings`,
        {
          logLevel: 'silent',
          schema: schema(
            'updateGitHubKnowledgeSettingsV1',
            knowledgeSourceParams,
            githubKnowledgeSourceSchema,
            githubKnowledgeSettingsSchema,
          ),
        },
        request => {
          const { workspaceId, sourceId } = knowledgeSourceParams.parse(request.params);
          return dependencies.service.settings(workspaceId, user(request), sourceId, request.body);
        },
      );
    },
  });
}
