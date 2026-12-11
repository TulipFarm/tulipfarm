import type { FastifyInstance } from 'fastify';
import type { z } from 'zod';
import { SlackCorpusError, type SlackKnowledge } from '@tulipfarm/knowledge';
import {
  slackKnowledgeConfigureSchema,
  slackKnowledgeManageSchema,
  slackKnowledgeDiscoverSchema,
  slackKnowledgeDiscoverySchema,
  slackKnowledgeListSchema,
  slackKnowledgeSourceSchema,
  slackKnowledgeRefreshSchema,
  slackKnowledgeEvidenceSchema,
  slackKnowledgeStatusSchema,
  slackKnowledgeDocumentsQuerySchema,
  slackKnowledgeDocumentsSchema,
  type SlackCorpusErrorCode,
} from '@tulipfarm/knowledge/slack-contracts';
import type { authenticateRoutes } from './authenticated-routes.ts';
import {
  knowledgeDocumentsResponseSchema,
  knowledgeMembersSchema,
  registerKnowledgeProviderRoutes,
} from './knowledge-provider-routes.ts';

export const slackDocumentsResponseSchema = knowledgeDocumentsResponseSchema(slackKnowledgeDocumentsSchema);

const slackStatus: Record<SlackCorpusErrorCode, number> = {
  'not-configured': 503,
  'not-linked': 409,
  'stale-integration': 409,
  'reconnect-required': 409,
  'insufficient-scope': 409,
  unauthenticated: 409,
  forbidden: 404,
  'not-member': 404,
  archived: 409,
  'not-found': 404,
  'outside-selection': 404,
  'wrong-kind': 409,
  'rate-limited': 429,
  transient: 503,
  'invalid-response': 502,
  'response-too-large': 413,
  'invalid-cursor': 400,
  'invalid-selection': 400,
  'source-changed': 409,
  'thread-too-large': 413,
};

export function registerSlackKnowledge(
  app: FastifyInstance,
  dependencies: {
    auth: Parameters<typeof authenticateRoutes>[1];
    service: SlackKnowledge;
    members: (workspaceId: string, userId: string) => Promise<z.infer<typeof knowledgeMembersSchema>>;
    documents: (
      workspaceId: string,
      userId: string,
      sourceId: string,
      cursor?: string,
    ) => Promise<z.infer<typeof slackDocumentsResponseSchema>>;
  },
) {
  registerKnowledgeProviderRoutes(app, {
    provider: 'slack',
    label: 'Slack',
    ...dependencies,
    discover: (workspaceId, userId, { kind, cursor }) =>
      dependencies.service.discover(workspaceId, userId, kind, cursor),
    providerError: error =>
      error instanceof SlackCorpusError ? { status: slackStatus[error.code], error: `slack-${error.code}` } : null,
    schemas: {
      discoverQuery: slackKnowledgeDiscoverSchema,
      discovery: slackKnowledgeDiscoverySchema,
      list: slackKnowledgeListSchema,
      documentsQuery: slackKnowledgeDocumentsQuerySchema,
      documentsResponse: slackDocumentsResponseSchema,
      source: slackKnowledgeSourceSchema,
      configure: slackKnowledgeConfigureSchema,
      manage: slackKnowledgeManageSchema,
      refresh: slackKnowledgeRefreshSchema,
      status: slackKnowledgeStatusSchema,
      evidence: slackKnowledgeEvidenceSchema,
    },
  });
}
