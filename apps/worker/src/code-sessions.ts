import { Context } from '@temporalio/activity';
import { z } from 'zod';
import { Client, Connection } from '@temporalio/client';
import type { HumanActor } from '@tulipfarm/access';
import { temporalConnectionOptions } from '@tulipfarm/config/temporal';
import type { ExecutionBackend, ExecutionConfiguration } from '@tulipfarm/execution-contract';
import { errorAttributes, log } from '@tulipfarm/observability';
import type { ConversationRuntime } from '@tulipfarm/conversations/runtime';
import { isAutoMode } from '@tulipfarm/workspace-storage/action-review';
import { commonCompatibility, qualified } from '@tulipfarm/workspace-storage/runtime';
import { loadWorkspaceMachineSizes } from '@tulipfarm/workspace-storage/machine-sizes';
import {
  CODE_SESSION_COMMIT_TRAILER,
  gitBranchNameSchema,
  parseCodeStageMarker,
  stripStageMarkerLines,
  type CodeSessionRequestAnswer,
  type CodeSessionReviewVerdict,
  type CodeSessionStage,
  type CodeSessionStageOutcome,
} from '@tulipfarm/agents/code-session-contracts';
import {
  advanceCodeSessionStage,
  appendCodeSessionTerminalChunk,
  codeSessionCompatibility,
  createCodeSessionActivityWriter,
  openCodeSessionRequest,
  readCodeSessionRequestForWorker,
  readCodeSessionSystem,
  recordCodeSessionStep,
  stageStartPrefix,
} from '@tulipfarm/agents/code-session-store';
import type { CodingActivity } from '@tulipfarm/agents/coding-activity';
import { planRequiredMessage, resolveCodingChoice, runCodingJob } from '@tulipfarm/agents/coding-runs';
import { codingAgentLabels, codingAgents, type CodingAgent } from '@tulipfarm/agents/coding-run-contracts';
import { codingRunServices } from './coding-runs.ts';
import { agentDefinitionSchema } from '@tulipfarm/agents/contracts';
import { githubChatReads } from './github-composition.ts';
import { resumable } from './resumable-activity.ts';
import { codeSessionSignal, type CodeSessionActivities, type SessionMergeApproval } from './code-session-workflows.ts';

function buildStagePrompt(
  stage: 'brainstorm' | 'plan' | 'code' | 'verify',
  session: Awaited<ReturnType<typeof readCodeSessionSystem>>,
  context: { answers: string[]; guidance?: string | undefined },
): string {
  const parts = [
    `You are running stage "${stage}" of a TulipFarm code session on ${session.repository}.`,
    `Base branch: ${session.baseBranch}. Session branch: ${session.sessionBranch}.`,
    `Original request:\n${session.request ?? session.title}`,
  ];
  if (context.answers.length > 0) {
    parts.push(`Member answers:\n${context.answers.join('\n\n')}`);
  }
  if (session.planMarkdown && stage !== 'brainstorm') {
    parts.push(`Approved plan:\n${session.planMarkdown}`);
  }
  if (context.guidance) {
    parts.push(`Additional guidance:\n${context.guidance}`);
  }
  if (stage === 'code') {
    parts.push(
      `Commit all changes to ${session.sessionBranch} (never push to ${session.baseBranch}).`,
      `Include this exact trailer at the end of every git commit message:\n\n${CODE_SESSION_COMMIT_TRAILER}`,
    );
  }
  parts.push(
    `Finish by printing one single final line starting with "TULIPFARM_CODE_STAGE " followed by valid JSON matching one of:`,
    `- {"kind":"questions","questions":[{"question":"...","options":[{"number":1,"label":"...","recommended":true}]}]}`,
    `- {"kind":"plan","title":"...","summary":"...","markdown":"..."}`,
    `- {"kind":"done","summary":"...","changedFiles":["..."],"diffSummary":"...","checks":[],"screenshots":[]}`,
    `- {"kind":"blocked","reason":"..."}`,
    `- {"kind":"limit","reason":"...","resetAt":"ISO-8601"}`,
  );
  return parts.join('\n\n');
}

async function resolveOwnerActor(
  runtime: ConversationRuntime,
  workspaceId: string,
  membershipId: string,
): Promise<HumanActor | null> {
  return runtime.transaction(workspaceId, commonCompatibility, async tx => {
    const membershipsTable = qualified(tx.schema, 'tf_memberships');
    const res = await tx.client.query(`SELECT user_id FROM ${membershipsTable} WHERE id = $1 LIMIT 1`, [membershipId]);
    const userId = res.rows[0]?.user_id as string | undefined;
    return userId ? { kind: 'human', membershipId, userId } : null;
  });
}

async function githubApiRequest<T>(
  token: string,
  method: 'GET' | 'POST' | 'PUT' | 'DELETE',
  path: string,
  body?: unknown,
): Promise<{ ok: true; status: number; data: T } | { ok: false; status: number; message: string }> {
  const response = await fetch(`https://api.github.com${path}`, {
    method,
    ...(method === 'PUT' || method === 'DELETE' ? { redirect: 'error' as const } : {}),
    headers: {
      Authorization: `Bearer ${token}`,
      Accept: 'application/vnd.github+json',
      'X-GitHub-Api-Version': '2022-11-28',
      'User-Agent': 'TulipFarm-CodeSessions',
      ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
  });
  if (response.status === 204) {
    return { ok: true, status: 204, data: undefined as T };
  }
  const text = await response.text();
  let parsed: unknown;
  try {
    parsed = text ? JSON.parse(text) : undefined;
  } catch {
    parsed = undefined;
  }
  if (!response.ok) {
    const message =
      parsed && typeof parsed === 'object' && 'message' in parsed && typeof parsed.message === 'string'
        ? parsed.message
        : `GitHub API returned HTTP ${response.status}.`;
    return { ok: false, status: response.status, message };
  }
  return { ok: true, status: response.status, data: parsed as T };
}

type SessionPull = Pick<
  Awaited<ReturnType<typeof readCodeSessionSystem>>,
  'repository' | 'pullRequestNumber' | 'sessionBranch' | 'baseBranch' | 'title'
>;

const gitSha = z.string().regex(/^[a-f0-9]{40}$/);
const receiptSchema = z.object({ merged: z.literal(true), sha: gitSha });

export function approvedSessionHead(approval: SessionMergeApproval, request: unknown, number: number) {
  const parsed = z
    .object({
      id: z.literal(approval.requestId),
      decisionDigest: z.literal(approval.decisionDigest),
      answeredAt: z.string().min(1),
      payload: z.object({
        kind: z.literal('merge-approval'),
        pullRequestNumber: z.literal(number),
        headSha: gitSha,
      }),
      answer: z.object({ kind: z.literal('merge-approval'), decision: z.literal('merge') }),
    })
    .safeParse(request);
  return parsed.success && parsed.data.payload.headSha === approval.headSha ? approval.headSha : null;
}

async function readSessionPull(token: string, session: SessionPull) {
  if (!session.pullRequestNumber || session.sessionBranch === session.baseBranch) return null;
  const result = await githubApiRequest<unknown>(
    token,
    'GET',
    `/repos/${session.repository}/pulls/${session.pullRequestNumber}`,
  );
  if (!result.ok || result.status !== 200) return null;
  const repo = z.object({ full_name: z.string().toLowerCase().pipe(z.literal(session.repository.toLowerCase())) });
  const parsed = z
    .object({
      number: z.literal(session.pullRequestNumber),
      head: z.object({ sha: gitSha, ref: z.literal(session.sessionBranch), repo }),
      base: z.object({ ref: z.literal(session.baseBranch), repo }),
      merged: z.boolean(),
      state: z.enum(['open', 'closed']),
      merge_commit_sha: gitSha.nullish(),
    })
    .safeParse(result.data);
  return parsed.success ? parsed.data : null;
}

export async function readSessionPullHead(token: string, session: SessionPull) {
  const pull = await readSessionPull(token, session);
  return pull?.state === 'open' && !pull.merged ? pull.head.sha : null;
}

export async function mergeSessionPull(
  token: string,
  session: SessionPull,
  sha: string,
  mergeMethod?: 'merge' | 'squash' | 'rebase',
): ReturnType<CodeSessionActivities['mergeCodeSessionPullRequest']> {
  const blocked = {
    status: 'blocked' as const,
    message: `Could not verify the merge of PR #${session.pullRequestNumber}. Check GitHub before approving again.`,
  };
  if (!session.pullRequestNumber || !gitSha.safeParse(sha).success) return blocked;
  const result = await githubApiRequest<unknown>(
    token,
    'PUT',
    `/repos/${session.repository}/pulls/${session.pullRequestNumber}/merge`,
    {
      sha,
      ...(mergeMethod ? { merge_method: mergeMethod } : {}),
      commit_title: `${session.title} (#${session.pullRequestNumber})`,
      commit_message: CODE_SESSION_COMMIT_TRAILER,
    },
  ).catch(() => null);
  if (!result) return blocked;
  if (!result.ok) {
    return result.status === 405 || result.status === 409
      ? { status: 'conflict', message: result.message }
      : { status: 'blocked', message: result.message };
  }
  const receipt = receiptSchema.safeParse(result.data);
  if (result.status !== 200 || !receipt.success) return blocked;
  const pull = await readSessionPull(token, session).catch(() => null);
  if (!pull?.merged || pull.state !== 'closed' || pull.head.sha !== sha || pull.merge_commit_sha !== receipt.data.sha) {
    return blocked;
  }
  const encodedBranch = session.sessionBranch.split('/').map(encodeURIComponent).join('/');
  const cleanup = await githubApiRequest(
    token,
    'DELETE',
    `/repos/${session.repository}/git/refs/heads/${encodedBranch}`,
  ).catch(() => null);
  const message = `Merged PR #${session.pullRequestNumber} (${session.sessionBranch} into ${session.baseBranch}) at ${receipt.data.sha}.`;
  return {
    status: 'merged',
    message:
      cleanup?.status === 204 || cleanup?.status === 404 ? message : `${message} Branch cleanup was not confirmed.`,
  };
}

export function createCodeSessionActivities(
  runtime: ConversationRuntime,
  coding?: {
    backend: ExecutionBackend;
    configuration: Exclude<ExecutionConfiguration, { mode: 'off' }>;
  },
): CodeSessionActivities {
  const autoMode = (workspaceId: string) => runtime.transaction(workspaceId, commonCompatibility, tx => isAutoMode(tx));
  const services = codingRunServices(runtime);
  let reads: ReturnType<typeof githubChatReads> | undefined;

  const resolveSessionChoice = async (
    workspaceId: string,
    membershipId: string,
    agent: CodingAgent,
    model?: string | null,
  ) => {
    const request = { workspaceId, membershipId, agents: codingAgents };
    const choice = await resolveCodingChoice(services, { ...request, agent, model });
    if (choice.plan || agent === 'pi' || !coding?.backend.descriptor.templates?.includes('pi')) return choice;
    const pi = await resolveCodingChoice(services, { ...request, agent: 'pi' });
    return pi.plan ? pi : choice;
  };

  const resolveTeamGitHubToken = async (
    workspaceId: string,
    session: Awaited<ReturnType<typeof readCodeSessionSystem>>,
  ): Promise<{ token: string; login: string } | null> => {
    const teamIntegrationId = await runtime.transaction(workspaceId, commonCompatibility, async tx => {
      const activations = qualified(tx.schema, 'tf_agent_activations');
      const definitions = qualified(tx.schema, 'tf_agent_definitions');
      const assignments = qualified(tx.schema, 'tf_row_assignments');
      const row = (
        await tx.client.query(
          `SELECT d.definition
           FROM ${assignments} ra
           JOIN ${activations} a ON a.agent_id = ra.agent_id
             AND a.revoked_at IS NULL
             AND a.superseded_by_activation_id IS NULL
           JOIN ${definitions} d ON d.agent_id = a.agent_id AND d.revision = a.definition_revision
           WHERE ra.table_id = $1 AND ra.row_id = $2
           ORDER BY a.activated_at DESC NULLS LAST
           LIMIT 1`,
          [session.tableId, session.rowId],
        )
      ).rows[0] as { definition?: unknown } | undefined;
      if (!row) return null;
      const parsed = agentDefinitionSchema.safeParse(row.definition);
      const conn = parsed.success ? parsed.data.defaults?.githubConnection : undefined;
      return conn?.kind === 'team' && conn.allowWrites ? conn.id : null;
    });
    if (!teamIntegrationId || !session.repository) return null;
    try {
      const team = await (reads ??= githubChatReads(runtime))
        .teamReads()
        .teamAgentToken(workspaceId, teamIntegrationId, session.repository);
      return {
        token: team.accessToken,
        login: team.name.replace(/[^a-zA-Z0-9-]/g, '-').toLowerCase() || 'tulipfarm-bot',
      };
    } catch {
      return null;
    }
  };

  const resolveGitHubToken = async (
    workspaceId: string,
    session: Awaited<ReturnType<typeof readCodeSessionSystem>>,
  ): Promise<{ token: string; login: string } | null> => {
    const actor = await resolveOwnerActor(runtime, workspaceId, session.ownerMembershipId);
    if (!actor) return null;
    const personal = await (reads ??= githubChatReads(runtime)).codeSessionToken(
      workspaceId,
      actor,
      session.id,
      session.githubAccount,
    );
    if (personal) return personal;
    return resolveTeamGitHubToken(workspaceId, session);
  };

  const remoteBranchExists = async (token: string, repository: string, branch: string): Promise<boolean> => {
    const encoded = branch.split('/').map(encodeURIComponent).join('/');
    const res = await githubApiRequest<unknown>(token, 'GET', `/repos/${repository}/branches/${encoded}`);
    return res.ok;
  };

  const showActivity = (workspaceId: string, sessionId: string, stage: CodeSessionStage, resumed: boolean) => {
    const write = createCodeSessionActivityWriter(runtime, workspaceId, { sessionId, stage, resumed });
    return async (activity: readonly CodingActivity[]) => {
      try {
        await write(activity);
      } catch (error) {
        log('warn', 'activity', 'call_failed', {
          ...errorAttributes(error),
          operation: 'coding.live-output',
          outcome: 'not-shown',
        });
      }
    };
  };

  return {
    async loadCodeSession(workspaceId, sessionId) {
      return readCodeSessionSystem(runtime, workspaceId, sessionId);
    },

    async runCodeSessionStage(workspaceId, sessionId, stage, context) {
      return resumable(
        async ({ signal, resume, remember }) => {
          const startedAt = Date.now();
          const session = await readCodeSessionSystem(runtime, workspaceId, sessionId);
          remember({ stage, sessionId });
          if (resume.attempt === 1)
            await appendCodeSessionTerminalChunk(runtime, workspaceId, {
              sessionId,
              stage,
              stream: 'system',
              chunk: `${stageStartPrefix(stage)}${codingAgentLabels[session.agent]} on ${session.repository} (${session.sessionBranch})…`,
            });

          if (!coding) {
            const outcome: CodeSessionStageOutcome = {
              kind: 'blocked',
              reason:
                'Code execution sandbox (Spawnbox) is not configured on this server. Configure execution to run coding agents.',
            };
            await appendCodeSessionTerminalChunk(runtime, workspaceId, {
              sessionId,
              stage,
              stream: 'stderr',
              chunk: outcome.reason,
            });
            await recordCodeSessionStep(runtime, workspaceId, {
              sessionId,
              stage,
              agent: session.agent,
              outcome: 'blocked',
              finalMessage: outcome.reason,
              activeMs: Date.now() - startedAt,
            });
            return { outcome, activeMs: Date.now() - startedAt };
          }

          const choice = await resolveSessionChoice(workspaceId, session.ownerMembershipId, session.agent);
          const effectiveAgent = choice.agent;
          if (effectiveAgent !== session.agent && resume.attempt === 1) {
            await appendCodeSessionTerminalChunk(runtime, workspaceId, {
              sessionId,
              stage,
              stream: 'system',
              chunk: `[${stage}] No ${codingAgentLabels[session.agent]} plan connected — falling back to built-in ${codingAgentLabels.pi}.`,
            });
          }
          const { plan } = choice;
          if (!plan) {
            const reason = planRequiredMessage(session.agent);
            await appendCodeSessionTerminalChunk(runtime, workspaceId, {
              sessionId,
              stage,
              stream: 'stderr',
              chunk: reason,
            });
            await recordCodeSessionStep(runtime, workspaceId, {
              sessionId,
              stage,
              agent: effectiveAgent,
              outcome: 'blocked',
              finalMessage: reason,
              activeMs: Date.now() - startedAt,
            });
            return { outcome: { kind: 'blocked', reason }, activeMs: Date.now() - startedAt };
          }
          const github = await resolveGitHubToken(workspaceId, session);
          if (!github) {
            const reason =
              'Connect a personal GitHub account and enable Use for coding in Settings → Integrations before running a code session.';
            await appendCodeSessionTerminalChunk(runtime, workspaceId, {
              sessionId,
              stage,
              stream: 'stderr',
              chunk: reason,
            });
            await recordCodeSessionStep(runtime, workspaceId, {
              sessionId,
              stage,
              agent: session.agent,
              outcome: 'blocked',
              finalMessage: reason,
              activeMs: Date.now() - startedAt,
            });
            return { outcome: { kind: 'blocked', reason }, activeMs: Date.now() - startedAt };
          }

          if (session.baseBranch === 'HEAD') {
            const repo = await githubApiRequest<{ default_branch?: string }>(
              github.token,
              'GET',
              `/repos/${session.repository}`,
            );
            const branch = gitBranchNameSchema.safeParse(repo.ok ? repo.data?.default_branch : undefined);
            if (!branch.success || branch.data === 'HEAD') {
              return {
                outcome: { kind: 'blocked', reason: 'Could not determine the repository default branch.' },
                activeMs: Date.now() - startedAt,
              };
            }
            session.baseBranch = await runtime.transaction(workspaceId, codeSessionCompatibility, async tx => {
              const result = await tx.client.query(
                `UPDATE ${qualified(tx.schema, 'tf_code_sessions')}
             SET base_branch = CASE WHEN base_branch = 'HEAD' THEN $2 ELSE base_branch END
             WHERE id = $1 RETURNING base_branch`,
                [sessionId, branch.data],
              );
              return gitBranchNameSchema.parse(result.rows[0]?.base_branch);
            });
          }
          const prompt = buildStagePrompt(stage, session, context);
          const cloneBranch =
            stage === 'verify'
              ? session.sessionBranch
              : stage === 'code' && (await remoteBranchExists(github.token, session.repository, session.sessionBranch))
                ? session.sessionBranch
                : session.baseBranch;
          const commitMessage = `${session.title}\n\n${CODE_SESSION_COMMIT_TRAILER}`;
          const machineSizes = await loadWorkspaceMachineSizes(runtime, workspaceId);
          const job = await runCodingJob(
            coding.backend,
            coding.configuration,
            {
              workspaceId,
              areaId: sessionId,
              repository: session.repository,
              task: prompt,
              branch: cloneBranch,
              memoryMiB: machineSizes.codingMemoryMiB,
              cpuMillis: machineSizes.codingCpuMillis,
              agent: effectiveAgent,
              model: choice.model,
              meter:
                services.meter?.({
                  workspaceId,
                  membershipId: session.ownerMembershipId,
                  flow: { kind: 'flow', id: sessionId },
                  plan,
                  model: choice.model,
                }) ?? null,
              planToken: plan.token,
              piRoute: plan.piRoute,
              githubToken: github.token,
              resume,
              onActivity: showActivity(workspaceId, sessionId, stage, resume.attempt > 1),
              ...(stage === 'code'
                ? {
                    push: {
                      branch: session.sessionBranch,
                      name: github.login,
                      email: `${github.login}@users.noreply.github.com`,
                      message: commitMessage,
                    },
                  }
                : {}),
            },
            signal,
          );

          const activeMs = Date.now() - startedAt;
          const readableMessage = stripStageMarkerLines(job.message);
          if (readableMessage) {
            await appendCodeSessionTerminalChunk(runtime, workspaceId, {
              sessionId,
              stage,
              stream: 'stdout',
              chunk: readableMessage,
            });
          }
          if (job.log?.trim()) {
            await appendCodeSessionTerminalChunk(runtime, workspaceId, {
              sessionId,
              stage,
              stream: 'stderr',
              chunk: job.log.trim(),
            });
          }
          if (stage === 'code' && job.pushed) {
            await appendCodeSessionTerminalChunk(runtime, workspaceId, {
              sessionId,
              stage,
              stream: 'system',
              chunk: `Pushed ${job.files.length} changed file(s) to ${session.sessionBranch}.`,
            });
          }

          const parsed = parseCodeStageMarker(job.message);
          const failureDetail = job.log?.trim() || readableMessage || `Stage ${stage} ended with status ${job.status}.`;
          const outcome: CodeSessionStageOutcome = (() => {
            if (parsed?.kind === 'limit') return parsed;
            if (job.status !== 'completed') {
              const prefix =
                job.status === 'clone-failed'
                  ? `Could not clone ${session.repository} (${cloneBranch}): `
                  : job.status === 'push-failed'
                    ? `Could not push changes to ${session.sessionBranch}: `
                    : job.status === 'timed-out'
                      ? `Stage ${stage} timed out: `
                      : '';
              return {
                kind: 'blocked',
                reason: `${prefix}${failureDetail}`,
              };
            }
            if (stage === 'verify') {
              if (parsed?.kind === 'done') return parsed;
              if (parsed?.kind === 'blocked') return parsed;
              return {
                kind: 'blocked',
                reason: readableMessage || 'Verification finished without a structured verification result.',
              };
            }
            if (parsed) {
              if (parsed.kind === 'done') {
                return {
                  ...parsed,
                  changedFiles: parsed.changedFiles.length > 0 ? parsed.changedFiles : job.files,
                  diffSummary: parsed.diffSummary ?? (job.diff || undefined),
                };
              }
              return parsed;
            }
            return {
              kind: 'done',
              summary: readableMessage || `${stage} completed.`,
              changedFiles: job.files,
              ...(job.diff ? { diffSummary: job.diff } : {}),
              checks: [],
              screenshots: [],
            };
          })();

          await recordCodeSessionStep(runtime, workspaceId, {
            sessionId,
            stage,
            agent: session.agent,
            outcome: outcome.kind,
            finalMessage:
              outcome.kind === 'done'
                ? outcome.summary
                : outcome.kind === 'plan'
                  ? outcome.summary
                  : outcome.kind === 'blocked' || outcome.kind === 'limit'
                    ? outcome.reason
                    : `Asked ${outcome.questions.length} question(s).`,
            changedFiles: outcome.kind === 'done' ? outcome.changedFiles : [],
            diffSummary: outcome.kind === 'done' ? (outcome.diffSummary ?? null) : null,
            checks: outcome.kind === 'done' ? outcome.checks : [],
            screenshots: outcome.kind === 'done' ? outcome.screenshots : [],
            activeMs,
          });

          return { outcome, activeMs, ...(stage === 'verify' ? { headSha: job.startSha } : {}) };
        },
        { failures: 2 },
      );
    },

    async openCodeSessionInboxRequest(workspaceId, sessionId, payload) {
      if (payload.kind === 'merge-approval') {
        const session = await readCodeSessionSystem(runtime, workspaceId, sessionId);
        if (session.stage !== 'awaiting-merge-approval' || session.pullRequestNumber !== payload.pullRequestNumber) {
          throw new Error('The session is not awaiting approval for this pull request.');
        }
        const github = await resolveGitHubToken(workspaceId, session);
        const headSha = github && (await readSessionPullHead(github.token, session));
        if (!headSha) throw new Error('Could not verify the open pull request and its head for merge approval.');
        return openCodeSessionRequest(runtime, workspaceId, sessionId, {
          ...payload,
          headSha,
          diffSummary: `Head: ${headSha}\n${payload.diffSummary}`,
        });
      }
      return openCodeSessionRequest(runtime, workspaceId, sessionId, payload);
    },

    async readCodeSessionRequestState(workspaceId, sessionId, requestId) {
      return readCodeSessionRequestForWorker(runtime, workspaceId, sessionId, requestId);
    },

    async advanceCodeSession(workspaceId, sessionId, patch) {
      const updated = await advanceCodeSessionStage(runtime, workspaceId, sessionId, {
        ...patch,
        usageLimitUntil: patch.usageLimitUntil ? new Date(patch.usageLimitUntil) : null,
      });
      if (patch.stage === 'failed' && patch.errorMessage) {
        await appendCodeSessionTerminalChunk(runtime, workspaceId, {
          sessionId,
          stage: 'failed',
          stream: 'stderr',
          chunk: `Session failed: ${patch.errorMessage}`,
        }).catch(() => undefined);
      }
      return updated;
    },

    async openCodeSessionPullRequest(workspaceId, sessionId, draft) {
      const session = await readCodeSessionSystem(runtime, workspaceId, sessionId);
      const github = await resolveGitHubToken(workspaceId, session);
      if (!github) {
        const reason = 'Connect a personal GitHub account with repo write access to open pull requests.';
        await recordCodeSessionStep(runtime, workspaceId, {
          sessionId,
          stage: 'pull-request',
          agent: session.agent,
          outcome: 'blocked',
          finalMessage: reason,
          activeMs: 0,
        });
        return { status: 'blocked', reason };
      }

      const bodyLines = [
        session.summary || session.title,
        '',
        session.planMarkdown ? `### Plan\n${session.planMarkdown}` : '',
        '',
        CODE_SESSION_COMMIT_TRAILER,
      ]
        .filter(Boolean)
        .join('\n');

      const created = await githubApiRequest<{ number: number; html_url: string }>(
        github.token,
        'POST',
        `/repos/${session.repository}/pulls`,
        {
          title: session.title,
          head: session.sessionBranch,
          base: session.baseBranch,
          body: bodyLines,
          draft,
        },
      );
      if (!created.ok) {
        const reason = `GitHub could not open the pull request: ${created.message}`;
        await appendCodeSessionTerminalChunk(runtime, workspaceId, {
          sessionId,
          stage: 'pull-request',
          stream: 'stderr',
          chunk: reason,
        });
        await recordCodeSessionStep(runtime, workspaceId, {
          sessionId,
          stage: 'pull-request',
          agent: session.agent,
          outcome: 'blocked',
          finalMessage: reason,
          activeMs: 0,
        });
        return { status: 'blocked', reason };
      }

      await appendCodeSessionTerminalChunk(runtime, workspaceId, {
        sessionId,
        stage: 'pull-request',
        stream: 'system',
        chunk: `Opened ${draft ? 'draft ' : ''}PR #${created.data.number}: ${created.data.html_url}`,
      });
      await recordCodeSessionStep(runtime, workspaceId, {
        sessionId,
        stage: 'pull-request',
        agent: session.agent,
        outcome: 'done',
        finalMessage: `Opened PR #${created.data.number}: ${created.data.html_url}`,
        activeMs: 0,
      });
      return { status: 'opened', number: created.data.number, url: created.data.html_url };
    },

    async runCodeSessionReviews(workspaceId, sessionId) {
      const startedAt = Date.now();
      const session = await readCodeSessionSystem(runtime, workspaceId, sessionId);
      if (session.reviewers.length === 0) {
        return { verdicts: [], approved: true, activeMs: 0 };
      }
      const reviewers = session.reviewers;
      const github = await resolveGitHubToken(workspaceId, session);
      const verdicts: CodeSessionReviewVerdict[] = [];

      for (const reviewer of reviewers) {
        if (!coding || !github) {
          verdicts.push({
            reviewerAgent: reviewer.agent,
            reviewerModel: reviewer.model,
            verdict: 'changes-requested',
            summary: 'Review requires a configured execution sandbox and connected GitHub account.',
          });
          continue;
        }
        const choice = await resolveSessionChoice(
          workspaceId,
          session.ownerMembershipId,
          reviewer.agent,
          reviewer.model,
        );
        const reviewAgent = choice.agent;
        const { plan } = choice;
        if (!plan) {
          verdicts.push({
            reviewerAgent: reviewer.agent,
            reviewerModel: reviewer.model,
            verdict: 'changes-requested',
            summary: planRequiredMessage(reviewer.agent),
          });
          continue;
        }
        const reviewPrompt = [
          `Review branch "${session.sessionBranch}" against "${session.baseBranch}" in ${session.repository}.`,
          `Inspect the git diff ("git diff origin/${session.baseBranch}...HEAD") for bugs, security flaws, or missing tests.`,
          'Emit a single final line: TULIPFARM_CODE_STAGE {"kind":"done","summary":"<concise review>"} if approved, or TULIPFARM_CODE_STAGE {"kind":"blocked","reason":"<issues to fix>"} if changes are requested.',
        ].join('\n');
        Context.current().heartbeat({ stage: 'review', sessionId, reviewer: reviewAgent });
        const heartbeatTimer = setInterval(() => {
          Context.current().heartbeat({ stage: 'review', sessionId, reviewer: reviewAgent });
        }, 30_000);
        const machineSizes = await loadWorkspaceMachineSizes(runtime, workspaceId);
        let job;
        try {
          job = await runCodingJob(
            coding.backend,
            coding.configuration,
            {
              workspaceId,
              areaId: sessionId,
              repository: session.repository,
              task: reviewPrompt,
              branch: session.sessionBranch,
              memoryMiB: machineSizes.codingMemoryMiB,
              cpuMillis: machineSizes.codingCpuMillis,
              agent: reviewAgent,
              model: choice.model,
              meter:
                services.meter?.({
                  workspaceId,
                  membershipId: session.ownerMembershipId,
                  flow: { kind: 'flow', id: sessionId },
                  plan,
                  model: choice.model,
                }) ?? null,
              planToken: plan.token,
              piRoute: plan.piRoute,
              githubToken: github.token,
              onActivity: showActivity(workspaceId, sessionId, 'review', false),
            },
            Context.current().cancellationSignal,
          );
        } finally {
          clearInterval(heartbeatTimer);
        }
        const parsed = parseCodeStageMarker(job.message);
        const approved = job.status === 'completed' && parsed?.kind === 'done';
        const readable = stripStageMarkerLines(job.message);
        const summary =
          parsed?.kind === 'done'
            ? parsed.summary
            : parsed?.kind === 'blocked'
              ? parsed.reason
              : job.log?.trim() || readable || `Review by ${codingAgentLabels[reviewer.agent]} did not approve.`;
        verdicts.push({
          reviewerAgent: reviewer.agent,
          reviewerModel: reviewer.model,
          verdict: approved ? 'approved' : 'changes-requested',
          summary,
        });
        if (session.pullRequestNumber) {
          const label = `Automated review by ${codingAgentLabels[reviewer.agent]}${reviewer.model ? ` (${reviewer.model})` : ''}`;
          await githubApiRequest(
            github.token,
            'POST',
            `/repos/${session.repository}/pulls/${session.pullRequestNumber}/reviews`,
            {
              event: 'COMMENT',
              body: `**${label}** — ${approved ? 'Approved' : 'Changes requested'}\n\n${summary}`,
            },
          );
        }
      }

      const activeMs = Date.now() - startedAt;
      const allApproved = verdicts.length > 0 && verdicts.every(v => v.verdict === 'approved');
      await recordCodeSessionStep(runtime, workspaceId, {
        sessionId,
        stage: 'review',
        agent: session.agent,
        outcome: allApproved ? 'done' : 'blocked',
        finalMessage: verdicts.map(v => `${codingAgentLabels[v.reviewerAgent]}: ${v.summary}`).join('\n'),
        activeMs,
      });
      return { verdicts, approved: allApproved, activeMs };
    },

    codeSessionAutoMode: autoMode,

    async mergeCodeSessionPullRequest(workspaceId, sessionId, approval) {
      const session = await readCodeSessionSystem(runtime, workspaceId, sessionId);
      if (!approval || session.stage !== 'merging' || !session.pullRequestNumber) {
        return { status: 'blocked', message: 'A current merge approval is required.' };
      }
      const github = await resolveGitHubToken(workspaceId, session);
      if (!github) {
        return {
          status: 'blocked',
          message: 'Connect a personal GitHub account with repo write access to merge pull requests.',
        };
      }
      const repoInfo = await githubApiRequest<{
        allow_merge_commit?: boolean;
        allow_squash_merge?: boolean;
        allow_rebase_merge?: boolean;
      }>(github.token, 'GET', `/repos/${session.repository}`);
      const mergeMethod =
        repoInfo.ok && repoInfo.data
          ? repoInfo.data.allow_merge_commit
            ? 'merge'
            : repoInfo.data.allow_squash_merge
              ? 'squash'
              : repoInfo.data.allow_rebase_merge
                ? 'rebase'
                : undefined
          : undefined;
      const head = await readSessionPullHead(github.token, session);
      let approved: string | null;
      if ('auto' in approval) {
        const auto = await autoMode(workspaceId);
        const current = await readCodeSessionSystem(runtime, workspaceId, sessionId);
        approved = auto && current.stage === 'merging' ? approval.headSha : null;
      } else {
        const state = await readCodeSessionRequestForWorker(runtime, workspaceId, sessionId, approval.requestId);
        approved =
          state.stage === 'merging' ? approvedSessionHead(approval, state.request, session.pullRequestNumber) : null;
      }
      if (!approved || head !== approved) {
        return { status: 'blocked', message: 'The pull request or approval changed. Review it again before merging.' };
      }
      const merged = await mergeSessionPull(github.token, session, approved, mergeMethod);
      if (merged.status !== 'merged') {
        await recordCodeSessionStep(runtime, workspaceId, {
          sessionId,
          stage: 'merging',
          agent: session.agent,
          outcome: 'blocked',
          finalMessage: merged.message,
          activeMs: 0,
        });
        return merged;
      }

      const { message } = merged;
      await appendCodeSessionTerminalChunk(runtime, workspaceId, {
        sessionId,
        stage: 'merged',
        stream: 'system',
        chunk: message,
      });
      await recordCodeSessionStep(runtime, workspaceId, {
        sessionId,
        stage: 'merging',
        agent: session.agent,
        outcome: 'done',
        finalMessage: message,
        activeMs: 0,
      });
      return { status: 'merged', message };
    },
  };
}

export function createCodeSessionDispatcher(taskQueue: string) {
  let clientPromise: Promise<Client> | undefined;
  const getClient = () =>
    (clientPromise ??= Connection.connect(temporalConnectionOptions()).then(connection => new Client({ connection })));

  return {
    async start(workspaceId: string, sessionId: string) {
      const client = await getClient();
      const workflowId = `code-session-${sessionId}`;
      try {
        await client.workflow.start('codeSession', {
          taskQueue,
          workflowId,
          args: [{ workspaceId, sessionId }],
        });
      } catch (error) {
        if (error instanceof Error && error.name === 'WorkflowExecutionAlreadyStartedError') return;
        throw error;
      }
    },
    async signalAnswer(sessionId: string, requestId: string, answer: CodeSessionRequestAnswer) {
      const client = await getClient();
      const handle = client.workflow.getHandle(`code-session-${sessionId}`);
      await handle.signal(codeSessionSignal, { kind: 'answer', requestId, answer }).catch(() => undefined);
    },
    async signalStop(sessionId: string) {
      const client = await getClient();
      const handle = client.workflow.getHandle(`code-session-${sessionId}`);
      await handle.signal(codeSessionSignal, { kind: 'stop' }).catch(() => undefined);
    },
  };
}
