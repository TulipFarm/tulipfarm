import { type ReactNode, useEffect, useMemo, useState } from 'react';
import { Link } from '@tanstack/react-router';
import { type RunDetail, type Trigger } from '@tulipfarm/workflows/contracts';
import { Button } from '@tulipfarm/sprout/button';
import { Checkbox } from '@tulipfarm/sprout/checkbox';
import { Status, type StatusState } from '@tulipfarm/sprout/status';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/data-grid';
import { formatWorkflowTime } from '@/features/workflows/format-time';
import { runIsLive, runNote } from '@/features/workflows/run-notes';
import { WorkflowRunDiagnostics } from '@/features/workflows/workflow-detail';
import { runTriggerName } from '@/features/workflows/triggers';

type Run = RunDetail['run'];

export const isRetryableRunStatus = (status: Run['status']) => status === 'failed' || status === 'blocked';

function formatDuration(startedAt: string, finishedAt: string) {
  const seconds = Math.max(0, Math.round((Date.parse(finishedAt) - Date.parse(startedAt)) / 1000));
  if (seconds < 60) return `${seconds} sec`;
  const minutes = Math.floor(seconds / 60);
  const remainingSeconds = seconds % 60;
  if (minutes < 60) return `${minutes} min ${remainingSeconds} sec`;
  return `${Math.floor(minutes / 60)} hr ${minutes % 60} min`;
}

export function WorkflowRunHistoryTable({
  workspaceId,
  workspaceSlug,
  workflowId,
  filterKey,
  runStatus,
  runs,
  hasOlderRuns,
  totalCount,
  archived,
  canInvoke,
  blocked,
  bulkProgress,
  triggerChoices,
  tableNames,
  runMark,
  runStatusLabel,
  runSourceLabel,
  onRetry,
  onCancel,
  onBulkRetry,
  onBulkRetryAllMatching,
  onOpenRun,
  renderWaitingSteps,
}: {
  workspaceId: string;
  workspaceSlug: string;
  workflowId: string;
  filterKey: string;
  runStatus: Run['status'] | null;
  runs: Run[];
  hasOlderRuns: boolean;
  totalCount: number | null;
  archived: boolean;
  canInvoke: boolean;
  blocked: boolean;
  bulkProgress: string | null;
  triggerChoices: Trigger[];
  tableNames: Map<string, string>;
  runMark: Record<Run['status'], StatusState>;
  runStatusLabel: Record<Run['status'], string>;
  runSourceLabel: Record<Run['source'], string>;
  onRetry: (runId: string) => void;
  onCancel: (runId: string) => void;
  onBulkRetry: (runIds: string[]) => Promise<void>;
  onBulkRetryAllMatching: () => Promise<void>;
  onOpenRun: (runId: string) => void;
  renderWaitingSteps: (run: Run) => ReactNode;
}) {
  const [selectedIds, setSelectedIds] = useState<Set<string>>(() => new Set());
  const [selectAllMatching, setSelectAllMatching] = useState(false);

  useEffect(() => {
    setSelectedIds(new Set());
    setSelectAllMatching(false);
  }, [workflowId, filterKey]);

  const selectedRuns = useMemo(() => runs.filter(run => selectedIds.has(run.id)), [runs, selectedIds]);
  const retryableSelected = useMemo(() => selectedRuns.filter(run => isRetryableRunStatus(run.status)), [selectedRuns]);
  const allLoadedSelected = runs.length > 0 && selectedRuns.length === runs.length;
  const someLoadedSelected = selectedRuns.length > 0 && !allLoadedSelected;
  const canSelectAllMatching = allLoadedSelected && hasOlderRuns;
  const matchingCountLabel = totalCount !== null ? String(totalCount) : 'all';
  const canRetryAllMatching = selectAllMatching && (runStatus === null || isRetryableRunStatus(runStatus));

  const toggleAll = (checked: boolean) => {
    if (checked) {
      setSelectedIds(new Set(runs.map(run => run.id)));
    } else {
      setSelectedIds(new Set());
      setSelectAllMatching(false);
    }
  };

  const toggleRow = (runId: string, checked: boolean) => {
    setSelectedIds(prev => {
      const next = new Set(prev);
      if (checked) next.add(runId);
      else next.delete(runId);
      if (next.size < runs.length) setSelectAllMatching(false);
      return next;
    });
  };

  const clearSelection = () => {
    setSelectedIds(new Set());
    setSelectAllMatching(false);
  };

  const triggerText = (run: Run) => {
    const base =
      run.triggerId === null ? runSourceLabel[run.source] : runTriggerName(run.triggerId, triggerChoices, tableNames);
    return run.firedTriggerIds.length > 1 ? `${base} (+${run.firedTriggerIds.length - 1} more)` : base;
  };

  const handleBulkRetry = async () => {
    if (selectAllMatching) {
      await onBulkRetryAllMatching();
      clearSelection();
      return;
    }
    const ids = retryableSelected.map(run => run.id);
    if (!ids.length) return;
    await onBulkRetry(ids);
    clearSelection();
  };

  const retryButtonLabel = selectAllMatching
    ? runStatus === null
      ? 'Retry failed matching'
      : 'Retry all matching'
    : `Retry selected (${retryableSelected.length})`;

  return (
    <div className="space-y-2">
      {(selectedRuns.length > 0 || bulkProgress) && (
        <div
          role="region"
          aria-label="Bulk run actions"
          className="flex flex-wrap items-center gap-2 rounded-lg border border-border bg-muted/40 px-3 py-2 text-sm"
        >
          <span className="font-medium tabular-nums">
            {bulkProgress ??
              (selectAllMatching
                ? `All ${matchingCountLabel} matching runs selected`
                : `${selectedRuns.length} ${selectedRuns.length === 1 ? 'run' : 'runs'} selected`)}
          </span>
          {!bulkProgress && canSelectAllMatching && !selectAllMatching && (
            <Button variant="link" size="sm" onClick={() => setSelectAllMatching(true)}>
              Select all {matchingCountLabel} matching runs
            </Button>
          )}
          <div className="ms-auto flex flex-wrap items-center gap-2">
            {!archived && (canRetryAllMatching || (!selectAllMatching && retryableSelected.length > 0)) && (
              <Button
                variant="default"
                size="sm"
                disabled={blocked || !canInvoke || bulkProgress !== null}
                onClick={() => void handleBulkRetry()}
              >
                {retryButtonLabel}
              </Button>
            )}
            <Button variant="ghost" size="sm" disabled={bulkProgress !== null} onClick={clearSelection}>
              Clear selection
            </Button>
          </div>
        </div>
      )}
      <div className="overflow-hidden rounded-xl border border-border bg-card">
        <Table aria-label="Workflow run history">
          <TableHeader>
            <TableRow>
              {!archived && (
                <TableHead scope="col" selection>
                  <Checkbox
                    aria-label="Select all rows"
                    checked={allLoadedSelected}
                    indeterminate={someLoadedSelected}
                    disabled={bulkProgress !== null}
                    onCheckedChange={toggleAll}
                  />
                </TableHead>
              )}
              <TableHead scope="col">Outcome</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {runs.map(run => {
              const checked = selectedIds.has(run.id);
              const note = runNote(run);
              const waiting = renderWaitingSteps(run);
              return (
                <TableRow
                  key={run.id}
                  id={`workflow-run-${run.id}`}
                  tabIndex={-1}
                  data-state={checked ? 'selected' : undefined}
                >
                  {!archived && (
                    <TableCell selection>
                      <Checkbox
                        aria-label={`Select ${runStatusLabel[run.status]} run from ${formatWorkflowTime(run.createdAt)}`}
                        checked={checked}
                        disabled={bulkProgress !== null}
                        onCheckedChange={value => toggleRow(run.id, value)}
                      />
                    </TableCell>
                  )}
                  <TableCell>
                    <div className="flex flex-col gap-2 whitespace-normal py-1 md:flex-row md:items-center md:justify-between">
                      <div className="min-w-0 space-y-1 md:flex-1">
                        <div role="status" className="flex items-center gap-1.5 text-sm font-medium text-foreground">
                          <Status state={runMark[run.status]} size="sm" aria-hidden="true" tooltip={false} />
                          {runStatusLabel[run.status]}
                        </div>
                        <p className="text-xs text-muted-foreground">
                          {triggerText(run)} ·{' '}
                          <time dateTime={run.createdAt}>Created {formatWorkflowTime(run.createdAt)}</time>
                          {run.scheduledFor && (
                            <time className="block" dateTime={run.scheduledFor}>
                              Scheduled {formatWorkflowTime(run.scheduledFor)}
                            </time>
                          )}
                          {run.startedAt && (
                            <time className="block" dateTime={run.startedAt}>
                              Started {formatWorkflowTime(run.startedAt)}
                            </time>
                          )}
                          {run.finishedAt && (
                            <time dateTime={run.finishedAt}>Finished {formatWorkflowTime(run.finishedAt)}</time>
                          )}
                          {run.startedAt && run.finishedAt && ` · ${formatDuration(run.startedAt, run.finishedAt)}`}
                        </p>
                        {note && <p className="text-xs text-muted-foreground">{note}</p>}
                        <WorkflowRunDiagnostics workspaceId={workspaceId} workflowId={workflowId} run={run} />
                        {waiting}
                      </div>
                      <div className="flex flex-wrap items-center gap-1.5">
                        <Button
                          role="link"
                          variant="outline"
                          size="sm"
                          nativeButton={false}
                          render={
                            <Link
                              to="/$workspaceSlug/workflows/$workflowId"
                              params={{ workspaceSlug, workflowId }}
                              search={{ view: 'runs', run: run.id }}
                              replace
                              onClick={() => onOpenRun(run.id)}
                            />
                          }
                        >
                          View run
                        </Button>
                        {isRetryableRunStatus(run.status) && !archived && (
                          <Button
                            variant="outline"
                            size="sm"
                            disabled={blocked || !canInvoke || bulkProgress !== null}
                            onClick={() => onRetry(run.id)}
                          >
                            Retry
                          </Button>
                        )}
                        {runIsLive(run.status) && !archived && (
                          <Button
                            variant="outline"
                            size="sm"
                            disabled={blocked || !canInvoke || bulkProgress !== null}
                            onClick={() => onCancel(run.id)}
                          >
                            Cancel
                          </Button>
                        )}
                      </div>
                    </div>
                  </TableCell>
                </TableRow>
              );
            })}
          </TableBody>
        </Table>
      </div>
    </div>
  );
}
