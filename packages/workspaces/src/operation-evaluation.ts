import type { OperationPolicy } from './operation-controls.ts';
import type { operationRecords } from './operation-sources.ts';

export type LiveSource = Awaited<ReturnType<typeof operationRecords>>;
type Row = LiveSource['records'][number];
const normalize = (value: unknown) =>
  String(value ?? '')
    .trim()
    .toLowerCase();

export class OperationConflict extends Error {}

export function checkMapping(source: LiveSource, { mapping, definition }: OperationPolicy) {
  const fields = new Map(source.source.fields.map(f => [f.id, f.kind]));
  const invoice = definition.kind === 'invoices';
  if (
    ![mapping.label, mapping.metric, ...(mapping.filter ? [mapping.filter.field] : [])].every(key => fields.has(key)) ||
    (invoice && (!mapping.status || !fields.has(mapping.status))) ||
    (mapping.status && !fields.has(mapping.status)) ||
    !(invoice ? /date/i : /numeric|number|integer|decimal|currency|percent/i).test(fields.get(mapping.metric) ?? '')
  ) {
    throw new OperationConflict('Choose matching fields for this rule before continuing.');
  }
}

export function overlaps(left: OperationPolicy, right: OperationPolicy) {
  if (left.mapping.tableId !== right.mapping.tableId) return false;
  const a = left.mapping.filter;
  const b = right.mapping.filter;
  return !(a && b && a.field === b.field && normalize(a.value) !== normalize(b.value));
}

export function evaluateRecord({ mapping, definition }: OperationPolicy, row: Row, at: Date) {
  const { kind, threshold, action } = definition;
  const { values } = row;
  if (mapping.filter && normalize(values[mapping.filter.field]) !== normalize(mapping.filter.value)) return null;
  const record =
    String(values[mapping.label] ?? '')
      .trim()
      .slice(0, 240) || 'Untitled record';
  const raw = values[mapping.metric];
  const status = mapping.status ? normalize(values[mapping.status]) : '';
  const proposal = (decision: string, outcome: string, reason: string, review = false) => ({
    record,
    decision,
    outcome,
    reason,
    review,
  });
  if (kind === 'invoices') {
    if (/^(paid|settled|cancelled|canceled|void|voided|closed|written off|refunded)$/.test(status)) return null;
    if (typeof raw !== 'string' || !/^\d{4}-\d{2}-\d{2}/.test(raw)) return null;
    const days = Math.floor((Date.parse(at.toISOString().slice(0, 10)) - Date.parse(raw.slice(0, 10))) / 86400000);
    if (!Number.isFinite(days) || days < Math.max(1, threshold)) return null;
    if (!/^(open|overdue|unpaid|sent|outstanding|issued|past due|pending payment)$/.test(status))
      return proposal(
        'hold',
        'Hold for finance',
        /disput/.test(status)
          ? 'The invoice is disputed. Do not send a reminder.'
          : 'Check payment and dispute status before following up.',
      );
    return proposal(
      'reminder',
      'Draft reminder',
      `Hello, ${record} is ${days} days overdue. Could you confirm when we can expect payment?`,
      true,
    );
  }
  if (/^(closed|resolved|converted|disqualified|archived)$/.test(status)) return null;
  const value = typeof raw === 'number' || (typeof raw === 'string' && raw.trim()) ? Number(raw) : NaN;
  if (!Number.isFinite(value))
    return proposal('incomplete', 'Needs review', `${definition.metric} is missing or invalid.`);
  const meets = value >= threshold;
  const reason = `${definition.metric}: ${value} ${meets ? 'meets' : 'is below'} the threshold of ${threshold}.`;
  if (kind === 'support')
    return meets
      ? proposal('escalate', 'Escalate to on-call', `${reason} Urgent: ${value} customers affected.`)
      : proposal(
          'reply',
          'Draft reply',
          `Thanks for contacting support about ${record}. ${/invit|team.?mate/i.test(record) ? 'Open Members & teams and choose Invite members.' : 'Could you share the steps you took and any error you saw?'}`,
          true,
        );
  if (!meets) return null;
  return proposal('route', action, reason);
}
