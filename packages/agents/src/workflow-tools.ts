import { AccessDenied, type HumanActor } from '@tulipfarm/access';
import type { Work } from '@tulipfarm/workflows/contracts';
import type { GitHubSubscriptions } from '@tulipfarm/workflows/github-triggers';
import { autoAuthoringDecision, autoPolicyWrite, type PrivateBudReview } from './chat-action-review.ts';
import { isCancellableRunStatus, isRetryableRunStatus, type WorkflowRunProposal } from './draft-contracts.ts';
import { createAuthoringDrafts } from './drafts.ts';
import type { AgentStorage } from './store.ts';
import type { parseToolCall } from './tools-catalog.ts';
import { workflowStale } from './tools-observations.ts';
import { createWorkflowDrafts } from './workflow-drafts.ts';

type DraftOrigin = Parameters<ReturnType<typeof createAuthoringDrafts>['propose']>[3];

export type WorkflowRunToolCall = Extract<
  ReturnType<typeof parseToolCall>,
  { tool: 'workflows.runs' | 'workflows.run' | 'workflows.retry' | 'workflows.start' | 'workflows.cancel' }
>;

type WorkflowRunToolContext = {
  runtime: AgentStorage;
  workspaceId: string;
  actor: HumanActor;
  callId: string;
  origin: DraftOrigin | undefined;
  privateBud?: PrivateBudReview | undefined;
  workflowWake?: ((work: Work) => Promise<unknown>) | undefined;
  githubSubscriptions?: GitHubSubscriptions | undefined;
};

async function requireInvokableWorkflow(
  workflowDrafts: ReturnType<typeof createWorkflowDrafts>,
  actor: HumanActor,
  workflowId: string,
  action: 'retry' | 'start' | 'cancel',
) {
  const workflow = await workflowDrafts.find(actor, workflowId);
  if (!workflow) throw new AccessDenied();
  if (!workflow.capabilities.invoke) {
    const suffix = action === 'start' ? '.' : `, so they cannot ${action} its runs.`;
    return {
      error: 'workflow-invoke-required' as const,
      instruction: `No review card was created. The human cannot invoke “${workflow.definition.name}”${suffix}`,
    };
  }
  return { workflow };
}

function duplicateRunIdsError(runIds: readonly string[]) {
  if (new Set(runIds).size === runIds.length) return null;
  return {
    error: 'invalid-arguments',
    issues: [{ path: ['runIds'], code: 'duplicate' }],
    instruction: 'List each run ID once.',
  };
}

export async function invokeWorkflowRunTool(call: WorkflowRunToolCall, context: WorkflowRunToolContext) {
  const { runtime, workspaceId, actor, callId, origin, privateBud, workflowWake, githubSubscriptions } = context;
  const workflowDrafts = createWorkflowDrafts(runtime, workspaceId);

  const applyAutoRun = async (proposal: WorkflowRunProposal, instruction: string) => {
    if (!origin) return null;
    const woken: Work[] = [];
    const applied = await workflowStale(
      autoPolicyWrite(runtime, privateBud, { workspaceId, actor, callId, origin }, async (bound, tx, revision) => {
        woken.length = 0;
        const outcome = await autoAuthoringDecision(tx, callId, actor.membershipId, revision, async () => {
          const draft = await createAuthoringDrafts(bound).propose(workspaceId, actor, callId, origin, proposal);
          const appliedOutcome = await createWorkflowDrafts(bound, workspaceId, {
            wake: async work => {
              woken.push(work);
            },
            ...(githubSubscriptions ? { githubSubscriptions } : {}),
          }).applyRunAction(actor, callId, proposal);
          return { digest: draft.digest, outcome: appliedOutcome };
        });
        return {
          status: 'applied',
          decision: 'workspace-policy',
          outcome,
          instruction,
        };
      }),
    );
    if (applied && 'error' in applied) return applied;
    if (applied && 'result' in applied) {
      if (workflowWake && woken.length) await Promise.all(woken.map(workflowWake));
      return applied.result;
    }
    return null;
  };

  if (call.tool === 'workflows.runs') {
    const page = await workflowDrafts.listRuns(actor, call.workflowId, {
      ...(call.status ? { status: call.status } : {}),
      ...(call.triggerId ? { triggerId: call.triggerId } : {}),
      ...(call.before ? { before: call.before } : {}),
    });
    return {
      runs: page.runs.map(run => ({
        id: run.id,
        workflowId: run.workflowId,
        revision: run.revision,
        status: run.status,
        source: run.source,
        createdAt: run.createdAt,
        scheduledFor: run.scheduledFor,
        startedAt: run.startedAt,
        finishedAt: run.finishedAt,
        error: run.error,
        triggerId: run.triggerId,
        firedTriggerIds: run.firedTriggerIds,
        steps: run.steps.map(step => ({
          stepId: step.stepId,
          ordinal: step.ordinal,
          status: step.status,
        })),
      })),
      nextCursor: page.nextCursor,
    };
  }

  if (call.tool === 'workflows.run') return workflowDrafts.readRun(actor, call.workflowId, call.runId);

  if (!origin) throw new AccessDenied();

  if (call.tool === 'workflows.start') {
    let input: Record<string, unknown> = {};
    if (call.input !== undefined) {
      try {
        const parsed: unknown = JSON.parse(call.input);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed))
          return {
            error: 'invalid-arguments',
            issues: [{ path: ['input'], code: 'invalid_type' }],
            instruction: 'Pass input as a JSON object string, or omit it for an empty input.',
          };
        input = parsed as Record<string, unknown>;
      } catch {
        return {
          error: 'invalid-arguments',
          issues: [{ path: ['input'], code: 'invalid-json' }],
          instruction: 'Pass input as valid JSON object text, or omit it for an empty input.',
        };
      }
    }
    const resolved = await requireInvokableWorkflow(workflowDrafts, actor, call.workflowId, 'start');
    if ('error' in resolved) return resolved;
    const { workflow } = resolved;
    if (!workflow.enabled)
      return {
        error: 'workflow-disabled',
        instruction: `No review card was created. “${workflow.definition.name}” is disabled. Activate it with workflows.draft before starting a manual run.`,
      };
    const startProposal = {
      kind: 'workflow-run-start' as const,
      targetId: workflow.id,
      input: { workflowName: workflow.definition.name, input },
    };
    const autoStarted = await applyAutoRun(
      startProposal,
      `The workflow run for “${workflow.definition.name}” has been started immediately.`,
    );
    if (autoStarted) return autoStarted;
    return workflowStale(createAuthoringDrafts(runtime).propose(workspaceId, actor, callId, origin, startProposal));
  }

  const duplicateError = duplicateRunIdsError(call.runIds);
  if (duplicateError) return duplicateError;

  if (call.tool === 'workflows.retry') {
    const resolved = await requireInvokableWorkflow(workflowDrafts, actor, call.workflowId, 'retry');
    if ('error' in resolved) return resolved;
    const { workflow } = resolved;
    if (!workflow.enabled && !workflow.capabilities.manage)
      return {
        error: 'workflow-disabled',
        instruction: `No review card was created. “${workflow.definition.name}” is disabled, and retrying it requires manage permission to re-enable it.`,
      };
    const runs = [];
    for (const runId of call.runIds) {
      const detail = await workflowDrafts.readRun(actor, call.workflowId, runId);
      if (!isRetryableRunStatus(detail.run.status))
        return {
          error: 'run-not-retryable',
          runId,
          status: detail.run.status,
          instruction: `No review card was created. Run ${runId} has status “${detail.run.status}”; only failed or blocked runs can be retried.`,
        };
      runs.push({
        id: detail.run.id,
        status: detail.run.status,
        createdAt: detail.run.createdAt,
        error: detail.run.error,
      });
    }
    const retryProposal = {
      kind: 'workflow-run-retry' as const,
      targetId: workflow.id,
      input: {
        workflowName: workflow.definition.name,
        willEnableWorkflow: !workflow.enabled,
        runs,
      },
    };
    const autoRetried = await applyAutoRun(
      retryProposal,
      `The workflow run retry for “${workflow.definition.name}” has been queued immediately.`,
    );
    if (autoRetried) return autoRetried;
    return workflowStale(createAuthoringDrafts(runtime).propose(workspaceId, actor, callId, origin, retryProposal));
  }

  const resolved = await requireInvokableWorkflow(workflowDrafts, actor, call.workflowId, 'cancel');
  if ('error' in resolved) return resolved;
  const { workflow } = resolved;
  const runs = [];
  for (const runId of call.runIds) {
    const detail = await workflowDrafts.readRun(actor, call.workflowId, runId);
    if (!isCancellableRunStatus(detail.run.status))
      return {
        error: 'run-not-cancellable',
        runId,
        status: detail.run.status,
        instruction: `No review card was created. Run ${runId} has status “${detail.run.status}”; only queued, running, or waiting runs can be cancelled.`,
      };
    runs.push({
      id: detail.run.id,
      status: detail.run.status,
      createdAt: detail.run.createdAt,
    });
  }
  const cancelProposal = {
    kind: 'workflow-run-cancel' as const,
    targetId: workflow.id,
    input: { workflowName: workflow.definition.name, runs },
  };
  const autoCancelled = await applyAutoRun(
    cancelProposal,
    `The workflow run cancellation for “${workflow.definition.name}” has been applied immediately.`,
  );
  if (autoCancelled) return autoCancelled;
  return workflowStale(createAuthoringDrafts(runtime).propose(workspaceId, actor, callId, origin, cancelProposal));
}
