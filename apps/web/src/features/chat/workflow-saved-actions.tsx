import { useEffect, useRef, useState } from 'react';
import { Link } from '@tanstack/react-router';
import { Button } from '@tulipfarm/sprout/button';
import type { DraftOutcome } from '@tulipfarm/agents/draft-contracts';
import { workflowSchema } from '@tulipfarm/workflows/contracts';
import { workflowRequest, WorkflowRequestError } from '@/features/workflows/api';
import { useWorkflows, useWorkflowChanges } from '@/features/workflows/queries';
import { activationFailureMessage } from '@/features/workflows/activation-feedback';
import { workspaceRoute } from '@/router';
import { WorkflowWebhookDetails } from './workflow-webhook-details';

export function WorkflowSavedActions({
  outcome,
  onActive,
}: {
  outcome: Extract<DraftOutcome, { kind: 'workflow' }>;
  onActive: (active: boolean, nextRunAt?: string | null) => void;
}) {
  const { workspace } = workspaceRoute.useRouteContext();
  const read = useWorkflows(workspace.id);
  const changes = useWorkflowChanges();
  const workflow = read.state.kind === 'ready' ? read.state.data.find(item => item.id === outcome.workflowId) : null;
  const [busy, setBusy] = useState(false),
    [error, setError] = useState('');
  const command = useRef<{ commandId: string; expectedGeneration: number; revision: string; enabled: true } | null>(
    null,
  );
  const active = !!workflow?.enabled && workflow.activeRevision === outcome.revision;
  const settled = workflow
    ? active || (workflow.enabled && workflow.activeRevision === workflow.revision)
    : outcome.activation === 'activated';
  const reason = !workflow
    ? read.state.kind === 'loading'
      ? 'Loading workflow...'
      : read.state.kind === 'unavailable' || read.state.kind === 'ready'
        ? 'Your access changed. Open the workflow to check your access.'
        : "TulipFarm couldn't confirm whether the workflow is active. Open the workflow to check."
    : workflow.revision !== outcome.revision
      ? 'A newer version of this workflow was saved. Open it to review before activating.'
      : !workflow.capabilities.manage
        ? 'Workflow saved. Ask a workflow manager to activate it.'
        : null;

  async function activate() {
    if (!workflow || reason || busy) return;
    setBusy(true);
    setError('');
    command.current ??= {
      commandId: crypto.randomUUID(),
      expectedGeneration: workflow.generation,
      revision: outcome.revision,
      enabled: true,
    };
    try {
      const result = workflowSchema.parse(
        await workflowRequest(
          `/workspaces/${workspace.id}/workflows/${workflow.id}/activation`,
          'POST',
          command.current,
        ),
      );
      await changes.saved(workflow.id);
      onActive(true, result.nextRunAt);
      command.current = null;
    } catch (failure) {
      setError(activationFailureMessage(failure, workflow, 'card'));
      if (failure instanceof WorkflowRequestError && failure.status < 500 && ![408, 429].includes(failure.status)) {
        command.current = null;
        await read.refresh();
      }
    } finally {
      setBusy(false);
    }
  }
  const [refreshed, setRefreshed] = useState(false);
  const loaded = read.state.kind === 'ready';
  const current = workflow?.enabled === outcome.enabled && workflow.revision === outcome.revision;
  useEffect(() => {
    if (!loaded || current || refreshed) return;
    let live = true;
    void changes.saved(outcome.workflowId).finally(() => {
      if (live) setRefreshed(true);
    });
    return () => {
      live = false;
    };
  }, [loaded, current, refreshed, changes, outcome.workflowId]);
  useEffect(() => {
    if (workflow && (current || refreshed)) onActive(outcome.activation === 'activated' ? workflow.enabled : active);
  }, [workflow, current, refreshed, active, onActive, outcome.activation]);

  return (
    <div className="space-y-2">
      <div className="flex flex-wrap gap-2">
        {!settled && (
          <Button
            pendingLabel="Activating workflow..."
            state={busy ? { kind: 'busy' } : reason ? { kind: 'blocked', reason } : { kind: 'ready' }}
            onClick={() => void activate()}
          >
            Activate workflow
          </Button>
        )}
        <Button
          variant="outline"
          nativeButton={false}
          render={
            <Link
              to="/$workspaceSlug/workflows/$workflowId"
              params={{ workspaceSlug: workspace.slug, workflowId: outcome.workflowId }}
            />
          }
        >
          Open workflow
        </Button>
        {active && workflow?.capabilities.invoke && (
          <Button
            variant="outline"
            nativeButton={false}
            render={
              <Link
                to="/$workspaceSlug/workflows/$workflowId"
                params={{ workspaceSlug: workspace.slug, workflowId: outcome.workflowId }}
                search={{ view: 'runs', start: true }}
              />
            }
          >
            Start a run
          </Button>
        )}
      </div>
      {error && (
        <p role="status" className="text-sm text-destructive">
          {error}
        </p>
      )}
      {workflow?.capabilities.manage &&
        workflow.revision === outcome.revision &&
        workflow.definition.triggers
          .filter(trigger => trigger.kind === 'webhook')
          .map(trigger => <WorkflowWebhookDetails key={trigger.id} workflow={workflow} triggerId={trigger.id} />)}
    </div>
  );
}
