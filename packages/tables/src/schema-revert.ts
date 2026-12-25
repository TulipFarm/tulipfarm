import type { TableDefinition, TableField, TableValue, TableValues } from './definition.ts';
import type { ProposalPlan } from './proposal-contracts.ts';
import { evaluateExpression, mappedValueKey, transformLimits, type TransformExpression } from './transforms.ts';

type SchemaPlan = Extract<ProposalPlan, { kind: 'schema' }>;
type ConvertTarget = Extract<TransformExpression, { op: 'convert' }>['to'];
const convertible: readonly string[] = ['text', 'numeric', 'boolean', 'date', 'timestamp'] satisfies ConvertTarget[];

export type SchemaRevertField = {
  fieldId: string;
  label: string;
  restored: number;
  kept: number;
};

export type SchemaRevert = {
  plan: SchemaPlan;
  fields: SchemaRevertField[];
  returned: { fieldId: string; label: string }[];
  removed: { fieldId: string; label: string }[];
  losesData: boolean;
};

function baseExpression(before: TableField, after: TableField): TransformExpression {
  const field: TransformExpression = { op: 'field', fieldId: before.id };
  if (before.kind === after.kind) return field;
  if (convertible.includes(before.kind) && convertible.includes(after.kind))
    return { op: 'convert', input: field, to: before.kind as ConvertTarget, timezone: 'UTC', onError: 'error' };
  if (after.kind === 'single-select' && before.kind === 'text')
    return {
      op: 'map',
      input: field,
      cases: after.options.map(option => ({
        from: { kind: 'single-select', optionId: option.id },
        to: { kind: 'text', value: option.label },
      })),
      unmatched: 'error',
    };
  return field;
}

export function schemaRevertBuilder(input: {
  before: TableDefinition;
  after: TableDefinition;
  recomputed: readonly string[];
}) {
  const afterFields = new Map(input.after.fields.map(field => [field.id, field]));
  const targets = input.before.fields.flatMap(field => {
    const after = afterFields.get(field.id);
    if (!after || (after.kind === field.kind && !input.recomputed.includes(field.id))) return [];
    return [
      {
        field,
        base: baseExpression(field, after),
        dropsTime: field.kind === 'date' && after.kind === 'timestamp',
        cases: [] as { recordId: string; to: TableValue }[],
        restored: 0,
        kept: 0,
      },
    ];
  });
  let budget = transformLimits.rows;
  return {
    fieldIds: targets.map(target => target.field.id),
    add(recordId: string, values: TableValues, retained?: Readonly<Record<string, TableValue>>) {
      for (const target of targets) {
        if (!retained || !Object.hasOwn(retained, target.field.id)) {
          target.kept++;
          continue;
        }
        const wanted = retained[target.field.id] ?? null;
        const base = evaluateExpression(target.base, values, recordId);
        if (base.ok && mappedValueKey(base.value) === mappedValueKey(wanted)) target.restored++;
        else if (budget > 0) {
          budget--;
          target.cases.push({ recordId, to: wanted });
          target.restored++;
        } else target.kept++;
      }
    },
    finish(expectedRevision: string): SchemaRevert {
      const outputs = targets.map(target => ({
        fieldId: target.field.id,
        expression: target.cases.length
          ? ({ op: 'rows', input: target.base, cases: target.cases } satisfies TransformExpression)
          : target.base,
      }));
      const fields: SchemaRevertField[] = targets.map(target => ({
        fieldId: target.field.id,
        label: target.field.label,
        restored: target.restored,
        kept: target.kept,
      }));
      const beforeIds = new Set(input.before.fields.map(field => field.id));
      const removed = input.after.fields
        .filter(field => !beforeIds.has(field.id))
        .map(field => ({ fieldId: field.id, label: field.label }));
      return {
        plan: {
          kind: 'schema',
          tableId: input.before.id,
          dependsOn: [],
          expectedRevision,
          target: input.before,
          transforms: { outputs: outputs.filter(output => output.expression.op !== 'field') },
        },
        fields,
        returned: input.before.fields
          .filter(field => !afterFields.has(field.id))
          .map(field => ({ fieldId: field.id, label: field.label })),
        removed,
        losesData: removed.length > 0 || targets.some(target => target.dropsTime && target.kept > 0),
      };
    },
  };
}
