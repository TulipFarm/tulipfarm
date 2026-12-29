import { z } from 'zod';
import type { KnowledgeDependency } from '@tulipfarm/memory-core/ports/knowledge-authorization';
import { qualified } from '@tulipfarm/workspace-storage/runtime';
import { relationInstalled } from '@tulipfarm/workspace-storage/transaction-reads';
import type { KnowledgeTransaction } from '../storage-ports.ts';
import type { HumanActor } from './contracts.ts';
import { externalFamilies } from './external.ts';

const cited = `cited AS (SELECT * FROM jsonb_to_recordset($3::jsonb)
  AS c("position" int,"documentId" uuid,"sourceId" uuid,"revisionId" uuid,"publicationId" uuid,"accessEpoch" int))`;

type ApprovalTransaction = Pick<KnowledgeTransaction, 'client' | 'schema' | 'workspaceId'>;

export async function approvedSearchDocuments(
  tx: ApprovalTransaction,
  actor: HumanActor,
  dependencies: readonly KnowledgeDependency[],
): Promise<ReadonlySet<string>> {
  return new Set((await approvedDependencies(tx, actor, dependencies)).map(dependency => dependency.documentId));
}

export async function approvedDependencies<Dependency extends KnowledgeDependency>(
  tx: ApprovalTransaction,
  actor: HumanActor,
  dependencies: readonly Dependency[],
): Promise<Dependency[]> {
  const approved = new Set<number>();
  const own = dependencies.flatMap((dependency, position) =>
    dependency.workspaceId === tx.workspaceId ? [{ ...dependency, position }] : [],
  );
  if (!own.length) return [];
  const table = (name: string) => qualified(tx.schema, `tf_knowledge_${name}`);
  const current = `cited c
    JOIN ${table('documents')} d ON d.id=c."documentId" AND d.source_id=c."sourceId" AND d.tombstoned_at IS NULL
      AND d.observed_revision_id=c."revisionId" AND d.lexical_publication_id=c."publicationId"
    JOIN ${table('sources')} s ON s.id=d.source_id AND s.access_epoch=c."accessEpoch" AND s.state IN ('active','paused')
    JOIN ${table('revisions')} r ON r.id=d.observed_revision_id AND r.document_id=d.id
      AND r.sources='[]'::jsonb AND r.original->>'kind'='object'`;
  const read = async <Row extends z.ZodType>(row: Row, sql: string, values: typeof own) =>
    z.array(row).parse((await tx.client.query(sql, [actor.membershipId, actor.userId, JSON.stringify(values)])).rows);

  const rows = await read(
    z.object({ position: z.number(), provider: z.string() }),
    `WITH ${cited} SELECT c."position",s.provider FROM ${current}
      JOIN ${qualified(tx.schema, 'tf_memberships')} m ON m.id=$1 AND m.user_id=$2 AND m.removed_at IS NULL
      WHERE s.provider<>'note' OR s.owner_membership_id=m.id`,
    own,
  );
  const families = new Map<string, Set<number>>();
  for (const { position, provider } of rows) {
    if (provider === 'note') approved.add(position);
    const family = externalFamilies[provider as keyof typeof externalFamilies];
    if (family) families.set(family, (families.get(family) ?? new Set()).add(position));
  }
  for (const [family, positions] of families) {
    const readers = table(`${family}_readers`);
    const eligible = table(`${family}_eligible`);
    if (!(await relationInstalled(tx.client, readers)) || !(await relationInstalled(tx.client, eligible))) continue;
    const proven = await read(
      z.object({ position: z.number() }),
      `WITH ${cited},
        readable AS MATERIALIZED (SELECT DISTINCT source_id FROM ${readers}
          WHERE source_id IN (SELECT "sourceId" FROM cited) AND membership_id=$1 AND user_id=$2),
        eligible AS MATERIALIZED (SELECT DISTINCT document_id FROM ${eligible}
          WHERE document_id IN (SELECT "documentId" FROM cited) AND membership_id=$1 AND user_id=$2)
      SELECT c."position" FROM ${current}
        JOIN readable ON readable.source_id=s.id
        JOIN eligible ON eligible.document_id=d.id
        JOIN ${table('access_proofs')} p ON p.document_id=d.id AND p.membership_id=$1 AND p.access_epoch=s.access_epoch
          AND p.acl_checked_at<=clock_timestamp() AND p.membership_checked_at<=clock_timestamp()
          AND p.expires_at>clock_timestamp()`,
      own.filter(dependency => positions.has(dependency.position)),
    );
    for (const { position } of proven) approved.add(position);
  }
  return dependencies.filter((_, position) => approved.has(position));
}
