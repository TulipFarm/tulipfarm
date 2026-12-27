import { Link, useParams } from '@tanstack/react-router';
import type { ReactNode } from 'react';
import type { RowView } from '@tulipfarm/conversations/row-view';
import { recordLink } from '@tulipfarm/conversations/layout-contracts';
import { viewSearch } from '@/features/tables/table-view';
import { linkParts } from './record-link-text';

export function RecordLink({ href, children }: { href: string; children: ReactNode }) {
  const workspaceSlug = useParams({ strict: false }).workspaceSlug;
  const record = recordLink(href);
  if (!record || !workspaceSlug) return <span>{children}</span>;
  return (
    <span className="chat-record-link">
      <Link
        to="/$workspaceSlug/tables/$tableId"
        params={{ workspaceSlug, tableId: record.tableId }}
        search={record.recordId ? { row: record.recordId } : {}}
      >
        {children}
      </Link>
    </span>
  );
}

export function LinkedText({ children }: { children: string }) {
  return linkParts(children).map((part, index) =>
    typeof part === 'string' ? (
      part
    ) : (
      <RecordLink key={index} href={part.href}>
        {part.label}
      </RecordLink>
    ),
  );
}

export function filteredTableSearch(view: RowView, select?: RowView['query']['options']['select']) {
  return {
    ...viewSearch({
      where: view.query.rsql,
      search: view.query.options.search,
      sort: view.query.options.sort,
      select,
      groupBy: [],
      metrics: [],
    }),
    view: 'table' as const,
  };
}
