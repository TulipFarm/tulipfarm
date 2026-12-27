import type { RowView } from '@tulipfarm/conversations/row-view';
import { recordLink } from '@tulipfarm/conversations/layout-contracts';

const markdownLink = /\[((?:[^\]\\]|\\.)+)\]\(([^()\s]+)\)/gu;

export type RecordLinkPart = { label: string; href: string; tableId: string };

export function linkParts(value: string): (string | RecordLinkPart)[] {
  const parts: (string | RecordLinkPart)[] = [];
  let end = 0;
  for (const match of value.matchAll(markdownLink)) {
    const record = recordLink(match[2]!);
    if (!record) continue;
    if (match.index > end) parts.push(value.slice(end, match.index));
    parts.push({ label: match[1]!.replace(/\\(.)/gu, '$1'), href: match[2]!, tableId: record.tableId });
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
          typeof part === 'string' ? [] : [part.tableId],
        ),
      ),
    );
    if (tableIds.size > 1) return undefined;
    const view = views.filter(item => !item.recordIds && tableIds.has(item.tableId)).at(-1);
    if (view) return view;
  }
  return undefined;
}
