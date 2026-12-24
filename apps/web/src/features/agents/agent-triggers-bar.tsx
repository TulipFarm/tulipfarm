import { useState } from 'react';
import { Link } from '@tanstack/react-router';
import { ChevronDownIcon, ChevronUpIcon, SettingsIcon } from '@tulipfarm/icons';
import { workflowSchema, type Trigger } from '@tulipfarm/workflows/contracts';
import { Alert, AlertDescription } from '@tulipfarm/sprout/alert';
import { Badge } from '@tulipfarm/sprout/badge';
import { Button } from '@tulipfarm/sprout/button';
import { Switch } from '@tulipfarm/sprout/switch';
import { workflowRequest, WorkflowRequestError } from '@/features/workflows/api';
import { describeGitHubTrigger, type GitHubNames } from '@/features/workflows/definition-description';
import { useGitHubNames, useRowTableNames, useWorkflowChanges, useWorkflows } from '@/features/workflows/queries';
import { liveTriggers, triggerKindNames, triggerLine, triggerState } from '@/features/workflows/triggers';
import { TriggerIcon } from '@/features/workflows/workflow-summary';

function describeTrigger(trigger: Trigger, names: GitHubNames, tableNames: ReadonlyMap<string, string>) {
  return trigger.kind === 'github' ? describeGitHubTrigger(trigger, names) : triggerLine(trigger, tableNames);
}

export function AgentTriggersBar({
  agentId,
  workspaceId,
  slug,
  canEdit,
}: {
  agentId: string;
  workspaceId: string;
  slug: string;
  canEdit: boolean;
}) {
  const [expanded, setExpanded] = useState(false);
  const [pendingKey, setPendingKey] = useState<string | null>(null);
  const [feedback, setFeedback] = useState<{ kind: 'success' | 'error'; text: string } | null>(null);
  const workflowsRead = useWorkflows(workspaceId);
  const changes = useWorkflowChanges();

  const workflows =
    workflowsRead.state.kind === 'ready'
      ? workflowsRead.state.data.filter(workflow => workflow.agentId === agentId && !workflow.archivedAt)
      : [];
  const entries = workflows.flatMap(workflow =>
    liveTriggers(workflow).map(trigger => ({
      workflow,
      trigger,
      state: triggerState(workflow, trigger.id),
    })),
  );
  const allTriggers = entries.map(entry => entry.trigger);
  const githubNames = useGitHubNames(workspaceId, allTriggers);
  const tableNames = useRowTableNames(workspaceId, allTriggers);

  if (workflowsRead.state.kind !== 'ready' || entries.length === 0) return null;

  async function toggleTrigger(workflow: (typeof workflows)[number], trigger: Trigger, enabled: boolean) {
    const key = `${workflow.id}:${trigger.id}`;
    setPendingKey(key);
    setFeedback(null);
    const label = trigger.label ?? describeTrigger(trigger, githubNames, tableNames);
    try {
      workflowSchema.parse(
        await workflowRequest(
          `/workspaces/${workspaceId}/workflows/${workflow.id}/triggers/${encodeURIComponent(trigger.id)}/switch`,
          'POST',
          { commandId: crypto.randomUUID(), expectedGeneration: workflow.generation, enabled },
        ),
      );
      setFeedback({ kind: 'success', text: `${label} turned ${enabled ? 'on' : 'off'}.` });
      void changes.saved(workflow.id);
    } catch (error) {
      setFeedback({
        kind: 'error',
        text: error instanceof WorkflowRequestError ? error.message : 'Could not update trigger.',
      });
    } finally {
      setPendingKey(null);
    }
  }

  return (
    <div className="border-b border-border bg-muted/30 px-4 py-2 sm:px-6">
      <div className="mx-auto flex w-full max-w-3xl flex-wrap items-center justify-between gap-2">
        <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1.5">
          <span className="text-xs font-medium text-muted-foreground">Triggers</span>
          {entries.map(({ workflow, trigger, state }) => {
            const enabled = workflow.enabled && (state ? state.enabled : true);
            const label = trigger.label ?? describeTrigger(trigger, githubNames, tableNames);
            return (
              <Badge key={`${workflow.id}:${trigger.id}`} variant={enabled ? 'secondary' : 'outline'}>
                <span className="inline-flex items-center gap-1">
                  <TriggerIcon trigger={trigger} />
                  <span>{triggerKindNames[trigger.kind]}</span>
                  <span className="text-muted-foreground">·</span>
                  <span className="max-w-44 truncate">{label}</span>
                </span>
              </Badge>
            );
          })}
        </div>
        <Button variant="ghost" size="sm" onClick={() => setExpanded(current => !current)} aria-expanded={expanded}>
          {expanded ? 'Hide triggers' : 'Manage'}
          {expanded ? <ChevronUpIcon size="sm" aria-hidden="true" /> : <ChevronDownIcon size="sm" aria-hidden="true" />}
        </Button>
      </div>

      {expanded && (
        <div className="mx-auto mt-2.5 w-full max-w-3xl space-y-2 pb-1">
          {feedback && (
            <Alert variant={feedback.kind === 'error' ? 'destructive' : 'default'}>
              <AlertDescription>{feedback.text}</AlertDescription>
            </Alert>
          )}
          <ul className="divide-y divide-border overflow-hidden rounded-lg border border-border bg-card">
            {entries.map(({ workflow, trigger, state }) => {
              const key = `${workflow.id}:${trigger.id}`;
              const enabled = workflow.enabled && (state ? state.enabled : true);
              const detail = describeTrigger(trigger, githubNames, tableNames);
              return (
                <li key={key} className="flex items-center justify-between gap-3 px-3 py-2 text-sm">
                  <div className="flex min-w-0 items-center gap-2">
                    <span className="shrink-0 text-muted-foreground" aria-hidden="true">
                      <TriggerIcon trigger={trigger} />
                    </span>
                    <div className="min-w-0">
                      <p className="truncate font-medium text-foreground">
                        {trigger.label ?? triggerKindNames[trigger.kind]}
                      </p>
                      <p className="truncate text-xs text-muted-foreground">{detail}</p>
                    </div>
                  </div>
                  <div className="flex shrink-0 items-center gap-2">
                    <Badge variant={enabled ? 'success' : 'secondary'}>{enabled ? 'On' : 'Off'}</Badge>
                    {workflow.capabilities.manage && (
                      <Switch
                        checked={enabled}
                        disabled={pendingKey === key}
                        aria-label={`Toggle ${trigger.label ?? triggerKindNames[trigger.kind]}`}
                        onCheckedChange={checked => void toggleTrigger(workflow, trigger, checked)}
                      />
                    )}
                  </div>
                </li>
              );
            })}
          </ul>
          {canEdit && (
            <div className="flex justify-end">
              <Button
                variant="outline"
                size="sm"
                nativeButton={false}
                render={
                  <Link
                    to="/$workspaceSlug/agents/$agentId/edit"
                    params={{ workspaceSlug: slug, agentId }}
                    search={{ tab: 'triggers' }}
                    hash="agent-trigger-workflows"
                  />
                }
              >
                <SettingsIcon size="sm" aria-hidden="true" />
                Configure triggers
              </Button>
            </div>
          )}
        </div>
      )}
    </div>
  );
}
