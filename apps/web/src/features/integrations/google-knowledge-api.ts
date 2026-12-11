import { z } from 'zod';
import {
  googleCorpusBindingSchema,
  googleCorpusKindSchema,
  googleCorpusSelectionSchema,
} from '@tulipfarm/google-workspace/corpus-contracts';
import { KnowledgeRequestError } from './knowledge-request-error';
import {
  createKnowledgeProviderClient,
  knowledgeDocumentBaseSchema,
  knowledgeErrorMessage,
  knowledgeSourceBaseFields,
  type ManageKnowledgeSource,
} from './knowledge-provider-api';

const sourceSchema = z.object({
  ...knowledgeSourceBaseFields,
  selection: googleCorpusSelectionSchema.nullable(),
});
const choiceSchema = z.object({ nativeId: z.string(), title: z.string(), kind: googleCorpusKindSchema });
const discoverySchema = z.object({
  binding: googleCorpusBindingSchema,
  items: z.array(choiceSchema),
  nextCursor: z.string().nullable(),
});
export type GoogleDocument = z.infer<typeof knowledgeDocumentBaseSchema>;
export type GoogleSource = z.infer<typeof sourceSchema>;
export type GoogleKind = z.infer<typeof googleCorpusKindSchema>;
export type GoogleChoice = z.infer<typeof choiceSchema>;
export type ConfigureGoogle = {
  commandId: string;
  accountId?: string;
  selection: z.infer<typeof googleCorpusSelectionSchema>;
  memberIds: string[];
};
export type ManageGoogle = ManageKnowledgeSource;
export { googleCorpusSelectionSchema, googleCorpusKindSchema };

export const googleErrorMessages: Record<string, string> = {
  'google-reconnect-required': 'Reconnect Google, then try again.',
  'google-stale-integration': 'Your Google integration changed. Reload the list, then try again.',
  'google-insufficient-scope':
    'Your Google integration does not include this app. Connect Google Drive or Gmail in Integrations, then try again.',
  'google-unauthenticated': 'Google rejected your integration. Reconnect Google, then try again.',
  'google-credential-unavailable': 'Your Google integration is unavailable. Reconnect Google, then try again.',
  'google-rate-limited': 'Google is limiting requests. Wait a minute, then try again.',
  'google-incomplete-search': 'Google returned an incomplete folder list. Try again in a moment.',
  'google-invalid-selection': 'Choose a folder or drive, and for Gmail a date range of at most 366 days.',
};

export class GoogleKnowledgeError extends KnowledgeRequestError {
  constructor(status: number, code: string) {
    super(
      status,
      code,
      knowledgeErrorMessage(status, code, googleErrorMessages, {
        badRequest: 'The source selection was rejected. Check the selected scope, dates, and members.',
        tooLarge: 'This selection exceeds the Knowledge limit. Choose a smaller folder.',
        unavailable: 'This source or Google connection is unavailable to you. Check your connection and source access.',
        default: 'Could not confirm the Google request. Check your connection and try again.',
      }),
    );
  }
}

export function googleKnowledgeApi(workspaceId: string) {
  const client = createKnowledgeProviderClient<
    typeof sourceSchema,
    typeof knowledgeDocumentBaseSchema,
    ConfigureGoogle
  >({
    workspaceId,
    provider: 'google',
    sourceSchema,
    documentSchema: knowledgeDocumentBaseSchema,
    refreshMax: 20,
    makeError: (status, code) => new GoogleKnowledgeError(status, code),
  });
  return {
    members: client.members,
    documents: client.documents,
    discover: async (kind: GoogleKind, cursor: string | null, signal: AbortSignal) =>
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
  };
}
export type GoogleKnowledgeApi = ReturnType<typeof googleKnowledgeApi>;
export const googleSourceKeys = ['integrations', 'google', 'content', 'knowledge-sources'];
export const googleConcealKeys = [googleSourceKeys];
