import { z } from 'zod';
import { denyMcpEgress, lockAndResolvePrincipal, requireNoMcpDerived } from '@tulipfarm/access';
import {
  AccessDenied,
  currentMember,
  requirePersonalGitHubSelection,
  requirePersonalGitHubSource,
  sourceDependenciesSchema,
  type AuthorizationTransaction,
  type HumanActor,
  type SourceDependency,
} from '@tulipfarm/access';
import { githubSourceDigest } from './source-runtime.ts';
import { searchAccessTargets } from './source-access.ts';
import { discussionSourceIdentity } from './discussion-source.ts';
import { projectSourceIdentity, projectListIdentity } from './project-source.ts';
import { qualified, commonCompatibility } from '@tulipfarm/workspace-storage/runtime';
import type { AccountRuntime, createGitHubAccounts } from './accounts.ts';
import {
  githubReadSchema,
  githubDownloadSchema,
  GitHubReadError,
  selectAccountSchema,
  selectionSchema,
} from './read-contracts.ts';
import { fetchGitHubDownload } from './download-provider.ts';
import { dispatchGitHubRead, type GitHubReadBinding } from './read-provider.ts';
import { shippingPull } from './read-graphql.ts';
import { selectOnlyAccount } from './batch-store.ts';
import { requireGitHubTaskExecution } from '@tulipfarm/access';
import {
  contextId,
  contextColumn,
  selectionTable,
  requireGitHubOrigin,
  requireGitHubSources,
  type GitHubContext,
} from './origin.ts';
import { chatUseFilter, githubSelection, writeGitHubSelection } from './selection.ts';

const range = { ...commonCompatibility, minimum: 1 };
type ReadOrigin = { conversationId: string; turnId: string } | { taskId: string; generation: number };
const readContext = (origin: ReadOrigin): GitHubContext =>
  'taskId' in origin ? { taskId: origin.taskId } : origin.conversationId;
const table = (tx: AuthorizationTransaction, name: string) => qualified(tx.schema, name);
async function verifiedShipping(
  input: Parameters<typeof dispatchGitHubRead>[0],
  expected: { repositoryId: number; pullRequestId: number },
  identityId: string,
) {
  const { operation } = input;
  if (operation.kind !== 'pull.shipping') throw new AccessDenied();
  const pull = shippingPull.parse((await dispatchGitHubRead(input)).data);
  if (pull.fullDatabaseId !== String(expected.pullRequestId) || pull.repository.databaseId !== expected.repositoryId)
    throw new AccessDenied();
  const failures: { id: number; url: string; status: string; summary: string }[] = [];
  const rollup = pull.commits.nodes[0].commit.statusCheckRollup;
  if (pull.state === 'OPEN' && (rollup?.state === 'FAILURE' || rollup?.state === 'ERROR')) {
    const seen = new Set<number>();
    for (const check of rollup.contexts?.nodes ?? []) {
      if (
        check.conclusion !== 'FAILURE' ||
        check.checkSuite?.app?.slug !== 'github-actions' ||
        check.checkSuite.commit.oid !== pull.headRefOid
      )
        continue;
      const url = check.detailsUrl ?? '';
      const match = /^https:\/\/github\.com\/([^/]+)\/([^/]+)\/actions\/runs\/([1-9]\d*)\/job\/([1-9]\d*)$/.exec(url);
      if (
        !match ||
        match[1]?.toLowerCase() !== operation.owner.toLowerCase() ||
        match[2]?.toLowerCase() !== operation.repo.toLowerCase()
      )
        continue;
      const runId = Number(match[3]);
      const id = Number(match[4]);
      if (!Number.isSafeInteger(runId) || !Number.isSafeInteger(id) || seen.has(id)) continue;
      seen.add(id);
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          const result = await dispatchGitHubRead({
            ...input,
            operation: { kind: 'actions.logs', owner: operation.owner, repo: operation.repo, id, tail: true },
            expectedJob: { runId, headSha: pull.headRefOid },
          });
          const log = z.object({ text: z.string(), complete: z.boolean() }).parse(result.data);
          const summary = log.text
            .split(/\r?\n/)
            .filter(
              line =>
                /assertionerror|error:|failed|expected:|received:|\.spec\.|\.test\./i.test(line) &&
                !/token|password|secret|authorization|cookie|https?:|gh[pousr]_|github_pat_|bearer/i.test(line),
            )
            .slice(-12)
            .map(line => line.slice(0, 240))
            .join('\n');
          failures.push({ id, url, status: log.complete ? 'complete' : 'tail', summary });
          break;
        } catch (error) {
          if (!(error instanceof GitHubReadError)) throw error;
          if (error.code === 'read-unqualified') break;
          if (error.code === 'read-unavailable' && attempt < 2) continue;
          failures.push({ id, url, status: error.code, summary: '' });
          break;
        }
      }
      if (seen.size === 3) break;
    }
  }
  return { ...pull, identityId, failures };
}

export function createGitHubReads(options: {
  runtime: AccountRuntime;
  accounts: ReturnType<typeof createGitHubAccounts>;
  bindings?: readonly GitHubReadBinding[];
  fetcher?: typeof fetch;
}) {
  async function authorized<T>(
    workspaceId: string,
    principal: string | HumanActor,
    conversationId: GitHubContext,
    action: (tx: AuthorizationTransaction, actor: HumanActor) => Promise<T>,
  ) {
    return options.runtime.transaction(z.uuid().parse(workspaceId), range, async tx => {
      const actor = await lockAndResolvePrincipal(tx, principal);
      await currentMember(tx, actor);
      await requireGitHubOrigin(tx, actor, conversationId);
      return action(tx, actor);
    });
  }
  async function selection(tx: AuthorizationTransaction, context: GitHubContext) {
    const chatOff =
      typeof context === 'string' && chatUseFilter(tx)
        ? `AND NOT EXISTS (SELECT 1 FROM ${table(tx, 'tf_github_accounts')} a WHERE a.id=s.account_id AND NOT a.use_for_chat)`
        : '';
    return selectionSchema.parse(
      (
        await tx.client.query(
          `SELECT CASE WHEN true ${chatOff} THEN s.account_id END AS "accountId",CASE WHEN true ${chatOff} THEN s.account_generation END AS generation,s.version FROM ${table(tx, selectionTable(context))} s WHERE s.${contextColumn(context)}=$1`,
          [contextId(context)],
        )
      ).rows[0] ?? { accountId: null, generation: null, version: 0 },
    );
  }
  async function sourceFor(
    tx: AuthorizationTransaction,
    actor: HumanActor,
    origin: ReadOrigin,
    tool: string,
  ): Promise<Extract<SourceDependency, { kind: 'github-personal' }>> {
    if (!tool.startsWith('github.investigation.') && (await githubSelection(tx, readContext(origin))).investigation)
      throw new GitHubReadError('read-forbidden');
    if ('taskId' in origin) {
      await requireGitHubTaskExecution(tx, actor, origin.taskId, origin.generation, tool);
      await requireGitHubSources(tx, [{ kind: 'private-task', taskId: origin.taskId }]);
      if (tool !== 'github.investigation.read' && tool !== 'github.investigation.repositories')
        await selectOnlyAccount(tx, actor, { taskId: origin.taskId, generation: origin.generation });
    } else {
      await requireNoMcpDerived(tx, [{ kind: 'private-conversation', conversationId: origin.conversationId }]);
      if (
        !(
          await tx.client.query(
            `SELECT 1 FROM ${table(tx, 'tf_conversation_turns')} WHERE id=$1 AND conversation_id=$2 AND status='processing'`,
            [origin.turnId, origin.conversationId],
          )
        ).rowCount
      )
        throw new AccessDenied();
      if (tool !== 'github.investigation.read' && tool !== 'github.investigation.repositories')
        await selectOnlyAccount(tx, actor, origin.conversationId);
    }
    const selected = await selection(tx, readContext(origin));
    if (!selected.accountId || !selected.generation) throw new GitHubReadError('selection-required');
    const source = {
      kind: 'github-personal' as const,
      accountId: selected.accountId,
      generation: selected.generation,
      membershipId: actor.membershipId,
      selectionVersion: selected.version,
      ...('taskId' in origin
        ? { origin: 'task' as const, taskId: origin.taskId, taskGeneration: origin.generation }
        : { conversationId: origin.conversationId }),
    };
    await requirePersonalGitHubSelection(tx, actor, source);
    return source;
  }
  async function requireExecution(
    tx: AuthorizationTransaction,
    actor: HumanActor,
    origin: ReadOrigin,
    source: Extract<SourceDependency, { kind: 'github-personal' }>,
    tool: string,
  ) {
    await requireGitHubOrigin(tx, actor, readContext(origin));
    if ('taskId' in origin) await requireGitHubTaskExecution(tx, actor, origin.taskId, origin.generation, tool);
    else if (
      !(
        await tx.client.query(
          `SELECT 1 FROM ${table(tx, 'tf_conversation_turns')} WHERE id=$1 AND conversation_id=$2 AND status='processing'`,
          [origin.turnId, origin.conversationId],
        )
      ).rowCount
    )
      throw new AccessDenied();
    await requirePersonalGitHubSelection(tx, actor, source);
  }
  function executionFetch(
    workspaceId: string,
    actor: HumanActor,
    origin: ReadOrigin,
    source: Extract<SourceDependency, { kind: 'github-personal' }>,
    tool: string,
  ): typeof fetch {
    return async (url, init) => {
      await authorized(workspaceId, actor, readContext(origin), tx =>
        requireExecution(tx, actor, origin, source, tool),
      );
      return (options.fetcher ?? fetch)(url, init);
    };
  }
  return {
    async taskCodingShipping(
      workspaceId: string,
      actor: HumanActor,
      origin: {
        taskId: string;
        generation: number;
        runId: string;
        callId: string;
        login: string;
        repositoryId: number;
        pullRequestId: number;
        number: number;
        headSha: string;
      },
    ) {
      denyMcpEgress();
      const context = { taskId: origin.taskId };
      const check = async (tx: AuthorizationTransaction, owner: HumanActor) => {
        const runId = await requireGitHubTaskExecution(tx, owner, origin.taskId, origin.generation, 'coding.run');
        if (runId !== origin.runId) throw new AccessDenied();
        const call = (
          await tx.client.query(
            `SELECT call->>'repository' AS repository FROM ${table(tx, 'tf_agent_tool_calls')}
          WHERE id=$1 AND run_id=$2 AND status='waiting' AND call->>'tool'='coding.run'
          AND call->>'completion' IN ('ready','merge') AND call->>'pullRequest'='true'`,
            [origin.callId, runId],
          )
        ).rows[0];
        if (!call) throw new AccessDenied();
        return z.string().parse(call.repository);
      };
      const target = await authorized(workspaceId, actor, context, async (tx, owner) => {
        const repository = await check(tx, owner);
        const source = await sourceFor(tx, owner, origin, 'github.personal.read');
        return { repository, source };
      });
      const recheck = async (tx: AuthorizationTransaction, owner: HumanActor) => {
        if ((await check(tx, owner)) !== target.repository) throw new AccessDenied();
        await requireExecution(tx, owner, origin, target.source, 'github.personal.read');
        await requireGitHubSources(tx, [{ kind: 'private-task', taskId: origin.taskId }]);
      };
      const [owner, repo] = target.repository.split('/');
      const operation = githubReadSchema.parse({
        kind: 'pull.shipping',
        owner,
        repo,
        number: origin.number,
        headSha: origin.headSha,
      });
      const result = await options.accounts.withReadCredential(
        workspaceId,
        actor,
        target.source.accountId,
        async credential => {
          if (credential.identity.login.toLowerCase() !== origin.login.toLowerCase()) throw new AccessDenied();
          return verifiedShipping(
            {
              operation,
              credential,
              fetcher: async (url, init) => {
                await authorized(workspaceId, actor, context, recheck);
                return (options.fetcher ?? fetch)(url, init);
              },
            },
            origin,
            credential.identity.id,
          );
        },
        target.source.generation,
        recheck,
      );
      await authorized(workspaceId, actor, context, recheck);
      return result;
    },
    async codingShipping(
      workspaceId: string,
      actor: HumanActor,
      origin: { conversationId: string; turnId: string; runId: string },
    ) {
      denyMcpEgress();
      const check = async (tx: AuthorizationTransaction, owner: HumanActor) => {
        if ((await githubSelection(tx, origin.conversationId)).investigation) throw new AccessDenied();
        await requireGitHubOrigin(tx, owner, origin.conversationId);
        await requireNoMcpDerived(tx, [{ kind: 'private-conversation', conversationId: origin.conversationId }]);
        const row = (
          await tx.client.query(
            `SELECT r.repository,to_jsonb(r)->>'github_login' AS github_login,to_jsonb(r)->'pull_checkpoint' AS pull_checkpoint FROM ${table(tx, 'tf_coding_runs')} r
           JOIN ${table(tx, 'tf_conversation_turns')} t ON t.id=r.turn_id AND t.conversation_id=r.conversation_id
           WHERE r.id=$1 AND r.conversation_id=$2 AND r.turn_id=$3 AND r.membership_id=$4 AND r.user_id=$5
           AND r.decision='approved' AND r.status='running' AND r.deadline_at>clock_timestamp() AND to_jsonb(r)->>'pull_checkpoint' IS NOT NULL
           AND t.status='waiting'`,
            [origin.runId, origin.conversationId, origin.turnId, owner.membershipId, owner.userId],
          )
        ).rows[0];
        if (!row) throw new AccessDenied();
        const selected = await selection(tx, origin.conversationId);
        if (!selected.accountId || !selected.generation) throw new GitHubReadError('selection-required');
        const source = {
          kind: 'github-personal' as const,
          accountId: selected.accountId,
          generation: selected.generation,
          membershipId: owner.membershipId,
          selectionVersion: selected.version,
          conversationId: origin.conversationId,
        };
        await requirePersonalGitHubSelection(tx, owner, source);
        const [repoOwner, repo] = z.string().parse(row.repository).split('/');
        const { number, headSha, repositoryId, pullRequestId } = z
          .object({
            number: z.number(),
            headSha: z.string(),
            repositoryId: z.number().int().positive(),
            pullRequestId: z.number().int().positive(),
          })
          .parse(row.pull_checkpoint.pullRequest);
        return {
          source,
          repositoryId,
          pullRequestId,
          login: z.string().parse(row.github_login),
          operation: githubReadSchema.parse({ kind: 'pull.shipping', owner: repoOwner, repo, number, headSha }),
        };
      };
      const target = await authorized(workspaceId, actor, origin.conversationId, async (tx, owner) => {
        await selectOnlyAccount(tx, owner, origin.conversationId);
        return check(tx, owner);
      });
      const recheck = async (tx: AuthorizationTransaction, owner: HumanActor) => {
        if (JSON.stringify(await check(tx, owner)) !== JSON.stringify(target)) throw new AccessDenied();
      };
      const output = await options.accounts.withReadCredential(
        workspaceId,
        actor,
        target.source.accountId,
        async credential => {
          if (credential.identity.login.toLowerCase() !== target.login.toLowerCase()) throw new AccessDenied();
          return verifiedShipping(
            {
              operation: target.operation,
              credential,
              fetcher: async (url, init) => {
                await authorized(workspaceId, actor, origin.conversationId, recheck);
                return (options.fetcher ?? fetch)(url, init);
              },
            },
            target,
            credential.identity.id,
          );
        },
        target.source.generation,
        recheck,
      );
      await authorized(workspaceId, actor, origin.conversationId, recheck);
      return output;
    },
    async cloneToken(
      workspaceId: string,
      actor: HumanActor,
      origin:
        | { conversationId: string; turnId: string; runId?: string }
        | { taskId: string; runId: string; callId: string },
      login?: string | null,
    ): Promise<{ token: string; login: string } | null> {
      const chosen = await options.accounts.codingAccount(workspaceId, actor, login);
      if (!chosen) return null;
      const token = await options.accounts.withCredential(
        workspaceId,
        actor,
        chosen.accountId,
        async credential => credential.accessToken,
        undefined,
        async (tx, owner) => {
          if ('taskId' in origin) {
            await requireGitHubOrigin(tx, owner, { taskId: origin.taskId });
            if ((await githubSelection(tx, { taskId: origin.taskId })).investigation)
              throw new GitHubReadError('read-forbidden');
            await requireGitHubSources(tx, [{ kind: 'private-task', taskId: origin.taskId }]);
            const live = await tx.client.query(
              `SELECT 1 FROM ${table(tx, 'tf_agent_tool_calls')} c JOIN ${table(tx, 'tf_agent_task_runs')} b ON b.run_id=c.run_id JOIN ${table(tx, 'tf_agent_runs')} r ON r.id=c.run_id JOIN ${table(tx, 'tf_agent_tasks')} t ON t.id=b.task_id AND t.generation=b.generation WHERE c.id=$1 AND c.run_id=$2 AND b.task_id=$3 AND c.call->>'tool'='coding.run' AND c.status='waiting' AND r.user_id=$4 AND r.membership_id=$5 AND t.status IN ('pending','waiting-approval')`,
              [
                z.uuid().parse(origin.callId),
                z.uuid().parse(origin.runId),
                z.uuid().parse(origin.taskId),
                owner.userId,
                owner.membershipId,
              ],
            );
            if (!live.rowCount) throw new AccessDenied();
            return;
          }
          await requireGitHubOrigin(tx, owner, origin.conversationId);
          if ((await githubSelection(tx, origin.conversationId)).investigation)
            throw new GitHubReadError('read-forbidden');
          await requireNoMcpDerived(tx, [{ kind: 'private-conversation', conversationId: origin.conversationId }]);
          const live = origin.runId
            ? await tx.client.query(
                `SELECT 1 FROM ${table(tx, 'tf_coding_runs')} WHERE id=$1 AND conversation_id=$2 AND turn_id=$3 AND membership_id=$4 AND decision='approved' AND status='running'`,
                [z.uuid().parse(origin.runId), origin.conversationId, origin.turnId, owner.membershipId],
              )
            : await tx.client.query(
                `SELECT 1 FROM ${table(tx, 'tf_conversation_turns')} WHERE id=$1 AND conversation_id=$2 AND status='processing'`,
                [origin.turnId, origin.conversationId],
              );
          if (!live.rowCount) throw new AccessDenied();
        },
        true,
      );
      return { token, login: chosen.login };
    },
    async codeSessionToken(
      workspaceId: string,
      actor: HumanActor,
      sessionId: string,
      login?: string | null,
    ): Promise<{ token: string; login: string } | null> {
      const chosen = await options.accounts.codingAccount(workspaceId, actor, login);
      if (!chosen) return null;
      const validSessionId = z.uuid().parse(sessionId);
      const token = await options.accounts.withCredential(
        workspaceId,
        actor,
        chosen.accountId,
        async credential => credential.accessToken,
        undefined,
        async (tx, owner) => {
          const live = await tx.client.query(
            `SELECT origin_conversation_id FROM ${table(tx, 'tf_code_sessions')}
             WHERE id=$1 AND owner_membership_id=$2 AND stage NOT IN ('merged', 'stopped', 'failed')`,
            [validSessionId, owner.membershipId],
          );
          if (!live.rowCount) throw new AccessDenied();
          const originConversationId = live.rows[0]?.origin_conversation_id as string | null | undefined;
          if (originConversationId) {
            await requireNoMcpDerived(tx, [{ kind: 'private-conversation', conversationId: originConversationId }]);
          }
        },
        true,
      );
      return { token, login: chosen.login };
    },
    async prepareDownload(workspaceId: string, actor: HumanActor, origin: ReadOrigin, callId: string, input: unknown) {
      denyMcpEgress();
      const operation = githubDownloadSchema.parse(input);
      const context = readContext(origin);
      const source = await authorized(workspaceId, actor, context, async tx => {
        if ('taskId' in origin) return sourceFor(tx, actor, origin, 'github.personal.download');
        if (
          !(
            await tx.client.query(
              `SELECT 1 FROM ${table(tx, 'tf_conversation_tool_calls')} c JOIN ${table(tx, 'tf_conversation_turns')} t ON t.id=c.turn_id WHERE c.id=$1 AND c.turn_id=$2 AND c.conversation_id=$3 AND c.tool='github.personal.download' AND c.status='running' AND t.status='processing'`,
              [z.uuid().parse(callId), z.uuid().parse(origin.turnId), origin.conversationId],
            )
          ).rowCount
        )
          throw new AccessDenied();
        return sourceFor(tx, actor, origin, 'github.personal.download');
      });
      const output = await options.accounts.withReadCredential(
        workspaceId,
        actor,
        source.accountId,
        credential =>
          fetchGitHubDownload({
            operation,
            credential,
            fetcher: executionFetch(workspaceId, actor, origin, source, 'github.personal.download'),
          }),
        source.generation,
        (tx, owner) => requireExecution(tx, owner, origin, source, 'github.personal.download'),
      );
      source.proof = {
        operation: output.metadataOperation,
        transport: 'rest',
        digest: githubSourceDigest(output.metadata),
        download: { id: callId, operation, filename: output.filename, size: output.size, sha256: output.sha256 },
      };
      await authorized(workspaceId, actor, context, tx => requirePersonalGitHubSelection(tx, actor, source));
      return {
        result: {
          provider: 'github-personal',
          untrusted: true,
          accountId: source.accountId,
          ...source.proof.download,
          downloadPath: `/v1/workspaces/${workspaceId}/github/${typeof context === 'string' ? 'chats' : 'tasks'}/${contextId(context)}/downloads/${callId}`,
          instruction:
            'Offer this exact downloadPath as a Markdown download link. Bytes are not model context. The owner must remain authorized and the source must remain unchanged.',
        },
        sources: [source],
      };
    },
    async download(workspaceId: string, userId: string, conversationId: GitHubContext, id: string) {
      const source = await authorized(workspaceId, userId, conversationId, async (tx, actor) => {
        const row =
          typeof conversationId === 'string'
            ? (
                await tx.client.query(
                  `SELECT r.sources FROM ${table(tx, 'tf_conversation_results')} r JOIN ${table(tx, 'tf_conversation_turns')} t ON t.id=r.turn_id JOIN ${table(tx, 'tf_conversation_tool_calls')} c ON c.turn_id=t.id WHERE r.conversation_id=$1 AND c.id=$2 AND c.tool='github.personal.download' AND c.status='completed' AND t.status='completed'`,
                  [conversationId, z.uuid().parse(id)],
                )
              ).rows[0]
            : (
                await tx.client.query(
                  `SELECT c.result->'sources' AS sources FROM ${table(tx, 'tf_agent_tool_calls')} c JOIN ${table(tx, 'tf_agent_task_runs')} b ON b.run_id=c.run_id WHERE b.task_id=$1 AND c.id=$2 AND c.call->>'tool'='github.personal.download' AND c.status='completed'`,
                  [conversationId.taskId, z.uuid().parse(id)],
                )
              ).rows[0];
        const source = sourceDependenciesSchema
          .parse(row?.sources ?? [])
          .find(item => item.kind === 'github-personal' && item.proof?.download?.id === id);
        if (
          !source ||
          source.kind !== 'github-personal' ||
          (source.origin === 'task'
            ? typeof conversationId === 'string' || source.taskId !== conversationId.taskId
            : source.conversationId !== conversationId) ||
          !source.proof?.download
        )
          throw new AccessDenied();
        await requirePersonalGitHubSource(tx, actor, source);
        return source;
      });
      const receipt = source.proof?.download;
      if (!receipt) throw new AccessDenied();
      const output = await options.accounts.withReadCredential(
        workspaceId,
        userId,
        source.accountId,
        credential =>
          fetchGitHubDownload({ operation: receipt.operation, credential, fetcher: options.fetcher ?? fetch }),
        source.generation,
        (tx, actor) => requirePersonalGitHubSelection(tx, actor, source),
      );
      if (
        output.sha256 !== receipt.sha256 ||
        output.size !== receipt.size ||
        output.filename !== receipt.filename ||
        githubSourceDigest(output.metadata) !== source.proof?.digest
      )
        throw new AccessDenied();
      await authorized(workspaceId, userId, conversationId, (tx, actor) =>
        requirePersonalGitHubSource(tx, actor, source),
      );
      return { filename: receipt.filename, bytes: output.bytes };
    },
    selection(workspaceId: string, userId: string, conversationId: GitHubContext) {
      return authorized(workspaceId, userId, conversationId, tx => selection(tx, conversationId));
    },
    async current(workspaceId: string, actor: HumanActor, context: string | { taskId: string; generation: number }) {
      const target: GitHubContext = typeof context === 'string' ? context : { taskId: context.taskId };
      return authorized(workspaceId, actor, target, async tx => {
        await selectOnlyAccount(tx, actor, context);
        const selected = await selection(tx, target);
        if (!selected.accountId || !selected.generation) return null;
        const row = z
          .object({ login: z.string() })
          .optional()
          .parse(
            (
              await tx.client.query(
                `SELECT identity->>'login' AS login FROM ${table(tx, 'tf_github_accounts')} WHERE id=$1 AND owner_membership_id=$2 AND generation=$3 AND state='active' AND identity IS NOT NULL AND (expires_at IS NULL OR expires_at>clock_timestamp())`,
                [selected.accountId, actor.membershipId, selected.generation],
              )
            ).rows[0],
          );
        return row ? { login: row.login } : null;
      });
    },
    async select(workspaceId: string, userId: string, conversationId: GitHubContext, input: unknown) {
      const value = selectAccountSchema.parse(input);
      const account = value.accountId ? await options.accounts.status(workspaceId, userId, value.accountId) : null;
      if (account && (account.state !== 'active' || !account.useForChat))
        throw new GitHubReadError('selection-conflict');
      return authorized(workspaceId, userId, conversationId, async (tx, actor) => {
        await writeGitHubSelection(tx, actor, conversationId, {
          accountId: account?.id ?? null,
          generation: account?.generation ?? null,
          integrationId: null,
          integrationGeneration: null,
          investigation: false,
          expectedVersion: value.expectedVersion,
        });
        return selection(tx, conversationId);
      });
    },
    async read(
      workspaceId: string,
      actor: HumanActor,
      origin: ReadOrigin,
      input: unknown,
      tool:
        | 'github.personal.read'
        | 'github.investigation.read'
        | 'github.investigation.repositories' = 'github.personal.read',
    ) {
      denyMcpEgress();
      const operation = githubReadSchema.parse(input);
      const source = await authorized(workspaceId, actor, readContext(origin), async tx => {
        const selected = await githubSelection(tx, readContext(origin));
        if (tool.startsWith('github.investigation.') ? !selected.investigation : selected.investigation)
          throw new GitHubReadError('selection-required');
        return sourceFor(tx, actor, origin, tool);
      });
      const output = await options.accounts.withReadCredential(
        workspaceId,
        actor,
        source.accountId,
        credential =>
          dispatchGitHubRead({
            operation,
            credential,
            bindings: options.bindings ?? [],
            fetcher: executionFetch(workspaceId, actor, origin, source, tool),
          }),
        source.generation,
        (tx, owner) => requireExecution(tx, owner, origin, source, tool),
      );
      const accessTargets = output.transport === 'rest' ? searchAccessTargets(operation, output.data) : undefined;
      const discussionIdentity = discussionSourceIdentity(operation, output.data);
      const projectIdentity = projectSourceIdentity(operation, output.data);
      const projectList = projectListIdentity(operation, output.data);
      source.proof = {
        operation,
        transport: output.transport,
        digest: githubSourceDigest(output.data),
        ...(accessTargets ? { accessTargets } : {}),
        ...(discussionIdentity ? { discussionIdentity } : {}),
        ...(projectIdentity ? { projectIdentity } : {}),
        ...(projectList ? { projectList } : {}),
      };
      await authorized(workspaceId, actor, readContext(origin), tx =>
        requirePersonalGitHubSelection(tx, actor, source),
      );
      return {
        result: {
          provider: 'github-personal',
          untrusted: true,
          accountId: source.accountId,
          operation: operation.kind,
          ...output,
        },
        sources: [source],
      };
    },
  };
}
