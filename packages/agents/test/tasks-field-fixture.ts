import { randomUUID } from 'node:crypto';
import { activateGeneration, activeGeneration, createGeneration } from '@tulipfarm/tables/store';

export async function addTasksField(client, schema, tableId, required = false) {
  const tx = { client, schema };
  const revision = 'd'.repeat(40);
  await client.query('BEGIN');
  const current = await activeGeneration(tx, tableId);
  const field = { id: randomUUID(), label: 'Cost', kind: 'text', required, maxLength: 100 };
  const definition = { ...current.definition, fields: [...current.definition.fields, field] };
  const next = await createGeneration(tx, { definition, revision });
  await activateGeneration(tx, { generationId: next.id, expectedActiveGenerationId: current.id });
  await client.query(
    `UPDATE "${schema}".tf_table_catalog SET target_revision=$2,applied_revision=$2,applied_definition=$3,physical_table=$4 WHERE id=$1`,
    [tableId, revision, definition, next.physical_table],
  );
  await client.query('COMMIT');
  return field.id;
}
