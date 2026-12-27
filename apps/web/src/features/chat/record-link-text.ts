import type { RowView } from '@tulipfarm/conversations/row-view';
import { knowledgeCitationId, recordLink } from '@tulipfarm/conversations/layout-contracts';

const markdownLink = /\[((?:[^\]\\]|\\.)+)\]\(([^()\s]+)\)/gu;

export type LinkPart = { label: string; href: string; tableId: string } | { label: string; citationId: string };

export function linkParts(value: string): (string | LinkPart)[] {
  const parts: (string | LinkPart)[] = [];
  let end = 0;
  for (const match of value.matchAll(markdownLink)) {
    const record = recordLink(match[2]!);
    const citationId = knowledgeCitationId(match[2]!);
    if (!record && !citationId) continue;
    if (match.index > end) parts.push(value.slice(end, match.index));
    const label = match[1]!.replace(/\\(.)/gu, '$1');
    if (record) parts.push({ label, href: match[2]!, tableId: record.tableId });
    else if (citationId) parts.push({ label, citationId });
    end = match.index + match[0].length;
  }
  if (end < value.length) parts.push(value.slice(end));
  return parts;
}

export function tableViewFor(
  rows: readonly Record<string, unknown>[],
  keys: readonly string[],
  views: readonly RowView[],
) {
  for (const key of keys) {
    const tableIds = new Set(
      rows.flatMap(row =>
        linkParts(typeof row[key] === 'string' ? row[key] : '').flatMap(part =>
          typeof part !== 'string' && 'tableId' in part ? [part.tableId] : [],
        ),
      ),
    );
    if (tableIds.size > 1) return undefined;
    const view = views.filter(item => !item.recordIds && tableIds.has(item.tableId)).at(-1);
    if (view) return view;
  }
  return undefined;
}
