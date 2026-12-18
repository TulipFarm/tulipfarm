import { z } from 'zod';
import {
  slackCorpusBindingSchema,
  slackCorpusKindSchema,
  slackCorpusSelectionSchema,
  slackConversationKindSchema,
} from '@tulipfarm/knowledge/slack-contracts';
import { KnowledgeRequestError } from './knowledge-request-error';
import {
  createKnowledgeProviderClient,
  knowledgeErrorMessage,
  knowledgeHistoricalDocumentSchema,
  knowledgeSourceBaseFields,
  type ManageKnowledgeSource,
} from './knowledge-provider-api';

const conversationSchema = z.object({
  conversationId: z.string(),
  kind: slackConversationKindSchema,
  title: z.string(),
});
const sourceSchema = z.object({
  ...knowledgeSourceBaseFields,
  selection: slackCorpusSelectionSchema.nullable(),
  conversations: z
    .array(conversationSchema.extend({ state: z.enum(['active', 'unavailable']), failure: z.string().nullable() }))
    .nullable(),
});
const discoverySchema = z.object({
  binding: slackCorpusBindingSchema,
  items: z.array(conversationSchema),
  nextCursor: z.string().nullable(),
});
export type SlackDocument = z.infer<typeof knowledgeHistoricalDocumentSchema>;
export type SlackSource = z.infer<typeof sourceSchema>;
export type SlackSelection = z.infer<typeof slackCorpusSelectionSchema>;
export type SlackKind = z.infer<typeof slackCorpusKindSchema>;
export type SlackConversationChoice = z.infer<typeof conversationSchema>;
export type ConfigureSlack = { commandId: string; selection: SlackSelection; memberIds: string[]; accountId?: string };
export type ManageSlack = ManageKnowledgeSource;
export { slackCorpusSelectionSchema, slackCorpusKindSchema };

export const slackErrorMessages: Record<string, string> = {
  'slack-not-configured':
    'Slack knowledge is not configured for this workspace yet. Ask a Slack integration manager to finish Slack setup.',
  'slack-not-linked':
    'Link your Slack account first. Slack sends you a link prompt when you message the TulipFarm app.',
  'slack-reconnect-required': 'Your Slack link expired. Link your Slack account again, then retry.',
  'slack-stale-integration': 'Your Slack link changed. Reload the conversation list, then retry.',
  'slack-insufficient-scope':
    'Your Slack link does not allow reading this kind of conversation. Relink Slack with history access.',
  'slack-unauthenticated': 'Slack rejected your link. Link your Slack account again, then retry.',
  'slack-archived': 'An archived conversation cannot be selected. Choose an active conversation.',
  'slack-not-member': 'You are not a member of one of these conversations in Slack.',
  'slack-wrong-kind': 'This conversation type does not match the selected source type.',
  'slack-rate-limited': 'Slack is limiting requests. Wait a minute, then try again.',
  'slack-invalid-selection': 'Choose an after date within the last 366 days.',
};

export class SlackKnowledgeError extends KnowledgeRequestError {
  constructor(status: number, code: string) {
    super(
      status,
      code,
      knowledgeErrorMessage(status, code, slackErrorMessages, {
        badRequest: 'The source selection was rejected. Check the conversations, date, and members.',
        tooLarge: 'This selection exceeds the Knowledge limit. Choose fewer conversations.',
        unavailable: 'This source or Slack link is unavailable to you. Check your Slack link and source access.',
        default: 'Could not confirm the Slack request. Check your connection and try again.',
      }),
    );
  }
}

export function slackKnowledgeApi(workspaceId: string) {
  const client = createKnowledgeProviderClient<
    typeof sourceSchema,
    typeof knowledgeHistoricalDocumentSchema,
    ConfigureSlack
  >({
    workspaceId,
    provider: 'slack',
    sourceSchema,
    documentSchema: knowledgeHistoricalDocumentSchema,
    refreshMax: 20,
    makeError: (status, code) => new SlackKnowledgeError(status, code),
  });
  return {
    members: client.members,
    documents: client.documents,
    discover: async (kind: SlackKind, cursor: string | null, signal: AbortSignal) =>
      discoverySchema.parse(
        await client.request(
          `/discover?${new URLSearchParams({ kind, ...(cursor ? { cursor } : {}) })}`,
          'GET',
          signal,
        ),
      ),
    list: client.list,
    configure: client.configure,
    manage: client.manage,
    refresh: client.refresh,
    original: (documentId: string, revisionId: string, signal: AbortSignal) =>
      client.downloadOriginal(documentId, revisionId, signal, 'slack-thread.md'),
  };
}
export type SlackKnowledgeApi = ReturnType<typeof slackKnowledgeApi>;
export const slackSourceKeys = ['integrations', 'slack', 'content', 'knowledge-sources'];
export const slackConcealKeys = [slackSourceKeys];
