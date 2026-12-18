import type { FastifyInstance } from 'fastify';
import type { z } from 'zod';
import type { GoogleKnowledge } from '@tulipfarm/knowledge';
import {
  googleKnowledgeConfigureSchema,
  googleKnowledgeManageSchema,
  googleKnowledgeDiscoverSchema,
  googleKnowledgeDiscoverySchema,
  googleKnowledgeListSchema,
  googleKnowledgeSourceSchema,
  googleKnowledgeRefreshSchema,
  googleKnowledgeEvidenceSchema,
  googleKnowledgeStatusSchema,
  googleKnowledgeDocumentsQuerySchema,
  googleKnowledgeDocumentsSchema,
} from '@tulipfarm/knowledge/google-contracts';
import { GoogleCorpusError } from '@tulipfarm/google-workspace/corpus';
import type { authenticateRoutes } from './authenticated-routes.ts';
import {
  knowledgeDocumentsResponseSchema,
  knowledgeMembersSchema,
  registerKnowledgeProviderRoutes,
} from './knowledge-provider-routes.ts';

export const googleMembersSchema = knowledgeMembersSchema;
export const googleDocumentsResponseSchema = knowledgeDocumentsResponseSchema(googleKnowledgeDocumentsSchema);

const googleStatus: Record<GoogleCorpusError['code'], number> = {
  'invalid-selection': 400,
  'invalid-cursor': 400,
  'stale-integration': 409,
  'reconnect-required': 409,
  'insufficient-scope': 409,
  unauthenticated: 409,
  forbidden: 404,
  'not-found': 404,
  'rate-limited': 429,
  transient: 503,
  'invalid-response': 502,
  'response-too-large': 413,
  'incomplete-search': 503,
  restricted: 404,
  'resource-key-required': 409,
  unsupported: 415,
  'attachments-unsupported': 415,
  'mime-unsupported': 415,
  'outside-selection': 404,
  'source-changed': 409,
  'ancestry-limit': 409,
  'credential-unavailable': 503,
};

export function registerGoogleKnowledge(
  app: FastifyInstance,
  dependencies: {
    auth: Parameters<typeof authenticateRoutes>[1];
    service: GoogleKnowledge;
    members: (workspaceId: string, userId: string) => Promise<z.infer<typeof googleMembersSchema>>;
    documents: (
      workspaceId: string,
      userId: string,
      sourceId: string,
      cursor?: string,
    ) => Promise<z.infer<typeof googleDocumentsResponseSchema>>;
  },
) {
  registerKnowledgeProviderRoutes(app, {
    provider: 'google',
    label: 'Google',
    include415: true,
    ...dependencies,
    discover: (workspaceId, userId, { kind, cursor }) =>
      dependencies.service.discover(workspaceId, userId, kind, cursor),
    providerError: error =>
      error instanceof GoogleCorpusError ? { status: googleStatus[error.code], error: `google-${error.code}` } : null,
    schemas: {
      discoverQuery: googleKnowledgeDiscoverSchema,
      discovery: googleKnowledgeDiscoverySchema,
      list: googleKnowledgeListSchema,
      documentsQuery: googleKnowledgeDocumentsQuerySchema,
      documentsResponse: googleDocumentsResponseSchema,
      source: googleKnowledgeSourceSchema,
      configure: googleKnowledgeConfigureSchema,
      manage: googleKnowledgeManageSchema,
      refresh: googleKnowledgeRefreshSchema,
      status: googleKnowledgeStatusSchema,
      evidence: googleKnowledgeEvidenceSchema,
    },
  });
}
