import { z } from 'zod';
import type { KnowledgeDependency } from '@tulipfarm/memory-core/ports/knowledge-authorization';
import { qualified } from '@tulipfarm/workspace-storage/runtime';
import { relationInstalled } from '@tulipfarm/workspace-storage/transaction-reads';
import type { KnowledgeTransaction } from '../storage-ports.ts';
import { uuidSchema, type HumanActor } from './contracts.ts';
import { externalFamilies } from './external.ts';

const cited = `cited AS (SELECT * FROM jsonb_to_recordset($3::jsonb)
  AS c("documentId" uuid,"sourceId" uuid,"revisionId" uuid,"publicationId" uuid,"accessEpoch" int))`;

export async function approvedSearchDocuments(
  tx: Pick<KnowledgeTransaction, 'client' | 'schema' | 'workspaceId'>,
  actor: HumanActor,
  dependencies: readonly KnowledgeDependency[],
): Promise<ReadonlySet<string>> {
  const approved = new Set<string>();
  const own = dependencies.filter(dependency => dependency.workspaceId === tx.workspaceId);
  if (!own.length) return approved;
  const table = (name: string) => qualified(tx.schema, `tf_knowledge_${name}`);
  const current = `cited c
    JOIN ${table('documents')} d ON d.id=c."documentId" AND d.source_id=c."sourceId" AND d.tombstoned_at IS NULL
      AND d.observed_revision_id=c."revisionId" AND d.lexical_publication_id=c."publicationId"
    JOIN ${table('sources')} s ON s.id=d.source_id AND s.access_epoch=c."accessEpoch" AND s.state IN ('active','paused')
    JOIN ${table('revisions')} r ON r.id=d.observed_revision_id AND r.document_id=d.id
      AND r.sources='[]'::jsonb AND r.original->>'kind'='object'`;
  const read = async <Row extends z.ZodType>(row: Row, sql: string, values: readonly KnowledgeDependency[]) =>
    z.array(row).parse((await tx.client.query(sql, [actor.membershipId, actor.userId, JSON.stringify(values)])).rows);

  const rows = await read(
    z.object({ id: uuidSchema, provider: z.string() }),
    `WITH ${cited} SELECT d.id,s.provider FROM ${current}
      JOIN ${qualified(tx.schema, 'tf_memberships')} m ON m.id=$1 AND m.user_id=$2 AND m.removed_at IS NULL
      WHERE s.provider<>'note' OR s.owner_membership_id=m.id`,
    own,
  );
  const families = new Map<string, Set<string>>();
  for (const { id, provider } of rows) {
    if (provider === 'note') approved.add(id);
    const family = externalFamilies[provider as keyof typeof externalFamilies];
    if (family) families.set(family, (families.get(family) ?? new Set()).add(id));
  }
  for (const [family, documents] of families) {
    const readers = table(`${family}_readers`);
    const eligible = table(`${family}_eligible`);
    if (!(await relationInstalled(tx.client, readers)) || !(await relationInstalled(tx.client, eligible))) continue;
    const proven = await read(
      z.object({ id: uuidSchema }),
      `WITH ${cited},
        readable AS MATERIALIZED (SELECT DISTINCT source_id FROM ${readers}
          WHERE source_id IN (SELECT "sourceId" FROM cited) AND membership_id=$1 AND user_id=$2),
        eligible AS MATERIALIZED (SELECT DISTINCT document_id FROM ${eligible}
          WHERE document_id IN (SELECT "documentId" FROM cited) AND membership_id=$1 AND user_id=$2)
      SELECT d.id FROM ${current}
        JOIN readable ON readable.source_id=s.id
        JOIN eligible ON eligible.document_id=d.id
        JOIN ${table('access_proofs')} p ON p.document_id=d.id AND p.membership_id=$1 AND p.access_epoch=s.access_epoch
          AND p.acl_checked_at<=clock_timestamp() AND p.membership_checked_at<=clock_timestamp()
          AND p.expires_at>clock_timestamp()`,
      own.filter(dependency => documents.has(dependency.documentId)),
    );
    for (const { id } of proven) approved.add(id);
  }
  return approved;
}
