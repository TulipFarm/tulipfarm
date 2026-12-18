import { z } from 'zod';
import {
  atlassianCorpusBindingSchema,
  atlassianCorpusSelectionSchema,
  atlassianProductSchema,
  atlassianTargetKey,
  atlassianTargetKindSchema,
} from '@tulipfarm/knowledge/atlassian-contracts';
import { KnowledgeRequestError } from './knowledge-request-error';
import {
  createKnowledgeProviderClient,
  knowledgeErrorMessage,
  knowledgeHistoricalDocumentSchema,
  knowledgeSourceBaseFields,
  type ManageKnowledgeSource,
} from './knowledge-provider-api';

const targetSchema = z.object({
  kind: atlassianTargetKindSchema,
  id: z.string(),
  key: z.string().nullable(),
  title: z.string(),
});
const sourceSchema = z.object({
  ...knowledgeSourceBaseFields,
  product: atlassianProductSchema,
  selection: atlassianCorpusSelectionSchema.nullable(),
  targets: z
    .array(
      targetSchema.extend({
        descendants: z.boolean(),
        state: z.enum(['active', 'unavailable']),
        failure: z.string().nullable(),
      }),
    )
    .nullable(),
});
const discoverySchema = z.object({
  binding: atlassianCorpusBindingSchema,
  items: z.array(targetSchema),
  nextCursor: z.string().nullable(),
});
export type AtlassianDocument = z.infer<typeof knowledgeHistoricalDocumentSchema>;
export type AtlassianSource = z.infer<typeof sourceSchema>;
export type AtlassianProduct = z.infer<typeof atlassianProductSchema>;
export type AtlassianTargetChoice = z.infer<typeof targetSchema>;
export type AtlassianSelection = z.infer<typeof atlassianCorpusSelectionSchema>;
export type ConfigureAtlassian = {
  commandId: string;
  selection: AtlassianSelection;
  memberIds: string[];
  accountId?: string;
};
export type ManageAtlassian = ManageKnowledgeSource;
export type DiscoverKind = 'spaces' | 'pages' | 'projects';
export { atlassianCorpusSelectionSchema, atlassianTargetKey };

export const atlassianErrorMessages: Record<string, string> = {
  'atlassian-not-configured':
    'Confluence and Jira knowledge is not configured for this workspace yet. Ask a workspace admin to finish the Atlassian REST setup.',
  'atlassian-not-linked':
    'Connect your own Atlassian account with the REST sign-in under Advanced setup, then try again.',
  'atlassian-reconnect-required': 'Your Atlassian sign-in expired. Reconnect your Atlassian account, then retry.',
  'atlassian-stale-integration': 'Your Atlassian account changed. Reload the list, then retry.',
  'atlassian-insufficient-scope':
    'Your Atlassian sign-in does not allow reading this content. Reconnect with Confluence page or Jira work read access.',
  'atlassian-unauthenticated': 'Atlassian rejected your sign-in. Reconnect your Atlassian account, then retry.',
  'atlassian-forbidden': 'You cannot view one of these selections in Atlassian.',
  'atlassian-not-found': 'One of these selections no longer exists or is hidden from you in Atlassian.',
  'atlassian-rate-limited': 'Atlassian is limiting requests. Wait a minute, then try again.',
  'atlassian-invalid-selection': 'Choose at least one space, page, or project from one site.',
};

export class AtlassianKnowledgeError extends KnowledgeRequestError {
  constructor(status: number, code: string) {
    super(
      status,
      code,
      knowledgeErrorMessage(status, code, atlassianErrorMessages, {
        badRequest: 'The source selection was rejected. Check the selection and members.',
        tooLarge: 'This selection exceeds the Knowledge limit. Choose fewer items.',
        unavailable:
          'This source or Atlassian account is unavailable to you. Check your Atlassian account and source access.',
        default: 'Could not confirm the Atlassian request. Check your connection and try again.',
      }),
    );
  }
}

export function atlassianKnowledgeApi(workspaceId: string, accountId?: string) {
  const client = createKnowledgeProviderClient<
    typeof sourceSchema,
    typeof knowledgeHistoricalDocumentSchema,
    ConfigureAtlassian
  >({
    workspaceId,
    provider: 'atlassian',
    sourceSchema,
    documentSchema: knowledgeHistoricalDocumentSchema,
    refreshMax: 100,
    makeError: (status, code) => new AtlassianKnowledgeError(status, code),
  });
  return {
    members: client.members,
    sites: async (signal: AbortSignal) =>
      z
        .object({ items: z.array(z.object({ cloudId: z.uuid(), name: z.string(), url: z.url() })) })
        .parse(
          await client.request(
            `/sites${accountId ? `?${new URLSearchParams({ account: accountId })}` : ''}`,
            'GET',
            signal,
          ),
        ),
    documents: client.documents,
    discover: async (
      cloudId: string,
      kind: DiscoverKind,
      within: string | null,
      cursor: string | null,
      signal: AbortSignal,
    ) =>
      discoverySchema.parse(
        await client.request(
          `/discover?${new URLSearchParams({ cloudId, kind, ...(accountId ? { account: accountId } : {}), ...(within ? { within } : {}), ...(cursor ? { cursor } : {}) })}`,
          'GET',
          signal,
        ),
      ),
    list: client.list,
    configure: client.configure,
    manage: client.manage,
    refresh: client.refresh,
    original: (documentId: string, revisionId: string, signal: AbortSignal) =>
      client.downloadOriginal(documentId, revisionId, signal, 'atlassian-item.md'),
  };
}
export type AtlassianKnowledgeApi = ReturnType<typeof atlassianKnowledgeApi>;
export const atlassianSourceKeys = ['integrations', 'atlassian', 'content', 'knowledge-sources'];
export const atlassianConcealKeys = [atlassianSourceKeys];
