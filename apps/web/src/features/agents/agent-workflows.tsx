import { useState } from 'react';
import { useNavigate } from '@tanstack/react-router';
import { defaultTaskLimits } from '@tulipfarm/workflows/contracts';
import { Alert, AlertDescription } from '@tulipfarm/sprout/alert';
import { Button } from '@tulipfarm/sprout/button';
import { StatePanel } from '@tulipfarm/sprout/state-panel';
import { RefreshingIndicator } from '@/components/read-feedback';
import { useFeatureRead } from '@/lib/query';
import { useRowTableNames, useWorkflowChanges, useWorkflows } from '@/features/workflows/queries';
import { TriggerList } from '@/features/workflows/trigger-list';
import { liveTriggers } from '@/features/workflows/triggers';
import { WorkflowRow, workflowState } from '@/features/workflows/workflow-summary';
import { BuilderTriggers, defaultTriggerPrompt, type BuilderTrigger } from './builder-triggers';
import { useAgentApi, useAgentChanges, useAgentPolicy } from './queries';
import type { AgentContext, AgentDetail } from './api';
import { useAgentSetupDraft } from './setup-draft';

export function AgentTriggerWorkflows({
  agentId,
  workspaceId,
  slug,
  context,
  detail,
  canEdit = false,
}: {
  agentId: string;
  workspaceId: string;
  slug: string;
  context?: AgentContext | undefined;
  detail?: AgentDetail | null | undefined;
  canEdit?: boolean | undefined;
}) {
  const navigate = useNavigate();
  const api = useAgentApi(workspaceId);
  const workflowChanges = useWorkflowChanges();
  const agentChanges = useAgentChanges();
  const [notice, setNotice] = useState<{ kind: 'success' | 'error'; text: string } | null>(null);
  const linked = useFeatureRead({
    key: ['agents', 'linked-workflow', agentId],
    load: (signal: AbortSignal) => api.linkedWorkflow(agentId, signal),
  });
  const read = useWorkflows(workspaceId);
  const state = read.state;
  const workflows = state.kind === 'ready' ? state.data.filter(workflow => workflow.agentId === agentId) : [];
  const linkedId = linked.state.kind === 'ready' ? linked.state.data.workflowId : null;
  const own = workflows.find(workflow => workflow.id === linkedId && !workflow.archivedAt);
  const separate = workflows.filter(workflow => workflow.id !== linkedId && !workflow.archivedAt);
  const tableNames = useRowTableNames(workspaceId, workflows.flatMap(liveTriggers));
  const href = (workflowId: string) => `/${encodeURIComponent(slug)}/workflows/${encodeURIComponent(workflowId)}`;
  const open = (workflowId: string) =>
    void navigate({ to: '/$workspaceSlug/workflows/$workflowId', params: { workspaceSlug: slug, workflowId } });
  const loading = state.kind === 'loading' || linked.state.kind === 'loading';
  const failed =
    state.kind === 'error' ||
    state.kind === 'unavailable' ||
    (state.kind === 'ready' && !!state.error) ||
    linked.state.kind === 'error' ||
    linked.state.kind === 'unavailable';
  const ready = !loading && !failed && state.kind === 'ready' && linked.state.kind === 'ready';

  return (
    <div id="agent-trigger-workflows" tabIndex={-1} className="grid gap-4 outline-none">
      {loading && (
        <section aria-label="Triggers" className="grid gap-3 rounded-xl border border-border bg-card p-4 sm:p-5">
          <div>
            <h2 className="text-sm font-semibold text-foreground">Triggers</h2>
            <p className="text-xs text-muted-foreground">When this agent starts automatically</p>
          </div>
          <StatePanel kind="loading" title="Loading triggers" description="Checking this agent's triggers." />
        </section>
      )}
      {ready &&
        ((state.kind === 'ready' && state.refreshing) ||
          (linked.state.kind === 'ready' && linked.state.refreshing)) && (
          <RefreshingIndicator label="Refreshing triggers…" />
        )}
      {failed && (
        <section aria-label="Triggers" className="grid gap-3 rounded-xl border border-border bg-card p-4 sm:p-5">
          <div>
            <h2 className="text-sm font-semibold text-foreground">Triggers</h2>
            <p className="text-xs text-muted-foreground">When this agent starts automatically</p>
          </div>
          <StatePanel kind="error" title="Triggers could not load" description="The agent is unaffected.">
            <Button
              variant="outline"
              onClick={() => {
                void read.refresh();
                void linked.refresh();
              }}
            >
              Retry
            </Button>
          </StatePanel>
        </section>
      )}
      {notice && (
        <Alert
          variant={notice.kind === 'error' ? 'destructive' : 'default'}
          role={notice.kind === 'error' ? 'alert' : 'status'}
        >
          <AlertDescription>{notice.text}</AlertDescription>
        </Alert>
      )}
      {ready && own && (
        <section aria-label="Triggers" className="grid gap-3 rounded-xl border border-border bg-card p-4 sm:p-5">
          <div>
            <h2 className="text-sm font-semibold text-foreground">Triggers</h2>
            <p className="text-xs text-muted-foreground">When this agent starts automatically</p>
          </div>
          <TriggerList
            workspaceId={workspaceId}
            workflow={own}
            blocked={false}
            onSaved={(savedWorkflow, message) => {
              setNotice({ kind: 'success', text: message });
              void workflowChanges.saved(savedWorkflow.id);
              void read.refresh();
            }}
            onSwitched={switchedWorkflow => {
              setNotice(null);
              void workflowChanges.saved(switchedWorkflow.id);
              void read.refresh();
            }}
            onDenied={() => setNotice({ kind: 'error', text: 'You do not have permission to edit these triggers.' })}
            onCreateKey={() => open(own.id)}
          />
        </section>
      )}
      {ready && !own && canEdit && context && detail && (
        <InitialAgentTriggers
          agentId={agentId}
          workspaceId={workspaceId}
          context={context}
          detail={detail}
          onSaved={() => {
            setNotice({ kind: 'success', text: 'Triggers saved and activated.' });
            void linked.refresh();
            void read.refresh();
            void agentChanges(agentId);
          }}
        />
      )}
      {ready && !own && (!canEdit || !context || !detail) && !separate.length && (
        <section aria-label="Triggers" className="grid gap-3 rounded-xl border border-border bg-card p-4 sm:p-5">
          <div>
            <h2 className="text-sm font-semibold text-foreground">Triggers</h2>
            <p className="text-xs text-muted-foreground">When this agent starts automatically</p>
          </div>
          <p className="text-sm text-muted-foreground">No triggers configured.</p>
        </section>
      )}
      {ready && separate.length > 0 && (
        <div className="grid gap-2">
          <h3 className="text-sm font-medium text-foreground">Other workflows running this agent</h3>
          <ul
            aria-label="Workflows running this agent"
            className="divide-y divide-border overflow-hidden rounded-xl border border-border bg-card"
          >
            {separate.map(workflow => (
              <li key={workflow.id}>
                <WorkflowRow
                  workflow={workflow}
                  state={workflowState(workflow)}
                  href={href(workflow.id)}
                  disabled={false}
                  tableNames={tableNames}
                  onOpen={() => open(workflow.id)}
                />
              </li>
            ))}
          </ul>
        </div>
      )}
    </div>
  );
}

function InitialAgentTriggers({
  agentId,
  workspaceId,
  context,
  detail,
  onSaved,
}: {
  agentId: string;
  workspaceId: string;
  context: AgentContext;
  detail: AgentDetail;
  onSaved: () => void;
}) {
  const api = useAgentApi(workspaceId);
  const policyRead = useAgentPolicy(api, agentId, true);
  const draftRead = useAgentSetupDraft(api, agentId);
  const [stagedVersion, setStagedVersion] = useState<number | null>(null);
  const [triggers, setTriggers] = useState<BuilderTrigger[]>([]);
  const [prompt, setPrompt] = useState<string | undefined>(undefined);
  const [incomplete, setIncomplete] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function saveTriggers() {
    if (saving || !triggers.length || incomplete) return;
    if (policyRead.state.kind !== 'ready' || draftRead.state.kind !== 'ready') {
      setError('Could not load agent settings. Refresh and try again.');
      return;
    }
    setSaving(true);
    setError(null);
    try {
      const policy = policyRead.state.data;
      const staged = await api.saveSetupDraft(agentId, {
        requestId: crypto.randomUUID(),
        expectedVersion: stagedVersion ?? draftRead.state.data?.version ?? 0,
        expectedSoulRevision: context.currentSoulRevision,
        expectedSavedRevision: detail.savedRevision,
        expectedPolicyVersion: policy.version,
        expectedActivationIds: detail.activations.map(item => item.id),
        expectedWorkflowRevision: null,
        expectedWorkflowGeneration: null,
        setup: {
          definition: detail.definition,
          owningTeamId: detail.owningTeamId,
          policy: { grants: policy.grants, personGrants: policy.personGrants },
          enrollment: policy.enrollment,
          scope: detail.activations[0]?.scope ?? policy.limits,
          limits: policy.limits,
          taskLimits: policy.taskLimits ?? defaultTaskLimits,
          slackSender: policy.slackSender ?? 'user',
          slackChannels: [],
          triggers,
          prompt: prompt?.trim() || defaultTriggerPrompt,
        },
      });
      setStagedVersion(staged.version);
      void draftRead.refresh();
      const receipt = await api.publishSetup(agentId, {
        requestId: crypto.randomUUID(),
        version: staged.version,
        digest: staged.digest,
        decision: 'activate',
        consent: { replaceChannels: [] },
      });
      if (receipt.status === 'failed' || receipt.status === 'conflict' || receipt.status === 'blocked') {
        setError(receipt.error ?? 'Could not activate triggers. Refresh and try again.');
        return;
      }
      onSaved();
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : 'Could not save triggers. Try again.');
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="grid gap-3">
      <BuilderTriggers
        workspaceId={workspaceId}
        value={triggers}
        prompt={prompt}
        onChange={setTriggers}
        onPromptChange={setPrompt}
        onIncompleteChange={setIncomplete}
        disabled={saving}
      />
      {error && (
        <Alert variant="destructive">
          <AlertDescription>{error}</AlertDescription>
        </Alert>
      )}
      {triggers.length > 0 && (
        <div className="flex flex-wrap items-center gap-2">
          <Button
            type="button"
            pendingLabel="Saving triggers…"
            state={
              saving
                ? { kind: 'busy' }
                : incomplete
                  ? { kind: 'blocked', reason: 'Finish the triggers marked above first.' }
                  : { kind: 'ready' }
            }
            onClick={() => void saveTriggers()}
          >
            Save triggers
          </Button>
          <Button
            type="button"
            variant="ghost"
            disabled={saving}
            onClick={() => {
              setTriggers([]);
              setPrompt(undefined);
              setError(null);
            }}
          >
            Cancel
          </Button>
        </div>
      )}
    </div>
  );
}
