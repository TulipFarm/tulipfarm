import { Context } from '@temporalio/activity';
import { Client, Connection } from '@temporalio/client';
import type { PlanProvider } from '@tulipfarm/config';
import { temporalConnectionOptions } from '@tulipfarm/config/temporal';
import { createFileOutput, type FileOutputStore } from '@tulipfarm/conversations/file-outputs';
import type { ConversationRuntime, ResumeCodingRun } from '@tulipfarm/conversations/runtime';
import type { ExecutionBackend, ExecutionConfiguration } from '@tulipfarm/execution-contract';
import { loadWorkspaceMachineSizes } from '@tulipfarm/workspace-storage/machine-sizes';
import { errorAttributes, log } from '@tulipfarm/observability';
import {
  codingRunLimitMs,
  createCodingRuns,
  missingPullRequest,
  planRequiredMessage,
  resolveCodingPlan,
  runCodingJob,
  truncateCodingMessage,
  type CodingJobOutcome,
  type CodingRunCall,
  type CodingRunServices,
  type CodingRuns,
} from '@tulipfarm/agents/coding-runs';
import type { TaskCodingRunResult } from '@tulipfarm/agents/coding-run-contracts';
import { settleTaskCodingRun } from '@tulipfarm/agents';
import {
  interruptCodingRun,
  proposeCodingRun,
  resumeCodingRun,
  runApprovedCodingRun,
  readCodingObjective,
  settleCodingObjective,
} from '@tulipfarm/agents/coding-run-store';
import type { Subscriptions } from '@tulipfarm/integrations/subscriptions';
import { githubChatReads } from './github-composition.ts';
import {
  isUnusablePlan,
  planCredentialsFromEnvironment,
  subscriptionsFromEnvironment,
  type PlanCredentials,
} from './member-plans.ts';
import { secretsServices } from './secrets-composition.ts';
import {
  canPushRepository,
  ensureForkResult,
  firstLine,
  formatGitHubForkFailure,
  formatGitHubPullRequestFailure,
  openPullRequestResult,
  secretGitHubAccount,
} from './workflow-coding-steps.ts';

export type ChatCodingRuns = CodingRuns & { resume: ResumeCodingRun };
export type CodingRunsFactory = (runtime: ConversationRuntime) => ChatCodingRuns | undefined;
export type CodingRunStart = (workspaceId: string, runId: string) => Promise<void>;
export type TaskCodingRunWorkflowInput = {
  workspaceId: string;
  taskId: string;
  generation: number;
  runId: string;
  callId: string;
  actor: { kind: 'human'; userId: string; membershipId: string };
  call: CodingRunCall;
};

type TaskPullCheckpoint = {
  branch: string;
  login: string;
  deadline: number;
  pullRequest: { number: number; url: string; headSha: string; repositoryId: number; pullRequestId: number };
};

export function shippingDecision(
  pull: Awaited<ReturnType<ReturnType<typeof githubChatReads>['codingShipping']>>,
  branch: string,
  completion: CodingRunCall['completion'],
) {
  if (pull.headRefName !== branch) return { status: 'blocked' as const, message: 'The pull request branch changed.' };
  if (pull.merged && pull.mergeCommit) return { status: 'merged' as const, mergeSha: pull.mergeCommit.oid };
  if (pull.state === 'CLOSED')
    return { status: 'blocked' as const, message: 'The pull request was closed without merging.' };
  const reviews = pull.latestOpinionatedReviews;
  const author = pull.author?.id;
  if (
    completion === 'ready' &&
    !pull.isDraft &&
    pull.mergeable === 'MERGEABLE' &&
    pull.mergeStateStatus === 'CLEAN' &&
    pull.reviewDecision === 'APPROVED' &&
    author &&
    reviews &&
    !reviews.pageInfo.hasNextPage &&
    !reviews.nodes.some(review => review.state === 'CHANGES_REQUESTED') &&
    reviews.nodes.some(
      review =>
        review.state === 'APPROVED' &&
        review.author?.id &&
        review.author.id !== author &&
        review.commit?.oid === pull.headRefOid,
    ) &&
    pull.commits.nodes[0].commit.statusCheckRollup?.state === 'SUCCESS'
  )
    return { status: 'ready' as const };
  return null;
}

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
    builtInPiToken: () => process.env.ANTHROPIC_API_KEY?.trim() || null,
    github:
      options.github ??
      ((workspaceId, actor, origin, login) =>
        (reads ??= githubChatReads(runtime)).cloneToken(workspaceId, actor, origin, login)),
    pullRequest: {
      async preparePush(token, repository) {
        const directPush = await canPushRepository(token, repository).catch(() => false);
        if (directPush) return { ok: true };
        const forkResult = await ensureForkResult(token, repository).catch(() => ({
          ok: false as const,
          status: 0,
          message: 'network error',
        }));
        if (!forkResult.ok) return { ok: false, message: formatGitHubForkFailure(repository, forkResult) };
        return { ok: true, fork: { fullName: forkResult.fullName, owner: forkResult.owner } };
      },
      async openPullRequest(input) {
        const pullRequestResult = await openPullRequestResult(
          input.token,
          { repository: input.repository, prompt: input.task, title: input.title },
          input.branch,
          input.base,
          input.body,
          input.forkOwner,
        ).catch(() => ({ ok: false as const, status: 0, message: 'network error' }));
        if (!pullRequestResult.ok)
          return { ok: false, message: formatGitHubPullRequestFailure(input.repository, pullRequestResult) };
        return pullRequestResult;
      },
    },
    propose: async (workspaceId, run, preApproved) => {
      await proposeCodingRun(runtime, workspaceId, run, preApproved);
    },
    resolveMemoryMiB: workspaceId =>
      loadWorkspaceMachineSizes(runtime, workspaceId).then(settings => settings.codingMemoryMiB),
    resolveCpuMillis: workspaceId =>
      loadWorkspaceMachineSizes(runtime, workspaceId).then(settings => settings.codingCpuMillis),
  };
}

export function codingRunsFactory(
  backend: ExecutionBackend,
  configuration: Exclude<ExecutionConfiguration, { mode: 'off' }>,
  start: CodingRunStart,
): CodingRunsFactory {
  return runtime => {
    const services = codingRunServices(runtime);
    return {
      ...createCodingRuns(backend, configuration, {
        ...services,
        async propose(workspaceId, run, preApproved) {
          await services.propose(workspaceId, run, preApproved);
          if (preApproved) await start(workspaceId, run.id).catch(() => undefined);
        },
      }),
      async resume(context) {
        const resumed = await resumeCodingRun(context.runtime, context.workspaceId, context.callId, () =>
          start(context.workspaceId, context.callId).catch(() => undefined),
        );
        return resumed.state === 'waiting' ? resumed : { ...resumed, sources: [] };
      },
    };
  };
}

export function createCodingRunActivities(
  runtime: ConversationRuntime,
  backend: ExecutionBackend,
  configuration: Exclude<ExecutionConfiguration, { mode: 'off' }>,
  files: FileOutputStore | undefined,
  wakeTask?: (workspaceId: string, taskId: string) => Promise<void>,
  waits?: ReturnType<typeof createPullWaits>,
) {
  const services = codingRunServices(runtime);
  const secretService = secretsServices(runtime).secrets;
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
        return { waiting: Boolean(await readCodingObjective(runtime, workspaceId, runId)) };
      } catch (error) {
        log('error', 'activity', 'call_failed', {
          operation: 'coding.run',
          workspace_id: workspaceId,
          run_id: runId,
          ...errorAttributes(error),
        });
        throw error;
      } finally {
        clearInterval(heartbeat);
      }
    },
    async interruptCodingRun(workspaceId: string, runId: string) {
      await interruptCodingRun(runtime, workspaceId, runId);
      await waits?.remove(workspaceId, 'chat', runId);
    },
    async reconcileCodingRun(workspaceId: string, runId: string) {
      const checkpoint = await readCodingObjective(runtime, workspaceId, runId);
      if (!checkpoint) {
        await interruptCodingRun(runtime, workspaceId, runId);
        await waits?.remove(workspaceId, 'chat', runId);
        return { waiting: false };
      }
      await waits?.watch(workspaceId, 'chat', runId, checkpoint.pullRequest);
      const {
        run,
        pullRequest: { headSha },
        branch,
      } = checkpoint;
      const pull = await githubChatReads(runtime).codingShipping(workspaceId, run.actor, {
        conversationId: run.conversationId,
        turnId: run.turnId,
        runId,
      });
      const decision = shippingDecision(pull, branch, run.completion);
      if (!decision) return { waiting: true };
      await settleCodingObjective(runtime, workspaceId, runId, { ...decision, headSha });
      await waits?.remove(workspaceId, 'chat', runId);
      return { waiting: false };
    },
    async reconcileTaskCodingRun(input: TaskCodingRunWorkflowInput, checkpoint: TaskPullCheckpoint) {
      const { pullRequest, branch, login, deadline } = checkpoint;
      if (Date.now() < deadline) await waits?.watch(input.workspaceId, 'task', input.callId, pullRequest);
      const decision =
        Date.now() >= deadline
          ? { status: 'blocked' as const, message: 'The pull request wait expired. Check the PR before retrying.' }
          : shippingDecision(
              await githubChatReads(runtime).taskCodingShipping(input.workspaceId, input.actor, {
                taskId: input.taskId,
                generation: input.generation,
                callId: input.callId,
                runId: input.runId,
                repositoryId: pullRequest.repositoryId,
                pullRequestId: pullRequest.pullRequestId,
                number: pullRequest.number,
                headSha: pullRequest.headSha,
                login,
              }),
              branch,
              input.call.completion,
            );
      if (!decision) return { waiting: true };
      await settleTask(input, {
        status: decision.status === 'blocked' ? 'failed' : 'completed',
        branch,
        pullRequest,
        message:
          decision.status === 'blocked'
            ? decision.message
            : decision.status === 'merged'
              ? `Merged ${pullRequest.url} at ${decision.mergeSha}.`
              : `${pullRequest.url} is ready for merge.`,
        files: [],
        diff: '',
        diffTruncated: false,
      });
      await waits?.remove(input.workspaceId, 'task', input.callId);
      return { waiting: false };
    },
    async runTaskCodingRun(input: TaskCodingRunWorkflowInput) {
      const context = Context.current();
      const heartbeat = setInterval(() => context.heartbeat(), 20_000);
      try {
        const shipping = input.call.completion && input.call.completion !== 'open';
        if (shipping && (input.call.githubSecret || input.generation === undefined)) {
          await settleTask(input, {
            status: 'github-account-required',
            instruction: 'Use a connected personal GitHub account to monitor a pull request.',
          });
          return;
        }
        const plan = await resolveCodingPlan(services, input.workspaceId, input.actor.membershipId, input.call.agent);
        if (!plan) {
          await settleTask(input, {
            status: 'plan-required',
            message: planRequiredMessage(input.call.agent),
          });
          return;
        }
        const secretAccount = input.call.githubSecret
          ? await secretGitHubAccount(
              secretService,
              input.workspaceId,
              input.actor,
              input.call.githubSecret,
              input.call.repository,
              { kind: 'task', taskId: input.taskId, runId: input.runId },
            ).catch(() => null)
          : null;
        const account = input.call.githubSecret
          ? secretAccount
          : await services.github(
              input.workspaceId,
              input.actor,
              { taskId: input.taskId, runId: input.runId, callId: input.callId },
              input.call.githubAccount ?? null,
            );
        if (!account) {
          await settleTask(input, {
            status: 'github-account-required',
            instruction: input.call.githubSecret
              ? 'Save a GitHub token secret allowed for github.com and api.github.com (for example via browser-assisted setup) and pass its secret reference in githubSecret, then try again.'
              : 'Connect a personal GitHub account in Settings → Integrations and turn it on for coding runs, then try again.',
          });
          return;
        }
        const branch = input.call.pullRequest ? `tulipfarm/${input.call.agent}-${input.callId.slice(0, 8)}` : null;
        let fork: { fullName: string; owner: string } | null = null;
        if (branch) {
          const directPush = secretAccount
            ? secretAccount.canPush
            : await canPushRepository(account.token, input.call.repository).catch(() => false);
          if (!directPush) {
            const forkResult = await ensureForkResult(account.token, input.call.repository).catch(() => ({
              ok: false as const,
              status: 0,
              message: 'network error',
            }));
            if (!forkResult.ok) {
              await settleTask(input, {
                status: 'push-failed',
                message: formatGitHubForkFailure(input.call.repository, forkResult),
                files: [],
                diff: '',
                diffTruncated: false,
                branch: null,
                pullRequest: null,
              });
              return;
            }
            fork = { fullName: forkResult.fullName, owner: forkResult.owner };
          }
        }
        const machineSizes = await loadWorkspaceMachineSizes(runtime, input.workspaceId);
        const outcome = await runCodingJob(
          backend,
          configuration,
          {
            workspaceId: input.workspaceId,
            areaId: input.taskId,
            repository: input.call.repository,
            task: input.call.task,
            branch: input.call.branch ?? null,
            memoryMiB: machineSizes.codingMemoryMiB,
            cpuMillis: machineSizes.codingCpuMillis,
            agent: input.call.agent,
            model: input.call.model ?? null,
            planToken: plan.token,
            githubToken: account.token,
            ...(branch
              ? {
                  push: {
                    branch,
                    name: account.login,
                    email: secretAccount
                      ? `${secretAccount.id}+${account.login}@users.noreply.github.com`
                      : `${account.login}@users.noreply.github.com`,
                    message: input.call.title ?? firstLine(input.call.task),
                    ...(fork ? { repository: fork.fullName } : {}),
                  },
                }
              : {}),
          },
          context.cancellationSignal,
        );
        if (branch && outcome.status === 'completed' && outcome.pushed && outcome.base) {
          const body = [
            truncateCodingMessage(outcome.message, 60000) || 'A coding agent made these changes.',
            '',
            '---',
            'Opened by a TulipFarm coding agent.',
          ].join('\n');
          const pullRequestResult = await openPullRequestResult(
            account.token,
            { repository: input.call.repository, prompt: input.call.task, title: input.call.title ?? null },
            branch,
            outcome.base,
            body,
            fork?.owner,
          ).catch(() => ({ ok: false as const, status: 0, message: 'network error' }));
          const baseResult = taskCodingRunResult(outcome, { preservePushFailed: true });
          if (shipping && pullRequestResult.ok) {
            const { ok: _ok, ...pullRequest } = pullRequestResult;
            return {
              branch,
              pullRequest,
              login: account.login,
              deadline: Date.now() + 7 * 24 * 60 * 60 * 1000,
            } satisfies TaskPullCheckpoint;
          }
          await settleTask(input, {
            ...baseResult,
            ...(pullRequestResult.ok
              ? {
                  status: 'completed' as const,
                  pullRequest: {
                    number: pullRequestResult.number,
                    url: pullRequestResult.url,
                    headSha: pullRequestResult.headSha,
                    repositoryId: pullRequestResult.repositoryId,
                    pullRequestId: pullRequestResult.pullRequestId,
                  },
                }
              : {
                  status: 'pull-request-failed' as const,
                  message: formatGitHubPullRequestFailure(input.call.repository, pullRequestResult),
                  pullRequest: null,
                }),
            branch,
          });
          return;
        }
        if (branch) {
          await settleTask(input, {
            ...taskCodingRunResult(outcome, { preservePushFailed: true, missingPullRequest: true }),
            branch: outcome.pushed ? branch : null,
            pullRequest: null,
          });
          return;
        }
        await settleTask(input, taskCodingRunResult(outcome));
      } catch (error) {
        log('error', 'activity', 'call_failed', {
          operation: 'coding.task-run',
          workspace_id: input.workspaceId,
          task_id: input.taskId,
          run_id: input.runId,
          call_id: input.callId,
          ...errorAttributes(error),
        });
        throw error;
      } finally {
        clearInterval(heartbeat);
      }
    },
    async interruptTaskCodingRun(input: TaskCodingRunWorkflowInput) {
      await settleTask(input, {
        status: 'failed',
        message: 'The coding run was interrupted before it finished.',
        files: [],
        diff: '',
        diffTruncated: false,
      });
      await waits?.remove(input.workspaceId, 'task', input.callId);
    },
  };
}

export function taskCodingRunResult(
  outcome: CodingJobOutcome,
  options: { preservePushFailed?: boolean; missingPullRequest?: boolean } = {},
): Extract<TaskCodingRunResult, { files: string[] }> {
  const { fullDiff: _fullDiff, base: _base, pushed: _pushed, status, ...rest } = outcome;
  if (options.missingPullRequest && status === 'completed') return { ...rest, ...missingPullRequest(outcome.pushed) };
  return { ...rest, status: status === 'push-failed' && !options.preservePushFailed ? 'failed' : status };
}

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
import type { createPullWaits } from '@tulipfarm/workflows/github-triggers';
