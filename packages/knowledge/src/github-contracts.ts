import { z } from 'zod';
import { knowledgeCitationSchema } from './contracts.ts';

export const githubCorpusLimits = Object.freeze({
  repositories: 1000,
  excludePatterns: 20,
  excludePatternLength: 200,
  listPageSize: 100,
  issuePageSize: 100,
  commitPageSize: 100,
  commitFiles: 3000,
  partBytes: 128 * 1024,
  commentsPerPart: 100,
  markdownBytes: 1024 * 1024,
  responseBytes: 8 * 1024 * 1024,
  requestTimeoutMs: 10000,
  blobTimeoutMs: 10 * 60 * 1000,
  recursiveTreeEntries: 10000,
  treeRequestsPerPage: 50,
});
const printable = (value: string) => [...value].every(char => char.charCodeAt(0) >= 32 && char.charCodeAt(0) !== 127);
export const githubRepositoryNameSchema = z
  .string()
  .regex(/^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/)
  .refine(value => !value.endsWith('/.') && !value.endsWith('/..'));
export const githubRepositoryIdSchema = z.string().regex(/^[1-9][0-9]{0,19}$/);
export const githubCorpusCursorTokenSchema = z.string().min(1).max(4096).refine(printable);
export const githubCorpusKinds = ['code', 'commits', 'discussions', 'docs', 'issues', 'pulls'] as const;
export const githubCorpusKindSchema = z.enum(githubCorpusKinds);
function patternShape(pattern: string) {
  const groups: boolean[] = [];
  let unbounded = 0,
    bounded = 0;
  for (let index = 0; index < pattern.length; index++) {
    const char = pattern[index];
    if (char === '\\') {
      if (/[1-9k]/.test(pattern[index + 1] ?? '')) return null;
      index++;
    } else if (char === '[') {
      for (index++; index < pattern.length && pattern[index] !== ']'; index++) if (pattern[index] === '\\') index++;
    } else if (char === '(') {
      groups.push(false);
      if (pattern[index + 1] === '?') index++;
    } else if (char === ')') {
      const inner = groups.pop() ?? false;
      const next = pattern[index + 1] ?? '';
      if (inner && '*+{'.includes(next)) return null;
      if (groups.length) groups[groups.length - 1] ||= inner || '*+?{'.includes(next);
    } else if ('*+?{|'.includes(char ?? '')) {
      if (char === '*' || char === '+') unbounded++;
      else if (char === '{') {
        const close = pattern.indexOf('}', index);
        const [low = '', high] = pattern.slice(index + 1, close < 0 ? index + 1 : close).split(',');
        if (high === '' || Number(high) - Number(low) > 16) unbounded++;
        else bounded++;
      } else if (char === '?' && pattern[index - 1] !== '*' && pattern[index - 1] !== '+' && pattern[index - 1] !== '}')
        bounded++;
      if (groups.length) groups[groups.length - 1] = true;
    }
  }
  return unbounded === 0 ? (bounded <= 4 ? pattern : null) : unbounded === 1 && bounded <= 1 ? pattern : null;
}
const redundant = (pattern: string) => pattern.replace(/^\^?\.\*\??/, '').replace(/(^|[^\\])\.\*\??\$?$/, '$1') || '.';
export function githubExcludePatternProblem(pattern: string): 'length' | 'unsafe' | 'invalid' | null {
  if (!pattern.length || pattern.length > githubCorpusLimits.excludePatternLength) return 'length';
  if (!patternShape(redundant(pattern))) return 'unsafe';
  try {
    new RegExp(pattern, 'su');
  } catch {
    return 'invalid';
  }
  return null;
}
export const githubExcludePatternSchema = z
  .string()
  .refine(pattern => githubExcludePatternProblem(pattern) === null, 'Pattern is not a safe regular expression');
export const githubCorpusKindsSchema = z
  .array(githubCorpusKindSchema)
  .min(1)
  .max(githubCorpusKinds.length)
  .refine(
    kinds =>
      new Set(kinds).size === kinds.length &&
      kinds.every((kind, index) => index === 0 || (kinds[index - 1] ?? '') < kind),
    'Kinds must be unique and sorted',
  );
export const githubCorpusSelectionSchema = z
  .strictObject({
    scope: z.literal('all').optional(),
    repositories: z
      .array(githubRepositoryNameSchema)
      .max(githubCorpusLimits.repositories)
      .refine(
        names =>
          new Set(names.map(name => name.toLowerCase())).size === names.length &&
          names.every((name, index) => index === 0 || (names[index - 1] ?? '').toLowerCase() < name.toLowerCase()),
        'Repositories must be unique and sorted',
      ),
    kinds: githubCorpusKindsSchema,
    excludePaths: z.array(githubExcludePatternSchema).max(githubCorpusLimits.excludePatterns).optional(),
    after: z.iso.date().optional(),
  })
  .refine(
    selection => (selection.scope === 'all' ? selection.repositories.length === 0 : selection.repositories.length > 0),
    'Select repositories, or every repository',
  );
const compiled = new Map<string, RegExp>();
function excludePattern(pattern: string) {
  let value = compiled.get(pattern);
  if (!value) {
    value = new RegExp(redundant(pattern), 'su');
    if (compiled.size >= 1000) compiled.clear();
    compiled.set(pattern, value);
  }
  return value;
}
export function githubPathOptedOut(selection: Pick<GitHubCorpusSelection, 'excludePaths'>, path: string) {
  return path.length <= 1024 && !!selection.excludePaths?.some(pattern => excludePattern(pattern).test(path));
}
export const githubCorpusBindingSchema = z.strictObject({
  accountId: z.uuid(),
  accountGeneration: z.number().int().positive(),
  githubUserId: z.string().regex(/^[1-9][0-9]{0,19}$/),
  login: z.string().min(1).max(39),
});
export const githubCorpusErrorCodeSchema = z.enum([
  'not-configured',
  'not-linked',
  'stale-integration',
  'reconnect-required',
  'insufficient-scope',
  'unauthenticated',
  'forbidden',
  'not-found',
  'outside-selection',
  'rate-limited',
  'transient',
  'invalid-response',
  'response-too-large',
  'invalid-cursor',
  'invalid-selection',
  'source-changed',
  'too-large',
  'unsupported',
]);
export type GitHubCorpusErrorCode = z.infer<typeof githubCorpusErrorCodeSchema>;
export class GitHubCorpusError extends Error {
  readonly code: GitHubCorpusErrorCode;
  readonly retryAfterMs: number | null;
  constructor(code: GitHubCorpusErrorCode, retryAfterMs: number | null = null) {
    super(code);
    this.name = 'GitHubCorpusError';
    this.code = code;
    this.retryAfterMs = retryAfterMs;
  }
}
export type GitHubCorpusSelection = z.infer<typeof githubCorpusSelectionSchema>;
export type GitHubCorpusKind = z.infer<typeof githubCorpusKindSchema>;
export type GitHubCorpusBinding = z.infer<typeof githubCorpusBindingSchema>;
export type GitHubRepository = {
  repositoryId: string;
  fullName: string;
  visibility: 'public' | 'private' | 'internal';
  title: string;
  ownerId?: string;
  fork?: boolean;
};
export type GitHubRepositoryAccess = GitHubRepository & { accessedAt: string; readable: boolean };
export type GitHubItemObservation = {
  nativeId: string;
  repositoryId: string;
  kind: 'doc' | 'code' | 'issue' | 'pull' | 'discussion' | 'commit';
  title: string;
  canonicalURL: string;
  sourceRevision: string;
  accessedAt: string;
  coverage: 'supported' | 'too-large' | 'unsupported' | 'excluded' | 'denied';
  path?: string;
};
export type GitHubCorpusPage = {
  observations: GitHubItemObservation[];
  nextCursor: string | null;
  commits?: { head: string; retained: boolean };
  removed?: string[];
  mark?: GitHubRepositoryMark;
  reconcile?: boolean;
};
export type GitHubRepositoryMark = {
  head?: string | undefined;
  issues?: string | undefined;
  discussions?: string | undefined;
};
export type GitHubKnowledgeChanges = { repositories: readonly string[]; all: boolean };
export type GitHubListHistory = {
  commitHead: string | null;
  mark?: GitHubRepositoryMark;
  head?: string;
};
export type GitHubItemRead = GitHubItemObservation & { markdown: string };
export type GitHubFilePart = { nativeId: string } & ({ read: GitHubItemRead } | { error: GitHubCorpusError });
export type GitHubCorpusProvider = {
  discover(
    workspaceId: string,
    userId: string,
    accountId: string,
    cursor?: string,
    options?: { includeUnreadable?: boolean },
  ): Promise<{ binding: GitHubCorpusBinding; items: GitHubRepository[]; nextCursor: string | null }>;
  inspectSelection(
    workspaceId: string,
    userId: string,
    accountId: string,
    selection: GitHubCorpusSelection,
  ): Promise<{ binding: GitHubCorpusBinding; title: string; repositories: GitHubRepository[] }>;
  access(
    workspaceId: string,
    userId: string,
    binding: GitHubCorpusBinding,
    repositoryId: string,
  ): Promise<GitHubRepositoryAccess>;
  list(
    workspaceId: string,
    userId: string,
    binding: GitHubCorpusBinding,
    repositoryId: string,
    selection: GitHubCorpusSelection,
    cursor: string | null,
    history?: GitHubListHistory,
  ): Promise<GitHubCorpusPage>;
  read(
    workspaceId: string,
    userId: string,
    binding: GitHubCorpusBinding,
    repositoryId: string,
    nativeId: string,
    selection: GitHubCorpusSelection,
    path?: string | null,
  ): Promise<GitHubItemRead>;
  readFile?(
    workspaceId: string,
    userId: string,
    binding: GitHubCorpusBinding,
    repositoryId: string,
    nativeId: string,
    selection: GitHubCorpusSelection,
    path: string | null,
    accept: (part: GitHubFilePart) => Promise<boolean | void>,
  ): Promise<void>;
};

export const githubKnowledgeConfigureSchema = z.strictObject({
  commandId: z.uuid(),
  accountId: z.uuid(),
  selection: githubCorpusSelectionSchema,
  memberIds: z.array(z.uuid()).max(100),
});
export const githubKnowledgeSettingsSchema = z.strictObject({
  commandId: z.uuid(),
  kinds: githubCorpusKindsSchema,
  excludePaths: z.array(githubExcludePatternSchema).max(githubCorpusLimits.excludePatterns),
  after: z.iso.date().nullable(),
  excludedRepositories: z.array(githubRepositoryIdSchema).max(githubCorpusLimits.repositories),
});
export const githubKnowledgeManageSchema = z.strictObject({
  commandId: z.uuid(),
  action: z.enum(['pause', 'resume', 'retry', 'remove']),
});
export const githubKnowledgeWorkSchema = z.strictObject({
  workspaceId: z.uuid(),
  sourceId: z.uuid(),
  generation: z.number().int().positive(),
});
export const githubKnowledgeDiscoverSchema = z.strictObject({
  accountId: z.uuid(),
  cursor: githubCorpusCursorTokenSchema.optional(),
});
const repositorySchema = z.strictObject({
  repositoryId: githubRepositoryIdSchema,
  fullName: githubRepositoryNameSchema,
  visibility: z.enum(['public', 'private', 'internal']),
  title: z.string().max(512),
  ownerId: githubRepositoryIdSchema.optional(),
  fork: z.boolean().optional(),
});
export const githubKnowledgeDiscoverySchema = z.strictObject({
  binding: githubCorpusBindingSchema,
  items: z.array(repositorySchema).max(100),
  nextCursor: githubCorpusCursorTokenSchema.nullable(),
});
export const githubKnowledgeRepositoryStatusSchema = z.enum([
  'active',
  'excluded',
  'needs-permission',
  'access-lost',
  'indexed-elsewhere',
]);
export const githubKnowledgeRepositorySchema = repositorySchema.extend({
  state: z.enum(['active', 'unavailable']),
  failure: z.string().max(128).nullable(),
  excluded: z.boolean(),
  status: githubKnowledgeRepositoryStatusSchema,
  indexedBy: z.strictObject({ sourceId: z.uuid(), title: z.string().max(2048) }).nullable(),
  missingKinds: z.array(githubCorpusKindSchema).max(githubCorpusKinds.length),
});
export const githubKnowledgeRepositoryCountsSchema = z.strictObject({
  active: z.number().int().nonnegative(),
  excluded: z.number().int().nonnegative(),
  needsPermission: z.number().int().nonnegative(),
  accessLost: z.number().int().nonnegative(),
  indexedElsewhere: z.number().int().nonnegative(),
});
export const githubKnowledgeSourceSchema = z.strictObject({
  sourceId: z.uuid(),
  selection: githubCorpusSelectionSchema.nullable(),
  memberIds: z.array(z.uuid()).max(101),
  title: z.string().max(2048),
  canManage: z.boolean(),
  state: z.enum(['active', 'paused', 'disconnected', 'removed']),
  syncState: z.enum(['queued', 'syncing', 'ready', 'failed']),
  failure: z.string().max(128).nullable(),
  nextAttemptAt: z.iso.datetime(),
  connection: z.enum(['connected', 'reconnect-required']),
  accountId: z.uuid().nullable(),
  repositoryCounts: githubKnowledgeRepositoryCountsSchema.nullable(),
  repositories: z.array(githubKnowledgeRepositorySchema).max(githubCorpusLimits.repositories).nullable(),
  counts: z
    .strictObject({
      total: z.number().int().nonnegative(),
      ready: z.number().int().nonnegative(),
      failed: z.number().int().nonnegative(),
    })
    .nullable(),
});
export type GitHubKnowledgeConfigure = z.infer<typeof githubKnowledgeConfigureSchema>;
export type GitHubKnowledgeSettings = z.infer<typeof githubKnowledgeSettingsSchema>;
export type GitHubKnowledgeManage = z.infer<typeof githubKnowledgeManageSchema>;
export type GitHubKnowledgeWork = z.infer<typeof githubKnowledgeWorkSchema>;
export type GitHubKnowledgeSource = z.infer<typeof githubKnowledgeSourceSchema>;
export const githubKnowledgeListSchema = z.strictObject({ items: z.array(githubKnowledgeSourceSchema).max(100) });
export const githubKnowledgeRefreshSchema = z.strictObject({
  refreshed: z.number().int().min(0).max(20),
  unavailable: z.number().int().min(0).max(20),
  bounded: z.literal(true),
});
export const githubKnowledgeEvidenceSchema = z.strictObject({
  title: z.string().max(512),
  text: z.string().max(32768),
  heading: z.string().max(2048),
  citation: knowledgeCitationSchema,
  original: z.strictObject({ kind: z.literal('github') }),
  validUntil: z.iso.datetime(),
});
export const githubKnowledgeStatusSchema = z.strictObject({
  documentId: z.uuid(),
  revisionId: z.uuid(),
  title: z.string().max(512),
  publicationId: z.uuid().nullable(),
  parsing: z.enum(['queued', 'parsing', 'ready', 'failed', 'ocr-unavailable']),
  failure: z.string().max(128).nullable(),
  historical: z.boolean(),
});
export const githubKnowledgeDocumentsQuerySchema = z.strictObject({ cursor: z.uuid().optional() });
export const githubKnowledgeDocumentsSchema = z.strictObject({
  items: z.array(githubKnowledgeStatusSchema.extend({ canRetry: z.boolean() })).max(20),
  nextCursor: z.uuid().nullable(),
});
