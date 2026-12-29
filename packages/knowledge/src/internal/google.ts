import { randomUUID } from 'node:crypto';
import { assertDefaultSourceEnabled } from './default-source-policy.ts';
import { effectiveSelection, type EngineClock } from './rolling.ts';
import { systemClock } from '../host-ports.ts';
import { z } from 'zod';
import { createGoogleCorpusAdapter } from '../corpus-adapters.ts';
import { AccessDenied, currentMember, denyMcpEgress, uuidSchema, type HumanActor } from '@tulipfarm/access';
import { afterCommit, qualified } from '@tulipfarm/workspace-storage/runtime';
import { trackEvent } from '@tulipfarm/observability';
import {
  GoogleCorpusError,
  googleCorpusBindingSchema,
  googleCorpusSelectionSchema,
  googleCorpusCursorSchema,
  type GoogleCorpusProvider,
  type GoogleCorpusObservation,
  type GoogleCorpusKind,
} from '@tulipfarm/google-workspace/corpus';
import {
  googleKnowledgeConfigureSchema,
  googleKnowledgeManageSchema,
  googleKnowledgeSourceSchema,
  googleKnowledgeWorkSchema,
  googleKnowledgeStatusSchema,
  googleKnowledgeDocumentsSchema,
  type GoogleKnowledgeWork,
} from '../google-contracts.ts';
import { KnowledgeParseError } from '../parser.ts';
import { requeueStoppedSource, stoppedBy, type KnowledgeProcessOptions } from './stopped.ts';
import { parseKnowledgeDocument } from './parse-document.ts';
import { knowledgeLimits, KnowledgeAccountChanged, KnowledgeError, lexicalInput, revisionInput } from './contracts.ts';
import { tracksKnowledgeUsage } from '../storage-ports.ts';
import {
  createProviderKnowledgeCore,
  deterministicUuid as identity,
  failureRetryMs,
  knowledgeTable as table,
  sha256Digest as digest,
  type KnowledgeRuntime as Runtime,
  type KnowledgeTx as Tx,
  itemFault,
  logSyncFailure,
} from './provider-common.ts';
import {
  externalRecognitionDue,
  googleRecognitionDue,
  markRecognitionRetry,
  publicationSeed,
  recognitionFailed,
  recognitionOptions,
  recognitionRefused,
  recordParse,
  type KnowledgeRecognitionAvailability,
  type KnowledgeRecognitionPort,
} from './media.ts';
import { settleKnowledgeAccess } from './access-renewal.ts';

const cursorSchema = z.strictObject({
  phase: z.enum(['listing', 'sweep']),
  page: googleCorpusCursorSchema.nullable(),
  folders: z.array(z.string().max(256)).max(10000),
  visited: z.array(z.string().max(256)).max(10000),
  after: z.string().max(256).nullable(),
  pages: z.number().int().min(0).max(20000),
});
const repeatedLimitRetryMs = 300000;
const mailPagesPerPass = 10;
const initialCursor = () =>
  cursorSchema.parse({ phase: 'listing', page: null, folders: [], visited: [], after: null, pages: 0 });
const sourceSchema = z.object({
  source_id: uuidSchema,
  binding: googleCorpusBindingSchema,
  selection: googleCorpusSelectionSchema,
  title: z.string(),
  fingerprint: z.string(),
  generation: z.number().int(),
  reconciliation: z.number().int(),
  cursor: cursorSchema,
  lease_token: uuidSchema.nullable(),
  lease_until: z.date().nullable(),
  next_attempt_at: z.date(),
  failure: z.string().nullable(),
  sync_state: z.enum(['queued', 'syncing', 'ready', 'failed']),
  owner_membership_id: uuidSchema,
  owner_user_id: z.string(),
  state: z.enum(['active', 'paused', 'removed', 'disconnected']),
  access_epoch: z.number().int(),
});
type Source = z.infer<typeof sourceSchema>;
const unexpectedItemFault = (error: unknown) => !(error instanceof KnowledgeParseError) && itemFault(error);
const denial = (error: unknown) =>
  error instanceof GoogleCorpusError &&
  [
    'forbidden',
    'not-found',
    'outside-selection',
    'restricted',
    'stale-integration',
    'reconnect-required',
    'insufficient-scope',
    'unauthenticated',
  ].includes(error.code);

export function createGoogleKnowledge({
  runtime,
  provider,
  clock = systemClock,
  now = () => clock.now(),
  recognition,
  recognitionAvailable,
}: {
  runtime: Runtime;
  provider: GoogleCorpusProvider;
  recognition?: KnowledgeRecognitionPort;
  recognitionAvailable?: KnowledgeRecognitionAvailability;
} & EngineClock) {
  const corpus = createGoogleCorpusAdapter(provider);
  const {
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
  } = createProviderKnowledgeCore({
    runtime,
    tablePrefix: 'google',
    matchProvider: value => value === 'google',
    sourceSchema,
    normalizeSource: row => ({ ...row, selection: effectiveSelection(row.selection, now()) }),
  });
  async function dto(tx: Tx, s: Source, canManage = true) {
    if (!canManage)
      return googleKnowledgeSourceSchema.parse({
        sourceId: s.source_id,
        title: 'Shared Google source',
        selection: null,
        memberIds: [],
        counts: null,
        canManage: false,
        state: s.state,
        syncState: s.sync_state,
        failure: s.failure ? 'unavailable' : null,
        nextAttemptAt: s.next_attempt_at.toISOString(),
      });
    const members = z
      .array(z.object({ membership_id: uuidSchema }))
      .parse(
        (
          await tx.client.query(
            `SELECT membership_id FROM ${table(tx, 'google_members')} WHERE source_id=$1 ORDER BY membership_id`,
            [s.source_id],
          )
        ).rows,
      );
    const counts = z
      .object({ total: z.number(), ready: z.number(), failed: z.number() })
      .parse(
        (
          await tx.client.query(
            `SELECT count(*)::int AS total,count(d.lexical_publication_id)::int AS ready,count(*) FILTER (WHERE i.failure IS NOT NULL)::int AS failed FROM ${table(tx, 'google_items')} i LEFT JOIN ${table(tx, 'documents')} d ON d.id=i.document_id AND d.tombstoned_at IS NULL WHERE i.source_id=$1`,
            [s.source_id],
          )
        ).rows[0],
      );
    return googleKnowledgeSourceSchema.parse({
      sourceId: s.source_id,
      selection: s.selection,
      memberIds: members.map(m => m.membership_id),
      title: s.title,
      canManage,
      state: s.state,
      syncState: s.sync_state,
      failure: s.failure,
      nextAttemptAt: s.next_attempt_at.toISOString(),
      counts,
    });
  }
  async function discover(workspaceId: string, userId: string, kind: GoogleCorpusKind, cursor?: string) {
    denyMcpEgress();
    await memberRead(workspaceId, userId, async () => undefined);
    return provider.discover(workspaceId, userId, kind, cursor);
  }
  async function configure(workspaceId: string, userId: string, value: unknown) {
    denyMcpEgress();
    const input = googleKnowledgeConfigureSchema.parse(value);
    const actor = await memberRead(workspaceId, userId, async (_tx, a) => a);
    const memberIds = [...new Set([...input.memberIds, actor.membershipId])].sort();
    if (input.selection.kind === 'gmail' && memberIds.some(id => id !== actor.membershipId)) throw new AccessDenied();
    const fingerprint = digest(JSON.stringify({ selection: input.selection, memberIds }));
    const replay = await memberRead(workspaceId, userId, async (tx, human) => {
      if (!(await tx.client.query(`SELECT 1 FROM ${table(tx, 'sources')} WHERE id=$1`, [input.commandId])).rowCount)
        return null;
      const prior = await manager(tx, human, input.commandId);
      if (prior.fingerprint !== fingerprint || prior.state === 'removed') throw new KnowledgeError('conflict');
      return dto(tx, prior);
    });
    if (replay) return replay;
    const inspected = await provider.inspectSelection(workspaceId, userId, input.selection);
    if (input.accountId !== undefined && inspected.binding.accountId !== input.accountId)
      throw new KnowledgeAccountChanged();
    return memberTransaction(
      workspaceId,
      userId,
      async (tx, human) => {
        if (human.membershipId !== actor.membershipId) throw new AccessDenied();
        await assertDefaultSourceEnabled(tx, input.commandId);
        const existing = await tx.client.query(`SELECT 1 FROM ${table(tx, 'sources')} WHERE id=$1`, [input.commandId]);
        if (existing.rowCount) {
          const prior = await manager(tx, human, input.commandId);
          if (prior.fingerprint !== fingerprint || prior.state === 'removed') throw new KnowledgeError('conflict');
          return dto(tx, prior);
        }
        const active = await tx.client.query(
          `SELECT id FROM ${qualified(tx.schema, 'tf_memberships')} WHERE id=ANY($1::uuid[]) AND removed_at IS NULL`,
          [memberIds],
        );
        if (active.rowCount !== memberIds.length) throw new AccessDenied();
        const inserted = await tx.client.query(
          `INSERT INTO ${table(tx, 'sources')} (id,provider,account_namespace,selection,owner_membership_id) VALUES ($1,'google',$2,$3::jsonb::text,$4) ON CONFLICT DO NOTHING`,
          [input.commandId, inspected.binding.accountId, JSON.stringify(input.selection), human.membershipId],
        );
        if (!inserted.rowCount) throw new KnowledgeError('conflict');
        await tx.client.query(
          `INSERT INTO ${table(tx, 'google_sources')} (source_id,binding,selection,title,fingerprint,cursor) VALUES ($1,$2,$3,$4,$5,$6)`,
          [input.commandId, inspected.binding, input.selection, inspected.title, fingerprint, initialCursor()],
        );
        await tx.client.query(
          `INSERT INTO ${table(tx, 'google_members')} (source_id,membership_id) SELECT $1,unnest($2::uuid[])`,
          [input.commandId, memberIds],
        );
        await store.source(tx, human, input.commandId, true);
        afterCommit(tx.client, () =>
          trackEvent('knowledge_source_added', { userId: human.userId, workspaceId }, { provider: 'google' }),
        );
        return dto(tx, await source(tx, input.commandId));
      },
      true,
    );
  }
  function list(workspaceId: string, userId: string) {
    return listSources(workspaceId, userId, dto);
  }
  async function manage(workspaceId: string, userId: string, sourceId: string, value: unknown) {
    denyMcpEgress();
    sourceId = uuidSchema.parse(sourceId);
    const input = googleKnowledgeManageSchema.parse(value);
    const fingerprint = digest(JSON.stringify({ sourceId, ...input }));
    const prior = await memberRead(workspaceId, userId, async (tx, actor) => {
      const s = await manager(tx, actor, sourceId);
      const replay = z
        .object({ fingerprint: z.string() })
        .optional()
        .parse(
          (
            await tx.client.query(`SELECT fingerprint FROM ${table(tx, 'google_commands')} WHERE command_id=$1`, [
              input.commandId,
            ])
          ).rows[0],
        );
      if (!replay) return null;
      if (replay.fingerprint !== fingerprint) throw new KnowledgeError('conflict');
      return dto(tx, s);
    });
    if (prior) return prior;
    const inspected =
      input.action === 'retry'
        ? await memberRead(workspaceId, userId, async (tx, actor) => manager(tx, actor, sourceId)).then(s =>
            provider.inspectSelection(workspaceId, userId, s.selection),
          )
        : null;
    return memberTransaction(
      workspaceId,
      userId,
      async (tx, actor) => {
        const s = await manager(tx, actor, sourceId);
        const replay = z
          .object({ fingerprint: z.string() })
          .optional()
          .parse(
            (
              await tx.client.query(`SELECT fingerprint FROM ${table(tx, 'google_commands')} WHERE command_id=$1`, [
                input.commandId,
              ])
            ).rows[0],
          );
        if (replay) {
          if (replay.fingerprint !== fingerprint) throw new KnowledgeError('conflict');
          return dto(tx, s);
        }
        if (s.state === 'removed') throw new KnowledgeError('conflict');
        if (inspected && inspected.binding.accountId !== s.binding.accountId) throw new AccessDenied();
        const state = input.action === 'remove' ? 'removed' : input.action === 'pause' ? 'paused' : 'active';
        await tx.client.query(
          `UPDATE ${table(tx, 'sources')} SET state=$2,access_epoch=access_epoch+1,removed_at=CASE WHEN $2='removed' THEN clock_timestamp() ELSE NULL END,retain_until=CASE WHEN $2='removed' THEN clock_timestamp()+interval '30 days' ELSE NULL END WHERE id=$1`,
          [sourceId, state],
        );
        if (state === 'removed')
          await tx.client.query(
            `UPDATE ${table(tx, 'documents')} SET tombstoned_at=clock_timestamp(),retain_until=clock_timestamp()+interval '30 days',lexical_publication_id=NULL WHERE source_id=$1`,
            [sourceId],
          );
        await tx.client.query(
          `UPDATE ${table(tx, 'google_sources')} SET generation=generation+1,lease_token=NULL,lease_until=NULL,next_attempt_at=clock_timestamp(),sync_state='queued',failure=NULL WHERE source_id=$1`,
          [sourceId],
        );
        if (inspected) {
          await tx.client.query(`UPDATE ${table(tx, 'google_sources')} SET binding=$2 WHERE source_id=$1`, [
            sourceId,
            inspected.binding,
          ]);
          await store.source(tx, actor, sourceId, true);
        }
        await tx.client.query(`INSERT INTO ${table(tx, 'google_commands')} VALUES ($1,$2,$3)`, [
          input.commandId,
          sourceId,
          fingerprint,
        ]);
        return dto(tx, await source(tx, sourceId));
      },
      true,
    );
  }
  async function invalidate(tx: Tx, documentId: string, membershipId?: string) {
    await tx.client.query(
      `INSERT INTO ${table(tx, 'google_proof_fences')} (document_id,membership_id,generation)
      SELECT d.id,m.membership_id,1 FROM ${table(tx, 'documents')} d JOIN ${table(tx, 'google_members')} m ON m.source_id=d.source_id
      WHERE d.id=$1 AND ($2::uuid IS NULL OR m.membership_id=$2)
      ON CONFLICT(document_id,membership_id) DO UPDATE SET generation=${table(tx, 'google_proof_fences')}.generation+1`,
      [documentId, membershipId ?? null],
    );
    await tx.client.query(
      `DELETE FROM ${table(tx, 'access_proofs')} WHERE document_id=$1${membershipId ? ' AND membership_id=$2' : ''}`,
      [documentId, ...(membershipId ? [membershipId] : [])],
    );
  }
  async function clear(tx: Tx, documentId: string, tombstone = false) {
    await tx.client.query(
      `UPDATE ${table(tx, 'documents')} SET lexical_publication_id=NULL${tombstone ? ",tombstoned_at=clock_timestamp(),retain_until=clock_timestamp()+interval '30 days'" : ''} WHERE id=$1`,
      [documentId],
    );
    await invalidate(tx, documentId);
  }
  async function proof(workspaceId: string, actor: HumanActor, sourceId: string, documentId: string, nativeId: string) {
    const captured = await memberTransaction(
      workspaceId,
      actor.userId,
      async (tx, human) => {
        if (human.membershipId !== actor.membershipId) throw new AccessDenied();
        const s = await source(tx, sourceId);
        await store.source(tx, human, sourceId);
        const row = z
          .object({
            integration_id: uuidSchema,
            account_id: z.string(),
            generation: z.number(),
            scopes: z.array(z.string()),
          })
          .parse(
            (
              await tx.client.query(
                `SELECT * FROM ${table(tx, 'google_readers')} WHERE source_id=$1 AND membership_id=$2`,
                [sourceId, human.membershipId],
              )
            ).rows[0],
          );
        const allowed =
          s.selection.kind === 'gmail'
            ? [
                'https://www.googleapis.com/auth/gmail.readonly',
                'https://www.googleapis.com/auth/gmail.modify',
                'https://mail.google.com/',
              ]
            : ['https://www.googleapis.com/auth/drive.readonly', 'https://www.googleapis.com/auth/drive'];
        const binding = googleCorpusBindingSchema.parse({
          integrationId: row.integration_id,
          accountId: row.account_id,
          generation: row.generation,
          requiredScopes: [allowed.find(scope => row.scopes.includes(scope))],
        });
        await tx.client.query(
          `INSERT INTO ${table(tx, 'google_proof_fences')} (document_id,membership_id) VALUES ($1,$2) ON CONFLICT DO NOTHING`,
          [documentId, human.membershipId],
        );
        const fence = z
          .object({ generation: z.string(), checked_at: z.date() })
          .parse(
            (
              await tx.client.query(
                `SELECT generation,clock_timestamp() AS checked_at FROM ${table(tx, 'google_proof_fences')} WHERE document_id=$1 AND membership_id=$2`,
                [documentId, human.membershipId],
              )
            ).rows[0],
          );
        return { s, binding, fence: fence.generation, checkedAt: fence.checked_at };
      },
      false,
    );
    let observed: GoogleCorpusObservation;
    try {
      observed = await corpus.permissions(workspaceId, actor.userId, captured.binding, captured.s.selection, nativeId);
    } catch (error) {
      if (denial(error))
        await transaction(workspaceId, 'read', async tx => {
          const manager = actor.membershipId === captured.s.owner_membership_id;
          await invalidate(tx, documentId, manager ? undefined : actor.membershipId);
          if (manager && error instanceof GoogleCorpusError && ['not-found', 'outside-selection'].includes(error.code))
            await clear(tx, documentId, true);
        });
      throw error;
    }
    return memberTransaction(
      workspaceId,
      actor.userId,
      async (tx, human) => {
        const s = await source(tx, sourceId);
        await store.source(tx, human, sourceId);
        if (s.generation !== captured.s.generation || s.access_epoch !== captured.s.access_epoch)
          throw new KnowledgeError('superseded');
        const current = await tx.client.query(
          `SELECT 1 FROM ${table(tx, 'google_readers')} WHERE source_id=$1 AND membership_id=$2 AND integration_id=$3 AND account_id=$4 AND generation=$5 AND scopes @> $6::text[]`,
          [
            sourceId,
            human.membershipId,
            captured.binding.integrationId,
            captured.binding.accountId,
            captured.binding.generation,
            captured.binding.requiredScopes,
          ],
        );
        if (!current.rowCount) throw new AccessDenied();
        const checked = captured.checkedAt;
        const now = z
          .object({ now: z.date() })
          .parse((await tx.client.query('SELECT clock_timestamp() AS now')).rows[0]).now;
        if (checked.getTime() + 300000 <= now.getTime()) throw new KnowledgeError('permission-expired');
        const advanced = await tx.client.query(
          `UPDATE ${table(tx, 'google_proof_fences')} SET observed_at=$4 WHERE document_id=$1 AND membership_id=$2 AND generation=$3 AND (observed_at IS NULL OR observed_at<=$4)`,
          [documentId, human.membershipId, captured.fence, checked],
        );
        if (!advanced.rowCount) throw new KnowledgeError('superseded');
        const revision = z
          .object({ source_revision: z.string() })
          .optional()
          .parse(
            (
              await tx.client.query(
                `SELECT r.source_revision FROM ${table(tx, 'documents')} d JOIN ${table(tx, 'revisions')} r ON r.id=d.observed_revision_id WHERE d.id=$1`,
                [documentId],
              )
            ).rows[0],
          );
        if (revision && revision.source_revision !== observed.sourceRevision) {
          await clear(tx, documentId);
          return false;
        }
        await tx.client.query(
          `INSERT INTO ${table(tx, 'access_proofs')} AS proof (id,document_id,membership_id,access_epoch,principal,acl_version,membership_version,acl_checked_at,membership_checked_at,expires_at) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$8,$9) ON CONFLICT(document_id,membership_id) DO UPDATE SET id=EXCLUDED.id,access_epoch=EXCLUDED.access_epoch,principal=EXCLUDED.principal,acl_version=EXCLUDED.acl_version,membership_version=EXCLUDED.membership_version,acl_checked_at=EXCLUDED.acl_checked_at,membership_checked_at=EXCLUDED.membership_checked_at,expires_at=EXCLUDED.expires_at WHERE (proof.access_epoch,proof.principal,proof.acl_version,proof.membership_version,proof.acl_checked_at,proof.membership_checked_at,proof.expires_at) IS DISTINCT FROM (EXCLUDED.access_epoch,EXCLUDED.principal,EXCLUDED.acl_version,EXCLUDED.membership_version,EXCLUDED.acl_checked_at,EXCLUDED.membership_checked_at,EXCLUDED.expires_at)`,
          [
            randomUUID(),
            documentId,
            human.membershipId,
            s.access_epoch,
            captured.binding.accountId,
            observed.sourceRevision,
            String(captured.binding.generation),
            checked,
            new Date(checked.getTime() + 300000),
          ],
        );
        await tx.client.query(
          `INSERT INTO ${table(tx, 'google_proof_bindings')} VALUES ($1,$2,$3) ON CONFLICT(document_id,membership_id) DO UPDATE SET binding=EXCLUDED.binding`,
          [documentId, human.membershipId, captured.binding],
        );
        return true;
      },
      false,
    );
  }
  async function renewAccess(
    workspaceId: string,
    actor: HumanActor,
    sourceId: string,
    target: { documentId: string; key: string },
  ) {
    denyMcpEgress();
    return settleKnowledgeAccess(() => proof(workspaceId, actor, sourceId, target.documentId, target.key), denial);
  }
  async function renew(workspaceId: string, userId: string, sourceId: string, staleOnly: boolean) {
    denyMcpEgress();
    sourceId = uuidSchema.parse(sourceId);
    const captured = await memberTransaction(
      workspaceId,
      userId,
      async (tx, actor) => {
        const s = await source(tx, sourceId);
        await store.source(tx, actor, sourceId);
        await tx.client.query(
          `INSERT INTO ${table(tx, 'google_refresh')} (source_id,membership_id) VALUES ($1,$2) ON CONFLICT DO NOTHING`,
          [sourceId, actor.membershipId],
        );
        const rows = z.array(z.object({ id: uuidSchema, native_id: z.string() })).parse(
          (
            await tx.client.query(
              `SELECT d.id,d.native_id FROM ${table(tx, 'documents')} d
                  JOIN ${table(tx, 'google_refresh')} f ON f.source_id=d.source_id AND f.membership_id=$2
                  LEFT JOIN ${table(tx, 'access_proofs')} p ON p.document_id=d.id AND p.membership_id=$2 AND p.access_epoch=$4
                  WHERE d.source_id=$1 AND d.tombstoned_at IS NULL AND ($3 OR f.after_id IS NULL OR d.id>f.after_id) AND f.next_attempt_at<=clock_timestamp()
                    AND (NOT $3 OR p.expires_at IS NULL OR p.expires_at<clock_timestamp()+interval '2 minutes')
                  ORDER BY CASE WHEN $3 AND f.after_id IS NOT NULL AND d.id<=f.after_id THEN 1 ELSE 0 END, d.id LIMIT 20`,
              [sourceId, actor.membershipId, staleOnly, s.access_epoch],
            )
          ).rows,
        );
        return { actor, rows };
      },
      false,
    );
    let refreshed = 0,
      unavailable = 0;
    for (const row of captured.rows) {
      try {
        if (await proof(workspaceId, captured.actor, sourceId, row.id, row.native_id)) refreshed++;
        else unavailable++;
      } catch (error) {
        if (
          !(error instanceof GoogleCorpusError) &&
          !(error instanceof AccessDenied) &&
          !(error instanceof KnowledgeError)
        )
          throw error;
        unavailable++;
        if (error instanceof GoogleCorpusError && error.code === 'rate-limited') {
          await transaction(workspaceId, 'read', tx =>
            tx.client.query(
              `UPDATE ${table(tx, 'google_refresh')} SET next_attempt_at=clock_timestamp()+$3::double precision*interval '1 millisecond' WHERE source_id=$1 AND membership_id=$2`,
              [
                sourceId,
                captured.actor.membershipId,
                staleOnly
                  ? Math.max(repeatedLimitRetryMs, error.retryAfterMs ?? 0) + 60000
                  : Math.max(30000, error.retryAfterMs ?? 0),
              ],
            ),
          );
          return { refreshed, unavailable, bounded: true, limited: error };
        }
      }
    }
    if (captured.rows.length || !staleOnly)
      await transaction(workspaceId, 'read', tx =>
        tx.client.query(
          `UPDATE ${table(tx, 'google_refresh')} SET after_id=$3 WHERE source_id=$1 AND membership_id=$2`,
          [
            sourceId,
            captured.actor.membershipId,
            staleOnly
              ? (captured.rows.at(-1)?.id ?? null)
              : captured.rows.length === 20
                ? captured.rows.at(-1)?.id
                : null,
          ],
        ),
      );
    return { refreshed, unavailable, bounded: true };
  }
  async function refresh(workspaceId: string, userId: string, sourceId: string) {
    const { refreshed, unavailable, bounded } = await renew(workspaceId, userId, sourceId, false);
    return { refreshed, unavailable, bounded };
  }
  function due(workspaceId: string): Promise<GoogleKnowledgeWork[]> {
    return dueSources(workspaceId, { mode: 'read', states: ['active'] });
  }
  async function fenced<T>(
    work: GoogleKnowledgeWork,
    token: string,
    operation: (tx: Tx, s: Source, actor: HumanActor) => Promise<T>,
  ) {
    return transaction(work.workspaceId, 'read', async tx => {
      const owned = await tx.client.query(
        `SELECT 1 FROM ${table(tx, 'google_sources')} WHERE source_id=$1 AND generation=$2 AND lease_token=$3 AND lease_until>clock_timestamp() FOR NO KEY UPDATE`,
        [work.sourceId, work.generation, token],
      );
      const s = await source(tx, work.sourceId);
      if (!owned.rowCount || s.state !== 'active') throw new KnowledgeError('superseded');
      const actor: HumanActor = { kind: 'human', membershipId: s.owner_membership_id, userId: s.owner_user_id };
      await currentMember(tx, actor);
      await store.source(tx, actor, s.source_id, true);
      return operation(tx, s, actor);
    });
  }
  async function ingest(
    work: GoogleKnowledgeWork,
    token: string,
    s: Source,
    item: GoogleCorpusObservation,
    signal: AbortSignal | undefined,
  ) {
    signal?.throwIfAborted();
    const documentId = identity(`${s.source_id}:${s.binding.accountId}:${item.nativeId}`);
    await fenced(work, token, async tx => {
      const prior = z
        .object({ source_revision: z.string() })
        .optional()
        .parse(
          (
            await tx.client.query(
              `SELECT source_revision FROM ${table(tx, 'google_items')} WHERE source_id=$1 AND native_id=$2`,
              [s.source_id, item.nativeId],
            )
          ).rows[0],
        );
      if (!prior) {
        const count = z
          .object({ n: z.number() })
          .parse((await tx.client.query(`SELECT count(*)::int AS n FROM ${table(tx, 'google_items')}`)).rows[0]).n;
        if (count >= 20000) throw new KnowledgeError('quota');
      }
      if (prior && (prior.source_revision !== item.sourceRevision || item.coverage !== 'supported'))
        await clear(tx, documentId);
      await tx.client.query(
        `INSERT INTO ${table(tx, 'google_items')} (source_id,native_id,source_revision,seen_generation,failure) VALUES ($1,$2,$3,$4,$5) ON CONFLICT(source_id,native_id) DO UPDATE SET source_revision=EXCLUDED.source_revision,seen_generation=EXCLUDED.seen_generation,failure=CASE WHEN ${table(tx, 'google_items')}.source_revision=EXCLUDED.source_revision AND EXCLUDED.failure IS NULL THEN ${table(tx, 'google_items')}.failure ELSE EXCLUDED.failure END`,
        [
          s.source_id,
          item.nativeId,
          item.sourceRevision,
          s.reconciliation,
          item.coverage === 'supported' || item.kind === 'folder' ? null : item.coverage,
        ],
      );
    });
    if (item.coverage !== 'supported' || item.kind === 'folder') return;
    const previous = await fenced(work, token, async tx =>
      z
        .object({ id: uuidSchema, source_revision: z.string(), lexical_publication_id: uuidSchema.nullable() })
        .optional()
        .parse(
          (
            await tx.client.query(
              `SELECT r.id,r.source_revision,d.lexical_publication_id FROM ${table(tx, 'documents')} d JOIN ${table(tx, 'revisions')} r ON r.id=d.observed_revision_id WHERE d.id=$1 AND d.tombstoned_at IS NULL`,
              [documentId],
            )
          ).rows[0],
        ),
    );
    const actor: HumanActor = { kind: 'human', userId: s.owner_user_id, membershipId: s.owner_membership_id };
    const reparse =
      previous?.source_revision === item.sourceRevision &&
      recognition !== undefined &&
      (await fenced(work, token, tx => externalRecognitionDue(tx, previous.id))) &&
      (recognitionAvailable ? await recognitionAvailable(work.workspaceId) : true);
    const confirm = async () => {
      try {
        await proof(work.workspaceId, actor, s.source_id, documentId, item.nativeId);
      } catch (error) {
        const gone = error instanceof GoogleCorpusError && ['not-found', 'outside-selection'].includes(error.code);
        if (stoppedBy(signal, error) || (!gone && (error instanceof GoogleCorpusError || !itemFault(error))))
          throw error;
        await recordFailure(work, token, s, documentId, item.nativeId, error);
      }
    };
    if (reparse && previous)
      await fenced(work, token, async tx => {
        await markRecognitionRetry(tx, previous.id);
        await tx.client.query(
          `UPDATE ${table(tx, 'work')} SET parsing='queued',failure=NULL WHERE revision_id=$1 AND (parsing='ocr-unavailable' OR (parsing='failed' AND failure='credits'))`,
          [previous.id],
        );
      });
    if (!reparse && previous?.source_revision === item.sourceRevision && previous.lexical_publication_id) {
      await confirm();
      return;
    }
    if (!reparse && previous?.source_revision === item.sourceRevision) {
      const terminal = await fenced(
        work,
        token,
        async tx =>
          (
            await tx.client.query(
              `SELECT 1 FROM ${table(tx, 'work')} WHERE revision_id=$1 AND (parsing='ocr-unavailable' OR (parsing='failed' AND failure<>'provider'))`,
              [previous.id],
            )
          ).rowCount,
      );
      if (terminal) {
        await confirm();
        return;
      }
    }
    try {
      const read = await corpus.fetch(work.workspaceId, s.owner_user_id, s.binding, s.selection, item.nativeId);
      if (read.sourceRevision !== item.sourceRevision) throw new GoogleCorpusError('source-changed');
      if (read.title.length > 512) throw new KnowledgeError('quota');
      const revisionId = identity(`${documentId}:${read.sourceRevision}`);
      await fenced(work, token, async (tx, _s, human) => {
        const prior = z
          .object({ observed_revision_id: uuidSchema.nullable() })
          .optional()
          .parse(
            (
              await tx.client.query(`SELECT observed_revision_id FROM ${table(tx, 'documents')} WHERE id=$1`, [
                documentId,
              ])
            ).rows[0],
          );
        await tx.client.query(`UPDATE ${table(tx, 'documents')} SET tombstoned_at=NULL,retain_until=NULL WHERE id=$1`, [
          documentId,
        ]);
        const exists = await tx.client.query(`SELECT 1 FROM ${table(tx, 'google_originals')} WHERE revision_id=$1`, [
          revisionId,
        ]);
        if (!exists.rowCount) {
          await store.observe(
            tx,
            human,
            revisionInput.parse({
              id: revisionId,
              documentId,
              sourceId: s.source_id,
              nativeId: item.nativeId,
              expectedRevisionId: prior?.observed_revision_id ?? null,
              sourceRevision: read.sourceRevision,
              title: read.title,
              canonicalUrl: read.canonicalURL,
              original: { kind: 'object', key: revisionId, bytes: read.bytes.byteLength, sha256: digest(read.bytes) },
              parserProfile: {
                id: 'google-native-v1',
                engine: 'provider',
                version: '1',
                normalization: 'pending',
                ocr: 'disabled',
              },
              sources: [],
            }),
          );
          if (
            read.normalizedContent !== null &&
            Buffer.byteLength(read.normalizedContent) > knowledgeLimits.normalizedBytes
          )
            throw new KnowledgeError('quota');
          const total = z.object({ bytes: z.coerce.number() }).parse(
            (
              await tx.client.query(
                tracksKnowledgeUsage(tx)
                  ? `SELECT bytes FROM ${table(tx, 'usage')} WHERE id=1`
                  : `SELECT
            (SELECT COALESCE(sum(original_bytes),0) FROM ${table(tx, 'revisions')})+
            (SELECT COALESCE(sum(octet_length(normalized_content)),0) FROM ${table(tx, 'google_originals')})+
            (SELECT COALESCE(sum(octet_length(markdown)),0) FROM ${table(tx, 'publications')})+
            (SELECT COALESCE(sum(octet_length(passage)+octet_length(heading)),0) FROM ${table(tx, 'chunks')}) AS bytes`,
              )
            ).rows[0],
          ).bytes;
          if (
            total + (read.normalizedContent ? Buffer.byteLength(read.normalizedContent) : 0) >
            knowledgeLimits.retainedBytes
          )
            throw new KnowledgeError('quota');
          await tx.client.query(`INSERT INTO ${table(tx, 'google_originals')} VALUES ($1,$2,$3,$4,$5)`, [
            revisionId,
            read.bytes,
            read.filename,
            read.mediaType,
            read.normalizedContent,
          ]);
        } else if (prior?.observed_revision_id !== revisionId)
          await tx.client.query(
            `UPDATE ${table(tx, 'documents')} SET observed_revision_id=$2,lexical_publication_id=NULL WHERE id=$1`,
            [documentId, revisionId],
          );
        await tx.client.query(
          `UPDATE ${table(tx, 'google_items')} SET document_id=$3 WHERE source_id=$1 AND native_id=$2`,
          [s.source_id, item.nativeId, documentId],
        );
      });
      if (!(await proof(work.workspaceId, actor, s.source_id, documentId, item.nativeId)))
        throw new GoogleCorpusError('source-changed');
      await publishStored(work, token, s, documentId, revisionId, item.nativeId, signal);
    } catch (error) {
      if (stoppedBy(signal, error)) throw error;
      await recordFailure(work, token, s, documentId, item.nativeId, error);
    }
  }
  async function publishStored(
    work: GoogleKnowledgeWork,
    token: string,
    s: Source,
    documentId: string,
    revisionId: string,
    nativeId: string,
    signal: AbortSignal | undefined,
  ) {
    const content = await fenced(work, token, async tx =>
      z
        .object({
          bytes: z.instanceof(Uint8Array),
          filename: z.string(),
          media_type: z.string(),
          normalized_content: z.string().nullable(),
        })
        .parse(
          (await tx.client.query(`SELECT * FROM ${table(tx, 'google_originals')} WHERE revision_id=$1`, [revisionId]))
            .rows[0],
        ),
    );
    const original = await fenced(
      work,
      token,
      async tx =>
        store.revisionRow.parse(
          (await tx.client.query(`SELECT * FROM ${table(tx, 'revisions')} WHERE id=$1`, [revisionId])).rows[0],
        ).original,
    );
    if (content.bytes.byteLength !== original.bytes || digest(content.bytes) !== original.sha256)
      throw new KnowledgeError('integrity');
    const parsed = await parseKnowledgeDocument(
      content.normalized_content === null
        ? { bytes: content.bytes, filename: content.filename, mediaType: content.media_type }
        : { bytes: Buffer.from(content.normalized_content), filename: 'message.md', mediaType: 'text/markdown' },
      await recognitionOptions(runtime, recognition, {
        workspaceId: work.workspaceId,
        sourceId: s.source_id,
        documentId,
        revisionId,
        membershipId: s.owner_membership_id,
        ...(signal ? { signal } : {}),
      }),
    );
    await fenced(work, token, async (tx, _s, human) => {
      const publicationId = identity(publicationSeed('google-', revisionId, parsed));
      await store.publish(
        tx,
        human,
        lexicalInput.parse({
          id: publicationId,
          documentId,
          revisionId,
          markdown: parsed.markdown,
          pages: parsed.pages,
          tokens: parsed.tokens,
          chunks: parsed.chunks,
        }),
        { filename: content.filename },
      );
      await recordParse(tx, publicationId, parsed);
      await tx.client.query(
        `UPDATE ${table(tx, 'google_items')} SET failure=NULL WHERE source_id=$1 AND native_id=$2`,
        [s.source_id, nativeId],
      );
    });
  }
  async function recordFailure(
    work: GoogleKnowledgeWork,
    token: string,
    s: Source,
    documentId: string,
    nativeId: string,
    error: unknown,
  ) {
    if (error instanceof KnowledgeError && error.code === 'superseded') throw error;
    const faulty = error instanceof GoogleCorpusError ? error.code === 'invalid-response' : unexpectedItemFault(error);
    if (faulty) logSyncFailure('google', 'item', error);
    await fenced(work, token, async tx => {
      if (denial(error)) {
        await invalidate(tx, documentId);
        if (error instanceof GoogleCorpusError && ['not-found', 'outside-selection'].includes(error.code))
          await clear(tx, documentId, true);
      }
      const failure = recognitionFailed(error)
        ? 'provider'
        : recognitionRefused(error)
          ? 'credits'
          : error instanceof KnowledgeParseError
            ? error.failure
            : error instanceof KnowledgeError && error.code === 'quota'
              ? 'resource-limited'
              : error instanceof GoogleCorpusError
                ? error.code
                : 'provider';
      await tx.client.query(`UPDATE ${table(tx, 'google_items')} SET failure=$3 WHERE source_id=$1 AND native_id=$2`, [
        s.source_id,
        nativeId,
        failure,
      ]);
      await tx.client.query(
        `UPDATE ${table(tx, 'work')} w SET parsing=$2,failure=$3 FROM ${table(tx, 'documents')} d WHERE d.id=$1 AND w.revision_id=d.observed_revision_id AND d.lexical_publication_id IS NULL`,
        [
          documentId,
          failure === 'ocr-required' ? 'ocr-unavailable' : 'failed',
          failure === 'credits'
            ? 'credits'
            : error instanceof KnowledgeParseError && !recognitionFailed(error)
              ? error.failure
              : failure === 'resource-limited'
                ? 'resource-limited'
                : 'provider',
        ],
      );
    });
    if (
      !faulty &&
      !(error instanceof KnowledgeParseError) &&
      !(error instanceof KnowledgeError && error.code === 'quota') &&
      !(
        error instanceof GoogleCorpusError &&
        [
          'unsupported',
          'restricted',
          'resource-key-required',
          'attachments-unsupported',
          'mime-unsupported',
          'not-found',
          'outside-selection',
          'response-too-large',
        ].includes(error.code)
      )
    )
      throw error;
  }
  async function recognizeWaiting(
    work: GoogleKnowledgeWork,
    token: string,
    s: Source,
    signal: AbortSignal | undefined,
  ) {
    signal?.throwIfAborted();
    if (!recognition || (recognitionAvailable && !(await recognitionAvailable(work.workspaceId)))) return;
    const waiting = await fenced(work, token, tx => googleRecognitionDue(tx, s.source_id));
    if (!waiting) return;
    const actor: HumanActor = { kind: 'human', userId: s.owner_user_id, membershipId: s.owner_membership_id };
    await fenced(work, token, async tx => {
      await markRecognitionRetry(tx, waiting.revisionId);
      await tx.client.query(
        `UPDATE ${table(tx, 'work')} SET parsing='queued',failure=NULL WHERE revision_id=$1 AND (parsing='ocr-unavailable' OR (parsing='failed' AND failure='credits'))`,
        [waiting.revisionId],
      );
    });
    try {
      if (!(await proof(work.workspaceId, actor, s.source_id, waiting.documentId, waiting.nativeId)))
        throw new GoogleCorpusError('source-changed');
      await publishStored(work, token, s, waiting.documentId, waiting.revisionId, waiting.nativeId, signal);
    } catch (error) {
      if (stoppedBy(signal, error)) throw error;
      await recordFailure(work, token, s, waiting.documentId, waiting.nativeId, error);
    }
  }
  async function process(
    value: GoogleKnowledgeWork,
    { signal }: KnowledgeProcessOptions = {},
  ): Promise<{ disposition: 'ready' | 'retry' | 'stale' | 'busy' }> {
    denyMcpEgress();
    const work = googleKnowledgeWorkSchema.parse(value);
    const token = randomUUID();
    const claim = await transaction(work.workspaceId, 'read', async tx => {
      const s = await source(tx, work.sourceId);
      if (s.generation !== work.generation || s.state !== 'active') return 'stale';
      if (s.lease_token) return 'busy';
      if (s.next_attempt_at.getTime() > clock.now()) return 'busy';
      const claimed = await tx.client.query(
        `UPDATE ${table(tx, 'google_sources')} SET lease_token=$2,lease_until=clock_timestamp()+interval '15 minutes',sync_state='syncing' WHERE source_id=$1 AND generation=$3 AND lease_token IS NULL`,
        [s.source_id, token, work.generation],
      );
      return claimed.rowCount ? s : 'busy';
    });
    if (typeof claim === 'string') return { disposition: claim };
    try {
      await fenced(work, token, async () => undefined);
      const { limited } = await renew(work.workspaceId, claim.owner_user_id, claim.source_id, true);
      if (limited) throw limited;
      await recognizeWaiting(work, token, claim, signal);
      const cursor = claim.cursor;
      const saveCursor = () =>
        fenced(work, token, tx =>
          tx.client.query(`UPDATE ${table(tx, 'google_sources')} SET cursor=$2,failure=NULL WHERE source_id=$1`, [
            claim.source_id,
            cursorSchema.parse(cursor),
          ]),
        );
      if (cursor.phase === 'listing') {
        const pages = claim.selection.kind === 'gmail' ? mailPagesPerPass : 1;
        for (let listed = 0; listed < pages && cursor.phase === 'listing'; listed++) {
          if (listed) await saveCursor();
          if (cursor.pages >= 20000) throw new KnowledgeError('quota');
          cursor.pages++;
          const queuedFolder =
            claim.selection.kind === 'drive-folder' &&
            cursor.page?.folderId &&
            cursor.page.folderId !== claim.selection.folderId
              ? cursor.page.folderId
              : null;
          let page;
          try {
            page = await corpus.discover(
              work.workspaceId,
              claim.owner_user_id,
              claim.binding,
              claim.selection,
              cursor.page,
            );
          } catch (error) {
            if (
              !queuedFolder ||
              !(error instanceof GoogleCorpusError) ||
              !['not-found', 'outside-selection'].includes(error.code)
            )
              throw error;
            page = { observations: [], nextCursor: null };
          }
          for (const item of page.observations) {
            await ingest(work, token, claim, item, signal);
            if (
              claim.selection.kind === 'drive-folder' &&
              item.kind === 'folder' &&
              !cursor.visited.includes(item.nativeId) &&
              !cursor.folders.includes(item.nativeId)
            )
              cursor.folders.push(item.nativeId);
          }
          if (page.nextCursor) cursor.page = page.nextCursor;
          else {
            if (cursor.page?.folderId) cursor.visited.push(cursor.page.folderId);
            const next = cursor.folders.shift();
            if (next) cursor.page = { pageToken: null, folderId: next };
            else {
              cursor.phase = 'sweep';
              cursor.page = null;
            }
          }
        }
      } else {
        const rows = await fenced(work, token, async tx =>
          z
            .array(z.object({ native_id: z.string(), document_id: uuidSchema.nullable() }))
            .parse(
              (
                await tx.client.query(
                  `SELECT native_id,document_id FROM ${table(tx, 'google_items')} WHERE source_id=$1 AND seen_generation<>$2 AND ($3::text IS NULL OR native_id>$3) ORDER BY native_id LIMIT 20`,
                  [claim.source_id, claim.reconciliation, cursor.after],
                )
              ).rows,
            ),
        );
        for (const row of rows) {
          try {
            const observed = await corpus.permissions(
              work.workspaceId,
              claim.owner_user_id,
              claim.binding,
              claim.selection,
              row.native_id,
            );
            await ingest(work, token, claim, observed, signal);
          } catch (error) {
            if (
              !(error instanceof GoogleCorpusError) ||
              !['not-found', 'outside-selection', 'unsupported'].includes(error.code)
            )
              throw error;
            const documentId = row.document_id;
            if (documentId && error.code !== 'unsupported')
              await fenced(work, token, tx => clear(tx, documentId, true));
          }
          cursor.after = row.native_id;
        }
        if (rows.length < 20) {
          await fenced(work, token, async tx => {
            await tx.client.query(
              `UPDATE ${table(tx, 'google_sources')} SET cursor=$2,reconciliation=reconciliation+1,generation=generation+1,lease_token=NULL,lease_until=NULL,sync_state='ready',failure=NULL,next_attempt_at=clock_timestamp()+interval '10 minutes' WHERE source_id=$1`,
              [claim.source_id, initialCursor()],
            );
          });
          return { disposition: 'ready' };
        }
      }
      cursorSchema.parse(cursor);
      await fenced(work, token, async tx => {
        await tx.client.query(
          `UPDATE ${table(tx, 'google_sources')} SET cursor=$2,generation=generation+1,lease_token=NULL,lease_until=NULL,next_attempt_at=clock_timestamp(),failure=NULL WHERE source_id=$1`,
          [claim.source_id, cursor],
        );
      });
      return { disposition: 'retry' };
    } catch (error) {
      if (stoppedBy(signal, error))
        return transaction(work.workspaceId, 'read', tx => requeueStoppedSource(tx, 'google', work, token));
      if (!(error instanceof GoogleCorpusError || error instanceof KnowledgeError || error instanceof AccessDenied))
        logSyncFailure('google', 'source', error);
      return transaction(work.workspaceId, 'read', async tx => {
        const current = await source(tx, work.sourceId);
        if (current.generation !== work.generation || current.lease_token !== token) return { disposition: 'stale' };
        const failure =
          error instanceof GoogleCorpusError || error instanceof KnowledgeError
            ? error.code
            : error instanceof AccessDenied
              ? 'not-linked'
              : 'provider';
        const invalidCursor = failure === 'invalid-cursor';
        const updated = await tx.client.query(
          `UPDATE ${table(tx, 'google_sources')} SET generation=generation+1,lease_token=NULL,lease_until=NULL,sync_state='failed',failure=$2,next_attempt_at=clock_timestamp()+$3::double precision*interval '1 millisecond',cursor=CASE WHEN $4 THEN $5::jsonb ELSE cursor END,reconciliation=reconciliation+CASE WHEN $4 THEN 1 ELSE 0 END WHERE source_id=$1 AND generation=$6 AND lease_token=$7`,
          [
            work.sourceId,
            failure,
            Math.max(
              failure === 'rate-limited' && current.failure === 'rate-limited' ? repeatedLimitRetryMs : 0,
              failureRetryMs(
                current.failure,
                failure,
                error instanceof GoogleCorpusError ? error.retryAfterMs : undefined,
              ),
            ),
            invalidCursor,
            initialCursor(),
            work.generation,
            token,
          ],
        );
        if (!updated.rowCount) return { disposition: 'stale' };
        if (denial(error))
          await tx.client.query(`UPDATE ${table(tx, 'sources')} SET access_epoch=access_epoch+1 WHERE id=$1`, [
            work.sourceId,
          ]);
        return { disposition: 'retry' };
      });
    }
  }
  const { evidence, original, status, listDocuments } = createReadMethods({
    originalKind: () => 'google' as const,
    readOriginal: async (tx, revisionId) => {
      const row = z
        .object({ bytes: z.instanceof(Uint8Array), filename: z.string(), media_type: z.string() })
        .parse(
          (await tx.client.query(`SELECT * FROM ${table(tx, 'google_originals')} WHERE revision_id=$1`, [revisionId]))
            .rows[0],
        );
      return { bytes: row.bytes, filename: row.filename, mediaType: row.media_type };
    },
    readStatus: async (tx, _doc, revisionId) =>
      z
        .object({ parsing: z.string(), failure: z.string().nullable() })
        .parse(
          (await tx.client.query(`SELECT * FROM ${table(tx, 'work')} WHERE revision_id=$1`, [revisionId])).rows[0],
        ),
    statusSchema: googleKnowledgeStatusSchema,
    documentsSchema: googleKnowledgeDocumentsSchema,
  });
  return {
    discover,
    configure,
    list,
    listDocuments,
    manage,
    due,
    process,
    evidence,
    original,
    refresh,
    renewAccess,
    status,
    authority,
  };
}
export type GoogleKnowledge = ReturnType<typeof createGoogleKnowledge>;
