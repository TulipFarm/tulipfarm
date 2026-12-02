import { Context } from '@temporalio/activity';
import { Client, Connection } from '@temporalio/client';
import type { PlanProvider } from '@tulipfarm/config';
import { temporalConnectionOptions } from '@tulipfarm/config/temporal';
import { createFileOutput, type FileOutputStore } from '@tulipfarm/conversations/file-outputs';
import type { ConversationRuntime, ResumeCodingRun } from '@tulipfarm/conversations/runtime';
import type { ExecutionBackend, ExecutionConfiguration } from '@tulipfarm/execution-contract';
import {
  codingAgentProviders,
  codingRunLimitMs,
  createCodingRuns,
  runCodingJob,
  type CodingRunCall,
  type CodingRunServices,
  type CodingRuns,
} from '@tulipfarm/agents/coding-runs';
import { codingAgentLabels, type TaskCodingRunResult } from '@tulipfarm/agents/coding-run-contracts';
import { settleTaskCodingRun } from '@tulipfarm/agents';
import {
  interruptCodingRun,
  proposeCodingRun,
  resumeCodingRun,
  runApprovedCodingRun,
} from '@tulipfarm/agents/coding-run-store';
import type { Subscriptions } from '@tulipfarm/integrations/subscriptions';
import { githubChatReads } from './github-composition.ts';
import {
  isUnusablePlan,
  planCredentialsFromEnvironment,
  subscriptionsFromEnvironment,
  type PlanCredentials,
} from './member-plans.ts';

/** Coding runs for one chat runtime, with how a waiting run continues after its member's decision. */
export type ChatCodingRuns = CodingRuns & { resume: ResumeCodingRun };
export type CodingRunsFactory = (runtime: ConversationRuntime) => ChatCodingRuns | undefined;
/** Starts the workflow that runs an approved run; starting it again while it runs changes nothing. */
export type CodingRunStart = (workspaceId: string, runId: string) => Promise<void>;
export type TaskCodingRunWorkflowInput = {
  workspaceId: string;
  taskId: string;
  runId: string;
  callId: string;
  actor: { kind: 'human'; userId: string; membershipId: string };
  call: CodingRunCall;
};

export function codingRunServices(
  runtime: ConversationRuntime,
  options: {
    subscriptions?: Subscriptions;
    credentials?: (provider: PlanProvider) => PlanCredentials;
    github?: CodingRunServices['github'];
  } = {},
): CodingRunServices {
  const subscriptions = options.subscriptions ?? subscriptionsFromEnvironment(runtime);
  const cached: Partial<Record<PlanProvider, PlanCredentials>> = {};
  const credentials = (provider: PlanProvider) =>
    (cached[provider] ??= options.credentials?.(provider) ?? planCredentialsFromEnvironment(runtime, provider));
  let reads: ReturnType<typeof githubChatReads> | undefined;
  return {
    async hasPlan(workspaceId, membershipId, provider) {
      return (await subscriptions.eligible(workspaceId, provider, membershipId, 'coding')).length > 0;
    },
    async plan(workspaceId, membershipId, provider, preferredConnectionId) {
      for (const candidate of await subscriptions.eligible(
        workspaceId,
        provider,
        membershipId,
        'coding',
        preferredConnectionId ?? null,
      )) {
        try {
          const token = await credentials(provider).accessToken(workspaceId, candidate.connectionId);
          await subscriptions.markUsed(workspaceId, candidate.connectionId).catch(() => undefined);
          return { connectionId: candidate.connectionId, ownerMembershipId: candidate.ownerMembershipId, token };
        } catch (error) {
          if (!isUnusablePlan(error)) throw error;
        }
      }
      return null;
    },
    github:
      options.github ??
      ((workspaceId, actor, origin, login) =>
        (reads ??= githubChatReads(runtime)).cloneToken(workspaceId, actor, origin, login)),
    propose: (workspaceId, run) => proposeCodingRun(runtime, workspaceId, run),
  };
}

export function codingRunsFactory(
  backend: ExecutionBackend,
  configuration: Exclude<ExecutionConfiguration, { mode: 'off' }>,
  start: CodingRunStart,
): CodingRunsFactory {
  return runtime => ({
    ...createCodingRuns(backend, configuration, codingRunServices(runtime)),
    async resume(context) {
      // A failed start leaves the run waiting; the chat checks it again on its next wake.
      const resumed = await resumeCodingRun(context.runtime, context.workspaceId, context.callId, () =>
        start(context.workspaceId, context.callId).catch(() => undefined),
      );
      return resumed.state === 'waiting' ? resumed : { ...resumed, sources: [] };
    },
  });
}

/** The activities that run approved coding runs, outside the chat reply and its shorter time limit. */
export function createCodingRunActivities(
  runtime: ConversationRuntime,
  backend: ExecutionBackend,
  configuration: Exclude<ExecutionConfiguration, { mode: 'off' }>,
  files: FileOutputStore | undefined,
  wakeTask?: (workspaceId: string, taskId: string) => Promise<void>,
) {
  const services = codingRunServices(runtime);
  const runs = createCodingRuns(backend, configuration, services);
  async function settleTask(input: TaskCodingRunWorkflowInput, result: TaskCodingRunResult) {
    const settled = await settleTaskCodingRun(runtime, {
      workspaceId: input.workspaceId,
      taskId: input.taskId,
      runId: input.runId,
      callId: input.callId,
      result,
    });
    if (settled) await wakeTask?.(input.workspaceId, input.taskId);
  }
  return {
    async runCodingRun(workspaceId: string, runId: string) {
      const context = Context.current();
      const heartbeat = setInterval(() => context.heartbeat(), 20_000);
      try {
        await runApprovedCodingRun(runtime, workspaceId, runId, codingRunLimitMs, async run => {
          const result = await runs.execute(workspaceId, run, context.cancellationSignal);
          if (!('fullDiff' in result)) return result;
          const { fullDiff, ...shown } = result;
          if (!fullDiff || !files) return shown;
          const saved = await createFileOutput(
            files,
            { workspaceId, actor: run.actor, autonomous: false, origin: { turnId: run.turnId } },
            {
              tool: 'files.create',
              name: `${run.repository.replace('/', '-')}-diff-${run.id.slice(0, 8)}`,
              format: 'txt',
              content: fullDiff,
            },
          );
          return { ...shown, diffFile: 'file' in saved ? saved.file : saved };
        });
      } finally {
        clearInterval(heartbeat);
      }
    },
    interruptCodingRun: (workspaceId: string, runId: string) => interruptCodingRun(runtime, workspaceId, runId),
    async runTaskCodingRun(input: TaskCodingRunWorkflowInput) {
      const context = Context.current();
      const heartbeat = setInterval(() => context.heartbeat(), 20_000);
      try {
        const provider = codingAgentProviders[input.call.agent];
        const plan = await services.plan(input.workspaceId, input.actor.membershipId, provider);
        if (!plan) {
          await settleTask(input, {
            status: 'plan-required',
            message: `${codingAgentLabels[input.call.agent]} requires a connected plan enabled for coding runs.`,
          });
          return;
        }
        const account = await services.github(
          input.workspaceId,
          input.actor,
          { conversationId: input.taskId, turnId: input.runId, runId: input.callId },
          input.call.githubAccount ?? null,
        );
        if (!account) {
          await settleTask(input, {
            status: 'github-account-required',
            instruction:
              'Connect a personal GitHub account in Settings → Integrations and turn it on for coding runs, then try again.',
          });
          return;
        }
        const outcome = await runCodingJob(
          backend,
          configuration,
          {
            workspaceId: input.workspaceId,
            areaId: input.taskId,
            repository: input.call.repository,
            task: input.call.task,
            branch: input.call.branch ?? null,
            agent: input.call.agent,
            model: input.call.model ?? null,
            planToken: plan.token,
            githubToken: account.token,
          },
          context.cancellationSignal,
        );
        const { fullDiff: _fullDiff, status, ...rest } = outcome;
        await settleTask(input, { ...rest, status: status === 'push-failed' ? 'failed' : status });
      } finally {
        clearInterval(heartbeat);
      }
    },
    interruptTaskCodingRun: (input: TaskCodingRunWorkflowInput) =>
      settleTask(input, {
        status: 'failed',
        message: 'The coding run was interrupted before it finished.',
        files: [],
        diff: '',
        diffTruncated: false,
      }),
  };
}

/** Starts one `codingRun` or `taskCodingRun` workflow per run. */
export function createCodingRunDispatcher() {
  const connection = Connection.lazy(temporalConnectionOptions());
  const client = new Client({ connection, namespace: process.env.TEMPORAL_NAMESPACE ?? 'default' });
  const taskQueue = process.env.TEMPORAL_TASK_QUEUE ?? 'tulipfarm';
  const start: CodingRunStart = async (workspaceId, runId) => {
    await connection.withDeadline(Date.now() + 5000, () =>
      client.workflow.start('codingRun', {
        workflowId: `coding-run-v1-${workspaceId}-${runId}`,
        taskQueue,
        args: [workspaceId, runId],
        workflowIdConflictPolicy: 'USE_EXISTING',
        // A run is claimed once, so starting again after a lost workflow is safe.
        workflowIdReusePolicy: 'ALLOW_DUPLICATE',
      }),
    );
  };
  const startTask = async (input: TaskCodingRunWorkflowInput) => {
    await connection.withDeadline(Date.now() + 5000, () =>
      client.workflow.start('taskCodingRun', {
        workflowId: `task-coding-run-v1-${input.workspaceId}-${input.callId}`,
        taskQueue,
        args: [input],
        workflowIdConflictPolicy: 'USE_EXISTING',
        workflowIdReusePolicy: 'ALLOW_DUPLICATE',
      }),
    );
  };
  return { start, startTask, close: () => connection.close() };
}
