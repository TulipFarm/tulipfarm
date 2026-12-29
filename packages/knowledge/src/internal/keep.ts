import { randomUUID } from 'node:crypto';
import { keepConfiguration } from '@tulipfarm/config/keep';
import { KnowledgeSearchUnavailable } from '@tulipfarm/memory-core/documents/contracts';
import type { KnowledgeIndexHit, KnowledgeIndexSearch } from '@tulipfarm/memory-core/search';
import {
  createLazyKeepClient,
  keepFailureLabel as failure,
  keepForgetSourcesLimit,
  keepKnowledgeAllowlistLimit,
  keepKnowledgeEarlierAllowlistLimit,
  keepWorkspaceKnowledgeScope,
  type KeepClient,
  type KeepKnowledgeDocument,
  type KeepKnowledgeEpisode,
} from '@tulipfarm/memory-keep';
import { log } from '@tulipfarm/observability';
import { qualified } from '@tulipfarm/workspace-storage/runtime';
import { z } from 'zod';
import { knowledgeTenantRuntime, type KnowledgeRuntime, type KnowledgeTransaction } from '../storage-ports.ts';

export const keepKnowledgeVersion = 93;
export const keepKnowledgeResumeVersion = 116;
const deliveryTimeoutMs = 30000;
const searchTimeoutMs = 15000;
const searchLimit = 30;
const searchBudgetTokens = 8000;
const batchBytes = 128 * 1024;
const batchEpisodes = 32;
const metadataValueBytes = 1024;
const keepKnowledgeBatchDocuments = 100;
const batchDocumentsBytes = 1024 * 1024;

const settled = (resumable: boolean) =>
  `delivered_at=clock_timestamp(), failed_publication_id=NULL, failed_at=NULL, last_error=NULL, attempts=0,
    next_attempt_at=NULL${
      resumable ? ', sending_publication_id=NULL, sending_chunks=NULL, sent_ordinal=NULL, timeouts=0' : ''
    }`;

export type KnowledgeKeepDependencies = {
  readonly client?: () => KeepClient | undefined;
};

const defaultClient = (timeoutMs: number) => createLazyKeepClient(keepConfiguration, timeoutMs);

export function createKnowledgeKeepIndex({
  client = defaultClient(searchTimeoutMs),
}: KnowledgeKeepDependencies = {}): KnowledgeIndexSearch<KnowledgeTransaction> {
  return {
    configured: () => client() !== undefined,
    async held(tx, publications) {
      if (tx.commonVersion < keepKnowledgeVersion || !publications.length) return new Set();
      const { rows } = await tx.client.query(
        `SELECT k.document_id FROM ${qualified(tx.schema, 'tf_keep_knowledge')} k
          JOIN unnest($1::uuid[], $2::uuid[]) AS p(document_id, publication_id)
            ON p.document_id=k.document_id AND p.publication_id=k.publication_id
          WHERE k.held`,
        [publications.map(item => item.documentId), publications.map(item => item.publicationId)],
      );
      return new Set(
        z
          .array(z.object({ document_id: z.uuid() }))
          .parse(rows)
          .map(row => row.document_id),
      );
    },
    async search(workspaceId, query, documentIds) {
      const keep = client();
      if (!keep) throw new KnowledgeSearchUnavailable('not-configured');
      const allowed = new Set(documentIds);
      const searchInBatches = (size: number) =>
        Promise.all(
          Array.from({ length: Math.ceil(documentIds.length / size) }, (_, index) =>
            keep.searchKnowledge({
              scope: keepWorkspaceKnowledgeScope(workspaceId),
              query,
              sourceIds: documentIds.slice(index * size, (index + 1) * size),
              limit: searchLimit,
              budgetTokens: searchBudgetTokens,
            }),
          ),
        );
      let results = await searchInBatches(keepKnowledgeAllowlistLimit);
      if (
        documentIds.length > keepKnowledgeEarlierAllowlistLimit &&
        results.some(result => result.status === 'rejected' && result.code === 'invalid')
      )
        results = await searchInBatches(keepKnowledgeEarlierAllowlistLimit);
      const hits: KnowledgeIndexHit[] = [];
      for (const result of results) {
        if (result.status !== 'ok') {
          const reason = failure(result);
          log('warn', 'dependency', 'call_failed', {
            operation: 'keep.knowledge.search',
            reason,
          });
          throw new KnowledgeSearchUnavailable(reason);
        }
        for (const hit of result.value.hits) {
          const metadata = hit.citation?.sourceMetadata ?? {};
          const documentId = hit.sourceId ?? hit.citation?.sourceId;
          const ordinal = Number(hit.citation?.episodeId?.slice(hit.citation.episodeId.lastIndexOf('#') + 1));
          if (
            !documentId ||
            !allowed.has(documentId) ||
            metadata.documentId !== documentId ||
            !metadata.publicationId ||
            !Number.isInteger(ordinal) ||
            ordinal < 0
          )
            continue;
          hits.push({ documentId, publicationId: metadata.publicationId, ordinal, score: hit.score });
        }
      }
      return hits.sort((a, b) => b.score - a.score);
    },
  };
}

const stateSchema = z.object({
  document_id: z.uuid(),
  provider: z.string().nullable(),
  deliverable: z.boolean(),
  publication_id: z.uuid().nullable(),
  revision_id: z.uuid().nullable(),
  title: z.string().nullable(),
  canonical_url: z.string().nullable(),
  held: z.boolean().nullable(),
  delivered_publication_id: z.uuid().nullable(),
  sending_publication_id: z.uuid().nullable(),
  sending_chunks: z.number().int().nullable(),
  sent_ordinal: z.number().int().nullable(),
});
const chunkSchema = z.object({ ordinal: z.number().int(), heading: z.string(), passage: z.string() });
const smallSchema = z.object({
  document_id: z.uuid(),
  publication_id: z.uuid(),
  revision_id: z.uuid(),
  provider: z.string().nullable(),
  title: z.string(),
  canonical_url: z.string().nullable(),
  chunks: z.array(chunkSchema),
});
const dueSchema = z.object({ document_id: z.uuid(), action: z.enum(['deliver', 'forget']) });

export const keepKnowledgeMaxAttempts = 8;
export const keepKnowledgeMaxTimeouts = 3;
const leaseSeconds = 180;

export type KnowledgeKeepWork = z.infer<typeof dueSchema>;
export type KnowledgeKeepOutcome =
  | { status: 'delivered'; publicationId: string }
  | { status: 'current' }
  | { status: 'forgotten' }
  | { status: 'skipped' }
  | { status: 'busy' }
  | { status: 'disabled' }
  | { status: 'rejected'; error: string };

export type KnowledgeKeepBatchOutcome =
  | { status: 'forgotten'; documentIds: string[] }
  | { status: 'unsupported' }
  | { status: 'disabled' };

export type KnowledgeKeepDeliveryOutcome =
  | { status: 'delivered'; documentIds: string[]; deferredIds: string[] }
  | { status: 'unsupported' }
  | { status: 'disabled' };

export type KnowledgeKeepFailureScope = 'keep' | 'busy' | 'document';
export type KnowledgeKeepFailureKind = KnowledgeKeepFailureScope | 'permanent';
export type KnowledgeKeepRecordedFailure = Exclude<KnowledgeKeepFailureKind, 'busy'>;

export class KnowledgeKeepUnavailable extends Error {
  readonly scope: KnowledgeKeepFailureScope;
  constructor(readonly reason: string) {
    super(`Keep unavailable: ${reason}`);
    this.name = 'KnowledgeKeepUnavailable';
    this.scope =
      reason.startsWith('unreachable') || reason.startsWith('not_ready')
        ? 'keep'
        : reason.startsWith('timeout')
          ? 'busy'
          : 'document';
  }
}

const episodeOf = (chunk: z.infer<typeof chunkSchema>): KeepKnowledgeEpisode => ({
  id: String(chunk.ordinal),
  text: chunk.heading ? `${chunk.heading}\n\n${chunk.passage}` : chunk.passage,
});

function metadataOf(item: {
  documentId: string;
  revisionId: string;
  publicationId: string;
  provider: string | null;
  url: string | null;
}) {
  return {
    documentId: item.documentId,
    revisionId: item.revisionId,
    publicationId: item.publicationId,
    provider: item.provider ?? 'unknown',
    ...(item.url && Buffer.byteLength(item.url) <= metadataValueBytes ? { url: item.url } : {}),
  };
}

export function createKnowledgeKeepFeed({
  runtime,
  client = defaultClient(deliveryTimeoutMs),
}: { runtime: KnowledgeRuntime } & KnowledgeKeepDependencies) {
  const tenant = knowledgeTenantRuntime(runtime);
  const table = (tx: KnowledgeTransaction, name: string) => qualified(tx.schema, `tf_knowledge_${name}`);
  const keepTable = (tx: KnowledgeTransaction) => qualified(tx.schema, 'tf_keep_knowledge');
  const installed = (tx: KnowledgeTransaction) => tx.commonVersion >= keepKnowledgeVersion;
  const resumable = (tx: KnowledgeTransaction) => tx.commonVersion >= keepKnowledgeResumeVersion;
  const deliverable = `d.tombstoned_at IS NULL AND s.state IN ('active','paused') AND r.sources='[]'::jsonb`;
  const searchable = `d.id IS NOT NULL AND p.id IS NOT NULL AND ${deliverable}`;
  const ready = `(k.next_attempt_at IS NULL OR k.next_attempt_at <= clock_timestamp())`;

  async function due(workspaceId: string, after: string | null, limit: number): Promise<KnowledgeKeepWork[]> {
    if (!client()) return [];
    return tenant.transaction(workspaceId, {}, async tx => {
      if (!installed(tx)) return [];
      const { rows } = await tx.client.query(
        `(SELECT d.id AS document_id, 'deliver' AS action
          FROM ${table(tx, 'documents')} d
          JOIN ${table(tx, 'sources')} s ON s.id=d.source_id
          JOIN ${table(tx, 'publications')} p ON p.id=d.lexical_publication_id AND p.document_id=d.id
          JOIN ${table(tx, 'revisions')} r ON r.id=p.revision_id
          LEFT JOIN ${keepTable(tx)} k ON k.document_id=d.id
          WHERE ${deliverable} AND ($1::uuid IS NULL OR d.id > $1::uuid) AND ${ready}
            AND k.publication_id IS DISTINCT FROM p.id AND k.failed_publication_id IS DISTINCT FROM p.id
          ORDER BY d.id LIMIT $2)
        UNION ALL
        (SELECT k.document_id, 'forget' AS action
          FROM ${keepTable(tx)} k
          LEFT JOIN ${table(tx, 'documents')} d ON d.id=k.document_id
          LEFT JOIN ${table(tx, 'sources')} s ON s.id=d.source_id
          LEFT JOIN ${table(tx, 'publications')} p ON p.id=d.lexical_publication_id AND p.document_id=d.id
          LEFT JOIN ${table(tx, 'revisions')} r ON r.id=p.revision_id
          WHERE k.held AND NOT coalesce(${searchable}, false) AND ${ready}
            AND ($1::uuid IS NULL OR k.document_id > $1::uuid)
          ORDER BY k.document_id LIMIT $2)
        ORDER BY document_id LIMIT $2`,
        [after, limit],
      );
      return z.array(dueSchema).parse(rows);
    });
  }

  async function state(workspaceId: string, documentId: string) {
    return tenant.transaction(workspaceId, {}, async tx => {
      if (!installed(tx)) return undefined;
      const progress = resumable(tx)
        ? 'k.sending_publication_id, k.sending_chunks, k.sent_ordinal'
        : 'NULL::uuid AS sending_publication_id, NULL::int AS sending_chunks, NULL::int AS sent_ordinal';
      const { rows } = await tx.client.query(
        `SELECT $1::uuid AS document_id, s.provider, coalesce(${searchable}, false) AS deliverable,
            p.id AS publication_id, r.id AS revision_id, r.title, r.canonical_url,
            k.held, k.publication_id AS delivered_publication_id, ${progress}
          FROM (SELECT 1) one
          LEFT JOIN ${table(tx, 'documents')} d ON d.id=$1
          LEFT JOIN ${table(tx, 'sources')} s ON s.id=d.source_id
          LEFT JOIN ${table(tx, 'publications')} p ON p.id=d.lexical_publication_id AND p.document_id=d.id
          LEFT JOIN ${table(tx, 'revisions')} r ON r.id=p.revision_id
          LEFT JOIN ${keepTable(tx)} k ON k.document_id=$1`,
        [documentId],
      );
      return { ...stateSchema.parse(rows[0]), resumable: resumable(tx) };
    });
  }

  async function write(workspaceId: string, sql: string, values: unknown[]) {
    return tenant.transaction(
      workspaceId,
      {},
      async tx => (await tx.client.query(sql.replaceAll('$table', keepTable(tx)), values)).rowCount ?? 0,
    );
  }

  const release = (workspaceId: string, documentIds: readonly string[], token: string) =>
    write(
      workspaceId,
      `UPDATE $table SET lease_token=NULL, lease_until=NULL WHERE document_id = ANY($1::uuid[]) AND lease_token=$2`,
      [documentIds, token],
    );

  async function leased(
    workspaceId: string,
    documentId: string,
    work: (renew: () => Promise<void>, token: string) => Promise<KnowledgeKeepOutcome>,
  ): Promise<KnowledgeKeepOutcome> {
    const token = randomUUID();
    const acquired = await write(
      workspaceId,
      `INSERT INTO $table AS k (document_id, lease_token, lease_until)
        VALUES ($1, $2, clock_timestamp() + make_interval(secs => $3))
        ON CONFLICT (document_id) DO UPDATE SET lease_token=excluded.lease_token, lease_until=excluded.lease_until
        WHERE k.lease_until IS NULL OR k.lease_until < clock_timestamp()`,
      [documentId, token, leaseSeconds],
    );
    if (!acquired) return { status: 'busy' };
    const renew = async () => {
      const renewed = await write(
        workspaceId,
        `UPDATE $table SET lease_until=clock_timestamp() + make_interval(secs => $3)
          WHERE document_id=$1 AND lease_token=$2`,
        [documentId, token, leaseSeconds],
      );
      if (!renewed) throw new KnowledgeKeepUnavailable('lease-lost');
    };
    try {
      return await work(renew, token);
    } finally {
      await release(workspaceId, [documentId], token);
    }
  }

  async function sync(
    workspaceId: string,
    documentId: string,
    options: { signal?: AbortSignal; progress?: () => void } = {},
  ): Promise<KnowledgeKeepOutcome> {
    const keep = client();
    if (!keep) return { status: 'disabled' };
    const current = await state(workspaceId, documentId);
    if (!current) return { status: 'skipped' };
    const before = async (renew: () => Promise<void>) => {
      options.signal?.throwIfAborted();
      await renew();
      options.progress?.();
    };
    if (!current.deliverable) {
      if (!current.held) return { status: 'skipped' };
      return leased(workspaceId, documentId, async (renew, token) => {
        await before(renew);
        const result = await keep.forgetKnowledgeSource({
          scope: keepWorkspaceKnowledgeScope(workspaceId),
          sourceId: documentId,
        });
        if (result.status !== 'ok' && result.status !== 'not_found')
          throw new KnowledgeKeepUnavailable(failure(result));
        await write(workspaceId, `DELETE FROM $table WHERE document_id=$1 AND lease_token=$2`, [documentId, token]);
        return { status: 'forgotten' };
      });
    }
    const publicationId = z.uuid().parse(current.publication_id);
    if (current.delivered_publication_id === publicationId) return { status: 'current' };
    const chunks = await tenant.transaction(workspaceId, {}, async tx =>
      z
        .array(chunkSchema)
        .parse(
          (
            await tx.client.query(
              `SELECT ordinal, heading, passage FROM ${table(tx, 'chunks')} WHERE publication_id=$1 ORDER BY ordinal`,
              [publicationId],
            )
          ).rows,
        ),
    );
    if (!chunks.length) return { status: 'skipped' };
    const metadata = metadataOf({
      documentId,
      revisionId: z.uuid().parse(current.revision_id),
      publicationId,
      provider: current.provider,
      url: current.canonical_url,
    });
    const resume =
      current.resumable &&
      current.sending_publication_id === publicationId &&
      current.sending_chunks === chunks.length &&
      current.sent_ordinal !== null;
    const remaining = resume ? chunks.filter(chunk => chunk.ordinal > current.sent_ordinal!) : chunks;
    const batches: { episodes: KeepKnowledgeEpisode[]; through: number }[] = [];
    let size = 0;
    for (const chunk of remaining) {
      const episode = episodeOf(chunk);
      const bytes = Buffer.byteLength(JSON.stringify(episode));
      const last = batches.at(-1);
      if (!last || size + bytes > batchBytes || last.episodes.length >= batchEpisodes) {
        batches.push({ episodes: [episode], through: chunk.ordinal });
        size = bytes;
      } else {
        last.episodes.push(episode);
        last.through = chunk.ordinal;
        size += bytes;
      }
    }
    return leased(workspaceId, documentId, async (renew, token) => {
      await write(
        workspaceId,
        current.resumable && !resume
          ? `UPDATE $table SET held=true, sending_publication_id=$2, sending_chunks=$3, sent_ordinal=NULL,
                timeouts=CASE WHEN sending_publication_id IS DISTINCT FROM $2 THEN 0 ELSE timeouts END
              WHERE document_id=$1`
          : `UPDATE $table SET held=true WHERE document_id=$1`,
        current.resumable && !resume ? [documentId, publicationId, chunks.length] : [documentId],
      );
      for (const [index, batch] of batches.entries()) {
        await before(renew);
        const result = await keep.ingestKnowledge({
          scope: keepWorkspaceKnowledgeScope(workspaceId),
          sourceId: documentId,
          title: z.string().parse(current.title),
          collection: metadata.provider,
          kind: 'document',
          episodes: batch.episodes,
          metadata,
          priority: 'bulk',
          ...(index === 0 && !resume ? { replace: true } : {}),
        });
        if (result.status === 'unavailable') throw new KnowledgeKeepUnavailable(failure(result));
        if (result.status !== 'ok') {
          const error = failure(result);
          await write(
            workspaceId,
            `UPDATE $table SET failed_publication_id=$2, failed_at=clock_timestamp(), last_error=$3,
                attempts=attempts+1, next_attempt_at=NULL
              WHERE document_id=$1`,
            [documentId, publicationId, error],
          );
          return { status: 'rejected', error };
        }
        if (
          current.resumable &&
          !(await write(
            workspaceId,
            `UPDATE $table SET sent_ordinal=$4, timeouts=0
              WHERE document_id=$1 AND lease_token=$2 AND sending_publication_id=$3`,
            [documentId, token, publicationId, batch.through],
          ))
        )
          throw new KnowledgeKeepUnavailable('lease-lost');
      }
      await write(
        workspaceId,
        `UPDATE $table SET publication_id=$2, ${settled(current.resumable)}
          WHERE document_id=$1`,
        [documentId, publicationId],
      );
      return { status: 'delivered', publicationId };
    });
  }

  async function deliver(
    workspaceId: string,
    documentIds: readonly string[],
    options: { signal?: AbortSignal; progress?: () => void } = {},
  ): Promise<KnowledgeKeepDeliveryOutcome> {
    const keep = client();
    if (!keep) return { status: 'disabled' };
    const ids = [...new Set(documentIds)];
    if (!ids.length) throw new Error('Deliver at least 1 document');
    const token = randomUUID();
    const { small, deferredIds } = await tenant.transaction(workspaceId, {}, async tx => {
      if (!installed(tx)) return { small: [], deferredIds: [] };
      const unsent = resumable(tx) ? 'AND k.sent_ordinal IS NULL' : '';
      const { rows } = await tx.client.query(
        `WITH sized AS (
          SELECT d.id AS document_id, p.id AS publication_id, r.id AS revision_id, s.provider, r.title,
            r.canonical_url, sum(size.bytes) OVER (ORDER BY d.id) <= $6
              AND row_number() OVER (ORDER BY d.id) <= $7 AS fits
          FROM ${table(tx, 'documents')} d
          JOIN ${table(tx, 'sources')} s ON s.id=d.source_id
          JOIN ${table(tx, 'publications')} p ON p.id=d.lexical_publication_id AND p.document_id=d.id
          JOIN ${table(tx, 'revisions')} r ON r.id=p.revision_id
          CROSS JOIN LATERAL (SELECT count(*) AS chunks,
              sum(octet_length(c.heading) + octet_length(c.passage)) AS bytes
            FROM ${table(tx, 'chunks')} c WHERE c.publication_id=p.id) size
          LEFT JOIN ${keepTable(tx)} k ON k.document_id=d.id
          WHERE d.id = ANY($1::uuid[]) AND ${deliverable} AND ${ready}
            AND k.publication_id IS DISTINCT FROM p.id AND k.failed_publication_id IS DISTINCT FROM p.id ${unsent}
            AND (k.lease_until IS NULL OR k.lease_until < clock_timestamp())
            AND size.chunks BETWEEN 1 AND $4 AND size.bytes <= $5
        ), leased AS (
          INSERT INTO ${keepTable(tx)} AS k (document_id, held, lease_token, lease_until)
            SELECT document_id, true, $2, clock_timestamp() + make_interval(secs => $3) FROM sized WHERE fits
            ON CONFLICT (document_id) DO UPDATE SET held=true, lease_token=excluded.lease_token,
              lease_until=excluded.lease_until
            WHERE k.lease_until IS NULL OR k.lease_until < clock_timestamp()
          RETURNING k.document_id
        )
        SELECT document_id, publication_id, revision_id, provider, title, canonical_url, fits,
          (SELECT jsonb_agg(jsonb_build_object('ordinal', c.ordinal, 'heading', c.heading, 'passage', c.passage)
              ORDER BY c.ordinal) FROM ${table(tx, 'chunks')} c
            WHERE c.publication_id=sized.publication_id AND leased.document_id IS NOT NULL) AS chunks
        FROM sized LEFT JOIN leased USING (document_id)
        WHERE leased.document_id IS NOT NULL OR NOT fits ORDER BY document_id`,
        [ids, token, leaseSeconds, batchEpisodes, batchBytes, batchDocumentsBytes, keepKnowledgeBatchDocuments],
      );
      return {
        small: z.array(smallSchema).parse(rows.filter(row => row.fits)),
        deferredIds: z
          .array(z.object({ document_id: z.uuid() }))
          .parse(rows.filter(row => !row.fits))
          .map(row => row.document_id),
      };
    });
    if (!small.length) return { status: 'delivered', documentIds: [], deferredIds };
    try {
      options.signal?.throwIfAborted();
      options.progress?.();
      const result = await keep.ingestKnowledgeBatch({
        scope: keepWorkspaceKnowledgeScope(workspaceId),
        documents: small.map((item): KeepKnowledgeDocument => {
          const metadata = metadataOf({
            documentId: item.document_id,
            revisionId: item.revision_id,
            publicationId: item.publication_id,
            provider: item.provider,
            url: item.canonical_url,
          });
          return {
            sourceId: item.document_id,
            title: item.title,
            collection: metadata.provider,
            kind: 'document',
            episodes: item.chunks.map(episodeOf),
            metadata,
            replace: true,
          };
        }),
      });
      if (result.status === 'not_found') return { status: 'unsupported' };
      if (result.status !== 'ok') throw new KnowledgeKeepUnavailable(failure(result));
      const accepted = new Set(
        result.value.documents.filter(item => item.state !== 'failed').map(item => item.sourceId),
      );
      const delivered = small.filter(item => accepted.has(item.document_id));
      const recorded = await tenant.transaction(workspaceId, {}, async tx => {
        const { rows } = await tx.client.query(
          `UPDATE ${keepTable(tx)} k SET publication_id=sent.publication_id, ${settled(resumable(tx))}
            FROM unnest($1::uuid[], $2::uuid[]) AS sent(document_id, publication_id)
            WHERE k.document_id=sent.document_id AND k.lease_token=$3
            RETURNING k.document_id`,
          [delivered.map(item => item.document_id), delivered.map(item => item.publication_id), token],
        );
        return z.array(z.object({ document_id: z.uuid() })).parse(rows);
      });
      return { status: 'delivered', documentIds: recorded.map(row => row.document_id), deferredIds };
    } finally {
      await release(
        workspaceId,
        small.map(item => item.document_id),
        token,
      );
    }
  }

  async function forget(
    workspaceId: string,
    documentIds: readonly string[],
    options: { signal?: AbortSignal; progress?: () => void } = {},
  ): Promise<KnowledgeKeepBatchOutcome> {
    const keep = client();
    if (!keep) return { status: 'disabled' };
    const ids = [...new Set(documentIds)];
    if (!ids.length || ids.length > keepForgetSourcesLimit) throw new Error('Forget between 1 and 1000 documents');
    const token = randomUUID();
    const leasedIds = await tenant.transaction(workspaceId, {}, async tx => {
      if (!installed(tx)) return [];
      const { rows } = await tx.client.query(
        `UPDATE ${keepTable(tx)} k SET lease_token=$2, lease_until=clock_timestamp() + make_interval(secs => $3)
          WHERE k.document_id = ANY($1::uuid[]) AND k.held
            AND (k.lease_until IS NULL OR k.lease_until < clock_timestamp())
            AND NOT EXISTS (SELECT 1 FROM ${table(tx, 'documents')} d
              JOIN ${table(tx, 'sources')} s ON s.id=d.source_id
              JOIN ${table(tx, 'publications')} p ON p.id=d.lexical_publication_id AND p.document_id=d.id
              JOIN ${table(tx, 'revisions')} r ON r.id=p.revision_id
              WHERE d.id=k.document_id AND ${deliverable})
          RETURNING k.document_id`,
        [ids, token, leaseSeconds],
      );
      return z
        .array(z.object({ document_id: z.uuid() }))
        .parse(rows)
        .map(row => row.document_id);
    });
    if (!leasedIds.length) return { status: 'forgotten', documentIds: [] };
    try {
      options.signal?.throwIfAborted();
      options.progress?.();
      const result = await keep.forgetKnowledgeSources({
        scope: keepWorkspaceKnowledgeScope(workspaceId),
        sourceIds: leasedIds,
      });
      if (result.status === 'not_found') return { status: 'unsupported' };
      if (result.status !== 'ok') throw new KnowledgeKeepUnavailable(failure(result));
      await write(workspaceId, `DELETE FROM $table WHERE document_id = ANY($1::uuid[]) AND lease_token=$2`, [
        leasedIds,
        token,
      ]);
      return { status: 'forgotten', documentIds: leasedIds };
    } finally {
      await release(workspaceId, leasedIds, token);
    }
  }

  async function recordFailure(
    workspaceId: string,
    documentId: string,
    error: string,
    kind: KnowledgeKeepFailureKind = 'document',
  ): Promise<KnowledgeKeepRecordedFailure> {
    return tenant.transaction(workspaceId, {}, async tx => {
      const recorded: KnowledgeKeepRecordedFailure = kind !== 'busy' ? kind : resumable(tx) ? 'keep' : 'document';
      if (!installed(tx)) return recorded;
      if (kind === 'busy' && recorded === 'keep') {
        const { rows } = await tx.client.query(
          `INSERT INTO ${keepTable(tx)} AS k (document_id, timeouts) VALUES ($1, 1)
            ON CONFLICT (document_id) DO UPDATE SET timeouts=k.timeouts + 1
            RETURNING timeouts`,
          [documentId],
        );
        const timeouts = z.object({ timeouts: z.number().int() }).parse(rows[0]).timeouts;
        if (timeouts >= keepKnowledgeMaxTimeouts) {
          await tx.client.query(`UPDATE ${keepTable(tx)} SET timeouts=0 WHERE document_id=$1`, [documentId]);
          return record(tx, 'document');
        }
      }
      return record(tx, recorded);
    });
    async function record(tx: KnowledgeTransaction, recorded: KnowledgeKeepRecordedFailure) {
      await tx.client.query(
        `WITH current AS (SELECT (SELECT lexical_publication_id FROM ${table(tx, 'documents')} WHERE id=$1) AS id),
          prior AS (SELECT attempts, failed_publication_id FROM ${keepTable(tx)} WHERE document_id=$1),
          -- A pin on an earlier publication says nothing about the current one, which starts counting afresh.
          counted AS (SELECT CASE WHEN $3='keep' THEN coalesce((SELECT attempts FROM prior), 0)
              WHEN (SELECT failed_publication_id FROM prior) IS DISTINCT FROM (SELECT id FROM current)
                AND (SELECT failed_publication_id FROM prior) IS NOT NULL THEN 1
              ELSE coalesce((SELECT attempts FROM prior), 0) + 1 END AS attempts)
        INSERT INTO ${keepTable(tx)} AS k (document_id, failed_publication_id, failed_at, last_error, attempts,
            next_attempt_at)
          SELECT $1,
            CASE WHEN $3='permanent' OR ($3='document' AND counted.attempts >= $4) THEN current.id
              ELSE (SELECT failed_publication_id FROM prior) END,
            clock_timestamp(), $2, counted.attempts,
            CASE WHEN $3='document' AND counted.attempts < $4 THEN clock_timestamp()
              + least(interval '1 minute' * power(2, greatest(counted.attempts - 1, 0)), interval '6 hours') END
          FROM current, counted
          ON CONFLICT (document_id) DO UPDATE SET failed_publication_id=excluded.failed_publication_id,
            failed_at=excluded.failed_at, last_error=excluded.last_error, attempts=excluded.attempts,
            next_attempt_at=excluded.next_attempt_at`,
        [documentId, error.slice(0, 1024), recorded, keepKnowledgeMaxAttempts],
      );
      return recorded;
    }
  }

  async function pending(workspaceId: string) {
    if (!client()) return false;
    return tenant.transaction(workspaceId, {}, async tx => {
      if (!installed(tx)) return false;
      const plain = `EXISTS (SELECT 1 FROM ${table(tx, 'publications')} p
          JOIN ${table(tx, 'revisions')} r ON r.id=p.revision_id
          WHERE p.id=d.lexical_publication_id AND p.document_id=d.id AND r.sources='[]'::jsonb)`;
      const { rows } = await tx.client.query(
        `SELECT (SELECT count(*) FROM ${table(tx, 'documents')} d
            JOIN ${table(tx, 'sources')} s ON s.id=d.source_id
            LEFT JOIN ${keepTable(tx)} k ON k.document_id=d.id
            WHERE d.tombstoned_at IS NULL AND s.state IN ('active','paused') AND ${ready}
              AND k.publication_id IS DISTINCT FROM d.lexical_publication_id
              AND k.failed_publication_id IS DISTINCT FROM d.lexical_publication_id AND ${plain})
          + (SELECT count(*) FROM ${keepTable(tx)} k
            LEFT JOIN ${table(tx, 'documents')} d ON d.id=k.document_id
            LEFT JOIN ${table(tx, 'sources')} s ON s.id=d.source_id
            WHERE k.held AND ${ready}
              AND NOT coalesce(d.id IS NOT NULL AND d.tombstoned_at IS NULL AND s.state IN ('active','paused') AND ${plain}, false)) > 0
          AS pending`,
      );
      return z.object({ pending: z.boolean() }).parse(rows[0]).pending;
    });
  }

  return { due, sync, deliver, forget, recordFailure, pending };
}
export type KnowledgeKeepFeed = ReturnType<typeof createKnowledgeKeepFeed>;
