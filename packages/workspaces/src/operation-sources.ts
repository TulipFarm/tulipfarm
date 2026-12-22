import {
  AccessDenied,
  currentMember,
  humanTableGrantPredicate,
  lockAuthorization,
  requireTablePermission,
  requireWorkflowDefinitionSources,
  type AuthorizationTransaction,
  type HumanActor,
} from '@tulipfarm/access';
import { currentTerm, legacyBillPackage } from '@tulipfarm/config/legacy-terms';
import { tableIdSchema, valueSchema, type TableField, type TableValue } from '@tulipfarm/tables/definition';
import { currentGeneration, lockCatalogs, readRecords, type Generation } from '@tulipfarm/tables/store';
import { readableWorkflow } from '@tulipfarm/workflows/authorization';
import { qualified } from '@tulipfarm/workspace-storage/runtime';

type Source = {
  id: string;
  name: string;
  packageName: string | null;
  fields: Array<{ id: string; name: string; kind: string }>;
};
type Scalar = string | number | boolean | null;
type SourceRecord = { id: string; version: string; values: Record<string, Scalar> };
type Overlap = { id: string | null; name: string };

const suggestedPackages = ['lead-qualification', 'support-desk', 'bill-collections', legacyBillPackage];
const scalarKinds = new Set<TableField['kind']>([
  'text',
  'numeric',
  'boolean',
  'date',
  'timestamp',
  'single-select',
  'multi-select',
]);
const sourceLimit = 500;
const recordLimit = 1000;
const overlapLimit = 100;
const byteLimit = 1_500_000;

async function catalog(tx: AuthorizationTransaction, actor: HumanActor, tableId: string | null) {
  if (actor.kind !== 'human') throw new AccessDenied();
  await lockAuthorization(tx, 'read');
  const member = await currentMember(tx, actor);
  if (tableId) {
    await requireTablePermission(tx, actor, tableId, 'table.row.read');
    await lockCatalogs(tx, [tableId]);
  }
  const granted = await humanTableGrantPredicate(tx, {
    membershipId: '$1::uuid',
    assetId: 'c.id',
    permissions: "ARRAY['table.row.read']::text[]",
  });
  const table = (name: string) => qualified(tx.schema, name);
  const { rows } = await tx.client.query<{ package_name: string | null }>(
    `WITH installed AS (
       SELECT node->>'resourceId' AS table_id, i.package->'package'->>'name' AS package_name
       FROM ${table('tf_system_package_installations')} i
       CROSS JOIN LATERAL jsonb_array_elements(i.nodes) node
       WHERE i.status='completed' AND i.package->'package'->>'name'=ANY($4::text[])
         AND node->>'kind'='table' AND node->>'state'='completed'
         AND i.identities->>(node->>'key')=node->>'resourceId'
     )
     SELECT g.*, c.owning_team_id, installed.package_name
     FROM ${table('tf_table_catalog')} c
     JOIN ${table('tf_table_generations')} g ON g.table_id=c.id AND g.state='active'
     LEFT JOIN installed ON installed.table_id=c.id::text
     WHERE c.archived_at IS NULL AND ($3::uuid IS NULL OR c.id=$3)
       AND NOT EXISTS (SELECT 1 FROM ${table('tf_system_tables')} s WHERE s.table_id=c.id)
       AND ($2::boolean OR ${granted})
     ORDER BY installed.package_name NULLS LAST, g.definition->>'label', c.id LIMIT $5`,
    [member.id, member.role === 'admin', tableId, suggestedPackages, sourceLimit + 1],
  );
  if (rows.length > sourceLimit) throw new RangeError(`Operations support at most ${sourceLimit} readable tables.`);
  return rows.map(row => {
    const generation = currentGeneration(row);
    const fields = generation.definition.fields.filter(field => scalarKinds.has(field.kind));
    const source: Source = {
      id: generation.table_id,
      name: generation.definition.label,
      packageName: currentTerm(row.package_name) as string | null,
      fields: fields.map(field => ({ id: field.id, name: field.label, kind: field.kind })),
    };
    return { source, generation: { ...generation, definition: { ...generation.definition, fields } } };
  });
}

export async function operationSources(tx: AuthorizationTransaction, actor: HumanActor): Promise<Source[]> {
  const sources = (await catalog(tx, actor, null)).map(entry => entry.source);
  if (Buffer.byteLength(JSON.stringify(sources)) > byteLimit)
    throw new RangeError(`Operation sources exceed ${byteLimit} bytes.`);
  return sources;
}

function scalar(field: TableField, value: TableValue | undefined): Scalar {
  if (value == null) return null;
  if (field.kind !== value.kind) throw new Error('Unexpected operation field type.');
  if (value.kind === 'numeric') {
    const number = Number(value.value);
    return String(number) === value.value.replace(/(\.\d*?)0+$/, '$1').replace(/\.$/, '') ? number : value.value;
  }
  if ('value' in value) return value.value;
  if (field.kind === 'single-select' || field.kind === 'multi-select') {
    const label = (id: string) => {
      const option = field.options.find(item => item.id === id);
      if (!option) throw new Error('Unknown operation select option.');
      return option.label;
    };
    if (value.kind === 'single-select') return label(value.optionId);
    if (value.kind === 'multi-select') return value.optionIds.map(label).join(', ');
  }
  throw new Error('Unsupported operation field type.');
}

async function sourceRecords(tx: AuthorizationTransaction, generation: Generation): Promise<SourceRecord[]> {
  const records: SourceRecord[] = [];
  let bytes = 2;
  for (;;) {
    const limit = Math.min(50, recordLimit + 1 - records.length);
    const page = await readRecords(tx, generation, { after: records.at(-1)?.id ?? null, limit });
    if (records.length + page.length > recordLimit)
      throw new RangeError(`Operations support at most ${recordLimit} records per table.`);
    for (const row of page) {
      const values: Record<string, Scalar> = {};
      for (const field of generation.definition.fields) values[field.id] = scalar(field, row.values[field.id]);
      const record = { id: row.id, version: row.token, values };
      bytes += Buffer.byteLength(JSON.stringify(record)) + (records.length ? 1 : 0);
      if (bytes > byteLimit) throw new RangeError(`Operation records exceed ${byteLimit} bytes.`);
      records.push(record);
    }
    if (page.length < limit) return records;
  }
}

async function workflowOverlaps(tx: AuthorizationTransaction, actor: HumanActor, tableId: string): Promise<Overlap[]> {
  const table = (name: string) => qualified(tx.schema, name);
  const { rows } = await tx.client.query<{ id: string; revision: string; name: string | null }>(
    `SELECT w.id, r.id AS revision,
       CASE WHEN ${readableWorkflow(tx, 'w', '$2')} THEN r.definition->>'name' END AS name
     FROM ${table('tf_workflows')} w
     JOIN ${table('tf_workflow_revisions')} r ON r.workflow_id=w.id AND r.id=w.active_revision
     WHERE w.enabled AND w.archived_at IS NULL AND EXISTS (
       SELECT 1 FROM jsonb_array_elements(r.definition->'triggers') trigger_def
       LEFT JOIN ${table('tf_workflow_triggers')} state
         ON state.workflow_id=w.id AND state.trigger_id=trigger_def->>'id'
       WHERE state.enabled IS NOT FALSE AND trigger_def->>'kind'<>'manual'
         AND (lower(trigger_def->>'tableId')=$1 OR EXISTS (
           SELECT 1 FROM jsonb_array_elements(r.definition->'steps') step
           WHERE lower(step->>'tableId')=$1
         ))
     ) ORDER BY w.id LIMIT $3`,
    [tableId, actor.membershipId, overlapLimit + 1],
  );
  if (rows.length > overlapLimit) throw new RangeError('Too many overlapping workflows. Owner review required.');
  const overlaps: Overlap[] = [];
  let withheld = false;
  for (const row of rows) {
    if (row.name) {
      try {
        await requireWorkflowDefinitionSources(tx, actor, [
          { kind: 'workflow-definition', workflowId: row.id, revision: row.revision },
        ]);
        overlaps.push({ id: row.id, name: row.name });
        continue;
      } catch (error) {
        if (!(error instanceof AccessDenied)) throw error;
      }
    }
    withheld = true;
  }
  if (withheld) overlaps.push({ id: null, name: 'An enabled workflow requires owner review.' });
  return overlaps;
}

export async function operationRecords(tx: AuthorizationTransaction, actor: HumanActor, tableId: string) {
  const parsed = tableIdSchema.safeParse(tableId);
  if (!parsed.success) throw new AccessDenied();
  const [entry] = await catalog(tx, actor, parsed.data);
  if (!entry) throw new AccessDenied();
  const records = await sourceRecords(tx, entry.generation);
  const overlaps = await workflowOverlaps(tx, actor, entry.source.id);
  return {
    source: entry.source,
    records,
    overlaps,
    historyValues(values: Record<string, unknown>) {
      const result: SourceRecord['values'] = {};
      for (const field of entry.generation.definition.fields) {
        const value = values[field.id];
        if (value == null) result[field.id] = null;
        else {
          const parsed = valueSchema.safeParse(value);
          result[field.id] = parsed.success && parsed.data?.kind === field.kind ? scalar(field, parsed.data) : null;
        }
      }
      return result;
    },
  };
}
