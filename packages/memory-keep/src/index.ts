import {
  ERROR_CODES,
  FORGET_SOURCES_LIMIT,
  KeepClient as SdkKeepClient,
  KeepError,
  SEARCH_SOURCE_LIMIT,
  SOURCE_ALLOWLIST_LIMIT,
  type KnownErrorCode,
} from '@tulipfarm/keep-sdk';
import { z } from 'zod';

export type KeepUnavailableReason = 'timeout' | 'unreachable' | 'not_ready' | 'rejected' | 'invalid_response';

export const keepErrorCodes = ERROR_CODES;
export type KeepErrorCode = KnownErrorCode;

export type KeepUnavailable = {
  readonly status: 'unavailable';
  readonly reason: KeepUnavailableReason;
  readonly code?: KeepErrorCode;
};

export type KeepDependencyState =
  | { readonly status: 'disabled' }
  | { readonly status: 'not_configured' }
  | KeepUnavailable
  | { readonly status: 'available'; readonly version: string };

export type KeepResult<T> = { readonly status: 'ok'; readonly value: T } | KeepUnavailable;

export type KeepScope = { readonly user: string; readonly project?: string };

export type KeepMemoryResult<T> =
  | KeepResult<T>
  | {
      readonly status: 'conflict';
      readonly reason?: string;
      readonly current?: KeepHead;
    }
  | { readonly status: 'not_found' }
  | { readonly status: 'rejected'; readonly code: KeepErrorCode; readonly reason?: string };

export type KeepHead = { readonly revisionId: string; readonly version: string };

export type KeepMemoryFile = {
  readonly memoryId: string;
  readonly path: string;
  readonly revisionId: string;
  readonly version: string;
  readonly isHead: boolean;
  readonly head: KeepHead;
  readonly text: string;
};

export type KeepWriteOutcome = {
  readonly memoryId: string;
  readonly head: KeepHead;
  readonly seq: number;
  readonly changed: boolean;
  readonly replayed: boolean;
  readonly revisionId: string;
};

export type KeepRevision = {
  readonly revisionId: string;
  readonly seq: number;
  readonly change: string;
  readonly createdAt: string;
  readonly version: string;
  readonly path: string;
  readonly isHead: boolean;
};

export type KeepHistory = { readonly memoryId: string; readonly revisions: readonly KeepRevision[] };

export type KeepForgetReceipt = {
  readonly erasureSeq: number;
  readonly filesAffected: readonly string[];
  readonly filesPurged: readonly string[];
  readonly revisionsPurged: number;
};

export type KeepListedFile = {
  readonly memoryId: string;
  readonly path: string;
  readonly revisionId: string;
  readonly version: string;
  readonly trashed: boolean;
  readonly category?: string | null | undefined;
  readonly displayName?: string | undefined;
  readonly description?: string | undefined;
  readonly sizeBytes?: number | undefined;
  readonly updatedAt?: string | undefined;
};

export type KeepMetadataOutcome = KeepWriteOutcome & {
  readonly path: string;
  readonly displayName: string;
  readonly description: string;
};

export type KeepList = { readonly files: readonly KeepListedFile[]; readonly nextAfter: string | null };

export type KeepTarget = { readonly path: string } | { readonly memoryId: string };

export type KeepMemoryContext = {
  readonly text: string;
  readonly tokens: number;
  readonly scope: string;
  readonly notes: readonly string[];
};

export type KeepKnowledgeEpisode = {
  readonly id: string;
  readonly text: string;
  readonly speaker?: string;
  readonly occurredAt?: string;
};

export type KeepKnowledgeIngest = {
  readonly sourceId: string;
  readonly replaced: boolean;
  readonly episodesAdded: number;
  readonly episodesUnchanged: number;
};

export type KeepKnowledgeDocument = {
  readonly sourceId: string;
  readonly title: string;
  readonly collection: string;
  readonly kind: string;
  readonly episodes: readonly KeepKnowledgeEpisode[];
  readonly metadata?: Readonly<Record<string, string>>;
  readonly replace?: boolean;
};

export type KeepDocumentState = 'stored' | 'indexed' | 'unchanged' | 'failed';

export type KeepKnowledgeBatch = {
  readonly documents: readonly {
    readonly sourceId: string;
    readonly state: KeepDocumentState;
    readonly error?: { readonly code: string; readonly reason?: string | undefined } | undefined;
  }[];
};

export type KeepKnowledgeCitation = {
  readonly sourceId: string;
  readonly sourceTitle: string | null;
  readonly episodeId: string | null;
  readonly charStart: number | null;
  readonly charEnd: number | null;
  readonly quote: string;
  readonly sourceMetadata: Readonly<Record<string, string>>;
};

export type KeepKnowledgeHit = {
  readonly id: string;
  readonly score: number;
  readonly sourceId: string | null;
  readonly text: string;
  readonly citation: KeepKnowledgeCitation | null;
};

export type KeepKnowledgeSearch = { readonly hits: readonly KeepKnowledgeHit[]; readonly omitted: number };

export type KeepKnowledgeExcerpt = {
  readonly sourceId: string;
  readonly episodeId: string | null;
  readonly occurredAt: string | null;
  readonly text: string;
};

export type KeepMemoryEntry = {
  readonly entryId: string;
  readonly text: string;
  readonly kind: string | null;
  readonly fields: Readonly<Record<string, string>>;
  readonly updatedAt: string | null;
};

export type KeepForgetSourceReceipt = { readonly episodes: number; readonly chunks: number };
export type KeepForgetSources = {
  readonly forgotten: readonly { readonly sourceId: string; readonly receipt: KeepForgetSourceReceipt }[];
  readonly missing: readonly string[];
};

export const keepForgetSourcesLimit = FORGET_SOURCES_LIMIT;

export const keepKnowledgeAllowlistLimit = SEARCH_SOURCE_LIMIT;
export const keepKnowledgeEarlierAllowlistLimit = SOURCE_ALLOWLIST_LIMIT;

export type KeepClientOptions = {
  readonly endpoint: URL;
  readonly token?: string | undefined;
  readonly timeoutMs?: number;
  readonly fetch?: typeof fetch;
};

export const keepDefaultTimeoutMs = 2000;

const readySchema = z.object({ status: z.literal('ready'), version: z.string() });
const contextSchema = z.object({
  text: z.string(),
  tokens: z.number().int().nonnegative(),
  scope: z.string(),
  notes: z.array(z.string()),
});

const headSchema = z.object({ revisionId: z.string(), version: z.string() });
const seqSchema = z.number().int().nonnegative();
const fileSchema = z.object({
  memoryId: z.string(),
  path: z.string(),
  revisionId: z.string(),
  version: z.string(),
  isHead: z.boolean(),
  head: headSchema,
  text: z.string(),
});
const writeSchema = z.object({
  memoryId: z.string(),
  head: headSchema,
  seq: seqSchema,
  changed: z.boolean(),
  replayed: z.boolean(),
  revisionId: z.string(),
});
const entriesSchema = z.object({
  entries: z.array(
    z.object({
      entryId: z.string(),
      text: z.string(),
      kind: z.string().nullish(),
      fields: z.record(z.string(), z.string()).default({}),
      updatedAt: z.string().nullish(),
    }),
  ),
});
const metadataSchema = writeSchema.extend({
  path: z.string(),
  displayName: z.string(),
  description: z.string(),
});
const historySchema = z.object({
  memoryId: z.string(),
  revisions: z.array(
    z.object({
      revisionId: z.string(),
      seq: seqSchema,
      change: z.string(),
      createdAt: z.string(),
      version: z.string(),
      path: z.string(),
      isHead: z.boolean(),
    }),
  ),
});
const forgetSchema = z.object({
  receipt: z.object({
    erasureSeq: seqSchema,
    filesAffected: z.array(z.string()),
    filesPurged: z.array(z.string()),
    revisionsPurged: seqSchema,
  }),
});
const listSchema = z.object({
  files: z.array(
    z.object({
      memoryId: z.string(),
      path: z.string(),
      revisionId: z.string(),
      version: z.string(),
      trashed: z.boolean(),
      category: z.string().nullish(),
      displayName: z.string().optional(),
      description: z.string().optional(),
      sizeBytes: z.number().int().nonnegative().optional(),
      updatedAt: z.string().optional(),
    }),
  ),
  nextAfter: z.string().nullable().optional(),
});
const ingestSchema = z.object({
  sourceId: z.string(),
  replaced: z.boolean(),
  report: z.object({ episodes_added: z.number().int(), episodes_unchanged: z.number().int() }),
});
const ingestBatchSchema = z.object({
  documents: z.array(
    z.object({
      sourceId: z.string(),
      state: z.enum(['stored', 'indexed', 'unchanged', 'failed']),
      error: z.object({ code: z.string(), reason: z.string().optional() }).optional(),
    }),
  ),
});
const knowledgeHitSchema = z.object({
  item: z.object({ id: z.string() }),
  score: z.number(),
  source_id: z.string().nullish(),
  text: z.string(),
  citation: z
    .object({
      source_id: z.string(),
      source_title: z.string().nullish(),
      episode_id: z.string().nullish(),
      char_start: z.number().int().nullish(),
      char_end: z.number().int().nullish(),
      quote: z.string(),
      source_metadata: z.record(z.string(), z.string()).nullish(),
    })
    .nullish(),
});
const knowledgeSearchSchema = z.object({ hits: z.array(knowledgeHitSchema), omitted: z.number().int().default(0) });
const knowledgeContextSchema = z.object({
  text: z.string(),
  sources: z.array(
    z.object({
      section: z.string(),
      source_id: z.string(),
      source_title: z.string(),
      episode_id: z.string().nullish(),
      occurred_at: z.iso.datetime({ offset: true }).nullish(),
    }),
  ),
});
const forgetSourceSchema = z.object({
  receipt: z.object({ episodes: z.number().int(), chunks: z.number().int() }),
});
const forgetSourcesSchema = z.object({
  forgotten: z.array(z.object({ sourceId: z.string(), receipt: forgetSourceSchema.shape.receipt })),
  missing: z.array(z.string()),
});

const knowledgeDocument = (document: KeepKnowledgeDocument) => ({
  source_id: document.sourceId,
  title: document.title,
  collection: document.collection,
  kind: document.kind,
  episodes: document.episodes.map(episode => ({
    id: episode.id,
    text: episode.text,
    ...(episode.speaker === undefined ? {} : { speaker: episode.speaker }),
    ...(episode.occurredAt === undefined ? {} : { occurred_at: episode.occurredAt }),
  })),
  ...(document.metadata === undefined ? {} : { metadata: document.metadata }),
  ...(document.replace ? { replace: true } : {}),
});

function excerptsOf({ text, sources }: z.infer<typeof knowledgeContextSchema>): KeepKnowledgeExcerpt[] {
  const excerpts: KeepKnowledgeExcerpt[] = [];
  const marker = (index: number) => `\n- [${index + 1}] `;
  let position = 0;
  for (const [index, source] of sources.entries()) {
    const start = text.indexOf(marker(index), position);
    if (start < 0) break;
    const next = text.indexOf(marker(index + 1), start + 1);
    position = next < 0 ? text.length : next;
    if (source.section !== 'excerpts') continue;
    const entry = text.slice(start + marker(index).length, position);
    const title = source.source_title.trim().split(/\s+/).join(' ');
    const label = `${title}, ${source.occurred_at?.slice(0, 10) ?? 'undated'}, `;
    const passage = entry.startsWith(label) ? entry.slice(label.length).replace(/^.*?: /, '') : entry;
    excerpts.push({
      sourceId: source.source_id,
      episodeId: source.episode_id ?? null,
      occurredAt: source.occurred_at ?? null,
      text: passage.replaceAll('\n  ', '\n'),
    });
  }
  return excerpts;
}

const target = (value: KeepTarget) => ('path' in value ? { path: value.path } : { memory_id: value.memoryId });

const unavailable = (reason: KeepUnavailableReason, code?: KeepErrorCode): KeepUnavailable =>
  code ? { status: 'unavailable', reason, code } : { status: 'unavailable', reason };

function mapUnavailableError(error: unknown): KeepUnavailable {
  if (!(error instanceof KeepError)) return unavailable('unreachable');
  if (error.unavailableReason) return unavailable(error.unavailableReason);
  if (!error.code || error.code === 'unknown') return unavailable('invalid_response');
  return unavailable(error.code === 'unavailable' ? 'not_ready' : 'rejected', error.code);
}

function mapMemoryError(error: unknown): Exclude<KeepMemoryResult<never>, { readonly status: 'ok' }> {
  if (!(error instanceof KeepError)) return unavailable('unreachable');
  if (error.unavailableReason) return unavailable(error.unavailableReason);
  if (!error.code || error.code === 'unknown') return unavailable('invalid_response');
  const why = error.reason === undefined ? {} : { reason: error.reason };
  switch (error.code) {
    case 'conflict': {
      const current = error.conflictHead();
      return { status: 'conflict', ...why, ...(current ? { current } : {}) };
    }
    case 'not_found':
      return { status: 'not_found' };
    case 'unavailable':
      return unavailable('not_ready', error.code);
    case 'unauthorized':
    case 'internal':
      return unavailable('rejected', error.code);
    default:
      return { status: 'rejected', code: error.code, ...why };
  }
}

export function createKeepClient(options: KeepClientOptions) {
  const sdk = new SdkKeepClient({
    endpoint: options.endpoint,
    ...(options.token === undefined ? {} : { token: options.token }),
    timeoutMs: options.timeoutMs ?? keepDefaultTimeoutMs,
    ...(options.fetch === undefined ? {} : { fetch: options.fetch }),
  });

  async function run<T>(fn: () => Promise<unknown>, schema: z.ZodType<T>): Promise<KeepMemoryResult<T>> {
    try {
      const raw = await fn();
      const parsed = schema.safeParse(raw);
      return parsed.success ? { status: 'ok', value: parsed.data } : unavailable('invalid_response');
    } catch (error) {
      return mapMemoryError(error);
    }
  }

  return {
    async health(): Promise<KeepDependencyState> {
      try {
        const raw = await sdk.ready();
        const ready = readySchema.safeParse(raw);
        return ready.success ? { status: 'available', version: ready.data.version } : unavailable('invalid_response');
      } catch (error) {
        if (error instanceof KeepError) {
          if (error.unavailableReason) return unavailable(error.unavailableReason);
          return error.status === 503 ? unavailable('not_ready') : unavailable('invalid_response');
        }
        return unavailable('unreachable');
      }
    },

    async memoryContext(input: {
      readonly scope: KeepScope;
      readonly query?: string;
      readonly budgetTokens?: number;
      readonly includeKnowledge?: boolean;
      readonly includePersonal?: boolean;
    }): Promise<KeepResult<KeepMemoryContext>> {
      try {
        const raw = await sdk.memory.context({
          scope: input.scope,
          ...(input.query === undefined ? {} : { query: input.query }),
          ...(input.budgetTokens === undefined ? {} : { budget_tokens: input.budgetTokens }),
          ...(input.includeKnowledge === undefined ? {} : { include_knowledge: input.includeKnowledge }),
          ...(input.includePersonal === undefined ? {} : { include_personal: input.includePersonal }),
        });
        const context = contextSchema.safeParse(raw);
        return context.success ? { status: 'ok', value: context.data } : unavailable('invalid_response');
      } catch (error) {
        return mapUnavailableError(error);
      }
    },

    read: (input: { readonly scope: KeepScope; readonly revisionId?: string } & KeepTarget) =>
      run(
        () =>
          sdk.memory.read({
            scope: input.scope,
            ...target(input),
            ...(input.revisionId === undefined ? {} : { revision_id: input.revisionId }),
          }),
        fileSchema,
      ),

    write: (input: {
      readonly scope: KeepScope;
      readonly path: string;
      readonly text: string;
      readonly expectedRevisionId?: string;
      readonly description?: string;
      readonly idempotencyKey?: string;
    }) =>
      run(
        () =>
          sdk.memory.write({
            scope: input.scope,
            path: input.path,
            text: input.text,
            ...(input.expectedRevisionId === undefined ? {} : { expected_revision_id: input.expectedRevisionId }),
            ...(input.description === undefined ? {} : { description: input.description }),
            ...(input.idempotencyKey === undefined ? {} : { idempotency_key: input.idempotencyKey }),
          }),
        writeSchema,
      ),

    addEntry: (input: {
      readonly scope: KeepScope;
      readonly path: string;
      readonly text: string;
      readonly kind: string;
      readonly fields: Readonly<Record<string, string>>;
      readonly keepNewest: number;
      readonly description: string;
      readonly idempotencyKey?: string | undefined;
    }) =>
      run(
        () =>
          sdk.memory.addEntry({
            scope: input.scope,
            path: input.path,
            text: input.text,
            kind: input.kind,
            fields: input.fields,
            keep_newest: input.keepNewest,
            description: input.description,
            ...(input.idempotencyKey === undefined ? {} : { idempotency_key: input.idempotencyKey }),
          }),
        writeSchema,
      ),

    listEntries: (input: {
      readonly scope: KeepScope;
      readonly path: string;
    }): Promise<KeepMemoryResult<KeepMemoryEntry[]>> =>
      run(() => sdk.memory.listEntries({ scope: input.scope, path: input.path }), entriesSchema).then(result =>
        result.status === 'ok'
          ? {
              status: 'ok' as const,
              value: result.value.entries.map(entry => ({
                ...entry,
                kind: entry.kind ?? null,
                updatedAt: entry.updatedAt ?? null,
              })),
            }
          : result,
      ),

    updateEntry: (input: {
      readonly scope: KeepScope;
      readonly path: string;
      readonly entryId: string;
      readonly text: string;
      readonly fields: Readonly<Record<string, string>>;
    }) =>
      run(
        () =>
          sdk.memory.updateEntry({
            scope: input.scope,
            path: input.path,
            entry_id: input.entryId,
            text: input.text,
            fields: input.fields,
          }),
        writeSchema,
      ),

    removeEntries: (input: {
      readonly scope: KeepScope;
      readonly path: string;
      readonly entryIds: readonly string[];
    }) =>
      run(
        () => sdk.memory.removeEntries({ scope: input.scope, path: input.path, entry_ids: input.entryIds }),
        writeSchema,
      ),

    updateMetadata: (
      input: {
        readonly scope: KeepScope;
        readonly expectedRevisionId: string;
        readonly displayName?: string;
        readonly description?: string;
      } & KeepTarget,
    ): Promise<KeepMemoryResult<KeepMetadataOutcome>> =>
      run(
        () =>
          sdk.memory.updateMetadata({
            scope: input.scope,
            ...target(input),
            expected_revision_id: input.expectedRevisionId,
            ...(input.displayName === undefined ? {} : { display_name: input.displayName }),
            ...(input.description === undefined ? {} : { description: input.description }),
          }),
        metadataSchema,
      ),

    history: (input: { readonly scope: KeepScope } & KeepTarget) =>
      run(() => sdk.memory.history({ scope: input.scope, ...target(input) }), historySchema),

    undo: (
      input: {
        readonly scope: KeepScope;
        readonly expectedRevisionId: string;
        readonly targetRevisionId?: string;
      } & KeepTarget,
    ) =>
      run(
        () =>
          sdk.memory.undo({
            scope: input.scope,
            ...target(input),
            expected_revision_id: input.expectedRevisionId,
            ...(input.targetRevisionId === undefined ? {} : { target_revision_id: input.targetRevisionId }),
          }),
        writeSchema,
      ),

    delete: (input: { readonly scope: KeepScope; readonly expectedRevisionId: string } & KeepTarget) =>
      run(
        () =>
          sdk.memory.delete({
            scope: input.scope,
            ...target(input),
            expected_revision_id: input.expectedRevisionId,
          }),
        writeSchema,
      ),

    restore: (input: { readonly scope: KeepScope } & KeepTarget) =>
      run(() => sdk.memory.restore({ scope: input.scope, ...target(input) }), writeSchema),

    forget: (input: {
      readonly scope: KeepScope;
      readonly path?: string;
      readonly memoryId?: string;
      readonly text?: string;
    }): Promise<KeepMemoryResult<KeepForgetReceipt>> =>
      run(
        () =>
          sdk.memory.forget({
            scope: input.scope,
            ...(input.path === undefined ? {} : { path: input.path }),
            ...(input.memoryId === undefined ? {} : { memory_id: input.memoryId }),
            ...(input.text === undefined ? {} : { text: input.text }),
          }),
        forgetSchema,
      ).then(result => (result.status === 'ok' ? { status: 'ok', value: result.value.receipt } : result)),

    list: (input: {
      readonly scope: KeepScope;
      readonly includeTrashed?: boolean;
      readonly after?: string;
      readonly limit?: number;
    }) =>
      run(
        () =>
          sdk.memory.list({
            scope: input.scope,
            ...(input.includeTrashed === undefined ? {} : { include_trashed: input.includeTrashed }),
            ...(input.after === undefined ? {} : { after: input.after }),
            ...(input.limit === undefined ? {} : { limit: input.limit }),
          }),
        listSchema,
      ).then(result =>
        result.status === 'ok'
          ? { status: 'ok' as const, value: { files: result.value.files, nextAfter: result.value.nextAfter ?? null } }
          : result,
      ),

    ingestKnowledge: (
      input: { readonly scope: KeepScope; readonly priority?: 'interactive' | 'bulk' } & KeepKnowledgeDocument,
    ): Promise<KeepMemoryResult<KeepKnowledgeIngest>> =>
      run(
        () =>
          sdk.knowledge.ingest({
            scope: input.scope,
            ...knowledgeDocument(input),
            ...(input.priority === undefined ? {} : { priority: input.priority }),
          }),
        ingestSchema,
      ).then(result =>
        result.status === 'ok'
          ? {
              status: 'ok' as const,
              value: {
                sourceId: result.value.sourceId,
                replaced: result.value.replaced,
                episodesAdded: result.value.report.episodes_added,
                episodesUnchanged: result.value.report.episodes_unchanged,
              },
            }
          : result,
      ),

    ingestKnowledgeBatch: (input: {
      readonly scope: KeepScope;
      readonly documents: readonly KeepKnowledgeDocument[];
    }): Promise<KeepMemoryResult<KeepKnowledgeBatch>> =>
      run(
        () =>
          sdk.knowledge.ingestBatch({
            scope: input.scope,
            documents: input.documents.map(knowledgeDocument),
            final: true,
          }),
        ingestBatchSchema,
      ),

    searchKnowledge: (input: {
      readonly scope: KeepScope;
      readonly query: string;
      readonly sourceIds?: readonly string[];
      readonly collections?: readonly string[];
      readonly limit?: number;
      readonly budgetTokens?: number;
    }): Promise<KeepMemoryResult<KeepKnowledgeSearch>> =>
      run(
        () =>
          sdk.knowledge.search({
            scope: input.scope,
            query: input.query,
            ...(input.sourceIds === undefined ? {} : { source_ids: input.sourceIds }),
            ...(input.collections === undefined ? {} : { collections: input.collections }),
            ...(input.limit === undefined ? {} : { limit: input.limit }),
            ...(input.budgetTokens === undefined ? {} : { budget_tokens: input.budgetTokens }),
          }),
        knowledgeSearchSchema,
      ).then(result =>
        result.status === 'ok'
          ? {
              status: 'ok' as const,
              value: {
                omitted: result.value.omitted,
                hits: result.value.hits.map(hit => ({
                  id: hit.item.id,
                  score: hit.score,
                  sourceId: hit.source_id ?? hit.citation?.source_id ?? null,
                  text: hit.text,
                  citation: hit.citation
                    ? {
                        sourceId: hit.citation.source_id,
                        sourceTitle: hit.citation.source_title ?? null,
                        episodeId: hit.citation.episode_id ?? null,
                        charStart: hit.citation.char_start ?? null,
                        charEnd: hit.citation.char_end ?? null,
                        quote: hit.citation.quote,
                        sourceMetadata: hit.citation.source_metadata ?? {},
                      }
                    : null,
                })),
              },
            }
          : result,
      ),

    knowledgeExcerpts: (input: {
      readonly scope: KeepScope;
      readonly query: string;
      readonly sourceIds: readonly string[];
      readonly budgetTokens: number;
    }): Promise<KeepMemoryResult<KeepKnowledgeExcerpt[]>> =>
      run(
        () =>
          sdk.knowledge.context({
            scope: input.scope,
            query: input.query,
            source_ids: input.sourceIds,
            include: ['excerpts'],
            budget_tokens: input.budgetTokens,
          }),
        knowledgeContextSchema,
      ).then(result => (result.status === 'ok' ? { status: 'ok' as const, value: excerptsOf(result.value) } : result)),

    forgetKnowledgeSource: (input: {
      readonly scope: KeepScope;
      readonly sourceId: string;
    }): Promise<KeepMemoryResult<KeepForgetSourceReceipt>> =>
      run(
        () =>
          sdk.knowledge.forgetSource({
            scope: input.scope,
            source_id: input.sourceId,
          }),
        forgetSourceSchema,
      ).then(result => (result.status === 'ok' ? { status: 'ok' as const, value: result.value.receipt } : result)),

    forgetKnowledgeSources: (input: {
      readonly scope: KeepScope;
      readonly sourceIds: readonly string[];
    }): Promise<KeepMemoryResult<KeepForgetSources>> =>
      run(
        () =>
          sdk.knowledge.forgetSources({
            scope: input.scope,
            source_ids: input.sourceIds,
          }),
        forgetSourcesSchema,
      ),
  };
}

export type KeepClient = ReturnType<typeof createKeepClient>;

export type KeepConfigurationState =
  | { readonly status: 'configured'; readonly endpoint: URL; readonly token?: string | undefined }
  | { readonly status: string };

export function createLazyKeepClient(
  readConfiguration: () => KeepConfigurationState,
  timeoutMs: number,
): () => KeepClient | undefined {
  let client: KeepClient | undefined | null = null;
  return () => {
    if (client !== null) return client;
    const configuration = readConfiguration();
    client =
      configuration.status === 'configured' && 'endpoint' in configuration
        ? createKeepClient({ endpoint: configuration.endpoint, token: configuration.token, timeoutMs })
        : undefined;
    return client;
  };
}

export function keepFailureLabel(result: Exclude<KeepMemoryResult<unknown>, { status: 'ok' }>) {
  return result.status === 'unavailable'
    ? `${result.reason}${result.code ? `:${result.code}` : ''}`
    : result.status === 'rejected'
      ? `rejected:${result.code}`
      : result.status;
}

export * from './scope.ts';
