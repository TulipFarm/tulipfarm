import { useId, useRef, useState } from 'react';
import { TableIcon } from '@tulipfarm/icons';
import { Alert, AlertDescription } from '@tulipfarm/sprout/alert';
import { Button } from '@tulipfarm/sprout/button';
import { ReadError } from '@/components/read-feedback';
import { formatTableValue } from '@/features/tables/definition-view';
import { TableRequestError } from '@/features/tables/request-state';
import type { taskApi, TaskProposal } from './api';
import { useTaskRowApprovals } from './queries';

type Action = TaskProposal['actions'][number];
type Api = ReturnType<typeof taskApi>;

const titles = {
  'rows.create': (table: string) => `Add a row to ${table}`,
  'rows.update': (table: string) => `Update a row in ${table}`,
  'rows.delete': (table: string) => `Delete a row from ${table}`,
};

function shownValue(action: Action, side: 'before' | 'after', fieldId: string) {
  const value = action[side]?.values[fieldId];
  if (value?.kind === 'relationship')
    return `${value.recordIds.length} linked ${value.recordIds.length === 1 ? 'row' : 'rows'}`;
  if (value?.kind === 'file') return `${value.fileIds.length} ${value.fileIds.length === 1 ? 'file' : 'files'}`;
  return formatTableValue(value ?? undefined, action, fieldId);
}

function shownFields(action: Action) {
  return action.fields.flatMap(field => {
    const before = shownValue(action, 'before', field.id);
    const after = shownValue(action, 'after', field.id);
    if (action.call.tool === 'rows.delete')
      return action.before?.values[field.id] == null ? [] : [{ ...field, value: before }];
    if (action.call.tool === 'rows.create')
      return action.after?.values[field.id] == null ? [] : [{ ...field, value: after }];
    return before === after ? [] : [{ ...field, value: `${before} → ${after}` }];
  });
}

export function TaskRowApprovals({
  api,
  taskId,
  generation,
  revision,
  onSettled,
}: {
  api: Api;
  taskId: string;
  generation: number;
  revision: string;
  onSettled: () => Promise<void>;
}) {
  const read = useTaskRowApprovals(api, taskId, generation, revision);
  const [refreshed, setRefreshed] = useState<string>();
  if (read.state.kind === 'error')
    return (
      <ReadError message="The changes waiting for your review could not load.">
        <Button variant="outline" onClick={() => void read.refresh()}>
          Try again
        </Button>
      </ReadError>
    );
  if (read.state.kind !== 'ready') return null;
  const refresh = async () => {
    await Promise.all([read.refresh(), onSettled()]);
  };
  return read.state.data.map(proposal => (
    <TaskRowApproval
      key={proposal.id}
      api={api}
      taskId={taskId}
      proposal={proposal}
      refreshed={refreshed === proposal.id}
      recovered={setRefreshed}
      refresh={refresh}
    />
  ));
}

function TaskRowApproval({
  api,
  taskId,
  proposal,
  refreshed,
  recovered,
  refresh,
}: {
  api: Api;
  taskId: string;
  proposal: TaskProposal;
  refreshed: boolean;
  recovered: (id: string) => void;
  refresh: () => Promise<void>;
}) {
  const id = useId();
  const recovery = useRef(crypto.randomUUID());
  const [sending, setSending] = useState<'approve' | 'reject' | 'review' | null>(null);
  const [error, setError] = useState('');
  const unfinished = proposal.status.decision === 'approve';
  const deletes = proposal.actions.filter(action => action.call.tool === 'rows.delete').length;
  const onlyDeletes = deletes === proposal.actions.length;
  const rejectLabel = onlyDeletes ? 'Don’t delete' : 'Reject changes';
  const approveLabel = !onlyDeletes ? 'Approve changes' : deletes === 1 ? 'Delete row' : `Delete ${deletes} rows`;

  const reviewAgain = async () => {
    const next = await api.recoverProposal(taskId, proposal.id, {
      requestId: recovery.current,
      generation: proposal.generation,
    });
    recovered(next.id);
  };
  async function run(kind: 'approve' | 'reject' | 'review') {
    if (sending) return;
    setSending(kind);
    setError('');
    try {
      if (kind === 'review') await reviewAgain();
      else await api.decideProposal(taskId, proposal.id, { digest: proposal.digest, decision: kind });
      await refresh();
    } catch (failure) {
      const changed = failure instanceof TableRequestError && failure.code === 'stale-proposal';
      if (changed && kind === 'approve') {
        try {
          await reviewAgain();
          await refresh();
          return;
        } catch {
          setError(
            `This row can no longer be changed, so nothing happened. Choose “${rejectLabel}” to let the agent continue.`,
          );
          return;
        }
      }
      setError(
        changed
          ? 'This row can no longer be changed, so nothing more happened. Pause this run, then reply to continue without it.'
          : 'Your choice could not be confirmed. Try again.',
      );
      if (failure instanceof TableRequestError && [404, 409].includes(failure.status)) await refresh();
    } finally {
      setSending(null);
    }
  }

  return (
    <section
      aria-labelledby={`${id}-title`}
      className="space-y-3 rounded-xl border border-border bg-card px-3 py-3 text-card-foreground"
    >
      <h2 id={`${id}-title`} className="flex items-center gap-2 text-sm font-medium">
        <TableIcon size="md" aria-hidden="true" />
        <span className="min-w-0 break-words">
          {proposal.actions.length === 1 && proposal.actions[0]
            ? titles[proposal.actions[0].call.tool](proposal.actions[0].tableName)
            : `Review ${proposal.actions.length} row changes`}
        </span>
      </h2>
      {refreshed && !error && (
        <Alert>
          <AlertDescription>
            The row changed since you were asked. Check the latest values, then choose again.
          </AlertDescription>
        </Alert>
      )}
      <ol className="max-h-96 space-y-3 overflow-auto">
        {proposal.actions.map(action => (
          <li key={action.id} className="space-y-1">
            {proposal.actions.length > 1 && (
              <h3 className="break-words text-sm font-medium">{titles[action.call.tool](action.tableName)}</h3>
            )}
            <dl className="space-y-1 text-sm">
              {shownFields(action).map(field => (
                <div key={field.id} className="grid gap-x-3 sm:grid-cols-3">
                  <dt className="break-words text-muted-foreground">{field.label}</dt>
                  <dd className="whitespace-pre-wrap wrap-anywhere sm:col-span-2">{field.value}</dd>
                </div>
              ))}
            </dl>
          </li>
        ))}
      </ol>
      {error && (
        <Alert variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
      <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-3">
        <p className="text-xs text-muted-foreground">
          {unfinished
            ? 'You approved this, but it did not finish. Review it again to continue.'
            : 'Nothing changes until you choose.'}
        </p>
        <div className="flex flex-wrap gap-2">
          {unfinished ? (
            <Button
              size="sm"
              disabled={sending !== null}
              aria-busy={sending === 'review'}
              onClick={() => void run('review')}
            >
              Review again
            </Button>
          ) : (
            <>
              <Button
                variant="ghost"
                size="sm"
                disabled={sending !== null}
                aria-busy={sending === 'reject'}
                onClick={() => void run('reject')}
              >
                {rejectLabel}
              </Button>
              <Button
                variant={deletes ? 'destructive' : 'default'}
                size="sm"
                disabled={sending !== null}
                aria-busy={sending === 'approve'}
                onClick={() => void run('approve')}
              >
                {approveLabel}
              </Button>
            </>
          )}
        </div>
      </div>
    </section>
  );
}
