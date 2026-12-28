export type RepairField = { id: string; label: string };
export type RepairTable = {
  id: string;
  revision: string;
  definition: { label: string; fields: RepairField[]; uniqueKeys: { id: string; fieldIds: string[] }[] };
};
export type RepairReference =
  | { kind: 'file'; attachmentId: string; contentDigest: string }
  | { kind: 'stored-file'; fileId: string; contentDigest: string }
  | { kind: 'integration'; resultId: string; contentDigest: string };
export type ImportPlanRepair = {
  table: (hint: { id?: string; name?: string }) => Promise<RepairTable | undefined>;
  columns: (reference: RepairReference) => Promise<string[] | undefined>;
  tables?: () => Promise<RepairTable[]>;
};

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const sha = /^[0-9a-f]{64}$/;
const revision = /^[0-9a-f]{40}$/;

type Loose = Record<string, unknown>;
const object = (value: unknown): Loose | undefined =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Loose) : undefined;
const text = (value: unknown) => (typeof value === 'string' && value.trim() ? value.trim() : undefined);
const first = (...values: unknown[]) => values.map(text).find(value => value !== undefined);
const slug = (value: string) =>
  value
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, '_')
    .replace(/^_+|_+$/g, '');

function isImportPlan(plan: Loose) {
  if (plan.kind !== undefined) return plan.kind === 'import';
  return ['reference', 'source', 'file', 'mappings', 'mapping', 'matchFieldIds', 'attachmentId'].some(
    key => key in plan,
  );
}

function tableHints(plan: Loose) {
  const table = object(plan.table) ?? object(plan.target) ?? object(plan.targetTable) ?? object(plan.destination);
  const hints: { id?: string; name?: string }[] = [];
  for (const value of [
    plan.tableId,
    plan.table_id,
    plan.targetTableId,
    table?.id,
    table?.tableId,
    plan.table,
    plan.target,
    plan.targetTable,
    plan.destination,
    plan.into,
  ].map(text))
    if (value) hints.push(uuid.test(value) ? { id: value } : { name: value });
  for (const value of [plan.tableName, plan.table_name, plan.tableLabel, table?.name, table?.label].map(text))
    if (value) hints.push({ name: value });
  return hints;
}

export function tableNameKey(value: string) {
  return slug(value)
    .replace(/_?tables?$/, '')
    .replace(/(?<=\p{L}{2})s$/u, '');
}

function coveringTable(tables: RepairTable[], columns: string[] | undefined) {
  if (!columns?.length) return undefined;
  const wanted = new Set(columns.map(slug));
  const scored = tables
    .map(table => ({ table, score: table.definition.fields.filter(field => wanted.has(slug(field.label))).length }))
    .filter(item => item.score * 2 >= wanted.size && item.score > 0)
    .sort((a, b) => b.score - a.score);
  return scored.length === 1 || (scored.length > 1 && scored[0]!.score > scored[1]!.score)
    ? scored[0]!.table
    : undefined;
}

export type DeferredPlan = { kind: string; table: string };

export function deferNewTablePlans(raw: unknown): { input: unknown; deferred: DeferredPlan[] } {
  const top = object(raw);
  if (!top || !Array.isArray(top.plans)) return { input: raw, deferred: [] };
  const created = new Map<string, string>();
  for (const item of top.plans) {
    const plan = object(item);
    if (plan?.kind !== 'schema' || plan.expectedRevision !== null) continue;
    const target = object(plan.target);
    const label = text(target?.label) ?? text(plan.label) ?? 'the new table';
    for (const value of [plan.tableId, target?.id].map(text)) if (value) created.set(value, label);
    if (text(target?.label)) created.set(`name:${tableNameKey(text(target?.label)!)}`, label);
  }
  if (!created.size) return { input: raw, deferred: [] };
  const deferred: DeferredPlan[] = [];
  const plans = top.plans.filter(item => {
    const plan = object(item);
    if (!plan || !['records', 'import'].includes(String(plan.kind))) return true;
    const table = tableHints(plan)
      .map(hint => (hint.id ? created.get(hint.id) : created.get(`name:${tableNameKey(hint.name!)}`)))
      .find(Boolean);
    if (table) deferred.push({ kind: String(plan.kind), table });
    return !table;
  });
  if (!deferred.length) return { input: raw, deferred };
  return { input: { ...top, plans }, deferred };
}

function reference(plan: Loose): RepairReference | undefined {
  for (const candidate of [plan.reference, plan.source, plan.file, plan.attachment, plan.snapshot, plan]) {
    const value = object(candidate);
    if (!value) continue;
    const contentDigest = first(value.contentDigest, value.digest, value.sha256);
    const resultId = first(value.resultId);
    const fileId = first(value.fileId);
    const attachmentId = first(value.attachmentId, value === plan ? undefined : value.id);
    if (!contentDigest || !sha.test(contentDigest)) continue;
    if (resultId && uuid.test(resultId)) return { kind: 'integration', resultId, contentDigest };
    if (fileId && uuid.test(fileId)) return { kind: 'stored-file', fileId, contentDigest };
    if (attachmentId && uuid.test(attachmentId)) return { kind: 'file', attachmentId, contentDigest };
  }
  return undefined;
}

function fieldResolver(table: RepairTable) {
  const fields = table.definition.fields;
  return (value: unknown): string | undefined => {
    const name = text(value);
    if (!name) return undefined;
    const exact = fields.find(field => field.id === name);
    if (exact) return exact.id;
    const bare = name.startsWith(`${table.id}`) ? name.slice(table.id.length).replace(/^[^\p{L}\p{N}]+/u, '') : name;
    return fields.find(field => slug(field.label) === slug(bare))?.id;
  };
}

function matchValues(value: unknown): unknown[] {
  if (Array.isArray(value)) return value.flatMap(matchValues);
  const entry = object(value);
  if (!entry) return value === undefined ? [] : [value];
  return [entry.fieldIds, entry.fieldId, entry.fields, entry.field, entry.keyId, entry.id, entry.label, entry.name]
    .filter(item => item !== undefined)
    .flatMap(matchValues);
}

function matchFieldIds(plan: Loose, table: RepairTable) {
  const field = fieldResolver(table);
  const mapping = object(plan.mapping);
  const ids: string[] = [];
  for (const value of matchValues([
    plan.matchFieldIds,
    plan.matchFields,
    plan.matchField,
    plan.matchOn,
    plan.match,
    plan.matchKey,
    plan.uniqueKey,
    plan.key,
    mapping?.matchKey,
    mapping?.matchFieldIds,
    mapping?.match,
  ])) {
    const key = table.definition.uniqueKeys.find(item => item.id === value);
    for (const id of key ? key.fieldIds : [field(value)]) if (id && !ids.includes(id)) ids.push(id);
  }
  if (ids.length) return ids;
  return table.definition.uniqueKeys.length === 1 ? [...table.definition.uniqueKeys[0]!.fieldIds] : [];
}

async function mappings(plan: Loose, table: RepairTable, columns: () => Promise<string[] | undefined>) {
  const field = fieldResolver(table);
  const pairs: { sourceColumn: string; fieldId: string }[] = [];
  const add = (column: unknown, target: unknown) => {
    const sourceColumn = text(column),
      fieldId = field(target) ?? field(column);
    if (sourceColumn && fieldId && !pairs.some(pair => pair.fieldId === fieldId || pair.sourceColumn === sourceColumn))
      pairs.push({ sourceColumn: sourceColumn.slice(0, 120), fieldId });
  };
  for (const candidate of [plan.mappings, plan.mapping, plan.columnMappings, plan.fieldMappings, plan.columns]) {
    if (Array.isArray(candidate))
      for (const item of candidate) {
        const entry = object(item);
        if (entry)
          add(
            first(entry.sourceColumn, entry.source, entry.column, entry.from, entry.header, entry.csvColumn),
            first(entry.fieldId, entry.field, entry.to, entry.target, entry.fieldLabel, entry.label),
          );
        else add(item, item);
      }
    const entries = object(candidate);
    if (entries && !Array.isArray(candidate)) {
      const nested = object(entries.columns) ?? object(entries.fields) ?? object(entries.map);
      for (const [column, target] of Object.entries(nested ?? entries))
        if (typeof target === 'string' && !['mode', 'kind', 'by', 'strategy', 'type'].includes(column))
          add(column, target);
    }
    if (pairs.length) return pairs;
  }
  for (const column of (await columns()) ?? []) add(column, column);
  return pairs;
}

export type RepairOutcome = {
  input: unknown;
  repaired: boolean;
  template?: Loose;
  fields?: Loose[];
  fileColumns?: string[];
  missingTable?: { requested?: string; tables: { id: string; label: string }[] };
};

export async function repairImportPlans(raw: unknown, repair: ImportPlanRepair): Promise<RepairOutcome> {
  const top = object(raw);
  if (!top) return { input: raw, repaired: false };
  const plans = Array.isArray(top.plans) ? top.plans : object(top.plan) ? [top.plan] : isImportPlan(top) ? [top] : [];
  if (!plans.some(plan => object(plan) && isImportPlan(object(plan)!))) return { input: raw, repaired: false };
  let label = text(top.label);
  let template: Loose | undefined, fields: Loose[] | undefined, fileColumns: string[] | undefined;
  let missingTable: RepairOutcome['missingTable'];
  const repaired = [];
  for (const item of plans) {
    const plan = object(item);
    if (!plan || !isImportPlan(plan)) {
      repaired.push(item);
      continue;
    }
    label ??= text(plan.label);
    let table: RepairTable | undefined;
    const hints = tableHints(plan);
    for (const hint of hints) if ((table = await repair.table(hint))) break;
    const source = reference(plan);
    let cached: Promise<string[] | undefined> | undefined;
    const columns = () =>
      (cached ??= source ? repair.columns(source).catch(() => undefined) : Promise.resolve(undefined));
    if (!table && repair.tables) {
      const readable = await repair.tables().catch(() => []);
      if (!hints.length) table = coveringTable(readable, await columns());
      if (!table) {
        const hint = hints[0];
        missingTable ??= {
          ...(hint ? { requested: (hint.name ?? hint.id)!.slice(0, 120) } : {}),
          tables: readable.slice(0, 50).map(item => ({ id: item.id, label: item.definition.label })),
        };
      }
    }
    if (!table) {
      repaired.push(item);
      continue;
    }
    const given = first(
      plan.expectedRevision,
      plan.revision,
      plan.appliedRevision,
      object(plan.table)?.appliedRevision,
    );
    const next = {
      tableId: table.id,
      dependsOn: Array.isArray(plan.dependsOn) ? plan.dependsOn : [],
      kind: 'import',
      expectedRevision: given && revision.test(given) ? given : table.revision,
      reference: source ?? plan.reference,
      matchFieldIds: matchFieldIds(plan, table),
      mappings: await mappings(plan, table, columns),
    };
    repaired.push(next);
    template ??= {
      ...next,
      mappings: next.mappings.length ? next.mappings : [{ sourceColumn: '<file column>', fieldId: '<field id>' }],
      ...(next.matchFieldIds.length ? {} : { matchFieldIds: ['<field id of the unique key to match on>'] }),
      ...(source
        ? {}
        : { reference: { kind: 'file', attachmentId: '<attachmentId>', contentDigest: '<contentDigest>' } }),
    };
    fields ??= table.definition.fields.map(field => ({ id: field.id, label: field.label }));
    fileColumns ??= await columns();
  }
  return {
    input: {
      plans: repaired,
      ...(top.revises === undefined ? {} : { revises: top.revises }),
      ...(label ? { label: label.slice(0, 40) } : {}),
    },
    repaired: true,
    ...(template && fields ? { template, fields } : {}),
    ...(fileColumns ? { fileColumns } : {}),
    ...(missingTable ? { missingTable } : {}),
  };
}
