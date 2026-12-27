import { z } from 'zod';
import {
  AccessDenied,
  canAccessTable,
  lockAuthorization,
  protectedSourceClosure,
  requireNoMcpDerived,
  sourceDependenciesSchema,
  type Actor,
  type HumanActor,
  type SourceDependency,
} from '@tulipfarm/access';
import { requireDraftSources } from './draft-sources.ts';
import { relation, type AgentTransaction } from './store.ts';
import type { ImportReference } from '@tulipfarm/tables/imports';

export async function requireTableSources(
  tx: AgentTransaction,
  actor: HumanActor,
  sources: readonly SourceDependency[],
) {
  return checkTableSources(tx, actor, sources, false);
}

export async function readTableSources(tx: AgentTransaction, actor: HumanActor, sources: readonly SourceDependency[]) {
  return checkTableSources(tx, actor, sources, true);
}

async function requireAllowedSource(tx: AgentTransaction, actor: HumanActor, source: SourceDependency) {
  const row = (
    await tx.client.query(`SELECT ${relation(tx, 'tf_table_source_allowed')}($1,$2,$3) AS allowed`, [
      actor.membershipId,
      actor.userId,
      source,
    ])
  ).rows[0];
  if (!z.object({ allowed: z.boolean() }).parse(row).allowed) throw new AccessDenied();
}

async function checkTableSources(
  tx: AgentTransaction,
  actor: HumanActor,
  sources: readonly SourceDependency[],
  readOnly: boolean,
) {
  await lockAuthorization(tx);
  await requireNoMcpDerived(tx, sources);
  const authorized: AgentTransaction =
    tx.requireFileSource || tx.requireTulipFarmFile ? tx : { ...tx, ...fileAuthorization(tx, actor) };
  const allowed = (source: SourceDependency) => requireAllowedSource(tx, actor, source);
  for (const source of sources) {
    if (source.kind === 'github-personal') throw new AccessDenied();
    if (
      [
        'private-conversation',
        'github-source',
        'integration-source',
        'google-integration',
        'atlassian-source',
      ].includes(source.kind)
    )
      await allowed(source);
    else
      await requireDraftSources(authorized, actor, [source], new Set(), undefined, {
        ownMemory: true,
        privateConversation: allowed,
        readOnly,
      });
  }
}

export async function currentTableSources(
  tx: AgentTransaction,
  sources: readonly SourceDependency[],
): Promise<SourceDependency[]> {
  const ids = [
    ...new Set(
      sources.flatMap(source =>
        source.kind === 'table-rows' || source.kind === 'table-schema' ? [source.tableId] : [],
      ),
    ),
  ];
  if (!ids.length) return [...sources];
  const rows = z
    .array(z.object({ id: z.uuid(), applied: z.string().nullable(), target: z.string() }))
    .parse(
      (
        await tx.client.query(
          `SELECT id,applied_revision AS applied,target_revision AS target FROM ${relation(tx, 'tf_table_catalog')} WHERE id=ANY($1::uuid[])`,
          [ids],
        )
      ).rows,
    );
  const current = new Map(rows.map(row => [row.id, row]));
  const refreshed = sources.map((source): SourceDependency => {
    if (source.kind !== 'table-rows' && source.kind !== 'table-schema') return source;
    const table = current.get(source.tableId);
    const revision = source.kind === 'table-schema' ? table?.target : table?.applied;
    return revision ? { ...source, revision } : source;
  });
  return [...new Map(refreshed.map(source => [JSON.stringify(source), source])).values()];
}

type KnowledgeDocumentSource = Extract<SourceDependency, { kind: 'knowledge-document' }>;

function fileAuthorization(
  tx: AgentTransaction,
  requester: HumanActor,
): Pick<AgentTransaction, 'requireFileSource' | 'requireTulipFarmFile'> {
  const requireRequester = (actor: HumanActor) => {
    if (actor.membershipId !== requester.membershipId || actor.userId !== requester.userId) throw new AccessDenied();
  };
  if ('commonVersion' in tx && Number(tx.commonVersion) < 186)
    return {
      async requireTulipFarmFile(actor, reference) {
        requireRequester(actor);
        await requireTableFiles(tx, actor, [reference.fileId]);
      },
    };
  return {
    async requireFileSource(actor, source) {
      requireRequester(actor);
      if (source.membershipId !== actor.membershipId) throw new AccessDenied();
      await requireAllowedSource(tx, actor, source);
    },
  };
}

export function bindTableSourceAuthorization<X extends AgentTransaction & { workspaceId: string }>(
  tx: X,
  requester: HumanActor,
): X {
  const sources = async (source: KnowledgeDocumentSource) => {
    if (source.workspaceId !== tx.workspaceId) throw new AccessDenied();
    const row = (
      await tx.client.query(`SELECT ${relation(tx, 'tf_table_knowledge_sources')}($1,$2,$3) AS sources`, [
        requester.membershipId,
        requester.userId,
        source,
      ])
    ).rows[0];
    const readable = z.object({ sources: sourceDependenciesSchema.nullable() }).parse(row).sources;
    if (!readable) throw new AccessDenied();
    return readable;
  };
  const bound: X = {
    ...tx,
    knowledgeSourceDependencies: sources,
    async requireKnowledgeSource(actor, source, context) {
      if (context.runId || actor.membershipId !== requester.membershipId || actor.userId !== requester.userId)
        throw new AccessDenied();
      const closure = await protectedSourceClosure(bound, await sources(source));
      await requireTableSources(
        bound,
        actor,
        closure.filter(item => item.kind !== 'knowledge-document'),
      );
    },
    ...fileAuthorization(tx, requester),
    async requireWorkflowSource(actor, source) {
      if (actor.membershipId !== requester.membershipId || actor.userId !== requester.userId) throw new AccessDenied();
      const row = (
        await tx.client.query(`SELECT ${relation(tx, 'tf_table_workflow_source')}($1,$2,$3) AS targets`, [
          requester.membershipId,
          requester.userId,
          source,
        ])
      ).rows[0];
      const targets = z.object({ targets: z.object({ tableIds: z.array(z.uuid()) }).nullable() }).parse(row).targets;
      if (!targets) throw new AccessDenied();
      for (const tableId of targets.tableIds)
        if (!(await canAccessTable(bound, actor, tableId, 'table.row.read'))) throw new AccessDenied();
    },
  };
  return bound;
}

export async function readableTableFiles(
  tx: AgentTransaction,
  actor: HumanActor,
  fileIds: readonly string[],
): Promise<ReadonlySet<string>> {
  const ids = [...new Set(z.array(z.uuid()).parse(fileIds))];
  if (!ids.length) return new Set();
  await lockAuthorization(tx);
  const rows = (
    await tx.client.query(
      `SELECT id FROM unnest($3::uuid[]) AS id WHERE ${relation(tx, 'tf_table_file_allowed')}($1,$2,id)`,
      [actor.membershipId, actor.userId, ids],
    )
  ).rows;
  return new Set(
    z
      .array(z.object({ id: z.uuid() }))
      .parse(rows)
      .map(row => row.id),
  );
}

export async function requireTableFiles(tx: AgentTransaction, actor: HumanActor, fileIds: string[]) {
  const ids = z.array(z.uuid()).max(256).parse(fileIds);
  const readable = await readableTableFiles(tx, actor, ids);
  if (ids.some(id => !readable.has(id))) throw new AccessDenied();
}

export const humanReadableTableFiles = (tx: AgentTransaction, actor: Actor, fileIds: readonly string[]) =>
  actor.kind === 'human' ? readableTableFiles(tx, actor, fileIds) : Promise.resolve(new Set<string>());

export async function requireTableImportAttachment(
  tx: AgentTransaction,
  actor: HumanActor,
  conversationId: string,
  reference: { attachmentId: string; contentDigest: string },
) {
  await lockAuthorization(tx);
  const row = (
    await tx.client.query(`SELECT ${relation(tx, 'tf_table_attachment_allowed')}($1,$2,$3,$4,$5) AS allowed`, [
      actor.membershipId,
      actor.userId,
      z.uuid().parse(conversationId),
      z.uuid().parse(reference.attachmentId),
      z
        .string()
        .regex(/^[a-f0-9]{64}$/)
        .parse(reference.contentDigest),
    ])
  ).rows[0];
  if (!z.object({ allowed: z.boolean() }).parse(row).allowed) throw new AccessDenied();
}

export async function requireTableImportReference(
  tx: AgentTransaction,
  actor: HumanActor,
  conversationId: string,
  reference: ImportReference,
) {
  if (reference.kind === 'file') return requireTableImportAttachment(tx, actor, conversationId, reference);
  if (reference.kind === 'stored-file') {
    if (!(await readableTableFiles(tx, actor, [reference.fileId])).has(reference.fileId)) throw new AccessDenied();
    return;
  }
  await lockAuthorization(tx);
  const row = (
    await tx.client.query(`SELECT ${relation(tx, 'tf_table_import_result_allowed')}($1,$2,$3,$4) AS allowed`, [
      actor.membershipId,
      actor.userId,
      z.uuid().parse(conversationId),
      z.uuid().parse(reference.resultId),
    ])
  ).rows[0];
  if (!z.object({ allowed: z.boolean() }).parse(row).allowed) throw new AccessDenied();
}
