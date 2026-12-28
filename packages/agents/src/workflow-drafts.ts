import { createHash } from 'node:crypto';
import { CronExpressionParser } from 'cron-parser';
import { AccessDenied, type HumanActor } from '@tulipfarm/access';
import { createWorkflows, WorkflowConflict, workflowCodeStepsEnabled } from '@tulipfarm/workflows';
import type { z } from 'zod';
import type {
  Definition,
  DefinitionView,
  RecordFilter,
  RunDetail,
  RunHistoryQuery,
  Work,
  workflowSchema,
  providerIntegrationSchema,
} from '@tulipfarm/workflows/contracts';
import type { GitHubSubscriptions } from '@tulipfarm/workflows/github-triggers';
import type { AgentStorage } from './store.ts';
import { createAgentTasks } from './tasks.ts';
import type { AgentTrigger } from './setup-contracts.ts';
import {
  isCancellableRunStatus,
  isRetryableRunStatus,
  type DraftOutcome,
  type WorkflowLifecycleProposal,
  type WorkflowProposal,
  type WorkflowRunProposal,
} from './draft-contracts.ts';

type Trigger = AgentTrigger;
type Workflow = z.infer<typeof workflowSchema>;
type DraftProblem = { error: string; instruction: string };
type FilterLabels = { field: string; match: RecordFilter['match']; value: string | null };
export type RecordSourceLabels = { table: string; field: string; filter: FilterLabels | null };
export type RowSourceLabels = { table: string; fields: string[]; filter: FilterLabels | null };
export type TableStepSourceLabels = { id: string; table: string; fields: Record<string, string> };
export type WorkflowDrafts = {
  list(actor: HumanActor): Promise<Workflow[]>;
  read(actor: HumanActor, id: string): Promise<DefinitionView>;
  providers(actor: HumanActor): Promise<z.infer<typeof providerIntegrationSchema>[]>;
  githubRepositories(actor: HumanActor): Promise<{ repositoryId: string; fullName: string }[]>;
  problem(actor: HumanActor, definition: Definition): Promise<DraftProblem | null>;
  sourceProblem(actor: HumanActor, trigger: Trigger): Promise<DraftProblem | null>;
  sourcesProblem(actor: HumanActor, triggers: readonly Trigger[]): Promise<DraftProblem | null>;
  recordSource(
    actor: HumanActor,
    trigger: Extract<Trigger, { kind: 'record' }>,
  ): Promise<RecordSourceLabels | DraftProblem>;
  rowSource(actor: HumanActor, trigger: Extract<Trigger, { kind: 'row' }>): Promise<RowSourceLabels | DraftProblem>;
  tableStepSources(actor: HumanActor, definition: Definition): Promise<TableStepSourceLabels[] | DraftProblem>;
  find(actor: HumanActor, id: string): Promise<Workflow | null>;
  writable(actor: HumanActor, proposal: WorkflowProposal): Promise<void>;
  stale(actor: HumanActor, proposal: WorkflowProposal): Promise<boolean>;
  apply(actor: HumanActor, draftId: string, commandId: string, proposal: WorkflowProposal): Promise<DraftOutcome>;
  listArchived(actor: HumanActor): Promise<Workflow[]>;
  listRuns(
    actor: HumanActor,
    id: string,
    query?: Partial<RunHistoryQuery>,
  ): Promise<Awaited<ReturnType<ReturnType<typeof createWorkflows>['history']>>>;
  readRun(actor: HumanActor, id: string, runId: string): Promise<RunDetail>;
  lifecycleWritable(actor: HumanActor, proposal: WorkflowLifecycleProposal): Promise<void>;
  lifecycleStale(actor: HumanActor, proposal: WorkflowLifecycleProposal): Promise<boolean>;
  applyLifecycle(actor: HumanActor, commandId: string, proposal: WorkflowLifecycleProposal): Promise<DraftOutcome>;
  runActionWritable(actor: HumanActor, proposal: WorkflowRunProposal): Promise<void>;
  runActionStale(actor: HumanActor, proposal: WorkflowRunProposal): Promise<boolean>;
  applyRunAction(actor: HumanActor, commandId: string, proposal: WorkflowRunProposal): Promise<DraftOutcome>;
};
function lifecycleCommandId(kind: WorkflowLifecycleProposal['kind'], commandId: string, workflowId: string) {
  const hex = createHash('sha256').update(`${kind}:${commandId}:${workflowId}`).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-8${hex.slice(13, 16)}-${((Number.parseInt(hex[16]!, 16) & 3) | 8).toString(16)}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
}
const unattended = (trigger: Trigger) => trigger.kind !== 'event';
const githubProblems: Record<string, DraftProblem> = {
  'github-repository-not-connected': {
    error: 'github-repository-not-connected',
    instruction:
      'This GitHub repository is not connected to your GitHub Knowledge. Ask the human to connect it in the GitHub Knowledge picker, then draft again. Never ask for GitHub tokens or secrets in chat.',
  },
};
const recordProblems: Record<string, DraftProblem> = {
  'access-denied': {
    error: 'record-source-denied',
    instruction:
      'The human cannot read rows of that table, so a record trigger cannot use it. Ask which readable table holds the dates.',
  },
  'record-field-unavailable': {
    error: 'record-field-unavailable',
    instruction:
      'The table is not active, or the field is not a date or timestamp field matching field.kind. Call tables.definitions and use the exact table ID and the ID of a date or timestamp field.',
  },
  'record-trigger-unavailable': {
    error: 'record-trigger-unavailable',
    instruction:
      'This workspace has not been upgraded for record-date triggers yet. Tell the human to try again later.',
  },
  'invalid-schedule': {
    error: 'invalid-schedule',
    instruction: 'The record trigger timezone is not a known IANA zone. Correct it and draft again.',
  },
};
const rowProblems: Record<string, DraftProblem> = {
  'access-denied': {
    error: 'record-source-denied',
    instruction:
      'The human cannot read rows of that table, so a row trigger cannot use it. Ask which readable table to watch.',
  },
  'record-field-unavailable': {
    error: 'record-field-unavailable',
    instruction:
      'The table is not active, a fieldIds entry names a field the table lacks, or the filter names a missing field, a retired option, or a value whose kind differs from the field kind. Call tables.definitions and use the exact lowercase table and field IDs.',
  },
  'record-trigger-unavailable': {
    error: 'record-trigger-unavailable',
    instruction: 'This workspace has not been upgraded for row triggers yet. Tell the human to try again later.',
  },
};

const tableStepProblems: Record<string, DraftProblem> = {
  'access-denied': {
    error: 'table-step-access-denied',
    instruction: 'The human cannot read rows of a table a step uses. Ask which readable table to use.',
  },
  'table-step-field-unavailable': {
    error: 'table-step-field-unavailable',
    instruction:
      'A table step names a table that is not active, a field the table lacks, or a file field, or it filters a field that is not text, number, yes or no, date or timestamp. Call tables.definitions and use the exact lowercase table and field IDs.',
  },
  'table-step-access-denied': {
    error: 'table-step-access-denied',
    instruction:
      'Scheduled, record and webhook runs act as the human, who lacks create or update permission on a table a step writes. Tell the human which permission is missing, or offer a manual workflow.',
  },
};

export function nextWorkflowRun(trigger: Trigger, now = new Date()): string | null {
  switch (trigger.kind) {
    case 'once':
      if (trigger.timezone) new Intl.DateTimeFormat('en', { timeZone: trigger.timezone }).format(now);
      return new Date(trigger.at).toISOString();
    case 'interval':
      return new Date(now.getTime() + trigger.minutes * 60000).toISOString();
    case 'cron':
      new Intl.DateTimeFormat('en', { timeZone: trigger.timezone }).format(now);
      return CronExpressionParser.parse(trigger.expression, { currentDate: now, tz: trigger.timezone })
        .next()
        .toDate()
        .toISOString();
    case 'webhook':
    case 'event':
    case 'provider':
    case 'github':
    case 'gmail':
    case 'record':
    case 'row':
      return null;
    default: {
      const exhaustive: never = trigger;
      return exhaustive;
    }
  }
}

export function previewWorkflowRun(trigger: Trigger, now = new Date()) {
  const next = nextWorkflowRun(trigger, now);
  return trigger.kind === 'once' && next !== null && Date.parse(next) <= now.getTime() ? null : next;
}
export function previewWorkflowRuns(triggers: readonly Trigger[], now = new Date()) {
  return (
    triggers
      .map(trigger => previewWorkflowRun(trigger, now))
      .filter(next => next !== null)
      .sort()[0] ?? null
  );
}

export function workflowDefinitionProblem(
  definition: Definition,
  now = new Date(),
  codeSteps = workflowCodeStepsEnabled(),
) {
  if (!codeSteps && definition.steps.some(step => step.kind === 'code'))
    return {
      error: 'code-steps-unavailable',
      instruction:
        'No execution backend is configured, so code steps cannot run. Draft the workflow without code steps, and tell the human why.',
    };
  if (!codeSteps && definition.steps.some(step => step.kind === 'coding'))
    return {
      error: 'coding-steps-unavailable',
      instruction:
        'No execution backend is configured, so coding steps cannot run. Draft the workflow without coding steps, and tell the human why.',
    };
  for (const trigger of definition.triggers) {
    try {
      nextWorkflowRun(trigger, now);
    } catch {
      return {
        error: 'invalid-schedule',
        instruction: 'The cron expression or IANA timezone is invalid. Correct it and draft again.',
      };
    }
    if (trigger.kind === 'once' && Date.parse(trigger.at) <= now.getTime())
      return {
        error: 'schedule-in-past',
        instruction: 'A one-time trigger must be in the future. Confirm the intended time with the human.',
      };
  }
  return null;
}

export function savedWebhookInstruction(triggers: Workflow['definition']['triggers']) {
  return triggers.some(trigger => trigger.kind === 'webhook')
    ? 'Webhook setup happens on the saved workflow card now shown in this chat, not on the workflow page. Tell the human to select Create key on that card, then copy its webhook URL and curl example, and that Send test event starts a real run. List the fields to send with a short example body. Never ask for the key in chat.'
    : null;
}

export function summarizeWorkflow(workflow: Workflow) {
  return {
    id: workflow.id,
    name: workflow.definition.name,
    revision: workflow.revision,
    activeRevision: workflow.activeRevision,
    enabled: workflow.enabled,
    nextRunAt: workflow.nextRunAt,
    triggers: workflow.definition.triggers,
    steps: workflow.definition.steps.map(step => ({ id: step.id, kind: step.kind })),
    canManage: workflow.capabilities.manage,
    webhookConfigured: workflow.triggers.some(trigger => trigger.webhook?.configured === true),
  };
}

export function createWorkflowDrafts(
  storage: AgentStorage,
  workspaceId: string,
  options: { wake?: (work: Work) => Promise<void>; githubSubscriptions?: GitHubSubscriptions } = {},
): WorkflowDrafts {
  const codeSteps = workflowCodeStepsEnabled();
  const service = createWorkflows(storage, {
    codeSteps,
    codingSteps: codeSteps,
    agentSteps: true,
    agentResultReadable: createAgentTasks(storage).resultReadable,
    ...options,
  });
  const list = (actor: HumanActor) => service.list(workspaceId, actor.userId);
  const read = (actor: HumanActor, id: string) => service.definition(workspaceId, actor.userId, id);
  const listRuns = (actor: HumanActor, id: string, query: Partial<RunHistoryQuery> = {}) =>
    service.history(workspaceId, actor.userId, id, query);
  const readRun = (actor: HumanActor, id: string, runId: string) =>
    service.runDetail(workspaceId, actor.userId, id, runId);
  const providers = async (actor: HumanActor) =>
    (await service.providers.list(workspaceId, actor.userId)).filter(
      source => source.enabled && source.authorized && source.capabilities.use,
    );
  const githubRepositories = (actor: HumanActor) => service.githubRepositories(workspaceId, actor.userId);
  async function find(actor: HumanActor, id: string) {
    return (await list(actor)).find(workflow => workflow.id === id) ?? null;
  }
  async function writable(actor: HumanActor, proposal: WorkflowProposal) {
    const current = await find(actor, proposal.targetId);
    if (proposal.kind === 'workflow' && proposal.input.expectedRevision === null && !current) return;
    if (!current?.capabilities.manage) throw new AccessDenied();
  }
  async function labelled<T>(problems: Record<string, DraftProblem>, read: () => Promise<T>) {
    try {
      return await read();
    } catch (error) {
      const problem =
        error instanceof AccessDenied
          ? problems['access-denied']
          : error instanceof WorkflowConflict
            ? problems[error.message]
            : undefined;
      if (!problem) throw error;
      return problem;
    }
  }
  const recordSource = (actor: HumanActor, trigger: Extract<Trigger, { kind: 'record' }>) =>
    labelled(recordProblems, () =>
      service.recordSourceLabels(workspaceId, actor.userId, { ...trigger, id: trigger.kind }),
    );
  const rowSource = (actor: HumanActor, trigger: Extract<Trigger, { kind: 'row' }>) =>
    labelled(rowProblems, () => service.rowSourceLabels(workspaceId, actor.userId, { ...trigger, id: trigger.kind }));
  const tableStepSources = (actor: HumanActor, definition: Definition) =>
    labelled(tableStepProblems, () => service.checkTableSteps(workspaceId, actor.userId, definition));
  async function sourcesProblem(actor: HumanActor, triggers: readonly Trigger[]) {
    for (const trigger of triggers) {
      const found = await sourceProblem(actor, trigger);
      if (found) return found;
    }
    return null;
  }
  async function sourceProblem(actor: HumanActor, trigger: Trigger) {
    if (trigger.kind === 'provider') {
      try {
        await service.providers.check(workspaceId, actor.userId, trigger);
        return null;
      } catch (error) {
        if (!(error instanceof AccessDenied)) throw error;
        return {
          error: 'provider-source-denied',
          instruction:
            'This connected source is unavailable, disabled, not authorized for you, or does not support this event. Call workflows.providers for usable configured sources. If none fits, the person can connect the app in Integrations, under Workflow sources, or ask a teammate to share theirs. Never ask for tokens or secrets in chat.',
        };
      }
    }
    if (trigger.kind === 'github')
      return labelled(githubProblems, async () => {
        await service.checkGitHubRepository(workspaceId, actor.userId, trigger);
        return null;
      });
    const source =
      trigger.kind === 'record'
        ? await recordSource(actor, trigger)
        : trigger.kind === 'row'
          ? await rowSource(actor, trigger)
          : null;
    return source && 'error' in source ? source : null;
  }
  async function tableStepProblem(actor: HumanActor, definition: Definition) {
    try {
      await service.checkTableSteps(workspaceId, actor.userId, definition);
      return null;
    } catch (error) {
      const problem =
        error instanceof AccessDenied
          ? tableStepProblems['access-denied']
          : error instanceof WorkflowConflict
            ? tableStepProblems[error.message]
            : undefined;
      if (!problem) throw error;
      return problem;
    }
  }
  async function problem(actor: HumanActor, definition: Definition) {
    return (
      workflowDefinitionProblem(definition, new Date(), codeSteps) ??
      (await sourcesProblem(actor, definition.triggers)) ??
      tableStepProblem(actor, definition)
    );
  }
  async function stale(actor: HumanActor, proposal: WorkflowProposal) {
    const current = await find(actor, proposal.targetId);
    const expected = proposal.kind === 'workflow' ? proposal.input.expectedRevision : proposal.input.revision;
    if ((current?.revision ?? null) !== expected) return true;
    if (proposal.kind === 'workflow') return (await problem(actor, proposal.input.definition)) !== null;
    return proposal.input.enabled && (await sourcesProblem(actor, proposal.input.definition.triggers)) !== null;
  }
  async function activation(
    actor: HumanActor,
    workflow: Workflow,
    enabled: boolean,
    commandId: string,
  ): Promise<DraftOutcome> {
    if (enabled && workflow.definition.triggers.some(unattended) && !workflow.capabilities.invoke)
      return outcome(workflow, 'sponsor-required');
    let current: Workflow;
    try {
      current = await service.activate(workspaceId, actor.userId, workflow.id, {
        commandId,
        expectedGeneration: workflow.generation,
        revision: workflow.revision,
        enabled,
      });
    } catch (error) {
      if (
        error instanceof WorkflowConflict &&
        (error.message === 'record-source-denied' || error.message === 'table-step-access-denied')
      )
        return outcome(workflow, 'audience-required');
      throw error;
    }
    return outcome(current, enabled ? 'activated' : 'disabled');
  }
  function outcome(
    workflow: Workflow,
    activation: Extract<DraftOutcome, { kind: 'workflow' }>['activation'],
  ): DraftOutcome {
    return {
      kind: 'workflow',
      workflowId: workflow.id,
      revision: workflow.revision,
      enabled: workflow.enabled,
      nextRunAt: workflow.enabled ? workflow.nextRunAt : null,
      activation,
      ...(workflow.recoveredRunId ? { recoveredRunId: workflow.recoveredRunId } : {}),
    };
  }
  async function apply(
    actor: HumanActor,
    draftId: string,
    commandId: string,
    proposal: WorkflowProposal,
  ): Promise<DraftOutcome> {
    if (proposal.kind === 'workflow-activation') {
      const current = await find(actor, proposal.targetId);
      if (!current) throw new AccessDenied();
      return activation(actor, current, proposal.input.enabled, commandId);
    }
    const saved = await service.save(workspaceId, actor.userId, proposal.targetId, {
      revision: draftId,
      expectedRevision: proposal.input.expectedRevision,
      definition: proposal.input.definition,
    });
    return proposal.input.activate ? activation(actor, saved, true, commandId) : outcome(saved, 'not-requested');
  }
  const listArchived = (actor: HumanActor) => service.list(workspaceId, actor.userId, { archived: true });
  const lifecycleCandidates = async (actor: HumanActor) => [...(await list(actor)), ...(await listArchived(actor))];
  async function lifecycleWritable(actor: HumanActor, proposal: WorkflowLifecycleProposal) {
    const current = await lifecycleCandidates(actor);
    for (const item of proposal.input.workflows)
      if (!current.find(workflow => workflow.id === item.id)?.capabilities.manage) throw new AccessDenied();
  }
  async function lifecycleStale(actor: HumanActor, proposal: WorkflowLifecycleProposal) {
    const current = proposal.kind === 'workflow-archive' ? await list(actor) : await listArchived(actor);
    return proposal.input.workflows.some(
      item => current.find(workflow => workflow.id === item.id)?.revision !== item.revision,
    );
  }
  async function applyLifecycle(
    actor: HumanActor,
    commandId: string,
    proposal: WorkflowLifecycleProposal,
  ): Promise<DraftOutcome> {
    const current = await lifecycleCandidates(actor);
    for (const item of proposal.input.workflows) {
      const workflow = current.find(candidate => candidate.id === item.id);
      if (!workflow) throw new AccessDenied();
      const command = {
        commandId: lifecycleCommandId(proposal.kind, commandId, item.id),
        expectedGeneration: workflow.generation,
      };
      if (proposal.kind === 'workflow-archive') await service.archive(workspaceId, actor.userId, item.id, command);
      else await service.restore(workspaceId, actor.userId, item.id, command);
    }
    return { kind: proposal.kind, workflowIds: proposal.input.workflows.map(item => item.id) };
  }
  async function runActionWritable(actor: HumanActor, proposal: WorkflowRunProposal) {
    const workflow = await find(actor, proposal.targetId);
    if (!workflow || !workflow.capabilities.invoke) throw new AccessDenied();
    if (proposal.kind === 'workflow-run-retry') {
      if (!workflow.enabled && !workflow.capabilities.manage) throw new AccessDenied();
      for (const item of proposal.input.runs) await readRun(actor, proposal.targetId, item.id);
    } else if (proposal.kind === 'workflow-run-cancel') {
      for (const item of proposal.input.runs) await readRun(actor, proposal.targetId, item.id);
    }
  }
  async function runActionStale(actor: HumanActor, proposal: WorkflowRunProposal) {
    const workflow = await find(actor, proposal.targetId);
    if (!workflow) return true;
    if (proposal.kind === 'workflow-run-start') return !workflow.enabled;
    if (proposal.kind === 'workflow-run-retry' && !workflow.enabled && !proposal.input.willEnableWorkflow) return true;
    const statusAllowed = proposal.kind === 'workflow-run-retry' ? isRetryableRunStatus : isCancellableRunStatus;
    for (const item of proposal.input.runs) {
      try {
        const detail = await readRun(actor, proposal.targetId, item.id);
        if (!statusAllowed(detail.run.status)) return true;
      } catch (error) {
        if (error instanceof AccessDenied) return true;
        throw error;
      }
    }
    return false;
  }
  async function applyRunAction(
    actor: HumanActor,
    commandId: string,
    proposal: WorkflowRunProposal,
  ): Promise<DraftOutcome> {
    if (proposal.kind === 'workflow-run-retry') {
      const retried = [];
      for (const item of proposal.input.runs) {
        const result = await service.retry(workspaceId, actor.userId, proposal.targetId, item.id);
        retried.push({ sourceRunId: item.id, runId: result.runId });
      }
      return { kind: 'workflow-run-retry', workflowId: proposal.targetId, runs: retried };
    }
    if (proposal.kind === 'workflow-run-start') {
      const result = await service.start(workspaceId, actor.userId, proposal.targetId, {
        requestId: commandId,
        input: proposal.input.input,
      });
      return { kind: 'workflow-run-start', workflowId: proposal.targetId, runId: result.runId };
    }
    for (const item of proposal.input.runs) await service.cancel(workspaceId, actor.userId, proposal.targetId, item.id);
    return {
      kind: 'workflow-run-cancel',
      workflowId: proposal.targetId,
      runIds: proposal.input.runs.map(item => item.id),
    };
  }
  return {
    listArchived,
    listRuns,
    readRun,
    lifecycleWritable,
    lifecycleStale,
    applyLifecycle,
    runActionWritable,
    runActionStale,
    applyRunAction,
    list,
    read,
    providers,
    githubRepositories,
    problem,
    sourceProblem,
    sourcesProblem,
    recordSource,
    rowSource,
    tableStepSources,
    find,
    writable,
    stale,
    apply,
  };
}
