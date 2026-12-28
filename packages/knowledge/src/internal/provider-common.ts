import { createHash } from 'node:crypto';
import { z } from 'zod';
import {
  AccessDenied,
  lockAuthorization,
  uuidSchema,
  type AuthorizationTransaction,
  type HumanActor,
} from '@tulipfarm/access';
import {
  qualified,
  type createWorkspaceRuntime,
  commonCompatibility,
  StorageUnavailableError,
} from '@tulipfarm/workspace-storage/runtime';
import { errorAttributes, errorSite, log, transientFailure } from '@tulipfarm/observability';
import { citationSchema, KnowledgeError } from './contracts.ts';
import { createKnowledgeStore, type ExternalSource, type KnowledgeOptions } from './store.ts';

export type KnowledgeRuntime = Pick<ReturnType<typeof createWorkspaceRuntime>, 'transaction'>;
export type KnowledgeTx = Parameters<ReturnType<typeof createKnowledgeStore>['bind']>[0];
export type KnowledgeDocumentRow = Awaited<ReturnType<ReturnType<typeof createKnowledgeStore>['document']>>;

export const knowledgeTable = (tx: AuthorizationTransaction, name: string) =>
  qualified(tx.schema, `tf_knowledge_${name}`);

export const unlinkedFailures = ['not-linked', 'reconnect-required'];

const itemSqlState = /^(22...|23514)$/;

export function itemFault(error: unknown) {
  if (
    !(error instanceof Error) ||
    error.name === 'AbortError' ||
    error instanceof AccessDenied ||
    error instanceof KnowledgeError ||
    error instanceof StorageUnavailableError ||
    transientFailure(error)
  )
    return false;
  const code = 'code' in error && typeof error.code === 'string' ? error.code : '';
  return !/^[0-9A-Z]{5}$/.test(code) || itemSqlState.test(code);
}

export function logSyncFailure(
  provider: 'google' | 'slack' | 'github' | 'atlassian',
  stage: 'item' | 'source' | 'access',
  error: unknown,
) {
  const site = errorSite(error);
  log('error', 'activity', 'call_failed', {
    ...errorAttributes(error),
    operation: `knowledge.${provider}.${stage}`,
    provider,
    outcome: 'error',
    ...(site ? { 'error.site': site } : {}),
  });
}

export const failureRetryMs = (previous: string | null, failure: string, retryAfterMs?: number | null) =>
  Math.max(
    unlinkedFailures.includes(previous ?? '') && unlinkedFailures.includes(failure) ? 600000 : 30000,
    retryAfterMs ?? 0,
  );

export const sha256Digest = (value: string | Uint8Array) => createHash('sha256').update(value).digest('hex');

export const deterministicUuid = (value: string) => {
  const h = sha256Digest(value);
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-5${h.slice(13, 16)}-a${h.slice(17, 20)}-${h.slice(20, 32)}`;
};

export async function readMarkdownOriginal(
  tx: KnowledgeTx,
  originalsTable: string,
  revisionId: string,
  filename: string,
) {
  const row = z
    .object({ markdown: z.string() })
    .parse(
      (
        await tx.client.query(`SELECT markdown FROM ${knowledgeTable(tx, originalsTable)} WHERE revision_id=$1`, [
          revisionId,
        ])
      ).rows[0],
    );
  return { bytes: Buffer.from(row.markdown), filename, mediaType: 'text/markdown' };
}

type OwnedSourceRow = {
  owner_membership_id: string;
  owner_user_id: string;
  state: 'active' | 'paused' | 'removed' | 'disconnected';
};

export function createProviderKnowledgeCore<
  RawSource extends OwnedSourceRow,
  Source extends OwnedSourceRow = RawSource,
>({
  runtime,
  tablePrefix,
  matchProvider,
  sourceSchema,
  normalizeSource,
}: {
  runtime: KnowledgeRuntime;
  tablePrefix: 'google' | 'slack' | 'github' | 'atlassian';
  matchProvider: (provider: string) => boolean;
  sourceSchema: z.ZodType<RawSource>;
  normalizeSource?: (row: RawSource) => Source;
}) {
  const readersTable = `${tablePrefix}_readers`;
  const eligibleTable = `${tablePrefix}_eligible`;
  const sourcesTable = `${tablePrefix}_sources`;
  const membersTable = `${tablePrefix}_members`;

  async function requireExternalSource(tx: AuthorizationTransaction, actor: HumanActor, external: ExternalSource) {
    if (!matchProvider(external.provider)) throw new AccessDenied();
    if (
      !(
        await tx.client.query(
          `SELECT 1 FROM ${knowledgeTable(tx, readersTable)} WHERE source_id=$1 AND membership_id=$2 AND user_id=$3`,
          [external.id, actor.membershipId, actor.userId],
        )
      ).rowCount
    )
      throw new AccessDenied();
  }

  async function requireExternalProof(tx: AuthorizationTransaction, actor: HumanActor, documentId: string) {
    if (
      !(
        await tx.client.query(
          `SELECT 1 FROM ${knowledgeTable(tx, eligibleTable)} WHERE document_id=$1 AND membership_id=$2 AND user_id=$3`,
          [documentId, actor.membershipId, actor.userId],
        )
      ).rowCount
    )
      throw new KnowledgeError('permission-expired');
  }

  const authority = { requireExternalSource, requireExternalProof } satisfies Partial<KnowledgeOptions>;
  const store = createKnowledgeStore({ runtime, ...authority });

  async function transaction<T>(
    workspaceId: string,
    mode: 'read' | 'write',
    operation: (tx: KnowledgeTx) => Promise<T>,
  ) {
    return runtime.transaction(uuidSchema.parse(workspaceId), commonCompatibility, async raw => {
      const tx = store.bind(raw);
      await lockAuthorization(tx, mode);
      return operation(tx);
    });
  }

  async function memberTransaction<T>(
    workspaceId: string,
    userId: string,
    operation: (tx: KnowledgeTx, actor: HumanActor) => Promise<T>,
    write: boolean,
  ) {
    return store.transaction(workspaceId, userId, write, async (tx, actor) => operation(tx, actor));
  }

  function memberRead<T>(
    workspaceId: string,
    userId: string,
    operation: (tx: KnowledgeTx, actor: HumanActor) => Promise<T>,
  ) {
    return memberTransaction(workspaceId, userId, operation, false);
  }

  async function source(tx: KnowledgeTx, sourceId: string): Promise<Source> {
    const row = sourceSchema
      .optional()
      .parse(
        (
          await tx.client.query(
            `SELECT g.*,s.owner_membership_id,s.state,s.access_epoch,m.user_id AS owner_user_id FROM ${knowledgeTable(tx, sourcesTable)} g JOIN ${knowledgeTable(tx, 'sources')} s ON s.id=g.source_id JOIN ${qualified(tx.schema, 'tf_memberships')} m ON m.id=s.owner_membership_id WHERE g.source_id=$1`,
            [sourceId],
          )
        ).rows[0],
      );
    if (!row) throw new AccessDenied();
    return normalizeSource ? normalizeSource(row) : (row as unknown as Source);
  }

  async function manager(tx: KnowledgeTx, actor: HumanActor, sourceId: string): Promise<Source> {
    const value = await source(tx, sourceId);
    if (value.owner_membership_id !== actor.membershipId || value.owner_user_id !== actor.userId)
      throw new AccessDenied();
    return value;
  }

  async function listSources<Dto>(
    workspaceId: string,
    userId: string,
    toDto: (tx: KnowledgeTx, s: Source, canManage: boolean) => Promise<Dto>,
  ) {
    return memberRead(workspaceId, userId, async (tx, actor) => {
      const rows = z
        .array(z.object({ id: uuidSchema }))
        .parse(
          (
            await tx.client.query(
              `SELECT s.id FROM ${knowledgeTable(tx, 'sources')} s JOIN ${knowledgeTable(tx, sourcesTable)} g ON g.source_id=s.id WHERE s.owner_membership_id=$1 OR (s.state<>'removed' AND EXISTS (SELECT 1 FROM ${knowledgeTable(tx, membersTable)} m WHERE m.source_id=s.id AND m.membership_id=$1)) ORDER BY s.id LIMIT 100`,
              [actor.membershipId],
            )
          ).rows,
        );
      return {
        items: await Promise.all(
          rows.map(async r => {
            const s = await source(tx, r.id);
            return toDto(tx, s, s.owner_membership_id === actor.membershipId && s.owner_user_id === actor.userId);
          }),
        ),
      };
    });
  }

  async function dueSources(workspaceId: string, options: { mode: 'read' | 'write'; states: ('active' | 'paused')[] }) {
    const stateFilter =
      options.states.length === 1 ? `s.state='${options.states[0]}'` : `s.state IN ('active','paused')`;
    return runtime.transaction(uuidSchema.parse(workspaceId), commonCompatibility, async raw => {
      const tx = store.bind(raw);
      const due = `FROM ${knowledgeTable(tx, sourcesTable)} g JOIN ${knowledgeTable(tx, 'sources')} s ON s.id=g.source_id
        WHERE ${stateFilter} AND g.lease_token IS NULL AND g.next_attempt_at<=clock_timestamp()`;
      const linked = `(s.state='paused' OR g.failure IS NULL OR g.failure<>ALL($1::text[]))`;
      const check = z
        .object({
          expired: z.boolean(),
          ready: z.boolean(),
          unlinked: z.array(z.object({ source: uuidSchema, owner: uuidSchema })),
        })
        .parse(
          (
            await tx.client.query(
              `SELECT
                EXISTS (SELECT 1 FROM ${knowledgeTable(tx, sourcesTable)} WHERE lease_until<=clock_timestamp()) AS expired,
                EXISTS (SELECT 1 ${due} AND ${linked}) AS ready,
                (SELECT COALESCE(jsonb_agg(jsonb_build_object('source',g.source_id,'owner',s.owner_membership_id)),'[]')
                  ${due} AND NOT ${linked} AND s.owner_membership_id IS NOT NULL) AS unlinked`,
              [unlinkedFailures],
            )
          ).rows[0],
        );
      const owners = new Map(check.unlinked.map(row => [row.source, row.owner]));
      const relinked = owners.size
        ? z
            .array(z.object({ source_id: uuidSchema, membership_id: uuidSchema }))
            .parse(
              (
                await tx.client.query(
                  `SELECT DISTINCT source_id,membership_id FROM ${knowledgeTable(tx, readersTable)}
                    WHERE source_id=ANY($1::uuid[]) AND membership_id=ANY($2::uuid[])`,
                  [[...owners.keys()], [...new Set(owners.values())]],
                )
              ).rows,
            )
            .filter(row => owners.get(row.source_id) === row.membership_id)
            .map(row => row.source_id)
        : [];
      if (!check.expired && !check.ready && !relinked.length) return [];
      await lockAuthorization(tx, options.mode);
      if (check.expired)
        await tx.client.query(
          `UPDATE ${knowledgeTable(tx, sourcesTable)} SET generation=generation+1,lease_token=NULL,lease_until=NULL WHERE lease_until<=clock_timestamp()`,
        );
      const rows = z.array(z.object({ source_id: uuidSchema, generation: z.number() })).parse(
        (
          await tx.client.query(
            `SELECT g.source_id,g.generation ${due} AND (${linked} OR g.source_id=ANY($2::uuid[]))
                ORDER BY g.next_attempt_at,g.source_id LIMIT 20`,
            [unlinkedFailures, relinked],
          )
        ).rows,
      );
      return rows.map(row => ({ workspaceId, sourceId: row.source_id, generation: row.generation }));
    });
  }

  function createReadMethods<
    OriginalKind extends string,
    StatusSchema extends z.ZodType,
    DocumentsSchema extends z.ZodType,
  >({
    originalKind,
    readOriginal,
    readStatus,
    statusSchema,
    documentsSchema,
  }: {
    originalKind: (origin: { provider: string }) => OriginalKind;
    readOriginal: (
      tx: KnowledgeTx,
      revisionId: string,
      origin: { provider: string },
    ) => Promise<{ bytes: Uint8Array; filename: string; mediaType: string }>;
    readStatus: (
      tx: KnowledgeTx,
      doc: KnowledgeDocumentRow,
      revisionId: string,
    ) => Promise<{ parsing: string; failure: string | null; historical?: boolean }>;
    statusSchema: StatusSchema;
    documentsSchema: DocumentsSchema;
  }) {
    async function evidence(workspaceId: string, userId: string, value: unknown) {
      const citation = citationSchema.parse(value);
      return memberRead(workspaceId, userId, async (tx, actor) => {
        const { revision, origin } = await store.eligible(tx, actor, citation);
        const row = z
          .object({ passage: z.string(), heading: z.string(), expires_at: z.date() })
          .parse(
            (
              await tx.client.query(
                `SELECT k.passage,k.heading,e.expires_at FROM ${knowledgeTable(tx, 'chunks')} k JOIN ${knowledgeTable(tx, eligibleTable)} e ON e.document_id=$1 AND e.membership_id=$2 AND e.user_id=$5 WHERE k.publication_id=$3 AND k.ordinal=$4`,
                [citation.documentId, actor.membershipId, citation.publicationId, citation.ordinal, actor.userId],
              )
            ).rows[0],
          );
        await requireExternalProof(tx, actor, citation.documentId);
        return {
          title: revision.title,
          text: row.passage,
          heading: row.heading,
          citation,
          original: { kind: originalKind(origin) },
          validUntil: row.expires_at.toISOString(),
        };
      });
    }

    async function original(workspaceId: string, userId: string, documentId: string, revisionId: string) {
      documentId = uuidSchema.parse(documentId);
      revisionId = uuidSchema.parse(revisionId);
      return memberRead(workspaceId, userId, async (tx, actor) => {
        const doc = await store.document(tx, documentId);
        const origin = await store.source(tx, actor, doc.source_id);
        await requireExternalProof(tx, actor, doc.id);
        if (doc.observed_revision_id !== revisionId) throw new KnowledgeError('superseded');
        const revision = store.revisionRow.parse(
          (await tx.client.query(`SELECT * FROM ${knowledgeTable(tx, 'revisions')} WHERE id=$1`, [revisionId])).rows[0],
        );
        await store.dependencies(tx, actor, revision);
        const result = await readOriginal(tx, revisionId, origin);
        if (
          result.bytes.byteLength !== revision.original.bytes ||
          sha256Digest(result.bytes) !== revision.original.sha256
        )
          throw new KnowledgeError('integrity');
        await requireExternalProof(tx, actor, doc.id);
        return result;
      });
    }

    async function status(workspaceId: string, userId: string, documentId: string): Promise<z.infer<StatusSchema>> {
      documentId = uuidSchema.parse(documentId);
      return memberRead(workspaceId, userId, async (tx, actor) => {
        const doc = await store.document(tx, documentId);
        await store.source(tx, actor, doc.source_id);
        await requireExternalProof(tx, actor, doc.id);
        const revision = store.revisionRow.parse(
          (
            await tx.client.query(`SELECT * FROM ${knowledgeTable(tx, 'revisions')} WHERE id=$1`, [
              doc.observed_revision_id,
            ])
          ).rows[0],
        );
        await store.dependencies(tx, actor, revision);
        const work = await readStatus(tx, doc, revision.id);
        await requireExternalProof(tx, actor, doc.id);
        return statusSchema.parse({
          documentId,
          revisionId: revision.id,
          title: revision.title,
          publicationId: doc.lexical_publication_id,
          ...work,
        });
      });
    }

    async function listDocuments(
      workspaceId: string,
      userId: string,
      sourceId: string,
      cursor?: string,
    ): Promise<z.infer<DocumentsSchema>> {
      sourceId = uuidSchema.parse(sourceId);
      const after = cursor === undefined ? null : uuidSchema.parse(cursor);
      return memberRead(workspaceId, userId, async (tx, actor) => {
        const s = await source(tx, sourceId);
        await store.source(tx, actor, sourceId);
        const rows = z.array(z.object({ id: uuidSchema })).parse(
          (
            await tx.client.query(
              `SELECT d.id FROM ${knowledgeTable(tx, 'documents')} d
        JOIN ${knowledgeTable(tx, eligibleTable)} e ON e.document_id=d.id AND e.membership_id=$2 AND e.user_id=$3
        WHERE d.source_id=$1 AND ($4::uuid IS NULL OR d.id>$4) ORDER BY d.id LIMIT 21`,
              [sourceId, actor.membershipId, actor.userId, after],
            )
          ).rows,
        );
        const items = [];
        for (const row of rows.slice(0, 20)) {
          const doc = await store.document(tx, row.id);
          const revision = store.revisionRow.parse(
            (
              await tx.client.query(`SELECT * FROM ${knowledgeTable(tx, 'revisions')} WHERE id=$1`, [
                doc.observed_revision_id,
              ])
            ).rows[0],
          );
          await store.dependencies(tx, actor, revision);
          const work = await readStatus(tx, doc, revision.id);
          const canRetry =
            s.owner_membership_id === actor.membershipId &&
            s.state === 'active' &&
            work.parsing === 'failed' &&
            work.failure === 'provider';
          items.push({
            documentId: doc.id,
            revisionId: revision.id,
            title: revision.title,
            publicationId: doc.lexical_publication_id,
            ...work,
            canRetry,
          });
        }
        for (const item of items) await requireExternalProof(tx, actor, item.documentId);
        return documentsSchema.parse({
          items,
          nextCursor: rows.length > 20 ? items.at(-1)?.documentId : null,
        });
      });
    }

    return { evidence, original, status, listDocuments };
  }

  return {
    requireExternalSource,
    requireExternalProof,
    authority,
    store,
    transaction,
    memberTransaction,
    memberRead,
    source,
    manager,
    listSources,
    dueSources,
    createReadMethods,
  };
}
