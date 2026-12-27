import { Link, useParams } from '@tanstack/react-router';
import type { RowView } from '@tulipfarm/conversations/row-view';
import type { A2uiAdapterProps } from '@tulipfarm/sprout/a2ui';
import { Button } from '@tulipfarm/sprout/button';
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from '@tulipfarm/sprout/card';
import { MessageResponse } from '@tulipfarm/sprout/message-response';
import { Table, type TableColumn } from '@tulipfarm/sprout/table';
import { recordLink } from '@tulipfarm/conversations/layout-contracts';
import { filteredTableSearch, LinkedText, RecordLink } from './record-links';
import { tableViewFor } from './record-link-text';

export const noRowViews: RowView[] = [];
const compactRows = 10;

type Row = Record<string, unknown>;
export type LayoutTableProps = {
  label: string;
  columns: { key: string; label: string; align?: 'start' | 'end' }[];
  rows: unknown;
  caption?: unknown;
};

const asText = (value: unknown) =>
  value === null || value === undefined
    ? ''
    : typeof value === 'object'
      ? JSON.stringify(value)
      : typeof value === 'number'
        ? value.toLocaleString()
        : String(value);

export function LinkedTextAdapter({ props, context }: A2uiAdapterProps<{ text: string; variant?: string }>) {
  return (
    <div {...context.aria} className={`sprout-a2ui-text${props.variant === 'caption' ? ' sprout-a2ui-caption' : ''}`}>
      <MessageResponse
        renderLink={(href, children) =>
          recordLink(href) ? (
            <RecordLink href={href}>{children}</RecordLink>
          ) : context.allowUrl(href, 'link') ? (
            <a href={href} target="_blank" rel="noopener noreferrer">
              {children}
            </a>
          ) : (
            <span>{children}</span>
          )
        }
      >
        {asText(context.resolve(props.text))}
      </MessageResponse>
    </div>
  );
}

export function LinkedCardAdapter({
  props,
  context,
}: A2uiAdapterProps<{ title?: string; description?: string; children: string[] }>) {
  const title = asText(context.resolve(props.title));
  const description = asText(context.resolve(props.description));
  return (
    <div {...context.aria} className="sprout-a2ui-card">
      <Card size="sm">
        {(title || description) && (
          <CardHeader>
            {title && (
              <CardTitle>
                <LinkedText>{title}</LinkedText>
              </CardTitle>
            )}
            {description && (
              <CardDescription>
                <LinkedText>{description}</LinkedText>
              </CardDescription>
            )}
          </CardHeader>
        )}
        <CardContent>
          <div className="sprout-a2ui-stack" data-gap="medium">
            {context.children(props.children)}
          </div>
        </CardContent>
      </Card>
    </div>
  );
}

export function LayoutTable({
  props,
  context,
  rowViews,
}: A2uiAdapterProps<LayoutTableProps> & { rowViews: readonly RowView[] }) {
  const workspaceSlug = useParams({ strict: false }).workspaceSlug;
  const resolved = context.resolve<unknown>(props.rows);
  const rows = (Array.isArray(resolved) ? resolved : []).filter(
    (row): row is Row => row !== null && typeof row === 'object' && !Array.isArray(row),
  );
  const view = tableViewFor(
    rows,
    props.columns.map(column => column.key),
    rowViews,
  );
  const limited = context.size === 'compact' && rows.length > compactRows;
  const shown = limited ? rows.slice(0, compactRows) : rows;
  const ids = new Map(rows.map((row, index) => [row, String(index)]));
  const columns = props.columns.map((column): TableColumn<Row> => ({
    key: column.key,
    header: column.label,
    align: column.align === 'end' ? 'right' : 'left',
    cell: row => <LinkedText>{asText(row[column.key])}</LinkedText>,
  }));
  return (
    <div {...context.aria} className="sprout-a2ui-table">
      <Table
        aria-label={props.label}
        data={shown}
        columns={columns}
        getRowId={row => ids.get(row) ?? ''}
        caption={asText(context.resolve(props.caption)) || undefined}
        narrow="scroll"
      />
      {limited &&
        (view && workspaceSlug ? (
          <Button
            variant="ghost"
            size="sm"
            nativeButton={false}
            render={
              <Link
                to="/$workspaceSlug/tables/$tableId"
                params={{ workspaceSlug, tableId: view.tableId }}
                search={filteredTableSearch(view)}
              />
            }
          >
            Show all rows
          </Button>
        ) : context.expand ? (
          <Button variant="ghost" size="sm" onClick={context.expand}>
            Show all {rows.length.toLocaleString()} rows
          </Button>
        ) : null)}
    </div>
  );
}
