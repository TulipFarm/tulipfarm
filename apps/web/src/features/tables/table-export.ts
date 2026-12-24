import { queryLimits } from '@tulipfarm/tables/query';
import { filesApi } from '@/features/files/api';
import { actorLabel, actorsApi } from './actors';
import type { TableApi, TableDefinition } from './api';
import { formatTableValue } from './definition-view';
import { linkedRefs, tableQueries } from './queries';
import { fileIdsOf } from './references';
import { TableRequestError } from './request-state';
import { csvLine, viewRequest, type TableView } from './table-view';
import type { TableValues } from './review-contracts';

export const exportRowCap = 5000;
export type ExportResult = { rows: number; capped: boolean };

export async function exportCsv(
  api: TableApi,
  table: TableDefinition,
  view: TableView,
  progress: (rows: number) => void,
  signal: AbortSignal,
): Promise<ExportResult> {
  const rows: TableValues[] = [];
  let after: string | undefined;
  let capped = false;
  const rowsView: TableView = { ...view, groupBy: [], metrics: [] };
  do {
    const base = viewRequest(rowsView, after);
    const request = 'rsql' in base ? { ...base, options: { ...base.options, limit: queryLimits.pageSize } } : base;
    const page = await api.query(table, request, signal);
    if (page.mode !== 'rows') throw new Error('This search can’t be exported. Fix it and try again.');
    rows.push(...page.records.map(record => record.values as unknown as TableValues));
    progress(Math.min(rows.length, exportRowCap));
    after = page.nextCursor ?? undefined;
    if (rows.length >= exportRowCap) {
      capped = !!after || rows.length > exportRowCap;
      break;
    }
  } while (after);
  const kept = rows.slice(0, exportRowCap);
  await downloadCsv(api, table, view, kept, signal);
  return { rows: kept.length, capped };
}

export async function exportSelectedCsv(
  api: TableApi,
  table: TableDefinition,
  view: TableView,
  ids: readonly string[],
  signal: AbortSignal,
) {
  const records = await api.rowsById(table, ids, signal);
  const byId = new Map(records.map(record => [record.id, record.values]));
  if (ids.some(id => !byId.has(id)))
    throw new Error('Some selected rows are no longer available. Reload the table and select the rows again.');
  await downloadCsv(
    api,
    table,
    view,
    ids.map(id => byId.get(id)!),
    signal,
  );
  return ids.length;
}

async function readable<T>(load: Promise<T>, denied: T): Promise<T> {
  try {
    return await load;
  } catch (error) {
    if (error instanceof TableRequestError && [403, 404].includes(error.status)) return denied;
    throw error;
  }
}

async function fileNames(workspaceId: string, fileIds: readonly string[], signal: AbortSignal) {
  const api = filesApi(workspaceId);
  const ids = [...new Set(fileIds)];
  const names = new Map<string, string>();
  for (let start = 0; start < ids.length; start += 100)
    for (const file of await readable(api.summaries(ids.slice(start, start + 100), signal), []))
      names.set(file.id, file.name);
  return names;
}

async function downloadCsv(
  api: TableApi,
  table: TableDefinition,
  view: TableView,
  kept: TableValues[],
  signal: AbortSignal,
) {
  const columns = view.select
    ? table.definition.fields.filter(field => view.select!.includes(field.id))
    : table.definition.fields;
  const exported = kept.map(values =>
    Object.fromEntries(columns.flatMap(field => (values[field.id] ? [[field.id, values[field.id]!]] : []))),
  );
  const names = await tableQueries.linked(api, linkedRefs(kept)).load(signal);
  const files = await fileNames(api.workspaceId, fileIdsOf(exported), signal);
  const directory = exported.some(values => Object.values(values).some(value => value.kind === 'actor'))
    ? await readable(actorsApi(api.workspaceId).directory(signal), undefined)
    : undefined;
  signal.throwIfAborted();
  const text = (values: TableValues, fieldId: string) => {
    const value = values[fieldId];
    if (value == null) return '';
    if (value.kind === 'relationship') return value.recordIds.map(id => names[id] ?? id).join(', ');
    if (value.kind === 'file') return value.fileIds.map(id => files.get(id) ?? 'File unavailable').join(', ');
    if (value.kind === 'actor') return actorLabel(directory, value.actor);
    if (value.kind === 'date' || value.kind === 'timestamp') return value.value;
    return formatTableValue(value, table.definition, fieldId);
  };
  const lines = [
    csvLine(columns.map(field => field.label)),
    ...kept.map(values => csvLine(columns.map(field => text(values, field.id)))),
  ];
  const url = URL.createObjectURL(new Blob([`\uFEFF${lines.join('\r\n')}\r\n`], { type: 'text/csv;charset=utf-8' }));
  const link = document.createElement('a');
  link.href = url;
  link.download = `${table.definition.label.replace(/[^\w -]+/g, '').trim() || 'table'}.csv`;
  link.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}
