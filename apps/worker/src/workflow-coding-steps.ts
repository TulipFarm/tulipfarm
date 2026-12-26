import { Context } from '@temporalio/activity';
import { Client, Connection } from '@temporalio/client';
import { z } from 'zod';
import type { HumanActor } from '@tulipfarm/access';
import { temporalConnectionOptions } from '@tulipfarm/config/temporal';
import type { ConversationRuntime } from '@tulipfarm/conversations/runtime';
import type { ExecutionBackend, ExecutionConfiguration } from '@tulipfarm/execution-contract';
import {
  codingAgents,
  missingPullRequest,
  resolveCodingChoice,
  runCodingJob,
  truncateCodingMessage,
  type CodingJobOutcome,
} from '@tulipfarm/agents/coding-runs';
import { createGitHubAccounts, githubConfiguration } from '@tulipfarm/github';
import { dispatchGitHubRead, shippingPull } from '@tulipfarm/github/read-provider';
import { githubReadSchema } from '@tulipfarm/github/read-contracts';
import { integrationCredentialKeyring } from '@tulipfarm/integrations';
import { log } from '@tulipfarm/observability';
import type { SecretOrigin, Secrets } from '@tulipfarm/secrets';
import { recordUse, resolveForSend } from '@tulipfarm/secrets/send';
import { qualified } from '@tulipfarm/workspace-storage/runtime';
import { loadWorkspaceMachineSizes } from '@tulipfarm/workspace-storage/machine-sizes';
import { createWorkflows, type CodingStepRunner } from '@tulipfarm/workflows';
import type { CodingStepJob, CodingStepResult } from '@tulipfarm/workflows/contracts';
import { codingRunServices, humanShippingDecision } from './coding-runs.ts';
import { secretsServices } from './secrets-composition.ts';

const github = 'https://api.github.com';
const headers = (token: string) => ({
  accept: 'application/vnd.github+json',
  authorization: `Bearer ${token}`,
  'x-github-api-version': '2022-11-28',
  'user-agent': 'TulipFarm',
});
const repositorySchema = z.object({ permissions: z.object({ push: z.boolean() }).partial().optional() });
const forkSchema = z.object({ id: z.int().positive(), full_name: z.string(), owner: z.object({ login: z.string() }) });
const pullSchema = z.object({
  id: z.number().int().positive(),
  number: z.number().int().positive(),
  html_url: z.string(),
  state: z.literal('open'),
  base: z.object({ ref: z.string(), repo: z.object({ id: z.number().int().positive(), full_name: z.string() }) }),
  head: z.object({
    ref: z.string(),
    sha: z.string().regex(/^[a-f0-9]{40}$/),
    repo: z.object({ owner: z.object({ login: z.string() }) }),
  }),
});
const githubUserSchema = z.object({
  id: z.union([z.number().int().positive(), z.string().min(1)]),
  login: z.string().min(1),
});
const githubErrorSchema = z.object({ message: z.string() });

type Account = { token: string; login: string; id: string; canPush: boolean };
export type GitHubFailure = { status: number; message: string };
export type ForkResult = { ok: true; id: number; fullName: string; owner: string } | ({ ok: false } & GitHubFailure);
export type PullRequestResult =
  | { ok: true; number: number; url: string; headSha: string; repositoryId: number; pullRequestId: number }
  | ({ ok: false } & GitHubFailure);

async function readGitHubError(response: Response): Promise<GitHubFailure> {
  const parsed = githubErrorSchema.safeParse(await response.json().catch(() => null));
  const message = parsed.success ? parsed.data.message.trim() : '';
  return { status: response.status, message };
}

export function formatGitHubForkFailure(
  repository: string,
  detail: GitHubFailure,
  options: { usingSecret?: boolean } = {},
): string {
  if (
    detail.status === 403 &&
    (/personal access token/i.test(detail.message) ||
      (options.usingSecret && /accessible|permission|scope/i.test(detail.message)))
  )
    return `Could not fork ${repository} (GitHub 403: ${detail.message}). The configured GitHub Personal Access Token (githubSecret) cannot fork third-party public repositories — GitHub fine-grained tokens cannot fork third-party repos, and classic tokens require the public_repo scope. Generate a classic Personal Access Token (ghp_...) with public_repo scope at https://github.com/settings/tokens/new?scopes=public_repo&description=TulipFarm and attach it to this coding step.`;
  if (detail.status === 403 && /integration|accessible/i.test(detail.message))
    return `Could not fork ${repository} (GitHub 403: ${detail.message}). GitHub App accounts cannot fork or open pull requests on third-party repositories where the app is not installed; set githubSecret to a saved GitHub classic Personal Access Token (ghp_...) with public_repo scope (for example via browser-assisted setup).`;
  return `Could not fork ${repository} (GitHub ${detail.status}${detail.message ? `: ${detail.message}` : ''}).`;
}

export function formatGitHubPullRequestFailure(
  repository: string,
  detail: GitHubFailure,
  options: { usingSecret?: boolean } = {},
): string {
  if (
    detail.status === 403 &&
    (/personal access token/i.test(detail.message) ||
      (options.usingSecret && /accessible|permission|scope/i.test(detail.message)))
  )
    return `Could not open a pull request on ${repository} (GitHub 403: ${detail.message}). The configured GitHub Personal Access Token (githubSecret) lacks permission to open pull requests on third-party public repositories — GitHub fine-grained tokens cannot open cross-repo PRs on third-party repos, and classic tokens require the public_repo scope. Generate a classic Personal Access Token (ghp_...) with public_repo scope at https://github.com/settings/tokens/new?scopes=public_repo&description=TulipFarm and attach it to this coding step.`;
  if (detail.status === 403 && /integration|accessible/i.test(detail.message))
    return `Could not open a pull request on ${repository} (GitHub 403: ${detail.message}). GitHub App accounts cannot open pull requests on third-party repositories where the app is not installed; set githubSecret to a saved GitHub classic Personal Access Token (ghp_...) with public_repo scope (for example via browser-assisted setup).`;
  return `Could not open a pull request on ${repository} (GitHub ${detail.status}${detail.message ? `: ${detail.message}` : ''}).`;
}

export async function canPushRepository(token: string, repository: string): Promise<boolean> {
  const response = await fetch(`${github}/repos/${repository}`, { headers: headers(token) });
  if (!response.ok) return false;
  return Boolean(repositorySchema.parse(await response.json()).permissions?.push);
}

export async function ensureForkResult(
  token: string,
  repository: string,
  options: { pollMs?: number; maxAttempts?: number } = {},
): Promise<ForkResult> {
  const response = await fetch(`${github}/repos/${repository}/forks`, {
    method: 'POST',
    headers: { ...headers(token), 'content-type': 'application/json' },
    body: JSON.stringify({ default_branch_only: true }),
  });
  if (!response.ok) return { ok: false, ...(await readGitHubError(response)) };
  const fork = forkSchema.parse(await response.json());
  const result = { ok: true as const, id: fork.id, fullName: fork.full_name, owner: fork.owner.login };
  const maxAttempts = options.maxAttempts ?? 10;
  const pollMs = options.pollMs ?? 1500;
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const ready = await fetch(`${github}/repos/${fork.full_name}/branches?per_page=1`, { headers: headers(token) });
    if (ready.ok) {
      const branches = (await ready.json()) as unknown;
      if (Array.isArray(branches) && branches.length > 0) return result;
    }
    if (attempt + 1 < maxAttempts && pollMs > 0) await new Promise(resolve => setTimeout(resolve, pollMs));
  }
  return result;
}

export async function ensureFork(
  token: string,
  repository: string,
  options: { pollMs?: number; maxAttempts?: number } = {},
): Promise<{ fullName: string; owner: string } | null> {
  const result = await ensureForkResult(token, repository, options);
  return result.ok ? { fullName: result.fullName, owner: result.owner } : null;
}

export function allowsGitHubSecretDestinations(destinations: ReadonlyArray<{ kind: string; value: string }>): boolean {
  const hasHost = (host: string) =>
    destinations.some(destination => destination.kind === 'host' && destination.value === host);
  return hasHost('api.github.com') && hasHost('github.com');
}

export async function secretGitHubAccount(
  secrets: Pick<Secrets, 'capabilities' | 'internal' | 'privateHosts'>,
  workspaceId: string,
  actor: HumanActor,
  secretRef: string,
  repository: string,
  origin?: SecretOrigin,
): Promise<Account | null> {
  if (!secrets.capabilities().enabled) return null;
  const token = await secrets.internal
    .authorized(workspaceId, actor, async tx => {
      const apiUrl = `${github}/user`;
      const gitUrl = `https://github.com/${repository}.git`;
      const resolveHandle = async (handle: Parameters<typeof resolveForSend>[2]['secret']) => {
        const apiResolved = await resolveForSend(secrets as Secrets, tx, {
          workspaceId,
          membershipId: actor.membershipId,
          secret: handle,
          url: apiUrl,
        });
        await resolveForSend(secrets as Secrets, tx, {
          workspaceId,
          membershipId: actor.membershipId,
          secret: handle,
          url: gitUrl,
        });
        return apiResolved;
      };
      let resolved: Awaited<ReturnType<typeof resolveForSend>> | null = null;
      if (origin) {
        resolved = await resolveHandle({ kind: 'reference', referenceId: secretRef, origin }).catch(() => null);
      }
      if (!resolved) {
        const refRow = z
          .object({ secret_id: z.uuid() })
          .optional()
          .parse(
            (
              await tx.client.query(
                `SELECT secret_id FROM ${qualified(tx.schema, 'tf_secret_references')} WHERE id = $1 AND membership_id = $2`,
                [secretRef, actor.membershipId],
              )
            ).rows[0],
          );
        const secretId = refRow?.secret_id ?? secretRef;
        resolved = await resolveHandle({ kind: 'secret', secretId });
      }
      if ((resolved.kind !== 'token' && resolved.kind !== 'api-key') || !('value' in resolved.value)) return null;
      if (!allowsGitHubSecretDestinations(resolved.destinations)) return null;
      await recordUse(secrets as Secrets, tx, {
        secretId: resolved.secretId,
        membershipId: actor.membershipId,
        tool: 'coding.run',
        url: apiUrl,
        ...(origin ? { origin } : {}),
      });
      return resolved.value.value;
    })
    .catch(() => null);
  if (!token) return null;
  const [userResponse, repoResponse] = await Promise.all([
    fetch(`${github}/user`, { headers: headers(token) }),
    fetch(`${github}/repos/${repository}`, { headers: headers(token) }),
  ]);
  if (!userResponse.ok || !repoResponse.ok) return null;
  const user = githubUserSchema.parse(await userResponse.json());
  const canPush = Boolean(repositorySchema.parse(await repoResponse.json()).permissions?.push);
  return { token, login: user.login, id: String(user.id), canPush };
}

export async function repositoryAccount(
  accounts: ReturnType<typeof createGitHubAccounts>,
  workspaceId: string,
  member: { membershipId: string; userId: string },
  job: CodingStepJob,
): Promise<Account | null> {
  const listed = await accounts.list(workspaceId, member.userId);
  const usable = listed.accounts.filter(account => account.state !== 'disconnected' && account.useForCoding);
  const named = job.githubAccount?.toLowerCase();
  const chosen = named ? usable.filter(account => account.identity?.login.toLowerCase() === named) : [];
  const candidates = chosen.length ? chosen : usable;
  let reader: Account | null = null;
  for (const account of candidates) {
    if (account.state !== 'active' || !account.identity) continue;
    const token = await accounts.memberAccessToken(workspaceId, member.membershipId, account.id).catch(() => null);
    if (!token) continue;
    const response = await fetch(`${github}/repos/${job.repository}`, { headers: headers(token) });
    if (!response.ok) continue;
    const canPush = Boolean(repositorySchema.parse(await response.json()).permissions?.push);
    const found = { token, login: account.identity.login, id: account.identity.id, canPush };
    if (canPush) return found;
    reader ??= found;
  }
  return reader;
}

export const firstLine = (text: string) =>
  Array.from(text.split('\n').find(line => line.trim()) ?? 'Changes from a coding agent')
    .slice(0, 72)
    .join('')
    .trim();

export function codingStepPrompt(job: Pick<CodingStepJob, 'prompt' | 'pullRequest'>): string {
  if (!job.pullRequest) return job.prompt;
  return [
    job.prompt,
    '',
    'Pull request handling: edit the files in this checkout and stop. Do not run git push, do not open a pull request yourself, and do not mention push access or missing git/gh tools. After you finish, the host will automatically commit your changes, push them to a branch (using a fork if needed), and open the pull request using your final message as the pull request description. Write your final message strictly as a concise, ready-to-publish pull request description.',
  ].join('\n');
}

export function pullRequestBody(message: string): string {
  return truncateCodingMessage(message, 60000).trim() || 'Automated changes from a coding agent.';
}

export async function openPullRequestResult(
  token: string,
  job: Pick<CodingStepJob, 'repository' | 'prompt' | 'title'>,
  branch: string,
  base: string,
  body: string,
  forkOwner?: string | null,
): Promise<PullRequestResult> {
  const upstreamOwner = job.repository.split('/')[0]!;
  const headOwner = forkOwner && forkOwner.toLowerCase() !== upstreamOwner.toLowerCase() ? forkOwner : null;
  const head = headOwner ? `${headOwner}:${branch}` : branch;
  const receipt = (candidate: unknown): PullRequestResult => {
    const pull = pullSchema.safeParse(candidate).data;
    if (
      !pull ||
      pull.head.ref !== branch ||
      pull.base.ref !== base ||
      pull.head.repo.owner.login.toLowerCase() !== (headOwner ?? upstreamOwner).toLowerCase() ||
      pull.base.repo.full_name.toLowerCase() !== job.repository.toLowerCase() ||
      pull.html_url.toLowerCase() !== `https://github.com/${job.repository.toLowerCase()}/pull/${pull.number}`
    )
      return {
        ok: false,
        status: response.status,
        message: 'GitHub did not confirm the requested pull request and branches.',
      };
    return {
      ok: true,
      number: pull.number,
      url: pull.html_url,
      headSha: pull.head.sha,
      repositoryId: pull.base.repo.id,
      pullRequestId: pull.id,
    };
  };
  const response = await fetch(`${github}/repos/${job.repository}/pulls`, {
    method: 'POST',
    headers: { ...headers(token), 'content-type': 'application/json' },
    body: JSON.stringify({ title: job.title ?? firstLine(job.prompt), head, base, body }),
  });
  if (response.ok) {
    return receipt(await response.json());
  }
  const failure = await readGitHubError(response);
  const existing = await fetch(
    `${github}/repos/${job.repository}/pulls?state=open&head=${encodeURIComponent(`${headOwner ?? upstreamOwner}:${branch}`)}`,
    { headers: headers(token) },
  );
  if (!existing.ok) return { ok: false, ...failure };
  const pulls = await existing.json();
  return Array.isArray(pulls) && pulls.length === 1 ? receipt(pulls[0]) : { ok: false, ...failure };
}

export async function openPullRequest(
  token: string,
  job: Pick<CodingStepJob, 'repository' | 'prompt' | 'title'>,
  branch: string,
  base: string,
  body: string,
  forkOwner?: string | null,
): Promise<{ number: number; url: string } | null> {
  const result = await openPullRequestResult(token, job, branch, base, body, forkOwner);
  return result.ok ? { number: result.number, url: result.url } : null;
}

export function failedCodingStepResult(outcome: CodingJobOutcome): CodingStepResult | null {
  const error =
    outcome.status === 'clone-failed'
      ? 'clone-failed'
      : outcome.status === 'timed-out'
        ? 'timed-out'
        : outcome.status === 'push-failed'
          ? 'push-failed'
          : outcome.status === 'completed'
            ? null
            : 'agent-failed';
  if (!error) return null;
  return {
    kind: 'failed',
    error,
    message: outcome.message,
    ...(outcome.log ? { log: outcome.log } : {}),
  };
}

export function completedCodingStepResult(
  job: Pick<CodingStepJob, 'agent' | 'repository'>,
  outcome: CodingJobOutcome,
  branch: string | null,
  pullRequest: { number: number; url: string } | null,
): CodingStepResult {
  if (branch && !pullRequest) {
    const { status, message } = missingPullRequest(outcome.pushed);
    return { kind: 'failed', error: status, message };
  }
  return {
    kind: 'completed',
    output: {
      status: outcome.files.length ? 'changed' : 'unchanged',
      agent: job.agent,
      repository: job.repository,
      base: outcome.base,
      message: outcome.message,
      files: outcome.files,
      diffTruncated: outcome.diffTruncated,
      branch: outcome.pushed ? branch : null,
      pullRequest,
    },
  };
}

export function createWorkflowCodingActivities(
  runtime: ConversationRuntime,
  backend: ExecutionBackend,
  configuration: Exclude<ExecutionConfiguration, { mode: 'off' }>,
  env: NodeJS.ProcessEnv = process.env,
) {
  const workflows = createWorkflows(runtime);
  const services = codingRunServices(runtime);
  const secretService = secretsServices(runtime, env).secrets;
  const settings = githubConfiguration(env);
  const accounts = createGitHubAccounts({
    runtime,
    configuration: settings,
    keyring: settings ? integrationCredentialKeyring(env) : null,
  });
  const { capabilities, templates = [] } = backend.descriptor;
  const agents = capabilities.secrets ? codingAgents.filter(agent => templates.includes(agent)) : [];

  function resolveAccount(workspaceId: string, found: NonNullable<Awaited<ReturnType<typeof workflows.codingJob>>>) {
    const { job } = found;
    return job.githubSecret
      ? secretGitHubAccount(
          secretService,
          workspaceId,
          { kind: 'human', userId: found.userId, membershipId: found.membershipId },
          job.githubSecret,
          job.repository,
        ).catch(() => null)
      : repositoryAccount(accounts, workspaceId, found, job);
  }

  async function run(workspaceId: string, runId: string, stepId: string, jobId: string, signal: AbortSignal) {
    const found = await workflows.codingJob(workspaceId, runId, stepId, jobId);
    if (!found || found.checkpoint) return null;
    const { job } = found;
    if (!agents.includes(job.agent))
      return { kind: 'failed', error: 'unavailable', message: '' } satisfies CodingStepResult;
    const { plan, model } = await resolveCodingChoice(services, {
      workspaceId,
      membershipId: found.membershipId,
      agents,
      agent: job.agent,
      model: job.model,
      preferredConnectionId: job.planConnectionId,
    });
    if (!plan) return { kind: 'failed', error: 'plan-required', message: '' } satisfies CodingStepResult;
    const account = await resolveAccount(workspaceId, found);
    if (!account) return { kind: 'failed', error: 'github-account-required', message: '' } satisfies CodingStepResult;
    const branch = job.pullRequest ? `tulipfarm/${job.agent}-${jobId.slice(0, 8)}` : null;
    let fork: { fullName: string; owner: string } | null = null;
    if (branch && !account.canPush) {
      const forkResult = await ensureForkResult(account.token, job.repository).catch(() => ({
        ok: false as const,
        status: 0,
        message: 'network error',
      }));
      if (!forkResult.ok)
        return {
          kind: 'failed',
          error: 'push-failed',
          message: formatGitHubForkFailure(job.repository, forkResult, { usingSecret: Boolean(job.githubSecret) }),
        } satisfies CodingStepResult;
      fork = { fullName: forkResult.fullName, owner: forkResult.owner };
    }
    const machineSizes = await loadWorkspaceMachineSizes(runtime, workspaceId);
    const outcome = await runCodingJob(
      backend,
      configuration,
      {
        workspaceId,
        areaId: runId,
        repository: job.repository,
        task: codingStepPrompt(job),
        branch: job.branch,
        memoryMiB: job.machine?.memoryMiB ?? machineSizes.codingMemoryMiB,
        cpuMillis: job.machine?.cpuMillis ?? machineSizes.codingCpuMillis,
        agent: job.agent,
        model,
        meter:
          services.meter?.({
            workspaceId,
            membershipId: found.membershipId,
            flow: { kind: 'flow', id: runId },
            plan,
            model,
          }) ?? null,
        planToken: plan.token,
        piRoute: plan.piRoute,
        githubToken: account.token,
        ...(branch
          ? {
              push: {
                branch,
                name: account.login,
                email: `${account.id}+${account.login}@users.noreply.github.com`,
                message: job.title ?? firstLine(job.prompt),
                ...(fork ? { repository: fork.fullName } : {}),
              },
            }
          : {}),
      },
      signal,
    );
    const failed = failedCodingStepResult(outcome);
    if (failed) return failed;
    let pullRequest: { number: number; url: string } | null = null;
    if (branch && outcome.pushed && outcome.base) {
      if (!(await workflows.codingJob(workspaceId, runId, stepId, jobId))) return null;
      const body = pullRequestBody(outcome.message);
      const pullRequestResult = await openPullRequestResult(
        account.token,
        job,
        branch,
        outcome.base,
        body,
        fork?.owner,
      ).catch(() => ({ ok: false as const, status: 0, message: 'network error' }));
      if (!pullRequestResult.ok)
        return {
          kind: 'failed',
          error: 'pull-request-failed',
          message: formatGitHubPullRequestFailure(job.repository, pullRequestResult, {
            usingSecret: Boolean(job.githubSecret),
          }),
        } satisfies CodingStepResult;
      const { ok: _ok, ...receipt } = pullRequestResult;
      pullRequest = receipt;
    }
    return completedCodingStepResult(job, outcome, branch, pullRequest);
  }

  return {
    async runWorkflowCodingStep(workspaceId: string, runId: string, stepId: string, jobId: string) {
      const context = Context.current();
      const heartbeat = setInterval(() => context.heartbeat(), 20_000);
      try {
        const result = await run(workspaceId, runId, stepId, jobId, context.cancellationSignal);
        if (result) await workflows.recordCodingResult(workspaceId, runId, stepId, jobId, result);
        return Boolean((await workflows.codingJob(workspaceId, runId, stepId, jobId))?.checkpoint);
      } finally {
        clearInterval(heartbeat);
      }
    },
    async reconcileWorkflowCodingStep(workspaceId: string, runId: string, stepId: string, jobId: string) {
      const args = [workspaceId, runId, stepId, jobId] as const;
      const found = await workflows.codingJob(...args);
      if (!found?.checkpoint) return false;
      const { job, checkpoint } = found;
      const receipt = checkpoint.pullRequest;
      const block = async (message: string) => {
        await workflows.recordCodingResult(...args, {
          kind: 'failed',
          error: 'human-intervention-required',
          message: `${message} ${receipt?.url ?? ''}`,
        });
        return false;
      };
      if (!receipt?.headSha || !checkpoint.branch) return block('Verify the pull request manually.');
      const account = await resolveAccount(workspaceId, found);
      if (!account) return block('Restore GitHub access and check the pull request.');
      const [owner, repo] = job.repository.split('/');
      const operation = githubReadSchema.parse({
        kind: 'pull.shipping',
        owner,
        repo,
        number: receipt.number,
        headSha: receipt.headSha,
      });
      const read = await dispatchGitHubRead({ operation, credential: { accessToken: account.token } });
      const pull = shippingPull.parse(read.data);
      if (
        pull.repository.databaseId !== receipt.repositoryId ||
        pull.fullDatabaseId !== String(receipt.pullRequestId) ||
        pull.baseRefName !== checkpoint.base
      )
        return block('The pull request target changed. Verify it manually.');
      const decision = humanShippingDecision(pull, checkpoint.branch, job.completion);
      if (!decision) return true;
      if (decision.status === 'blocked') return block(decision.message);
      await workflows.settleCodingStep(...args, { ...decision, headSha: receipt.headSha });
      return false;
    },
    async interruptWorkflowCodingStep(workspaceId: string, runId: string, stepId: string, jobId: string) {
      const checkpoint = (await workflows.codingJob(workspaceId, runId, stepId, jobId))?.checkpoint;
      await workflows.recordCodingResult(workspaceId, runId, stepId, jobId, {
        kind: 'failed',
        error: checkpoint ? 'human-intervention-required' : 'interrupted',
        message: checkpoint ? `Pull request state could not be verified. Check ${checkpoint.pullRequest?.url}.` : '',
      });
    },
  };
}

export function createWorkflowCodingDispatcher() {
  const connection = Connection.lazy(temporalConnectionOptions());
  const client = new Client({ connection, namespace: process.env.TEMPORAL_NAMESPACE ?? 'default' });
  const taskQueue = process.env.TEMPORAL_TASK_QUEUE ?? 'tulipfarm';
  const runner: CodingStepRunner = {
    async start(workspaceId, runId, stepId, jobId) {
      try {
        await connection.withDeadline(Date.now() + 5000, () =>
          client.workflow.start('workflowCodingStepV1', {
            workflowId: `workflow-coding-v1-${workspaceId}-${jobId}`,
            taskQueue,
            args: [workspaceId, runId, stepId, jobId],
            workflowIdConflictPolicy: 'USE_EXISTING',
            workflowIdReusePolicy: 'REJECT_DUPLICATE',
          }),
        );
      } catch (error) {
        if (error instanceof Error && error.name === 'WorkflowExecutionAlreadyStartedError') return;
        log('warn', 'activity', 'call_failed', { operation: 'workflow.coding.dispatch', outcome: 'error' });
        throw error;
      }
    },
  };
  return { runner, close: () => connection.close() };
}
