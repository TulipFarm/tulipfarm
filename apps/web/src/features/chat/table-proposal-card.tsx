import { summarizeTableChange } from '@tulipfarm/tables/schema-summary';
import { Fragment, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import {
  CheckCircleIcon,
  CheckIcon,
  ChevronRightIcon,
  DatabaseIcon,
  RefreshIcon,
  SidebarRightIcon,
  WarningIcon,
} from '@tulipfarm/icons';
import { Link } from '@tanstack/react-router';
import { workspaceRoute } from '@/router';
import { Button } from '@tulipfarm/sprout/button';
import { Badge } from '@tulipfarm/sprout/badge';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@tulipfarm/sprout/collapsible';
import { ReviewCard } from '@tulipfarm/sprout/review-card';
import { Spinner } from '@tulipfarm/sprout/spinner';
import { Alert, AlertDescription } from '@tulipfarm/sprout/alert';
import { Disclosure } from '@/components/disclosure';
import { Table } from '@tulipfarm/sprout/table';
import { TableRead, WriteFeedback } from '@/features/tables/feedback';
import {
  useTableDetail,
  useTableRowsById,
  useTableProposalOutcome,
  useTableProposal,
  useTableProposalEffects,
  useTableProposalCommand,
} from '@/features/tables/hooks';
import { proposalProgressing as progressing, type ProposalIdentity } from '@/features/tables/queries';
import { proposalApi, proposalMessages, type ProposalApi } from '@/features/tables/proposal-api';
import { memberMessages, tableApi, type TableApi, type TableDataRow } from '@/features/tables/api';
import { transformErrorHelp } from '@/features/tables/transform-errors';
import { formatTableValue, rowLabel, rowTitle } from '@/features/tables/definition-view';
import { useOptionalCanvas, useResultAttention } from './canvas-state';
import { schemaCanvasItem } from './schema-canvas';
import { useApprovalDockEntry } from './approval-dock';
import { conversationKeys } from './queries';
import { useFeatureChanges } from '@/lib/query/use-feature-read';
import type {
  ImportAdjustment,
  ImportProgress,
  ProposalCommand,
  ProposalView,
  ReviewedPlan,
  TableDefinition,
  TableProposalOutcome,
} from '@/features/tables/review-contracts';

const separatorNames: Record<string, string> = {
  ',': 'commas (,)',
  ';': 'semicolons (;)',
  '\t': 'tabs',
  '|': 'vertical bars (|)',
};
const conversionNames = {
  text: 'text',
  numeric: 'a number',
  boolean: 'yes or no',
  date: 'a date',
  timestamp: 'a date and time',
};
const separator = (value: string) => separatorNames[value] ?? `"${value}"`;

export function importAdjustmentText(adjustment: ImportAdjustment) {
  switch (adjustment.kind) {
    case 'delimiter':
      return `Read the file using ${separator(adjustment.used)} instead of ${separator(adjustment.requested)}.`;
    case 'sheet':
      return adjustment.only
        ? `Used "${adjustment.used}", the only sheet in the file.`
        : `Used the sheet "${adjustment.used}" for "${adjustment.requested}".`;
    case 'header':
      return `Used row ${adjustment.used} as the header row instead of row ${adjustment.requested}.`;
    case 'column':
      return `Matched "${adjustment.requested}" to the column "${adjustment.used}".`;
    case 'conversion-dropped':
      return `Didn't convert "${adjustment.column}" to ${conversionNames[adjustment.conversion]} because the file has no column with that name.`;
    case 'conversion-changed':
      return `Kept "${adjustment.column}" as ${conversionNames[adjustment.used]} instead of ${conversionNames[adjustment.requested]} because some values${adjustment.example ? `, like "${adjustment.example}",` : ''} don't fit.`;
  }
}

const statusLabels = {
  pending: 'Awaiting your review',
  superseded: 'Replaced by a newer version',
  approved: 'Approved, waiting to start',
  running: 'Applying changes',
  rejected: 'Rejected',
  cancelled: 'Cancelled at a safe checkpoint',
  expired: 'Expired',
  partial: 'Partially completed',
  failed: 'Execution failed',
  completed: 'Completed',
};

const importedRecords = ({ applied, remaining }: ImportProgress) =>
  `${applied.toLocaleString()} of ${(applied + remaining).toLocaleString()} rows imported. ${remaining.toLocaleString()} not yet imported.`;

const nonResumableCodes = new Set([
  'proposal-stale',
  'proposal-expired',
  'proposal-superseded',
  'table-title-immutable',
]);

function planOutcome({ receipt, importProgress }: ProposalView['plans'][number]) {
  if (receipt?.status === 'completed') return `Applied${receipt.revision ? ` at revision ${receipt.revision}` : ''}`;
  const imported = importProgress?.applied ? importedRecords(importProgress) : null;
  if (receipt?.status === 'failed')
    return `${proposalMessages[receipt.code] ?? memberMessages[receipt.code] ?? `Reference ${receipt.code}.`} ${importProgress ? (imported ?? 'No rows were imported.') : 'Completed tables are unchanged.'}`;
  return imported ?? 'Not yet completed';
}

function applicationNote(plans: readonly ReviewedPlan[]) {
  const notes = [];
  if (plans.some(plan => plan.input.kind === 'schema' || plan.input.kind === 'records'))
    notes.push(
      'Schema and row changes apply atomically for each table, and completed tables stay applied if later work stops.',
    );
  if (plans.some(plan => plan.input.kind === 'import'))
    notes.push('Imports apply in batches, and imported rows stay applied if later work stops.');
  return [...notes, 'Approval does not grant missing permission.'].join(' ');
}

type ProposalCardProps = {
  workspaceId: string;
  chatId: string;
  id: string;
  userId: string;
  membershipId?: string | null | undefined;
  order?: number;
};

export function TableProposalCard({
  workspaceId,
  chatId,
  id,
  userId,
  membershipId,
  order = 0,
  correct,
}: ProposalCardProps & { correct: () => void }) {
  const { workspaceSlug } = workspaceRoute.useParams();
  const api = useMemo(() => proposalApi(workspaceId, chatId, id), [workspaceId, chatId, id]);
  const read = useTableProposalOutcome(api, { chatId, proposalId: id });
  const shown = useRef(false);
  if (read.state.kind === 'ready') shown.current = true;
  if (read.state.kind === 'unavailable' && read.state.status === 404 && !shown.current) return null;
  return (
    <section aria-label={read.state.kind === 'ready' ? undefined : 'Table change proposal'}>
      <TableRead state={read.state} refresh={read.refresh}>
        {outcome =>
          outcome.kind === 'proposal' ? (
            <ValidTableProposalCard
              workspaceId={workspaceId}
              chatId={chatId}
              id={id}
              userId={userId}
              membershipId={membershipId}
              order={order}
            />
          ) : (
            <section
              aria-label="Blocked table changes"
              className="my-3 min-w-0 space-y-4 rounded-xl border border-border bg-card p-4"
            >
              <h2 className="text-base font-medium">Correct invalid rows before proposing again</h2>
              <Badge variant="warning">Changes blocked</Badge>
              <p className="text-sm">
                This attempt left the schema and rows unchanged. No proposal is available to approve.
              </p>
              <p className="text-sm">
                {outcome.report.total.toLocaleString()} invalid {outcome.report.total === 1 ? 'row' : 'rows'}. Showing{' '}
                {outcome.report.records.length.toLocaleString()}
                {outcome.report.truncated ? ' of them' : ''}, with the first problem for each row.
              </p>
              <InvalidRows workspaceId={workspaceId} workspaceSlug={workspaceSlug} report={outcome.report} />
              <p className="text-sm text-muted-foreground">
                Tell the assistant how to correct the values or conversion rules, then ask for a new proposal. Further
                field errors may appear after these are corrected.
              </p>
              <div className="flex flex-wrap gap-2">
                <Button onClick={correct}>Continue in chat</Button>
                <Button
                  variant="outline"
                  nativeButton={false}
                  render={
                    <Link
                      to="/$workspaceSlug/tables/$tableId"
                      params={{ workspaceSlug, tableId: outcome.report.tableId }}
                    />
                  }
                >
                  Open table
                </Button>
                <Button
                  variant="ghost"
                  disabled={read.state.kind === 'ready' && read.state.refreshing}
                  onClick={() => void read.refresh()}
                >
                  Check report access
                </Button>
              </div>
            </section>
          )
        }
      </TableRead>
    </section>
  );
}

type BlockedReport = Extract<TableProposalOutcome, { kind: 'blocked' }>['report'];
type ReportTable = { definition: TableDefinition; systemKind?: 'workspace-members' | 'tasks' | undefined };

function InvalidRows({
  workspaceId,
  workspaceSlug,
  report,
}: {
  workspaceId: string;
  workspaceSlug: string;
  report: BlockedReport;
}) {
  const api = useMemo(() => tableApi(workspaceId), [workspaceId]);
  const detail = useTableDetail(api, report.tableId);
  const applied = detail.state.kind === 'ready' ? detail.state.data.applied : null;
  if (detail.state.kind === 'loading')
    return <InvalidRowsTable workspaceSlug={workspaceSlug} report={report} loading />;
  if (!applied || applied.revision !== report.revision)
    return <InvalidRowsTable workspaceSlug={workspaceSlug} report={report} />;
  return (
    <InvalidRowsWithValues
      api={api}
      workspaceSlug={workspaceSlug}
      report={report}
      table={{
        definition: applied.definition,
        systemKind: detail.state.kind === 'ready' ? detail.state.data.systemKind : undefined,
      }}
    />
  );
}

function InvalidRowsWithValues({
  api,
  workspaceSlug,
  report,
  table,
}: {
  api: TableApi;
  workspaceSlug: string;
  report: BlockedReport;
  table: ReportTable;
}) {
  const recordIds = useMemo(() => report.records.map(record => record.recordId), [report.records]);
  const rows = useTableRowsById(api, { id: report.tableId, revision: report.revision }, recordIds);
  const found = useMemo(
    () => new Map(rows.state.kind === 'ready' ? rows.state.data.map(row => [row.id, row]) : []),
    [rows.state],
  );
  return (
    <InvalidRowsTable
      workspaceSlug={workspaceSlug}
      report={report}
      loading={rows.state.kind === 'loading'}
      table={rows.state.kind === 'ready' ? table : undefined}
      rows={found}
    />
  );
}

const wrapCell = 'whitespace-normal wrap-break-word';

function InvalidRowsTable({
  workspaceSlug,
  report,
  loading = false,
  table,
  rows,
}: {
  workspaceSlug: string;
  report: BlockedReport;
  loading?: boolean;
  table?: ReportTable | undefined;
  rows?: ReadonlyMap<string, TableDataRow>;
}) {
  const items = report.records.map(record => {
    const row = rows?.get(record.recordId);
    const field = record.fieldId === null ? null : table?.definition.fields.find(item => item.id === record.fieldId);
    const value = table && row && field ? formatTableValue(row.values[field.id], table.definition, field.id) : null;
    return {
      recordId: record.recordId,
      label: table && row ? rowLabel(table.definition, row.values, table.systemKind) : null,
      field: record.fieldId === null ? 'Whole row' : (field?.label ?? (table ? 'New field' : record.fieldId)),
      value: value ?? '—',
      problem: transformErrorHelp(record.code, value),
    };
  });
  return (
    <Table
      aria-label="Invalid rows"
      aria-busy={loading || undefined}
      narrow="stack"
      data={items}
      getRowId={item => item.recordId}
      columns={[
        {
          key: 'label',
          header: 'Row',
          cell: item => (
            <Link
              to="/$workspaceSlug/tables/$tableId"
              params={{ workspaceSlug, tableId: report.tableId }}
              search={{ row: item.recordId }}
            >
              <span
                className={`font-medium text-primary-text underline-offset-4 hover:underline in-focus-visible:underline ${item.label ? wrapCell : 'break-all font-mono text-xs'}`}
              >
                {item.label ?? (loading ? 'Loading row…' : item.recordId)}
              </span>
            </Link>
          ),
        },
        { key: 'field', header: 'Field', cell: item => <span className={wrapCell}>{item.field}</span> },
        { key: 'value', header: 'Value', cell: item => <span className={wrapCell}>{item.value}</span> },
        {
          key: 'problem',
          header: 'Problem and fix',
          cell: item => <span className="whitespace-normal wrap-anywhere">{item.problem}</span>,
        },
      ]}
    />
  );
}

export function proposalTitle(plans: readonly ReviewedPlan[]) {
  const [plan] = plans;
  if (plans.length !== 1 || !plan) return `Change ${plans.length} tables`;
  const label = plan.after.label;
  return plan.input.kind === 'archive'
    ? `Archive ${label} table`
    : plan.input.kind === 'restore'
      ? `Restore ${label} table`
      : plan.input.kind === 'import'
        ? `Import rows into ${label}`
        : plan.input.kind === 'records'
          ? `Change rows in ${label}`
          : plan.before
            ? `Change ${label} table`
            : `Create ${label} table`;
}

function FieldPreview({ plan }: { plan: ReviewedPlan }) {
  const [expanded, setExpanded] = useState(false);
  const previous = new Map(plan.before?.fields.map(field => [field.id, field]));
  const current = new Set(plan.after.fields.map(field => field.id));
  const changes = [
    ...(plan.before?.fields ?? []).filter(field => !current.has(field.id)).map(field => ({ field, status: 'Removed' })),
    ...plan.after.fields.flatMap(field => {
      const old = previous.get(field.id);
      if (old && JSON.stringify(old) === JSON.stringify(field)) return [];
      return [
        {
          field,
          status: old ? (old.label !== field.label ? `Was ${old.label}` : 'Changed') : plan.before ? 'Added' : '',
        },
      ];
    }),
  ];
  if (!changes.length) return null;
  return (
    <div className="mt-2 w-full">
      <ul aria-label={`Proposed fields for ${plan.after.label}`} className="divide-y text-xs">
        {(expanded ? changes : changes.slice(0, 4)).map(({ field, status }) => (
          <li key={field.id} className="flex flex-wrap items-baseline justify-between gap-x-2 py-1.5">
            <span className="wrap-anywhere">{field.label}</span>
            <span className="text-muted-foreground">
              {[status, field.kind.replaceAll('-', ' '), field.required && 'Required'].filter(Boolean).join(' · ')}
            </span>
          </li>
        ))}
      </ul>
      {changes.length > 4 && (
        <Button variant="ghost" size="sm" aria-expanded={expanded} onClick={() => setExpanded(!expanded)}>
          {expanded ? 'Show less' : `Show ${changes.length - 4} more`}
        </Button>
      )}
    </div>
  );
}

const newTableVisibility = 'Everyone in its owning team will be able to see and edit it.';

function planSummary(plan: ReviewedPlan) {
  const rows = `${plan.effectCount.toLocaleString()} ${plan.effectCount === 1 ? 'row' : 'rows'}`;
  if (plan.input.kind === 'archive') return 'Archive · rows are kept, and the table can be restored';
  if (plan.input.kind === 'restore') return 'Restore · the table and its rows are available again';
  if (plan.input.kind === 'import') return `Import · ${rows}`;
  if (plan.input.kind === 'records') return `Row changes · ${rows}`;
  const tableChanges = summarizeTableChange(plan.before, plan.after);
  if (!plan.before)
    return [
      `New table · ${plan.after.fields.length} ${plan.after.fields.length === 1 ? 'field' : 'fields'}`,
      ...tableChanges,
    ].join(' · ');
  const before = new Map(plan.before.fields.map(field => [field.id, JSON.stringify(field)]));
  const added = plan.after.fields.filter(field => !before.has(field.id)).length;
  const changed = plan.after.fields.filter(
    field => before.has(field.id) && before.get(field.id) !== JSON.stringify(field),
  ).length;
  const removed = plan.before.fields.length - (plan.after.fields.length - added);
  const fields = [added && `${added} added`, changed && `${changed} changed`, removed && `${removed} removed`].filter(
    Boolean,
  );
  const changes = [...(fields.length ? [`Fields ${fields.join(', ')}`] : []), ...tableChanges];
  return [...(changes.length ? changes : ['No field changes']), ...(plan.effectCount ? [rows] : [])].join(' · ');
}

const badgeVariant = (status: ProposalView['status']) =>
  status === 'completed'
    ? 'success'
    : status === 'pending'
      ? 'info'
      : status === 'failed' || status === 'rejected'
        ? 'destructive'
        : status === 'approved' || status === 'superseded'
          ? 'secondary'
          : 'warning';

function ValidTableProposalCard({ workspaceId, chatId, id, userId, membershipId, order = 0 }: ProposalCardProps) {
  const { workspaceSlug } = workspaceRoute.useParams();
  const { membership } = workspaceRoute.useRouteContext();
  const api = useMemo(
    () => proposalApi(workspaceId, chatId, id, membership?.role === 'admin'),
    [workspaceId, chatId, id, membership?.role],
  );
  const identity = { chatId, proposalId: id };
  const read = useTableProposal(api, identity);
  const write = useTableProposalCommand(api, identity);
  const canvas = useOptionalCanvas();
  const loaded = read.state.kind === 'ready' ? read.state.data : null;
  useResultAttention(`table-proposal:${id}`, loaded?.status === 'pending', 'Table changes need your review');
  const title = loaded?.content === 'available' ? proposalTitle(loaded.manifest.plans) : 'Table changes';
  const available = loaded?.content === 'available' ? loaded : null;
  const hasSchemaPlan = !!available?.manifest.plans.some(plan => plan.input.kind === 'schema');
  const dock = useApprovalDockEntry({
    id,
    title,
    status: loaded?.status ?? 'loading',
    order,
    label: available?.manifest.label,
    schema: hasSchemaPlan,
    fields: available?.manifest.plans
      .flatMap(plan =>
        plan.input.kind === 'schema' ? plan.after.fields.map(field => `${plan.after.label}/${field.label}`) : [],
      )
      .join('\n'),
  });
  const { change } = useFeatureChanges();
  const proposalStatus = loaded?.status;
  const seenStatus = useRef(proposalStatus);
  useEffect(() => {
    const previous = seenStatus.current;
    seenStatus.current = proposalStatus;
    if (previous && proposalStatus && previous !== proposalStatus)
      void change({ keys: [conversationKeys.histories(chatId)] });
  }, [proposalStatus, chatId, change]);
  const refresh = read.refresh;
  const pending = loaded?.status === 'pending';
  useEffect(() => {
    if (dock && !dock.latest && pending) void refresh();
  }, [dock?.latest]);
  const expiresAt = available?.manifest.expiresAt;
  useEffect(() => {
    if (!pending || !expiresAt) return;
    const wait = Date.parse(expiresAt) - Date.now() + 1_000;
    if (!(wait < 2 ** 31 - 1)) return;
    const timer = setTimeout(() => void refresh(), Math.max(0, wait));
    return () => clearTimeout(timer);
  }, [pending, expiresAt]);
  const heading = useRef<HTMLHeadingElement>(null);
  const approvalFocus = useRef<Element | null>(null);
  useEffect(() => {
    const moved = (event: FocusEvent) => {
      if (event.target !== approvalFocus.current && event.target !== document.body) approvalFocus.current = null;
    };
    document.addEventListener('focusin', moved);
    return () => document.removeEventListener('focusin', moved);
  }, []);
  useEffect(() => {
    if (loaded?.status !== 'completed' || !approvalFocus.current) return;
    if (document.activeElement === approvalFocus.current || document.activeElement === document.body)
      heading.current?.focus();
    approvalFocus.current = null;
  }, [loaded?.status]);
  const [effectReads, setEffectReads] = useState<Record<string, boolean>>({});
  const effectsReady = useCallback(
    (tableId: string, ready: boolean) =>
      setEffectReads(previous => (previous[tableId] === ready ? previous : { ...previous, [tableId]: ready })),
    [],
  );
  const locked = write.state.kind === 'sending' || write.state.kind === 'uncertain';
  const writeFailed = write.state.kind === 'uncertain' || write.state.kind === 'rejected';
  useEffect(() => {
    if (writeFailed) void refresh();
  }, [writeFailed]);
  const decided = !!loaded && loaded.status !== 'pending';
  useEffect(() => {
    if (writeFailed && decided) write.reset();
  }, [writeFailed, decided]);
  const refreshing = read.state.kind === 'ready' && read.state.refreshing;
  const feedback = (view: ProposalView) => (
    <>
      {write.state.kind !== 'sending' && (
        <WriteFeedback
          state={write.state}
          checkStatus={() => void read.refresh()}
          retry={command => void write.submit(command)}
        />
      )}
      {read.delayed && progressing(view) && (
        <p role="status" className="text-sm text-muted-foreground">
          Automatic checks stopped after a minute. Use Check proposal status to follow unfinished work.
        </p>
      )}
    </>
  );
  const expanded = (
    <section aria-label="Table change proposal" className="min-w-0">
      <TableRead state={read.state} refresh={read.refresh}>
        {view => {
          const checkStatus = (
            <Button
              variant="ghost"
              size="icon-sm"
              title="Check proposal status"
              aria-label="Check proposal status"
              aria-busy={refreshing}
              disabled={refreshing}
              onClick={() => void read.refresh()}
            >
              <RefreshIcon size="md" aria-hidden="true" />
            </Button>
          );
          if (view.content === 'redacted')
            return (
              <div className="max-h-64 overflow-y-auto">
                <ReviewCard
                  icon={<DatabaseIcon size="sm" />}
                  title="Table changes"
                  badge={{ label: statusLabels[view.status], variant: badgeVariant(view.status) }}
                  status={
                    <>
                      {feedback(view)}
                      <div>{checkStatus}</div>
                    </>
                  }
                >
                  <p role="status" className="text-sm">
                    History values expired. Proposal values were permanently removed on{' '}
                    {new Date(view.manifest.redactedAt).toLocaleString()}.
                  </p>
                  <p className="text-sm text-muted-foreground">
                    The original digest and execution outcomes remain available. Ask for a new proposal to make further
                    changes.
                  </p>
                  <ul className="space-y-1 text-sm">
                    {view.plans.map((plan, index) => (
                      <li key={plan.tableId}>
                        Table {index + 1}: {plan.receipt?.status ?? 'Not completed'}
                        {plan.importProgress?.applied ? `. ${importedRecords(plan.importProgress)}` : ''}
                      </li>
                    ))}
                  </ul>
                  <p className="break-all font-mono text-xs text-muted-foreground">{view.digest}</p>
                </ReviewCard>
              </div>
            );
          const requester =
            view.manifest.requester.userId === userId &&
            (membershipId === undefined || view.manifest.requester.membershipId === membershipId);
          const current =
            view.freshness === 'current' && !view.expired && Date.parse(view.manifest.expiresAt) > Date.now();
          const nonResumableFailure =
            view.freshness === 'stale' ||
            view.plans.some(item => item.receipt?.status === 'failed' && nonResumableCodes.has(item.receipt.code));
          const blockedBySkill = view.blockedReason === 'skill-unavailable';
          const disabled = locked || !!(read.state.kind === 'ready' && (read.state.error || read.state.refreshing));
          const effectsLoaded = view.manifest.plans.every(
            plan => plan.effectCount === 0 || effectReads[plan.input.tableId],
          );
          const submit = (action: 'approve' | 'reject' | 'cancel' | 'resume') => {
            if (locked) return;
            dock?.activate();
            if (action === 'approve' || action === 'resume') {
              approvalFocus.current = document.activeElement;
            }
            const common = { commandId: crypto.randomUUID(), digest: view.digest };
            const command: ProposalCommand =
              action === 'approve' || action === 'reject'
                ? { ...common, decision: action }
                : { ...common, operation: action };
            void write.submit(command);
          };
          const requestFreshProposal = () => {
            canvas?.requestComposer(
              `Please create an updated proposal for "${title}" using the current workspace state.`,
            );
          };
          const label = (tableId: string) =>
            view.manifest.plans.find(item => item.input.tableId === tableId)?.after.label ?? 'another table';
          const hasSchema = view.manifest.plans.some(plan => plan.input.kind === 'schema');
          const completed = view.plans.filter(plan => plan.receipt?.status === 'completed').length;
          const done = view.status === 'completed';
          const failed = view.status === 'failed';
          const onlyPlan = view.manifest.plans.length === 1 ? view.manifest.plans[0] : undefined;
          const createsTables = view.manifest.plans.every(plan => plan.input.kind === 'schema' && !plan.before);
          const sending =
            write.state.kind === 'sending'
              ? 'decision' in write.state.input
                ? write.state.input.decision
                : write.state.input.operation
              : null;
          const uncertain = write.state.kind === 'uncertain' && !done;
          const commandLabels = {
            approve: 'Recording your approval',
            reject: 'Rejecting proposal',
            cancel: 'Cancelling unfinished work',
            resume: 'Resuming unfinished work',
          };
          const stateTitle = sending
            ? commandLabels[sending]
            : uncertain
              ? 'Outcome not confirmed'
              : done
                ? onlyPlan?.input.kind === 'schema' && !onlyPlan.before
                  ? `${onlyPlan.after.label} table created`
                  : onlyPlan?.input.kind === 'archive'
                    ? `${onlyPlan.after.label} table archived`
                    : onlyPlan?.input.kind === 'restore'
                      ? `${onlyPlan.after.label} table restored`
                      : 'Changes applied'
                : blockedBySkill
                  ? 'Skill unavailable'
                  : failed && nonResumableFailure
                    ? onlyPlan
                      ? `${onlyPlan.after.label} proposal is out of date`
                      : 'Proposal out of date'
                    : view.status === 'pending'
                      ? title
                      : view.status === 'approved'
                        ? 'Approval recorded'
                        : statusLabels[view.status];
          const details = (
            <>
              <ul aria-label="Tables in this proposal" className="divide-y border-y">
                {view.manifest.plans.map(plan => {
                  const outcome = view.plans.find(item => item.tableId === plan.input.tableId);
                  return (
                    <li
                      key={plan.input.tableId}
                      className="flex flex-wrap items-center justify-between gap-x-4 gap-y-1 py-3 text-sm"
                    >
                      <div className="min-w-0 flex-1">
                        <p className="font-medium text-foreground wrap-anywhere">{plan.after.label}</p>
                        <p className="text-xs text-muted-foreground">
                          {planSummary(plan)}
                          {plan.input.dependsOn.length > 0 &&
                            ` · Runs after ${plan.input.dependsOn.map(label).join(', ')}`}
                        </p>
                        {view.status === 'pending' && plan.input.kind === 'schema' && !plan.before && (
                          <p className="text-xs text-muted-foreground">{newTableVisibility}</p>
                        )}
                      </div>
                      <Badge
                        variant={
                          outcome?.receipt?.status === 'completed'
                            ? 'success'
                            : outcome?.receipt?.status === 'failed'
                              ? 'destructive'
                              : 'secondary'
                        }
                      >
                        {outcome?.receipt?.status === 'completed'
                          ? 'Done'
                          : outcome?.receipt?.status === 'failed'
                            ? 'Failed'
                            : 'Pending'}
                      </Badge>
                      {view.status !== 'pending' && (
                        <p className="w-full text-xs text-muted-foreground">
                          {outcome ? planOutcome(outcome) : 'Not yet completed'}
                        </p>
                      )}
                    </li>
                  );
                })}
              </ul>
              {view.manifest.plans.map(plan => (
                <Fragment key={plan.input.tableId}>
                  {plan.input.kind === 'schema' && plan.input.transforms.outputs.length > 0 && (
                    <Disclosure title={`Transformation rules · ${plan.after.label}`}>
                      <div className="space-y-3">
                        {plan.input.transforms.outputs.map(output => (
                          <div key={output.fieldId}>
                            <p className="text-sm font-medium">
                              {plan.after.fields.find(field => field.id === output.fieldId)?.label ?? 'Field'}
                            </p>
                            <pre className="overflow-auto whitespace-pre-wrap break-all text-xs">
                              {JSON.stringify(output.expression, null, 2)}
                            </pre>
                          </div>
                        ))}
                      </div>
                    </Disclosure>
                  )}
                  {plan.input.kind === 'import' && plan.importAdjustments?.length ? (
                    <section className="space-y-1 text-sm">
                      <p className="font-medium">Adjusted to fit your file</p>
                      <ul className="list-disc space-y-1 pl-5">
                        {plan.importAdjustments.map(adjustment => {
                          const text = importAdjustmentText(adjustment);
                          return <li key={text}>{text}</li>;
                        })}
                      </ul>
                    </section>
                  ) : null}
                  {plan.input.kind === 'import' && (
                    <Disclosure title={`Import mapping · ${plan.after.label}`}>
                      <section className="space-y-3">
                        <p className="text-sm">
                          Source{' '}
                          {
                            {
                              file: 'attached file',
                              'stored-file': 'file in Files',
                              integration: 'integration result',
                            }[plan.input.reference.kind]
                          }
                        </p>
                        <ul className="space-y-1 text-sm">
                          {plan.input.mappings.map(mapping => (
                            <li key={mapping.fieldId}>
                              {mapping.sourceColumn} →{' '}
                              {plan.after.fields.find(field => field.id === mapping.fieldId)?.label ?? 'Field'}
                            </li>
                          ))}
                        </ul>
                        <p className="text-sm">
                          Match on{' '}
                          {plan.input.matchFieldIds
                            .map(fieldId => plan.after.fields.find(field => field.id === fieldId)?.label ?? 'Field')
                            .join(' + ')}
                          . Ambiguous matches are blocked.
                        </p>
                        {plan.audience && (
                          <div className="space-y-1 text-sm">
                            <p>
                              {plan.audience.teams.length} {plan.audience.teams.length === 1 ? 'team' : 'teams'} and{' '}
                              {plan.audience.members.length} {plan.audience.members.length === 1 ? 'person' : 'people'}{' '}
                              have access.
                            </p>
                            <p>
                              File references retain independent permissions. Source-access loss stops unfinished
                              imports, not completed copies.
                            </p>
                          </div>
                        )}
                      </section>
                    </Disclosure>
                  )}
                  <ProposalEffects
                    key={`${view.digest}/${plan.input.tableId}`}
                    workspaceId={workspaceId}
                    api={api}
                    identity={identity}
                    plan={plan}
                    digest={view.digest}
                    onReady={effectsReady}
                  />
                </Fragment>
              ))}
            </>
          );
          return (
            <div className="overflow-hidden rounded-xl border border-input bg-card">
              <header
                className={
                  done
                    ? 'flex items-center gap-3 bg-success-subtle px-4 py-2.5 text-success'
                    : 'flex items-start gap-3 px-4 pt-3 pb-2.5'
                }
              >
                <span className="mt-0.5 shrink-0">
                  {sending || (progressing(view) && !read.delayed) ? (
                    <Spinner aria-hidden="true" />
                  ) : done ? (
                    <CheckIcon size="lg" aria-hidden="true" />
                  ) : failed ? (
                    <span className="text-destructive">
                      <WarningIcon size="lg" aria-hidden="true" />
                    </span>
                  ) : (
                    <DatabaseIcon size="lg" aria-hidden="true" />
                  )}
                </span>
                <div className="min-w-0 flex-1" role="status">
                  <h2 ref={heading} tabIndex={-1} className="text-sm font-medium wrap-anywhere">
                    {stateTitle}
                  </h2>
                  <p className={done ? 'text-xs' : 'text-xs text-muted-foreground'}>
                    {sending
                      ? 'Sending your decision…'
                      : uncertain
                        ? 'Check status before retrying.'
                        : blockedBySkill
                          ? membership?.role === 'admin'
                            ? 'Enable the skill or give yourself access in Skills, then try again.'
                            : 'This change uses a skill that is disabled or inaccessible. Ask an admin to enable it.'
                          : failed && nonResumableFailure
                            ? 'Workspace data or permissions changed before this ran. Ask the assistant for a fresh proposal.'
                            : view.status === 'pending'
                              ? onlyPlan
                                ? `${planSummary(onlyPlan)} · Nothing created yet`
                                : `${view.plans.length} table changes to review · Nothing applied yet`
                              : `${completed} of ${view.plans.length} table changes completed${view.status === 'approved' ? ' · Waiting to start' : ''}`}
                  </p>
                </div>
                {checkStatus}
              </header>
              <div className="max-h-44 space-y-2.5 overflow-y-auto px-4 py-2">
                {!requester && (
                  <Alert>
                    <AlertDescription>
                      Only the person who requested these changes can approve, reject, cancel, or resume them.
                    </AlertDescription>
                  </Alert>
                )}
                {view.freshness === 'stale' && !failed && (
                  <Alert variant="destructive">
                    <AlertDescription>
                      Affected data or permissions changed. Ask the assistant in this chat for a new proposal. This
                      review cannot authorize changed effects.
                    </AlertDescription>
                  </Alert>
                )}
                {view.status === 'superseded' && (
                  <Alert>
                    <AlertDescription>
                      A newer version in this chat replaced these changes. Review the latest version instead.
                    </AlertDescription>
                  </Alert>
                )}
                {(view.expired || (!current && view.freshness === 'current')) &&
                  !['completed', 'superseded'].includes(view.status) && (
                    <Alert>
                      <AlertDescription>
                        This review expired. Ask the assistant for a new proposal and review its effects before
                        approving.
                      </AlertDescription>
                    </Alert>
                  )}
                {view.manifest.plans.some(plan => plan.input.kind === 'import' && plan.audience) && (
                  <p className="text-xs text-muted-foreground">
                    Imported rows follow destination table permissions. Administrators can access the copy.
                  </p>
                )}
                {feedback(view)}
                {done ? (
                  <Collapsible>
                    <CollapsibleTrigger render={<Button variant="ghost" size="sm" />}>
                      <ChevronRightIcon size="sm" aria-hidden="true" />
                      Completed changes
                    </CollapsibleTrigger>
                    <CollapsibleContent>
                      <div className="pt-2">{details}</div>
                    </CollapsibleContent>
                  </Collapsible>
                ) : view.status === 'pending' && onlyPlan && onlyPlan.input.kind === 'schema' && !onlyPlan.before ? (
                  <>
                    <p className="text-xs text-muted-foreground">{newTableVisibility}</p>
                    <FieldPreview plan={onlyPlan} />
                  </>
                ) : (
                  <>
                    {details}
                    {view.status === 'pending' && onlyPlan?.input.kind === 'schema' && <FieldPreview plan={onlyPlan} />}
                  </>
                )}
                <Collapsible>
                  <CollapsibleTrigger render={<Button variant="ghost" size="sm" />}>
                    <ChevronRightIcon size="sm" aria-hidden="true" />
                    Approval details
                  </CollapsibleTrigger>
                  <CollapsibleContent>
                    <p className="pt-1.5 text-xs text-muted-foreground">
                      Review expires {new Date(view.manifest.expiresAt).toLocaleString()}.{' '}
                      {applicationNote(view.manifest.plans)}
                    </p>
                  </CollapsibleContent>
                </Collapsible>
              </div>
              {requester && !effectsLoaded && ['pending', 'cancelled', 'failed', 'partial'].includes(view.status) && (
                <p role="status" className="px-4 text-xs text-muted-foreground">
                  Row effects are not ready. Open Row effects to check or retry before approving or resuming.
                </p>
              )}
              {progressing(view) && (
                <p className="px-4 text-xs text-muted-foreground">
                  Work continues if you leave this chat. Cancellation stops unfinished work at a safe checkpoint.
                </p>
              )}
              <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/60 px-4 py-2.5">
                {hasSchema && canvas && (
                  <Button
                    variant="ghost"
                    size="sm"
                    onClick={() => canvas.show(schemaCanvasItem(workspaceId, chatId, id, title))}
                  >
                    <SidebarRightIcon size="sm" aria-hidden="true" />
                    Open schema
                  </Button>
                )}
                <div className="ml-auto flex flex-wrap items-center gap-2">
                  {requester && view.status === 'pending' && (
                    <>
                      <Button
                        variant="ghost"
                        size="sm"
                        disabled={disabled || view.expired}
                        aria-busy={sending === 'reject'}
                        onClick={() => submit('reject')}
                      >
                        {sending === 'reject' ? 'Declining…' : 'Decline'}
                      </Button>
                      <Button
                        size="sm"
                        disabled={disabled || !current || blockedBySkill || !effectsLoaded}
                        aria-busy={sending === 'approve'}
                        onClick={() => submit('approve')}
                      >
                        {sending === 'approve'
                          ? 'Applying…'
                          : createsTables
                            ? onlyPlan
                              ? 'Create table'
                              : 'Create tables'
                            : view.manifest.plans.every(plan => plan.input.kind === 'archive')
                              ? 'Archive table'
                              : view.manifest.plans.every(plan => plan.input.kind === 'restore')
                                ? 'Restore table'
                                : 'Apply changes'}
                      </Button>
                    </>
                  )}
                  {requester &&
                    view.decision === 'approve' &&
                    !['completed', 'rejected', 'cancelled', 'expired'].includes(view.status) && (
                      <Button variant="ghost" size="sm" disabled={disabled} onClick={() => submit('cancel')}>
                        {sending === 'cancel' ? 'Cancelling…' : 'Cancel'}
                      </Button>
                    )}
                  {requester && failed && nonResumableFailure && canvas && (
                    <Button size="sm" onClick={requestFreshProposal}>
                      Ask for fresh proposal
                    </Button>
                  )}
                  {requester &&
                    view.decision === 'approve' &&
                    ['cancelled', 'failed', 'partial'].includes(view.status) &&
                    !nonResumableFailure && (
                      <Button
                        size="sm"
                        disabled={disabled || !current || blockedBySkill || !effectsLoaded}
                        aria-busy={sending === 'resume'}
                        onClick={() => submit('resume')}
                      >
                        {sending === 'resume' ? 'Resuming…' : 'Resume unfinished work'}
                      </Button>
                    )}
                  {done && onlyPlan && (
                    <Button
                      size="sm"
                      nativeButton={false}
                      render={
                        <Link
                          to="/$workspaceSlug/tables/$tableId"
                          params={{ workspaceSlug, tableId: onlyPlan.input.tableId }}
                        />
                      }
                    >
                      View table
                    </Button>
                  )}
                  {done && !onlyPlan && (
                    <Button
                      size="sm"
                      nativeButton={false}
                      render={<Link to="/$workspaceSlug/tables" params={{ workspaceSlug }} />}
                    >
                      View tables
                    </Button>
                  )}
                </div>
              </div>
            </div>
          );
        }}
      </TableRead>
    </section>
  );
  if (!dock) return expanded;
  const review = () => {
    dock.activate();
    if (loaded?.content === 'available' && loaded.manifest.plans.some(plan => plan.input.kind === 'schema'))
      canvas?.show(schemaCanvasItem(workspaceId, chatId, id, title));
  };
  const inlineBusy = loaded ? progressing(loaded) : true;
  const inlineDone = loaded?.status === 'completed';
  const inlineFailed = loaded?.status === 'failed';
  return (
    <>
      <div className="my-2 flex items-center gap-3 rounded-lg border border-border/70 bg-card/60 px-3 py-2">
        <span className="shrink-0 text-muted-foreground">
          {inlineBusy ? (
            <Spinner aria-hidden="true" />
          ) : inlineDone ? (
            <span className="text-success">
              <CheckCircleIcon size="md" aria-hidden="true" />
            </span>
          ) : inlineFailed ? (
            <span className="text-destructive">
              <WarningIcon size="md" aria-hidden="true" />
            </span>
          ) : (
            <DatabaseIcon size="md" aria-hidden="true" />
          )}
        </span>
        <div className="min-w-0 flex-1">
          <p className="truncate text-sm font-medium">{title}</p>
          <p className="text-xs text-muted-foreground">
            {loaded ? statusLabels[loaded.status] : 'Loading table changes…'}
          </p>
        </div>
        {dock.active && !dock.collapsed ? (
          <Badge variant={loaded ? badgeVariant(loaded.status) : 'secondary'}>Reviewing below</Badge>
        ) : (
          <Button variant="outline" size="sm" onClick={review}>
            {inlineDone ? 'View summary' : 'Review'}
          </Button>
        )}
      </div>
      {dock.active && dock.target && createPortal(expanded, dock.target)}
    </>
  );
}

function useEffectRowTitles(workspaceId: string, tableId: string, recordIds: readonly string[]) {
  const api = useMemo(() => tableApi(workspaceId), [workspaceId]);
  const detail = useTableDetail(api, tableId, recordIds.length > 0);
  const applied = detail.state.kind === 'ready' ? detail.state.data.applied : null;
  const systemKind = detail.state.kind === 'ready' ? detail.state.data.systemKind : undefined;
  const rows = useTableRowsById(
    api,
    { id: tableId, revision: applied?.revision ?? '' },
    recordIds,
    !!applied && recordIds.length > 0,
  );
  return useMemo(
    () =>
      new Map(
        applied && rows.state.kind === 'ready'
          ? rows.state.data.map(row => [row.id, rowTitle(applied.definition, row, systemKind)] as const)
          : [],
      ),
    [applied, rows.state, systemKind],
  );
}

function ProposalEffects({
  workspaceId,
  api,
  identity,
  plan,
  digest,
  onReady,
}: {
  workspaceId: string;
  api: ProposalApi;
  identity: ProposalIdentity;
  plan: ReviewedPlan;
  digest: string;
  onReady: (tableId: string, ready: boolean) => void;
}) {
  const [cursors, setCursors] = useState<number[]>([-1]);
  const after = cursors.at(-1) ?? -1;
  const read = useTableProposalEffects(api, identity, plan.input.tableId, digest, plan.effectCount, after);
  const ready = read.state.kind === 'ready' && !read.state.error && !read.state.refreshing;
  const existing = useMemo(
    () =>
      read.state.kind === 'ready'
        ? read.state.data.items.flatMap(({ effect }) => (effect.kind === 'create' ? [] : [effect.recordId]))
        : [],
    [read.state],
  );
  const titles = useEffectRowTitles(workspaceId, plan.input.tableId, existing);
  useEffect(() => {
    onReady(plan.input.tableId, ready);
    return () => onReady(plan.input.tableId, false);
  }, [onReady, plan.input.tableId, ready]);
  if (plan.effectCount === 0) return null;
  return (
    <Disclosure title={`Row effects · ${plan.after.label} (${plan.effectCount.toLocaleString()})`}>
      <p className="mb-3 text-sm text-muted-foreground">
        The first page is a sample of the exact effects. Use the page controls to inspect every affected row.
      </p>
      <TableRead state={read.state} refresh={read.refresh}>
        {page => (
          <div className="space-y-3">
            {page.items.map(({ ordinal, effect }) => (
              <section key={ordinal} className="space-y-2 border-t border-border pt-3">
                <h4 className="break-words text-sm font-medium">
                  {effect.kind === 'create' ? 'Create' : effect.kind === 'delete' ? 'Delete' : 'Update'}{' '}
                  {titles.get(effect.recordId) ??
                    rowLabel(
                      effect.after ? plan.after : (plan.before ?? plan.after),
                      effect.after ?? effect.before ?? {},
                    )}
                </h4>
                <Table
                  aria-label={`Field changes for row ${ordinal}`}
                  getRowId={row => row.id}
                  data={[
                    ...new Set([
                      ...plan.after.fields.map(field => field.id),
                      ...(plan.before?.fields.map(field => field.id) ?? []),
                      ...Object.keys(effect.before ?? {}),
                      ...Object.keys(effect.after ?? {}),
                    ]),
                  ]
                    .filter(id => Object.hasOwn(effect.before ?? {}, id) || Object.hasOwn(effect.after ?? {}, id))
                    .map(id => ({
                      id,
                      label:
                        plan.after.fields.find(field => field.id === id)?.label ??
                        plan.before?.fields.find(field => field.id === id)?.label ??
                        id,
                      before:
                        effect.before === null
                          ? 'No row'
                          : formatTableValue(effect.before[id], plan.before ?? plan.after, id),
                      after: effect.after === null ? 'Row deleted' : formatTableValue(effect.after[id], plan.after, id),
                    }))}
                  columns={[
                    { key: 'label', header: 'Field' },
                    {
                      key: 'before',
                      header: 'Before',
                      cell: row => <span className="whitespace-pre-wrap break-all">{row.before}</span>,
                    },
                    {
                      key: 'after',
                      header: 'After',
                      cell: row => <span className="whitespace-pre-wrap break-all">{row.after}</span>,
                    },
                  ]}
                />
              </section>
            ))}
            <nav aria-label={`Effects for ${plan.after.label}`} className="flex flex-wrap items-center gap-2">
              <Button
                variant="outline"
                disabled={cursors.length === 1 || read.state.kind !== 'ready' || read.state.refreshing}
                onClick={() => setCursors(items => items.slice(0, -1))}
              >
                Previous effects
              </Button>
              <span className="text-sm">
                Page {cursors.length} · {page.total.toLocaleString()} effects
              </span>
              <Button
                variant="outline"
                disabled={page.nextCursor === null || read.state.kind !== 'ready' || read.state.refreshing}
                onClick={() => {
                  const cursor = page.nextCursor;
                  if (cursor !== null) setCursors(items => [...items, cursor]);
                }}
              >
                Next effects
              </Button>
            </nav>
          </div>
        )}
      </TableRead>
    </Disclosure>
  );
}
