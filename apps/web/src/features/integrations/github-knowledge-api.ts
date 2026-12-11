import { z } from 'zod';
import {
  githubCorpusBindingSchema,
  githubCorpusKindSchema,
  githubCorpusKinds,
  githubCorpusLimits,
  githubCorpusSelectionSchema,
  githubExcludePatternProblem,
  type GitHubKnowledgeSettings,
} from '@tulipfarm/knowledge/github-contracts';
import { KnowledgeRequestError } from './knowledge-request-error';
import {
  createKnowledgeProviderClient,
  knowledgeErrorMessage,
  knowledgeHistoricalDocumentSchema,
  knowledgeSourceBaseFields,
  type ManageKnowledgeSource,
} from './knowledge-provider-api';

const repositorySchema = z.object({
  repositoryId: z.string(),
  fullName: z.string(),
  visibility: z.enum(['public', 'private', 'internal']),
  title: z.string(),
  fork: z.boolean().optional(),
});
const sourceSchema = z.object({
  ...knowledgeSourceBaseFields,
  selection: githubCorpusSelectionSchema.nullable(),
  repositories: z
    .array(
      repositorySchema.extend({
        state: z.enum(['active', 'unavailable']),
        failure: z.string().nullable(),
        excluded: z.boolean().default(false),
        status: z
          .enum(['active', 'excluded', 'needs-permission', 'access-lost', 'indexed-elsewhere'])
          .default('active'),
        indexedBy: z.object({ sourceId: z.uuid(), title: z.string() }).nullable().default(null),
        missingKinds: z.array(githubCorpusKindSchema).default([]),
      }),
    )
    .nullable(),
  connection: z.enum(['connected', 'reconnect-required']).default('connected'),
  accountId: z.uuid().nullable().default(null),
  repositoryCounts: z
    .object({
      active: z.number().int().nonnegative(),
      excluded: z.number().int().nonnegative(),
      needsPermission: z.number().int().nonnegative(),
      accessLost: z.number().int().nonnegative(),
      indexedElsewhere: z.number().int().nonnegative().default(0),
    })
    .nullable()
    .default(null),
});
const discoverySchema = z.object({
  binding: githubCorpusBindingSchema,
  items: z.array(repositorySchema),
  nextCursor: z.string().nullable(),
});
export type GitHubDocument = z.infer<typeof knowledgeHistoricalDocumentSchema>;
export type GitHubSource = z.infer<typeof sourceSchema>;
export type GitHubSelection = z.infer<typeof githubCorpusSelectionSchema>;
export type GitHubKind = z.infer<typeof githubCorpusKindSchema>;
export type GitHubRepositoryChoice = z.infer<typeof repositorySchema>;
export type ConfigureGitHub = { commandId: string; accountId: string; selection: GitHubSelection; memberIds: string[] };
export type ManageGitHub = ManageKnowledgeSource;
export type GitHubSettings = GitHubKnowledgeSettings;
export { githubCorpusKinds, githubCorpusLimits, githubCorpusSelectionSchema, githubExcludePatternProblem };

export const githubKnowledgeErrorMessages: Record<string, string> = {
  'github-not-configured':
    'GitHub knowledge is not configured on this server yet. Ask your operator to configure personal GitHub accounts.',
  'github-not-linked': 'Connect this GitHub account first, then try again.',
  'github-reconnect-required': 'This GitHub account needs to be reconnected. Reconnect it, then retry.',
  'github-stale-integration': 'This GitHub account changed. Reload the repository list, then retry.',
  'github-insufficient-scope':
    'This GitHub account cannot read private repositories. Reconnect it with repository access.',
  'github-unauthenticated': 'GitHub rejected this account. Reconnect it, then retry.',
  'github-forbidden': 'Your GitHub account cannot read one of these repositories.',
  'github-rate-limited': 'GitHub is limiting requests. Wait a minute, then try again.',
  'github-invalid-selection':
    'A repository was renamed, a date is in the future or an exclude pattern was rejected. Reload and try again.',
};

export class GitHubKnowledgeError extends KnowledgeRequestError {
  constructor(status: number, code: string) {
    super(
      status,
      code,
      knowledgeErrorMessage(status, code, githubKnowledgeErrorMessages, {
        badRequest: 'The source selection was rejected. Check the repositories, content types, date, and members.',
        tooLarge: 'This selection exceeds the Knowledge limit of 1,000 repositories. Choose fewer repositories.',
        unavailable:
          'This source or GitHub account is unavailable to you. Check your GitHub account and source access.',
        default: 'Could not confirm the GitHub request. Check your connection and try again.',
      }),
    );
  }
}

export function githubKnowledgeApi(workspaceId: string) {
  const client = createKnowledgeProviderClient<
    typeof sourceSchema,
    typeof knowledgeHistoricalDocumentSchema,
    ConfigureGitHub
  >({
    workspaceId,
    provider: 'github',
    sourceSchema,
    documentSchema: knowledgeHistoricalDocumentSchema,
    refreshMax: 20,
    makeError: (status, code) => new GitHubKnowledgeError(status, code),
  });
  return {
    members: client.members,
    documents: client.documents,
    discover: async (accountId: string, cursor: string | null, signal: AbortSignal) =>
      discoverySchema.parse(
        await client.request(
          `/discover?${new URLSearchParams({ accountId, ...(cursor ? { cursor } : {}) })}`,
          'GET',
          signal,
        ),
      ),
    list: client.list,
    configure: client.configure,
    manage: client.manage,
    settings: async (sourceId: string, input: GitHubSettings, signal: AbortSignal) =>
      sourceSchema.parse(
        await client.request(`/sources/${encodeURIComponent(sourceId)}/settings`, 'POST', signal, input),
      ),
    refresh: client.refresh,
    original: (documentId: string, revisionId: string, signal: AbortSignal) =>
      client.downloadOriginal(documentId, revisionId, signal, 'github-document.md'),
  };
}
export type GitHubKnowledgeApi = ReturnType<typeof githubKnowledgeApi>;
export const githubSourceKeys = ['integrations', 'github-personal', 'content', 'knowledge-sources'];
export const githubConcealKeys = [githubSourceKeys];
