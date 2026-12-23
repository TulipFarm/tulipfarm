import { z } from 'zod';
import type { SourceDependency } from '@tulipfarm/access';
import type { ProposalManifest } from './proposal-contracts.ts';
import { table, type TableTransaction } from './service-store.ts';

export async function effectiveProposalSources(
  tx: TableTransaction,
  manifest: ProposalManifest,
  sources: readonly SourceDependency[],
) {
  if (!sources.some(source => source.kind === 'table-rows' || source.kind === 'table-schema')) return sources;
  const steps = z
    .array(z.object({ table_id: z.uuid(), old_revision: z.string(), revision: z.string(), completed: z.boolean() }))
    .parse(
      (
        await tx.client.query(
          `
    SELECT e.table_id,plan->'input'->>'expectedRevision' AS old_revision,e.revision,e.phase='completed' AS completed
    FROM ${table(tx, 'tf_table_proposals')} own
    JOIN ${table(tx, 'tf_table_proposals')} earlier ON earlier.conversation_id=own.conversation_id
      AND earlier.membership_id=own.membership_id AND earlier.id<>own.id
    JOIN ${table(tx, 'tf_table_executions')} e ON e.proposal_id=earlier.id AND e.revision IS NOT NULL
    CROSS JOIN jsonb_array_elements(earlier.manifest->'plans') AS plan
    WHERE own.id=$1 AND plan->'input'->>'kind'='schema' AND plan->'input'->>'tableId'=e.table_id::text
      AND plan->'input'->>'expectedRevision' IS NOT NULL
  `,
          [manifest.id],
        )
      ).rows,
    );
  const transitions = z
    .array(
      z.object({
        kind: z.enum(['table-rows', 'table-schema']),
        table_id: z.uuid(),
        old_revision: z.string(),
        revision: z.string(),
      }),
    )
    .parse(
      (
        await tx.client.query(
          `
    SELECT kind,e.table_id,old.revision AS old_revision,active.revision
    FROM ${table(tx, 'tf_table_executions')} e
    JOIN ${table(tx, 'tf_table_proposal_receipts')} r ON r.proposal_id=e.proposal_id AND r.table_id=e.table_id
      AND r.receipt->>'status'='completed' AND r.receipt->>'executionId'=e.id::text AND r.receipt->>'revision'=e.revision
    JOIN ${table(tx, 'tf_table_generations')} old ON old.id=e.source_generation AND old.table_id=e.table_id
    JOIN ${table(tx, 'tf_table_generations')} active ON active.id=e.target_generation AND active.table_id=e.table_id
      AND active.revision=e.revision AND active.state='active'
    JOIN ${table(tx, 'tf_table_catalog')} c ON c.id=e.table_id AND c.applied_revision=active.revision AND c.physical_table=active.physical_table
    CROSS JOIN unnest(ARRAY['table-rows','table-schema']) AS kind
    WHERE e.proposal_id=$1 AND e.phase='completed'
      AND NOT EXISTS(SELECT 1 FROM ${table(tx, 'tf_table_proposal_receipts')} later
        WHERE later.proposal_id=r.proposal_id AND later.table_id=r.table_id AND later.attempt>r.attempt)
    UNION ALL
    SELECT 'table-schema',e.table_id,active.revision,e.revision
    FROM ${table(tx, 'tf_table_executions')} e
    JOIN ${table(tx, 'tf_table_catalog')} c ON c.id=e.table_id AND c.target_revision=e.revision
    JOIN ${table(tx, 'tf_table_generations')} active ON active.table_id=e.table_id AND active.state='active'
    WHERE e.proposal_id=$1 AND e.phase<>'completed'
  `,
          [manifest.id],
        )
      ).rows,
    );
  return sources.map(original => {
    if (original.kind !== 'table-rows' && original.kind !== 'table-schema') return original;
    const source = steps.reduce(current => {
      const step = steps.find(
        row =>
          row.table_id === current.tableId &&
          row.old_revision === current.revision &&
          (row.completed || current.kind === 'table-schema'),
      );
      return step ? { ...current, revision: step.revision } : current;
    }, original);
    const plan = manifest.plans.find(
      plan =>
        plan.input.kind === 'schema' &&
        plan.input.tableId === source.tableId &&
        plan.input.expectedRevision === source.revision,
    );
    const transition =
      plan &&
      transitions.find(
        row => row.kind === source.kind && row.table_id === source.tableId && row.old_revision === source.revision,
      );
    return transition ? { ...source, revision: transition.revision } : source;
  });
}
