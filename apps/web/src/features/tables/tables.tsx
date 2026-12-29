import { useEffect, useId, useMemo, useRef, useState, type CSSProperties } from 'react';
import { z } from 'zod';
import { Link, Navigate } from '@tanstack/react-router';
import { WorkflowLinks } from './table-workflows';
import type { TableWorkflows } from './api';
import { AddIcon, DatabaseIcon, EditIcon, MoreIcon } from '@tulipfarm/icons';
import { Button } from '@tulipfarm/sprout/button';
import { Checkbox } from '@tulipfarm/sprout/checkbox';
import { Skeleton } from '@tulipfarm/sprout/skeleton';
import { TablePagination } from '@/components/table-pagination';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from '@tulipfarm/sprout/dropdown-menu';
import { PageHeader } from '@tulipfarm/sprout/page-header';
import { StatePanel } from '@tulipfarm/sprout/state-panel';
import { Alert, AlertDescription, AlertTitle } from '@tulipfarm/sprout/alert';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogTitle,
} from '@tulipfarm/sprout/alert-dialog';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow, TableSortHead } from '@/components/data-grid';
import { useCursorPages } from '@/lib/use-cursor-pages';
import { TableNotFound, TableRead } from './feedback';
import {
  useLinkedRows,
  useTableDetail,
  useTableQueryResult,
  useTableRow,
  useTableReverseFields,
  useTableReverseRecords,
  useRowTitles,
} from './hooks';
import { RecordMutationFeedback, useRecordMutation } from './record-mutation';
import { RecordHistory } from './record-history';
import { InlineCell } from './inline-cell';
import { fileIdsOf, ReferenceRetry, TableValueView, useFileNames, type TableWorkspace } from './references';
import { TableMore, UnarchiveTable, useWideTableHeader } from './table-more';
import { tableApi, type RowPermissions, type TableDataRow, type TableDefinition, type TableApi } from './api';
import { addTotals, rowTotal } from './row-query';
import { rowLabel, rowTitle } from './definition-view';
import { workspaceMemberFields } from '@tulipfarm/tables/workspace-members';
import { RowThreadPanel } from './row-thread';
import { taskFields } from '@tulipfarm/tables/tasks-table';
import { printRsql } from '@tulipfarm/tables/query';
import {
  fixedGroups,
  groupLink,
  narrowed,
  queryDefinition,
  sortable,
  storedLayout,
  storeLayout,
  summarized,
  tableView,
  viewRequest,
  viewSearch,
  columnWhere,
  timelineRequest,
  timelineStart,
  undatedCountRequest,
  withoutEmptyRule,
  type Layout,
  type TableRowsSearch,
  type TableView,
} from './table-view';
import { QueryBar } from './query-bar';
import { BoardView, ChartView, ListView, TimelineView } from './table-layouts';
import { viewSwitcherTabId } from '@tulipfarm/sprout/view-switcher';
import { SummaryTable } from './summary-table';
import type { TableQueryResult } from '@tulipfarm/tables/query';
import { RecordEditor } from './record-editor';
import { BulkRecordActions, BulkRecordDelete } from './bulk-record-actions';
import { MemberDirectoryStatus } from './member-status';
import { MemberProfilePanel } from './member-profile';
import { useAutoConfirm, useAutoReview } from '@/features/settings/use-auto-review';

const noControlShadow = { '--sprout-shadow-control': 'none' } as CSSProperties;

const readOnly = { create: false, update: false, delete: false };

export function TableDetail({
  workspace,
  tableId,
  search,
  changeSearch,
}: {
  workspace: TableWorkspace;
  tableId: string;
  search: TableRowsSearch;
  changeSearch: ChangeRowsSearch;
}) {
  if (!z.uuid().safeParse(tableId).success) return <TableNotFound workspaceSlug={workspace.slug} />;
  return <TableDetailView workspace={workspace} tableId={tableId} search={search} changeSearch={changeSearch} />;
}

function TableDetailView({
  workspace,
  tableId,
  search,
  changeSearch,
}: {
  workspace: TableWorkspace;
  tableId: string;
  search: TableRowsSearch;
  changeSearch: ChangeRowsSearch;
}) {
  const workspaceSlug = workspace.slug;
  const api = useMemo(() => tableApi(workspace.id), [workspace.id]);
  const read = useTableDetail(api, tableId);
  const busy = read.state.kind !== 'ready' || !!read.state.error || read.state.refreshing;
  const wideHeader = useWideTableHeader();
  return (
    <TableRead
      state={read.state}
      refresh={read.refresh}
      notFound={<TableNotFound workspaceSlug={workspaceSlug} refresh={read.refresh} />}
    >
      {state =>
        state.systemKind === 'workspace-members' ? (
          search.row ? (
            <Navigate
              to="/$workspaceSlug/members/people/$memberId"
              params={{ workspaceSlug, memberId: search.row }}
              replace
            />
          ) : (
            <Navigate to="/$workspaceSlug/members" params={{ workspaceSlug }} replace />
          )
        ) : (
          <div className="space-y-6">
            <PageHeader
              title={state.applied?.definition.label ?? state.saved?.definition?.label ?? 'Table'}
              parent={{
                label: 'Tables',
                link: (
                  <Link
                    to="/$workspaceSlug/tables"
                    params={{ workspaceSlug }}
                    search={state.archived ? { archived: true } : {}}
                  />
                ),
              }}
              actions={
                <>
                  {!state.archived && wideHeader && (
                    <Button
                      variant="outline"
                      size="sm"
                      nativeButton={false}
                      render={
                        <Link
                          to="/$workspaceSlug"
                          params={{ workspaceSlug }}
                          search={{ intent: 'edit-table', tableId: state.id }}
                        />
                      }
                    >
                      Change fields in chat
                    </Button>
                  )}
                  <TableMore
                    state={state}
                    api={api}
                    workspace={workspace}
                    disabled={busy}
                    changeFields={!state.archived && !wideHeader}
                  />
                </>
              }
            />
            {state.archived && (
              <Alert>
                <AlertTitle>This table is archived</AlertTitle>
                <AlertDescription>
                  {state.canRestore
                    ? "Its rows are kept but can't be changed. Unarchive it to use it again."
                    : "Its rows are kept but can't be changed. Ask someone who can change its fields to unarchive it."}
                </AlertDescription>
                <UnarchiveTable state={state} api={api} workspaceSlug={workspaceSlug} disabled={busy} />
              </Alert>
            )}
            {state.saved && state.applied && state.saved.revision !== state.applied.revision && (
              <Alert>
                <AlertDescription>
                  A field change is still applying. Rows use the current fields until it finishes. Open Schema history
                  from the ⋯ menu to follow it.
                </AlertDescription>
              </Alert>
            )}
            {state.applied ? (
              <Records
                key={`${workspace.id}/${state.id}`}
                workspace={workspace}
                tableId={state.id}
                systemKind={state.systemKind}
                applied={state.applied}
                workflows={state.workflows}
                permissions={state.archived ? readOnly : state.rowPermissions}
                archived={state.archived}
                api={api}
                disabled={busy}
                refreshTable={read.refresh}
                search={search}
                changeSearch={changeSearch}
              />
            ) : (
              <StatePanel
                kind="empty"
                title="No active definition yet"
                description="Rows become available after the first schema migration completes. Open Schema history from the ⋯ menu to follow progress."
              />
            )}
          </div>
        )
      }
    </TableRead>
  );
}

type ChangeRowsSearch = (next: Partial<TableRowsSearch>) => void;
type RowSelection =
  | { kind: 'create' }
  | { kind: 'edit' | 'history' | 'delete' | 'profile'; record: TableDataRow }
  | { kind: 'bulk-delete'; records: TableDataRow[] };
type QueryRecord = Extract<TableQueryResult, { mode: 'rows' }>['records'][number];
const dataRow = (record: QueryRecord) =>
  ({ ...record, unavailableFileIds: record.unavailableFileIds ?? [] }) as unknown as TableDataRow;

export function Records({
  workflows,
  workspace,
  tableId,
  systemKind,
  applied,
  permissions,
  api,
  disabled,
  refreshTable,
  search,
  changeSearch,
  initialAfter,
  pageSize = 50,
  archived = false,
}: {
  workspace: TableWorkspace;
  tableId: string;
  systemKind?: TableDefinition['systemKind'];
  applied: { revision: string; definition: TableDefinition['definition'] };
  workflows?: TableWorkflows | undefined;
  permissions: RowPermissions;
  api: TableApi;
  disabled: boolean;
  refreshTable: () => Promise<void>;
  search: TableRowsSearch;
  changeSearch: ChangeRowsSearch;
  initialAfter?: string | undefined;
  pageSize?: number;
  archived?: boolean;
}) {
  const [limit, setLimit] = useState(pageSize);
  const [exporting, setExporting] = useState(false);
  const table = useMemo(
    () => ({ id: tableId, revision: applied.revision, definition: applied.definition, systemKind }),
    [tableId, applied.revision, applied.definition, systemKind],
  );
  const fields = queryDefinition(table.definition);
  const view = tableView(search, fields);
  const timeline = timelineStart(fields, search.start);
  const layoutPanel = useId();
  const [layout, setLayout] = useState<Layout>(
    () =>
      search.view ??
      storedLayout(tableId) ??
      (systemKind === 'tasks'
        ? 'board'
        : !systemKind && !summarized(view) && !groupLink(search) && window.matchMedia('(max-width: 767px)').matches
          ? 'list'
          : 'table'),
  );
  useEffect(() => {
    if (search.view) setLayout(search.view);
  }, [search.view]);
  const changeLayout = (next: Layout) => {
    setLayout(next);
    storeLayout(tableId, next);
    const where = next === 'timeline' && timeline ? withoutEmptyRule(fields, view.where, timeline.id) : view.where;
    changeSearch({ ...(where === view.where ? {} : viewSearch({ ...view, where })), view: next });
  };
  const shown = layout === 'table' ? view : { ...view, groupBy: [], metrics: [] };
  const groupProblem = layout === 'table' ? groupLink(search) : null;
  const filtered = narrowed(view);
  const summary = summarized(shown);
  const fetched = { ...shown, select: undefined };
  const start = layout === 'timeline' ? timeline : undefined;
  const queryScope = JSON.stringify([applied.revision, fetched, limit, start?.id]);
  const pages = useCursorPages(queryScope, initialAfter);
  const request = start ? timelineRequest(fields, fetched, start.id, pages.after) : viewRequest(fetched, pages.after);
  const read = useTableQueryResult(
    api,
    table,
    'options' in request ? { ...request, options: { ...request.options, limit } } : request,
  );
  const undatedRead = useTableQueryResult(
    api,
    table,
    start ? undatedCountRequest(fields, fetched, start.id) : request,
    !!start,
  );
  const undatedCount = start && undatedRead.state.kind === 'ready' ? undatedRead.state.data : null;
  const undated = undatedCount?.mode === 'summary' ? String(undatedCount.groups[0]?.values[0] ?? 0) : null;
  const undatedOnly = !!start && undated !== '0';
  const data = read.state.kind === 'ready' ? read.state.data : null;
  const result = data && data.mode !== 'invalid' ? data : null;
  const last = useRef<{ revision: string; view: string; result: TableQueryResult } | null>(null);
  if (last.current?.revision !== applied.revision || read.state.kind === 'unavailable') last.current = null;
  if (result) last.current = { revision: applied.revision, view: JSON.stringify([shown, start?.id]), result };
  const rows = result?.mode === 'rows' ? result.records.map(dataRow) : [];
  const selectionScope = JSON.stringify([queryScope, pages.after, layout, rows.map(row => [row.id, row.token])]);
  const [checked, setChecked] = useState<{ scope: string; ids: string[] }>({ scope: selectionScope, ids: [] });
  if (checked.scope !== selectionScope) setChecked({ scope: selectionScope, ids: [] });
  const selectedRows = checked.scope === selectionScope ? rows.filter(row => checked.ids.includes(row.id)) : [];
  const selectedIds = new Set(selectedRows.map(row => row.id));
  const pageTotal = useRef<{
    scope: string;
    total: string | null;
    after: string | undefined;
    result: TableQueryResult | null;
  }>({ scope: queryScope, total: null, after: undefined, result: null });
  if (pageTotal.current.scope !== queryScope)
    pageTotal.current = { scope: queryScope, total: null, after: undefined, result: null };
  if (result) {
    if (pages.after && pageTotal.current.after === pages.after && pageTotal.current.result !== result)
      pageTotal.current.total = null;
    if (!pages.after) pageTotal.current.total = result.mode === 'rows' ? result.total : result.groupCount;
    pageTotal.current.after = pages.after;
    pageTotal.current.result = result;
  }
  const shownRows = last.current?.result.mode === 'rows' ? last.current.result.records.map(dataRow) : rows;
  const linked = useLinkedRows(
    api,
    shownRows.map(record => record.values),
  );
  const files = useFileNames(
    workspace.id,
    fileIdsOf(shownRows.map(record => record.values)),
    shownRows.flatMap(record => record.unavailableFileIds),
  );
  const workspaceSlug = workspace.slug;
  const { auto } = useAutoReview(api.workspaceId);
  const [selection, setSelection] = useState<RowSelection | null>(null);
  useEffect(() => {
    if (read.state.kind === 'unavailable') setSelection(null);
  }, [read.state.kind]);
  const [notice, setNotice] = useState('');
  const [addedRow, setAddedRow] = useState<string | null>(null);
  const [returnFocus, setReturnFocus] = useState(0);
  const region = useRef<HTMLElement>(null);
  const opener = useRef<{ element: HTMLElement | null; rowId: string | null; index: number }>({
    element: null,
    rowId: null,
    index: 0,
  });
  const focusAdded = useRef<string | null>(null);
  const restoredFocus = useRef(0);
  const [refreshing, setRefreshing] = useState(false);
  const editing = selection !== null;
  const refresh = async () => {
    setRefreshing(true);
    try {
      await read.refresh();
      await refreshTable();
    } finally {
      setRefreshing(false);
    }
  };
  const select = (next: RowSelection, element = document.activeElement) => {
    const rowId = 'record' in next ? next.record.id : null;
    opener.current = {
      element: element instanceof HTMLElement ? element : null,
      rowId,
      index: Math.max(
        0,
        shownRows.findIndex(record => record.id === rowId),
      ),
    };
    focusAdded.current = null;
    setNotice('');
    setAddedRow(null);
    setSelection(next);
  };
  const finish = (message = '', added: string | null = null) => {
    setSelection(null);
    setNotice(message);
    setAddedRow(added);
    focusAdded.current = added;
    setReturnFocus(count => count + 1);
  };
  const apply = (next: TableView) => {
    changeSearch(viewSearch(next));
    if (JSON.stringify({ ...next, select: undefined }) !== JSON.stringify({ ...view, select: undefined }))
      pages.first();
  };
  const clear = () => apply({ ...view, where: '', search: undefined });
  const locked =
    disabled ||
    refreshing ||
    exporting ||
    read.state.kind !== 'ready' ||
    read.state.refreshing ||
    data?.mode === 'invalid';
  const finalFocus = () => {
    const controls = Array.from(region.current?.querySelectorAll<HTMLElement>('[data-row-control]') ?? []).filter(
      element => !element.matches(':disabled, [aria-disabled="true"]') && element.getClientRects().length > 0,
    );
    const edit = (id: string | null) =>
      controls.find(element => element.dataset.rowId === id && element.dataset.rowControl === 'edit');
    const add = region.current?.querySelector<HTMLElement>('[data-add-row]:not(:disabled)');
    if (focusAdded.current) return edit(focusAdded.current) ?? add ?? region.current;
    const { element, rowId, index } = opener.current;
    if (
      element?.isConnected &&
      !element.matches(':disabled, [aria-disabled="true"]') &&
      element.getClientRects().length > 0
    )
      return element;
    const same = controls.find(
      control => control.dataset.rowId === rowId && control.dataset.rowControl === element?.dataset.rowControl,
    );
    const nearest = [...new Set(controls.map(control => control.dataset.rowId))];
    return (
      same ??
      edit(rowId) ??
      (rowId
        ? (edit(nearest[Math.min(index, nearest.length - 1)] ?? null) ??
          controls.find(control => control.dataset.rowId === nearest[Math.min(index, nearest.length - 1)]))
        : add) ??
      region.current
    );
  };
  useEffect(() => {
    if (!editing && !locked && returnFocus !== restoredFocus.current) {
      let cancelled = false;
      queueMicrotask(() => {
        if (!cancelled) {
          finalFocus()?.focus({ preventScroll: true });
          restoredFocus.current = returnFocus;
        }
      });
      return () => {
        cancelled = true;
      };
    }
  }, [editing, locked, returnFocus]);
  if (search.row)
    return (
      <section className="space-y-4">
        <h2 className="text-sm font-medium">Rows</h2>
        <AddressedRecord
          key={search.row}
          recordId={search.row}
          table={table}
          permissions={permissions}
          api={api}
          workspace={workspace}
          disabled={disabled}
          close={() => changeSearch({ row: undefined })}
          refresh={refresh}
        />
      </section>
    );
  const firstUse =
    result?.mode === 'rows' &&
    !result.records.length &&
    !pages.after &&
    !filtered &&
    !summary &&
    !groupProblem &&
    !undatedOnly;
  const addRow = (size: 'sm' | 'md' = 'md') => (
    <Button
      size={size}
      data-add-row
      disabled={locked || editing}
      onClick={event => select({ kind: 'create' }, event.currentTarget)}
    >
      <AddIcon size={size === 'sm' ? 14 : 16} aria-hidden="true" />
      {systemKind === 'workspace-members' ? 'Add member' : 'Add row'}
    </Button>
  );
  const headerAdd = permissions.create && read.state.kind === 'ready' && !firstUse;
  const addedHidden =
    addedRow !== null &&
    result?.mode === 'rows' &&
    read.state.kind === 'ready' &&
    !read.state.refreshing &&
    !result.records.some(record => record.id === addedRow);
  const addedWhere = addedHidden
    ? filtered
      ? ' It doesn’t match the current filters, or it’s on another page.'
      : ' It’s on another page.'
    : '';
  const columns = view.select
    ? table.definition.fields.filter(field => view.select!.includes(field.id))
    : table.definition.fields;
  const photoInName =
    systemKind === 'workspace-members' &&
    columns.some(field => field.id === workspaceMemberFields.name) &&
    columns.some(field => field.id === workspaceMemberFields.photo);
  const gridColumns = photoInName ? columns.filter(field => field.id !== workspaceMemberFields.photo) : columns;
  const total = groupProblem
    ? ''
    : result?.mode === 'rows'
      ? result.total && !pages.after && !firstUse && (!start || undated)
        ? rowTotal(
            undated ? addTotals(result.total, undated) : result.total,
            filtered,
            systemKind === 'workspace-members' ? ['member', 'members'] : undefined,
          )
        : ''
      : result?.mode === 'summary' && result.groupCount
        ? `${result.groupCount} ${result.groupCount === '1' ? 'group' : 'groups'}${filtered ? ' from matching rows' : ''}`
        : '';
  const references = result?.references ?? last.current?.result.references ?? {};
  const panel =
    !selection || read.state.kind === 'unavailable' ? null : selection.kind === 'create' ? (
      <RecordEditor
        key="create"
        record={null}
        table={table}
        api={api}
        workspace={workspace}
        disabled={locked || !permissions.create}
        close={() => finish()}
        saved={recordId => finish('Row added.', recordId)}
        refresh={refresh}
        finalFocus={finalFocus}
      />
    ) : selection.kind === 'edit' ? (
      <RecordEditor
        key={`${selection.record.id}/${selection.record.token}`}
        record={selection.record}
        showHistory={() => setSelection({ kind: 'history', record: selection.record })}
        table={table}
        api={api}
        workspace={workspace}
        disabled={locked || !permissions.update}
        close={() => finish()}
        saved={() => finish('Row saved.')}
        refresh={refresh}
        finalFocus={finalFocus}
      />
    ) : selection.kind === 'profile' ? (
      <MemberProfilePanel
        key={selection.record.id}
        record={selection.record}
        table={table}
        api={api}
        workspace={workspace}
        close={() => finish()}
        refresh={refresh}
      />
    ) : selection.kind === 'delete' ? (
      <RecordDelete
        auto={auto}
        key={`${selection.record.id}/${selection.record.token}`}
        record={selection.record}
        table={table}
        api={api}
        workspaceSlug={workspaceSlug}
        disabled={locked}
        close={() => finish()}
        saved={() => finish('Row deleted. Restore it from Deleted rows in the ⋯ menu within 30 days.')}
        refresh={refresh}
      />
    ) : selection.kind === 'bulk-delete' ? (
      <BulkRecordDelete
        auto={auto}
        records={selection.records}
        table={table}
        api={api}
        disabled={locked || !permissions.delete}
        close={count =>
          finish(
            count
              ? `${count} ${count === 1 ? 'row deleted' : 'rows deleted'}. Restore from Deleted rows within 30 days.`
              : '',
          )
        }
        refresh={refresh}
      />
    ) : (
      <RecordHistory
        key={`${selection.record.id}/${selection.record.token}`}
        finalFocus={finalFocus}
        record={selection.record}
        table={table}
        permissions={permissions}
        api={api}
        workspace={workspace}
        disabled={locked}
        close={() => {
          setSelection(null);
          void refresh();
        }}
        saved={() => finish()}
        refresh={refresh}
      />
    );
  const actions = (record: TableDataRow) => (
    <div className="flex items-center gap-1">
      {permissions.update && (
        <Button
          variant="ghost"
          size="icon-sm"
          disabled={locked || editing}
          aria-label={`Edit ${rowLabel(table.definition, record.values, systemKind)}`}
          data-row-control="edit"
          data-row-id={record.id}
          onClick={event => select({ kind: 'edit', record }, event.currentTarget)}
        >
          <EditIcon size="md" aria-hidden="true" />
        </Button>
      )}
      <RowActions
        record={record}
        label={rowLabel(table.definition, record.values, systemKind)}
        permissions={permissions}
        disabled={locked || editing}
        select={select}
        systemKind={systemKind}
      />
    </div>
  );
  const openRow =
    permissions.update && !locked && !editing ? (record: TableDataRow) => select({ kind: 'edit', record }) : undefined;
  const rowMenu =
    locked || editing
      ? undefined
      : (record: TableDataRow) => (
          <RowActionItems record={record} permissions={permissions} select={select} systemKind={systemKind} />
        );
  const values = { linked: linked.state, files: files.state, workspace, definition: table.definition, systemKind };
  const sortOf = (fieldId: string) => (view.sort[0]?.fieldId === fieldId ? view.sort[0].direction : null);
  const cycleSort = (fieldId: string) => {
    const current = sortOf(fieldId);
    apply({ ...view, sort: current === 'desc' ? [] : [{ fieldId, direction: current === 'asc' ? 'desc' : 'asc' }] });
  };
  const header = (field: TableDefinition['definition']['fields'][number]) => {
    const direction = sortOf(field.id);
    const align = field.kind === 'numeric' ? 'right' : 'left';
    if (!sortable(queryDefinition(table.definition).fields.find(item => item.id === field.id)!))
      return (
        <TableHead key={field.id} align={align}>
          {field.label}
        </TableHead>
      );
    return (
      <TableSortHead
        key={field.id}
        align={align}
        sorted={direction ?? false}
        clearsOnDescending
        disabled={locked || editing}
        onSort={() => cycleSort(field.id)}
      >
        {field.label}
      </TableSortHead>
    );
  };
  const rowTable = (records: TableDataRow[], loading = false) => (
    <Table variant="grid" aria-label={`${table.definition.label} rows`} aria-busy={loading}>
      <TableHeader>
        <TableRow>
          <TableHead selection>
            <div className="flex justify-center">
              <Checkbox
                aria-label="Select all rows on this page"
                checked={records.length > 0 && selectedRows.length === records.length}
                indeterminate={selectedRows.length > 0 && selectedRows.length < records.length}
                disabled={locked || editing || !records.length}
                onCheckedChange={value =>
                  setChecked({ scope: selectionScope, ids: value ? records.map(record => record.id) : [] })
                }
              />
            </div>
          </TableHead>
          {gridColumns.map(header)}
          <TableHead stickyEnd>Actions</TableHead>
        </TableRow>
      </TableHeader>
      <TableBody>
        {loading
          ? Array.from({ length: limit }, (_, index) => (
              <TableRow key={index} data-loading-row aria-hidden="true">
                <TableCell selection>
                  <div className="flex justify-center">
                    <Skeleton shape="checkbox" />
                  </div>
                </TableCell>
                {gridColumns.map(field => (
                  <TableCell key={field.id}>
                    <div className="min-w-24">
                      <Skeleton />
                    </div>
                  </TableCell>
                ))}
                <TableCell stickyEnd>
                  <div className="flex justify-end gap-1">
                    {permissions.update && <Skeleton shape="action" />}
                    <Skeleton shape="action" />
                  </div>
                </TableCell>
              </TableRow>
            ))
          : records.map(record => (
              <TableRow key={record.id} data-state={selectedIds.has(record.id) ? 'selected' : undefined}>
                <TableCell selection>
                  <div className="flex justify-center">
                    <Checkbox
                      aria-label={`Select ${rowLabel(table.definition, record.values, systemKind)}`}
                      checked={selectedIds.has(record.id)}
                      disabled={locked || editing}
                      onCheckedChange={value =>
                        setChecked({
                          scope: selectionScope,
                          ids: value ? [...selectedIds, record.id] : [...selectedIds].filter(id => id !== record.id),
                        })
                      }
                    />
                  </div>
                </TableCell>
                {gridColumns.map(field => (
                  <TableCell key={field.id} align={field.kind === 'numeric' ? 'right' : 'left'}>
                    <InlineCell
                      field={field}
                      record={record}
                      table={table}
                      api={api}
                      workspace={workspace}

                      disabled={!permissions.update || locked || editing}
                      openFull={element => select({ kind: 'edit', record }, element)}
                      saved={setNotice}
                      valueView={
                        <TableValueView
                          compact
                          withPhoto={photoInName}
                          record={record}
                          systemKind={systemKind}
                          value={record.values[field.id]}
                          definition={table.definition}
                          fieldId={field.id}
                          linked={linked.state}
                          files={files.state}
                          unavailableFileIds={record.unavailableFileIds}
                          workspace={workspace}
                        />
                      }
                    />
                  </TableCell>
                ))}
                <TableCell stickyEnd>
                  <div className="flex justify-end">{actions(record)}</div>
                </TableCell>
              </TableRow>
            ))}
      </TableBody>
    </Table>
  );
  const output = (current: TableQueryResult) =>
    current.mode === 'summary' ? (
      current.groups.length ? (
        <SummaryTable
          definition={table.definition}
          systemKind={systemKind}
          workspaceId={workspace.id}
          groupBy={view.groupBy}
          metrics={view.metrics.length ? view.metrics : [{ fn: 'count' }]}
          groups={current.groups}
        />
      ) : (
        <StatePanel
          kind="empty"
          heading="h3"
          icon={DatabaseIcon}
          title={filtered ? 'No rows match' : 'Nothing to summarize'}
          description={
            filtered
              ? 'No rows match the current search and filters, so there are no groups.'
              : `${table.definition.label} has no rows yet.`
          }
        >
          {filtered && (
            <Button variant="outline" onClick={clear}>
              Clear filters
            </Button>
          )}
        </StatePanel>
      )
    ) : current.records.length === 0 && (pages.after || !undatedOnly) ? (
      pages.after ? (
        <StatePanel
          kind="empty"
          heading="h3"
          icon={DatabaseIcon}
          title="No rows on this page"
          description="Return to the previous page to see existing rows."
        >
          <Button variant="outline" disabled={locked} onClick={pages.previous}>
            Previous rows
          </Button>
        </StatePanel>
      ) : filtered ? (
        <StatePanel
          kind="empty"
          heading="h3"
          icon={DatabaseIcon}
          title="No rows match"
          description={`No rows in ${table.definition.label} match the current search and filters.`}
        >
          <Button variant="outline" disabled={editing} onClick={clear}>
            Clear filters
          </Button>
        </StatePanel>
      ) : archived ? (
        <StatePanel
          kind="empty"
          heading="h3"
          icon={DatabaseIcon}
          title="No rows"
          description={`${table.definition.label} has no rows.`}
        />
      ) : (
        <div className="space-y-4">
          {layout === 'table' && rowTable([])}
          <StatePanel
            kind="empty"
            heading="h3"
            icon={DatabaseIcon}
            title="No rows yet"
            description={
              permissions.create
                ? `${table.definition.label} is ready for its first row. Add one here, or ask the assistant to add rows or import a file.`
                : `${table.definition.label} is ready for its first row. Ask the assistant to add rows or import a file. You review the exact changes before approval.`
            }
          >
            {permissions.create && addRow()}
            <Button
              variant={permissions.create ? 'outline' : 'default'}
              nativeButton={false}
              render={
                <Link
                  to="/$workspaceSlug"
                  params={{ workspaceSlug }}
                  search={{ intent: 'add-rows', tableId: table.id }}
                />
              }
            >
              {!permissions.create && <AddIcon size="md" aria-hidden="true" />}Add rows in chat
            </Button>
          </StatePanel>
        </div>
      )
    ) : layout === 'timeline' ? (
      <TimelineView
        label={`${table.definition.label} timeline`}
        table={table}
        records={current.records.map(dataRow)}
        columns={columns}
        values={values}
        actions={actions}
        open={openRow}
        startId={search.start}
        endId={search.end}
        change={changeSearch}
        undated={undated}
        retryUndated={
          undatedRead.state.kind === 'error' || (undatedRead.state.kind === 'ready' && undatedRead.state.error)
            ? () => void undatedRead.refresh()
            : undefined
        }
        showUndated={() => {
          if (!start) return;
          pages.first();
          setLayout('table');
          storeLayout(tableId, 'table');
          changeSearch({
            ...viewSearch({
              ...view,
              where: columnWhere(fields, view.where, start.id, null),
              groupBy: [],
              metrics: [],
            }),
            view: 'table',
          });
        }}
      />
    ) : layout === 'list' ? (
      <ListView
        label={`${table.definition.label} rows`}
        records={current.records.map(dataRow)}
        columns={columns}
        values={values}
        actions={actions}
        open={openRow}
      />
    ) : (
      rowTable(current.records.map(dataRow))
    );
  return (
    <>
      <section
        key={applied.revision}
        ref={region}
        tabIndex={-1}
        aria-label={table.definition.label}
        className="space-y-2 pb-20 sm:space-y-3"
      >
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-3">
            <h2
              tabIndex={-1}
              aria-live={!summary && filtered ? 'polite' : undefined}
              className="text-sm tabular-nums text-muted-foreground"
            >
              {summary || groupProblem ? 'Summary' : total || (systemKind === 'workspace-members' ? 'Members' : 'Rows')}
            </h2>
            {!!workflows?.length && (
              <WorkflowLinks
                workflows={workflows}
                workspaceSlug={workspaceSlug}
                label={table.definition.label}
                align="start"
              />
            )}
            {summary && (
              <p role={filtered ? 'status' : undefined} className="text-sm text-muted-foreground">
                {total}
              </p>
            )}
          </div>
          {systemKind === 'workspace-members' && (
            <MemberDirectoryStatus table={table} api={api} workspace={workspace} refresh={refresh} />
          )}
          {systemKind === 'tasks' && (
            <TaskPresets
              table={table}
              where={view.where}
              layout={layout}
              disabled={editing}
              workspaceSlug={workspace.slug}
              pick={(next, where, board) => {
                setLayout(next);
                storeLayout(tableId, next);
                changeSearch({ ...viewSearch({ ...view, where, search: undefined }), view: next, board });
                pages.first();
              }}
            />
          )}
        </div>
        {!firstUse && read.state.kind !== 'unavailable' && (
          <QueryBar
            api={api}
            table={table}
            view={view}
            references={references}
            apply={apply}
            disabled={editing}
            layout={layout}
            changeLayout={changeLayout}
            layoutPanel={layoutPanel}
            mode={search.find}
            changeMode={find => changeSearch({ find })}
            actions={headerAdd && addRow('sm')}
            selection={
              layout === 'table' && !summary && selectedRows.length > 0 ? (
                <BulkRecordActions
                  key={selectionScope}
                  records={selectedRows}
                  api={api}
                  table={table}
                  view={view}
                  disabled={locked || editing}
                  canDelete={permissions.delete}
                  clear={() => setChecked({ scope: selectionScope, ids: [] })}
                  remove={() => select({ kind: 'bulk-delete', records: selectedRows })}
                  busy={setExporting}
                />
              ) : undefined
            }
          />
        )}
        {notice && (
          <p role="status" className="text-sm">
            {notice}
            {addedWhere}
          </p>
        )}
        <div
          id={layoutPanel}
          className="space-y-4"
          {...(!firstUse && read.state.kind !== 'unavailable'
            ? { role: 'tabpanel', 'aria-labelledby': viewSwitcherTabId(layoutPanel, layout) }
            : {})}
        >
          <ReferenceRetry linked={linked} files={files} />
          {layout === 'board' && !firstUse && read.state.kind !== 'unavailable' ? (
            <BoardView
              api={api}
              table={table}
              view={view}
              columns={columns}
              fieldId={search.board}
              changeField={board => changeSearch({ board })}
              openColumn={where => {
                changeLayout('table');
                apply({ ...view, where });
              }}
              workspace={workspace}
              menu={rowMenu}
              open={openRow}
              canMove={permissions.update && !locked && !editing}
            />
          ) : layout === 'chart' && !firstUse && read.state.kind !== 'unavailable' ? (
            <ChartView
              api={api}
              table={table}
              view={view}
              noun={systemKind === 'workspace-members' ? 'members' : 'rows'}
              fieldId={search.chart}
              changeField={chart => changeSearch({ chart })}
              filter={where => apply({ ...view, where })}
            />
          ) : groupProblem ? (
            <GroupLinkProblem
              message={groupProblem}
              groups={fixedGroups(search, queryDefinition(table.definition))}
              definition={table.definition}
              disabled={editing}
              fix={groupBy =>
                apply({
                  ...view,
                  groupBy,
                  metrics: view.metrics.length || !groupBy.length ? view.metrics : [{ fn: 'count' }],
                })
              }
            />
          ) : read.state.kind === 'error' && last.current ? (
            <div className="space-y-3">
              <Alert variant="destructive">
                <AlertDescription>{`These rows could not load. ${read.state.message}`}</AlertDescription>
              </Alert>
              <div className="flex flex-wrap gap-2">
                <Button variant="outline" onClick={() => void read.refresh()}>
                  Try again
                </Button>
              </div>
              <div className="space-y-2 opacity-60">
                <p className="text-sm text-muted-foreground">
                  Showing the last results that loaded. They may be out of date.
                </p>
                {output(last.current.result)}
              </div>
            </div>
          ) : (
            <TableRead
              state={read.state}
              refresh={read.refresh}
              loading={read.state.kind === 'loading' && layout === 'table' && !summary ? rowTable([], true) : undefined}
            >
              {current =>
                current.mode === 'invalid' ? (
                  <div className="space-y-3">
                    <Alert variant="destructive">
                      <AlertDescription>
                        {pages.after
                          ? 'This page is no longer valid. The rows may have changed since it loaded.'
                          : `This search can’t run. ${current.issues.map(issue => issue.message).join(' ')}`}
                      </AlertDescription>
                    </Alert>
                    <div className="flex flex-wrap gap-2">
                      <Button variant="outline" disabled={editing} onClick={pages.after ? pages.first : clear}>
                        {pages.after ? 'Back to first rows' : 'Clear filters'}
                      </Button>
                    </div>
                    {last.current && (
                      <div className="space-y-2 opacity-60">
                        <p className="text-sm text-muted-foreground">Showing the last results that loaded.</p>
                        {output(last.current.result)}
                      </div>
                    )}
                  </div>
                ) : (
                  output(current)
                )
              }
            </TableRead>
          )}
          {layout !== 'board' &&
            layout !== 'chart' &&
            !firstUse &&
            !groupProblem &&
            (read.state.kind === 'loading' || result) &&
            !(
              result &&
              pages.page === 1 &&
              !result.nextCursor &&
              (result.mode === 'rows' ? result.records.length : result.groups.length) <= 10
            ) && (
              <div className="contents" style={noControlShadow}>
                <TablePagination
                  page={pages.page}
                  pageSize={limit}
                  count={result?.mode === 'rows' ? result.records.length : (result?.groups.length ?? 0)}
                  total={pageTotal.current.total}
                  hasNext={!!result?.nextCursor}
                  disabled={locked || editing}
                  loading={read.state.kind === 'loading'}
                  groups={summary}
                  unknownStart={!!initialAfter && !!pages.after && pageTotal.current.total === null}
                  onFirst={pages.first}
                  onPrevious={pages.previous}
                  onNext={() => {
                    if (result?.nextCursor) pages.next(result.nextCursor);
                  }}
                  onPageSize={size => {
                    pages.first();
                    setLimit(size);
                  }}
                />
              </div>
            )}
        </div>
      </section>
      {panel}
    </>
  );
}

type RowActionProps = {
  record: TableDataRow;
  permissions: RowPermissions;
  select: (next: RowSelection, element?: Element | null) => void;
  systemKind?: TableDefinition['systemKind'];
};

function GroupLinkProblem({
  message,
  groups,
  definition,
  disabled,
  fix,
}: {
  message: string;
  groups: string[];
  definition: TableDefinition['definition'];
  disabled: boolean;
  fix: (groupBy: string[]) => void;
}) {
  const labels = groups.map(id => definition.fields.find(field => field.id === id)?.label ?? 'field');
  return (
    <div className="space-y-3">
      <Alert variant="destructive">
        <AlertDescription>{message}</AlertDescription>
      </Alert>
      <div className="flex flex-wrap gap-2">
        <Button variant="outline" disabled={disabled} onClick={() => fix(groups)}>
          {labels.length ? `Group by ${labels.join(' and ')}` : 'Remove grouping'}
        </Button>
      </div>
    </div>
  );
}

function TaskPresets({
  table,
  where,
  layout,
  disabled,
  workspaceSlug,
  pick,
}: {
  table: TableDefinition;
  where: string;
  layout: Layout;
  disabled: boolean;
  workspaceSlug: string;
  pick: (layout: Layout, where: string, board?: string) => void;
}) {
  const mine = printRsql(queryDefinition(table.definition), {
    kind: 'rule',
    fieldId: taskFields.assignee,
    op: 'is-me',
    values: [],
  });
  const status =
    table.definition.fields.find(
      field => field.kind === 'single-select' && field.label.trim().toLowerCase() === 'status',
    ) ?? table.definition.fields.find(field => field.id === taskFields.runState && field.kind === 'single-select');
  const current = where === mine ? 'mine' : !where && layout === 'board' ? 'board' : !where ? 'all' : null;
  return (
    <div role="group" aria-label="Task views" className="flex flex-wrap items-center gap-2">
      <Button
        size="sm"
        variant={current === 'mine' ? 'secondary' : 'ghost'}
        aria-pressed={current === 'mine'}
        disabled={disabled}
        onClick={() => pick('table', mine)}
      >
        My tasks
      </Button>
      {status ? (
        <Button
          size="sm"
          variant={current === 'board' ? 'secondary' : 'ghost'}
          aria-pressed={current === 'board'}
          disabled={disabled}
          onClick={() => pick('board', '', status.id)}
        >
          Board
        </Button>
      ) : (
        <Button
          size="sm"
          variant="ghost"
          nativeButton={false}
          render={
            <Link
              to="/$workspaceSlug"
              params={{ workspaceSlug }}
              search={{ intent: 'add-status', tableId: table.id }}
            />
          }
        >
          Add a Status field to group tasks
        </Button>
      )}
      <Button
        size="sm"
        variant={current === 'all' && layout !== 'board' ? 'secondary' : 'ghost'}
        aria-pressed={current === 'all' && layout !== 'board'}
        disabled={disabled}
        onClick={() => pick('table', '')}
      >
        All tasks
      </Button>
    </div>
  );
}

function RowActionItems({ record, permissions, select, systemKind }: RowActionProps) {
  return (
    <>
      <DropdownMenuGroup>
        {permissions.update && (
          <DropdownMenuItem onClick={() => select({ kind: 'edit', record })}>Edit row</DropdownMenuItem>
        )}
        {systemKind === 'workspace-members' && (
          <DropdownMenuItem onClick={() => select({ kind: 'profile', record })}>Profile and photo</DropdownMenuItem>
        )}
        <DropdownMenuItem onClick={() => select({ kind: 'history', record })}>History</DropdownMenuItem>
      </DropdownMenuGroup>
      {permissions.delete && (
        <>
          <DropdownMenuSeparator />
          <DropdownMenuItem variant="destructive" onClick={() => select({ kind: 'delete', record })}>
            Delete row
          </DropdownMenuItem>
        </>
      )}
    </>
  );
}

function RowActions({
  disabled,
  label,
  record,
  permissions,
  select,
  systemKind,
}: RowActionProps & { disabled: boolean; label: string }) {
  const trigger = useRef<HTMLButtonElement>(null);
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={
          <Button
            ref={trigger}
            variant="ghost"
            size="icon-sm"
            disabled={disabled}
            aria-label={`Actions for ${label}`}
            data-row-control="actions"
            data-row-id={record.id}
          />
        }
      >
        <MoreIcon size="md" aria-hidden="true" />
      </DropdownMenuTrigger>
      <DropdownMenuContent align="end">
        <RowActionItems
          record={record}
          permissions={permissions}
          select={next => select(next, trigger.current)}
          systemKind={systemKind}
        />
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function AddressedRecord({
  recordId,
  table,
  permissions,
  api,
  workspace,
  disabled,
  close,
  refresh,
}: {
  recordId: string;
  table: TableDefinition;
  permissions: RowPermissions;
  api: TableApi;
  workspace: TableWorkspace;
  disabled: boolean;
  close: () => void;
  refresh: () => Promise<void>;
}) {
  const read = useTableRow(api, table, recordId);
  const { auto } = useAutoReview(api.workspaceId);
  const [selection, setSelection] = useState<{ kind: 'edit' | 'delete' | 'profile'; record: TableDataRow } | null>(
    null,
  );
  const [notice, setNotice] = useState('');
  const record = read.state.kind === 'ready' ? read.state.data : null;
  const unavailable = read.state.kind === 'unavailable' || (read.state.kind === 'ready' && !record);
  useEffect(() => {
    if (unavailable) setSelection(null);
  }, [unavailable]);
  const error =
    read.state.kind === 'error' ? read.state.message : read.state.kind === 'ready' ? read.state.error : null;
  const locked = disabled || read.state.kind !== 'ready' || !!error || read.state.refreshing;
  const refreshRecord = async () => {
    await read.refresh();
    await refresh();
  };
  return (
    <div className="space-y-4">
      {read.state.kind === 'loading' ? (
        <StatePanel
          kind="loading"
          heading="h3"
          title="Opening row"
          description="Loading the linked row and its history."
        />
      ) : unavailable ? (
        <UnavailableRow close={close} />
      ) : error ? (
        <StatePanel kind="error" heading="h3" title="Could not open row" description={error}>
          <Button variant="outline" onClick={() => void read.refresh()}>
            Try again
          </Button>
          <Button variant="ghost" onClick={close}>
            Back to table
          </Button>
        </StatePanel>
      ) : (
        record && (
          <>
            <div className="flex flex-wrap gap-2">
              {permissions.update && (
                <Button disabled={locked || selection !== null} onClick={() => setSelection({ kind: 'edit', record })}>
                  <EditIcon size="md" aria-hidden="true" />
                  Edit row
                </Button>
              )}
              {table.systemKind === 'workspace-members' && (
                <Button
                  variant="outline"
                  disabled={locked || selection !== null}
                  onClick={() => setSelection({ kind: 'profile', record })}
                >
                  Profile and photo
                </Button>
              )}
              {permissions.delete && (
                <Button
                  variant="outline"
                  disabled={locked || selection !== null}
                  onClick={() => setSelection({ kind: 'delete', record })}
                >
                  Delete row
                </Button>
              )}
            </div>
            {notice && (
              <p role="status" className="text-sm">
                {notice}
              </p>
            )}
            <IncomingLinkedRows table={table} record={record} api={api} workspaceSlug={workspace.slug} />
            <RowThreadPanel workspaceId={workspace.id} tableId={table.id} rowId={record.id} />
            <RecordHistory
              key={`${table.revision}/${record.id}/${record.token}`}
              table={table}
              record={record}
              permissions={permissions}
              api={api}
              workspace={workspace}
              disabled={locked || selection !== null}
              close={close}
              saved={close}
              refresh={refreshRecord}
            />
          </>
        )
      )}
      {!unavailable && selection?.kind === 'edit' && (
        <RecordEditor
          record={selection.record}
          table={table}
          api={api}
          workspace={workspace}
          disabled={locked || !permissions.update}
          close={() => setSelection(null)}
          saved={() => {
            setSelection(null);
            setNotice('Row saved.');
          }}
          refresh={refreshRecord}
        />
      )}
      {!unavailable && selection?.kind === 'delete' && (
        <RecordDelete
          auto={auto}
          record={selection.record}
          table={table}
          api={api}
          workspaceSlug={workspace.slug}
          disabled={locked || !permissions.delete}
          close={() => setSelection(null)}
          saved={close}
          refresh={refreshRecord}
        />
      )}
      {!unavailable && selection?.kind === 'profile' && (
        <MemberProfilePanel
          record={selection.record}
          table={table}
          api={api}
          workspace={workspace}
          close={() => setSelection(null)}
          refresh={refreshRecord}
        />
      )}
    </div>
  );
}

function UnavailableRow({ close }: { close: () => void }) {
  return (
    <StatePanel
      kind="unavailable"
      heading="h3"
      title="Row unavailable"
      description="This row was deleted or you no longer have access to it."
    >
      <Button variant="outline" onClick={close}>
        Back to table
      </Button>
    </StatePanel>
  );
}

function IncomingLinkedRows({
  table,
  record,
  api,
  workspaceSlug,
}: {
  table: TableDefinition;
  record: TableDataRow;
  api: TableApi;
  workspaceSlug: string;
}) {
  const pages = useCursorPages(record.id);
  const fields = useTableReverseFields(api, table.id, record.id, pages.after);
  if (fields.state.kind === 'loading')
    return (
      <StatePanel
        kind="loading"
        heading="h3"
        title="Loading incoming links"
        description="Checking rows that link to this row."
      />
    );
  if (fields.state.kind === 'error' || (fields.state.kind === 'ready' && fields.state.error))
    return (
      <StatePanel
        kind="error"
        heading="h3"
        title="Could not load incoming links"
        description={fields.state.kind === 'error' ? fields.state.message : (fields.state.error ?? '')}
      >
        <Button variant="outline" onClick={() => void fields.refresh()}>
          Try again
        </Button>
      </StatePanel>
    );
  if (fields.state.kind !== 'ready' || (!fields.state.data.fields.length && !pages.after)) return null;
  return (
    <section
      id="incoming-links"
      aria-label="Incoming linked rows"
      className="space-y-3 rounded-xl border border-border p-4"
    >
      <h3 className="text-base font-medium">Incoming linked rows</h3>
      {fields.state.data.fields.map(field => (
        <IncomingField
          key={field.fieldId}
          table={table}
          record={record}
          field={field}
          api={api}
          workspaceSlug={workspaceSlug}
        />
      ))}
      {!fields.state.data.fields.length && (
        <p className="text-sm text-muted-foreground">No reverse fields on this page.</p>
      )}
      {(pages.after || fields.state.data.nextCursor) && (
        <div className="flex gap-2">
          <Button variant="outline" size="sm" disabled={!pages.after} onClick={pages.previous}>
            Previous fields
          </Button>
          <Button
            variant="outline"
            size="sm"
            disabled={!fields.state.data.nextCursor}
            onClick={() => {
              if (fields.state.kind === 'ready' && fields.state.data.nextCursor)
                pages.next(fields.state.data.nextCursor);
            }}
          >
            Next fields
          </Button>
        </div>
      )}
    </section>
  );
}

function IncomingField({
  table,
  record,
  field,
  api,
  workspaceSlug,
}: {
  table: TableDefinition;
  record: TableDataRow;
  field: { fieldId: string; tableId: string; label: string; cardinality: 'one' | 'many' };
  api: TableApi;
  workspaceSlug: string;
}) {
  const pages = useCursorPages(field.fieldId);
  const links = useTableReverseRecords(api, table.id, record.id, field.fieldId, pages.after);
  const titles = useRowTitles(api, field.tableId, links.state.kind === 'ready' ? links.state.data.recordIds : []);
  if (
    links.state.kind === 'loading' ||
    (links.state.kind === 'ready' && links.state.data.recordIds.length > 0 && titles.state.kind === 'loading')
  )
    return <p className="text-sm">Loading {field.label}…</p>;
  if (links.state.kind === 'error' || (links.state.kind === 'ready' && links.state.error))
    return (
      <div className="space-y-2">
        <p role="alert" className="text-sm">
          Could not load {field.label}.
        </p>
        <Button variant="outline" size="sm" onClick={() => void links.refresh()}>
          Try again
        </Button>
      </div>
    );
  if (links.state.kind !== 'ready') return null;
  return (
    <div className="space-y-2">
      <h4 className="font-medium">{field.label}</h4>
      {links.state.data.recordIds.length ? (
        <ul className="list-disc pl-5 text-sm">
          {links.state.data.recordIds.map(id => (
            <li key={id}>
              <Link
                to="/$workspaceSlug/tables/$tableId"
                params={{ workspaceSlug, tableId: field.tableId }}
                search={{ row: id }}
              >
                {(titles.state.kind === 'ready' && titles.state.data[id]) || `Row ${id.slice(0, 8)}`}
              </Link>
            </li>
          ))}
        </ul>
      ) : (
        <p className="text-sm text-muted-foreground">No linked rows on this page.</p>
      )}
      {(pages.after || links.state.data.nextCursor) && (
        <div className="flex gap-2">
          <Button variant="outline" size="sm" disabled={!pages.after} onClick={pages.previous}>
            Previous rows
          </Button>
          <Button
            variant="outline"
            size="sm"
            disabled={!links.state.data.nextCursor}
            onClick={() => {
              if (links.state.kind === 'ready' && links.state.data.nextCursor) pages.next(links.state.data.nextCursor);
            }}
          >
            Next rows
          </Button>
        </div>
      )}
    </div>
  );
}

function RecordDelete({
  auto,
  record,
  table,
  api,
  workspaceSlug,
  disabled,
  close,
  saved,
  refresh,
}: {
  auto: boolean;
  record: TableDataRow;
  table: TableDefinition;
  api: TableApi;
  workspaceSlug: string;
  disabled: boolean;
  close: () => void;
  saved: () => void;
  refresh: () => Promise<void>;
}) {
  const write = useRecordMutation(api, saved);
  const sending = write.state.kind === 'sending';
  const remove = () =>
    void write.submit({
      kind: 'delete',
      requestId: crypto.randomUUID(),
      tableId: table.id,
      revision: table.revision,
      recordId: record.id,
      expectedToken: record.token,
    });
  const open = useAutoConfirm(
    auto && !disabled,
    remove,
    write.state.kind === 'rejected' || write.state.kind === 'uncertain',
  );
  const dismiss = () => {
    if (sending) return;
    close();
    if (write.state.kind !== 'idle') void refresh();
  };
  return (
    <AlertDialog
      open={open}
      onOpenChange={open => {
        if (!open) dismiss();
      }}
    >
      <AlertDialogContent>
        <AlertDialogTitle>Delete “{rowTitle(table.definition, record, table.systemKind)}”?</AlertDialogTitle>
        <AlertDialogDescription>
          The row leaves active rows. Its values stay recoverable for 30 days from Deleted rows in the ⋯ menu. A row
          that other rows still link to cannot be deleted.
        </AlertDialogDescription>
        <RecordMutationFeedback mutation={write} />
        {write.state.kind === 'rejected' && write.state.message.startsWith('Linked deletion is blocked.') && (
          <p className="text-sm underline">
            <Link
              to="/$workspaceSlug/tables/$tableId"
              params={{ workspaceSlug, tableId: table.id }}
              search={{ row: record.id }}
              onClick={dismiss}
            >
              View incoming linked rows
            </Link>
          </p>
        )}
        <AlertDialogFooter>
          <AlertDialogCancel disabled={sending}>
            {write.state.kind === 'uncertain'
              ? 'Close and inspect current rows'
              : write.state.kind === 'rejected'
                ? 'Close'
                : 'Keep row'}
          </AlertDialogCancel>
          {(write.state.kind === 'idle' || sending) && (
            <AlertDialogAction
              variant="destructive"
              disabled={disabled || sending}
              aria-busy={sending}
              onClick={remove}
            >
              {sending ? 'Deleting row…' : 'Delete row'}
            </AlertDialogAction>
          )}
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
