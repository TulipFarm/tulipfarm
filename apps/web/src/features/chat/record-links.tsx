import { Link, useParams } from '@tanstack/react-router';
import type { ReactNode } from 'react';
import type { RowView } from '@tulipfarm/conversations/row-view';
import { knowledgeCitationId, recordLink } from '@tulipfarm/conversations/layout-contracts';
import { viewSearch } from '@/features/tables/table-view';
import { workspaceRoute } from '@/router';
import { KnowledgeCitation } from './knowledge-citation';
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

function SourceLink({ citationId, children }: { citationId: string; children: ReactNode }) {
  const { workspace } = workspaceRoute.useRouteContext();
  return (
    <KnowledgeCitation workspaceId={workspace.id} citationId={citationId}>
      {children}
    </KnowledgeCitation>
  );
}

export function layoutLink(href: string, children: ReactNode, allowed: boolean) {
  if (recordLink(href)) return <RecordLink href={href}>{children}</RecordLink>;
  const citationId = knowledgeCitationId(href);
  if (citationId) return <SourceLink citationId={citationId}>{children}</SourceLink>;
  return allowed ? (
    <a href={href} target="_blank" rel="noopener noreferrer">
      {children}
    </a>
  ) : (
    <span>{children}</span>
  );
}

export function LinkedText({ children }: { children: string }) {
  return linkParts(children).map((part, index) =>
    typeof part === 'string' ? (
      part
    ) : 'citationId' in part ? (
      <SourceLink key={index} citationId={part.citationId}>
        {part.label}
      </SourceLink>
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
