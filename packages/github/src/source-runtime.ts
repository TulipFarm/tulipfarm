import { createHash } from 'node:crypto';
import { z } from 'zod';
import {
  AccessDenied,
  deferRemoteSourceChecks,
  isRemoteSourceCheckRemembered,
  rememberRemoteSourceCheck,
  remoteSourceCheck,
  remoteSourceCheckDeadline,
  remoteSourceCheckKey,
  requirePersonalGitHubSelection,
  requirePersonalMemorySource,
  RemoteSourceChecksDeferred,
  requireProtectedSource,
  SourceAuthorizationUnavailable,
  withinSourceTransaction,
  type AuthorizationTransaction,
  type HumanActor,
  type SourceDependency,
} from '@tulipfarm/access';
import { createGitHubBatches } from './batches.ts';
import { GitHubBatchError } from './batch-contracts.ts';
import { githubWriteBindings } from './write-provider.ts';
import { batchTable, batchView, loadBatch, selectionSource } from './batch-store.ts';
import { requireGitHubOrigin } from './origin.ts';
import { receiptSource } from './batch-source-receipts.ts';
import { integrationCredentialKeyring } from '@tulipfarm/integrations';
import { StorageUnavailableError } from '@tulipfarm/workspace-storage/runtime';
import { createGitHubAccounts, type AccountRuntime, type GitHubCredential } from './accounts.ts';
import { GitHubAccountError } from './contracts.ts';
import { confirmGitHubTargets, dispatchGitHubRead, githubRateLimited } from './read-provider.ts';
import { githubRuntimeConfiguration } from './configuration.ts';
import { downloadMetadataOperation, downloadIdentity } from './download-provider.ts';
import { githubReadSchema, GitHubReadError } from './read-contracts.ts';
import { hasFixedAccessTarget } from './source-access.ts';
import { discussionSourceIdentity } from './discussion-source.ts';
import { projectSourceIdentity, projectSourceOperation } from './project-source.ts';
import { checkDeletedProjectOwner } from './project-writes.ts';
import { projectReader } from './write-provider.ts';
import { createTeamGitHubSourceCheck } from './team-reads.ts';

export type GitHubSourceFailure =
  | 'github-rate-limited'
  | 'github-unavailable'
  | 'source-access-revoked'
  | 'source-changed';
export class GitHubSourceUnavailable extends SourceAuthorizationUnavailable {
  readonly code: Extract<GitHubSourceFailure, 'github-rate-limited' | 'github-unavailable'>;
  constructor(code: GitHubSourceUnavailable['code']) {
    super();
    this.code = code;
  }
}
export class GitHubSourceDenied extends AccessDenied {
  readonly code: Extract<GitHubSourceFailure, 'source-access-revoked' | 'source-changed'>;
  constructor(code: GitHubSourceDenied['code']) {
    super();
    this.code = code;
  }
}
export const githubSourceDigest = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');

type PersonalSource = Extract<SourceDependency, { kind: 'github-personal' }>;
type Proof = NonNullable<PersonalSource['proof']>;

const personalCheckKey = (workspaceId: string, actor: HumanActor, source: PersonalSource) =>
  remoteSourceCheckKey(['github-personal', workspaceId, actor, source]);

const accessTargetKey = (
  workspaceId: string,
  actor: HumanActor,
  source: PersonalSource,
  operation: Proof['operation'],
) =>
  remoteSourceCheckKey(['github-personal-target', workspaceId, actor, source.accountId, source.generation, operation]);

export function rememberFreshGitHubSources(
  workspaceId: string,
  actor: HumanActor,
  sources: readonly SourceDependency[],
) {
  for (const source of sources)
    if (source.kind === 'github-personal' && source.proof && !source.proof.download && source.origin !== 'task')
      rememberRemoteSourceCheck(personalCheckKey(workspaceId, actor, source));
}

const rereadsPerSource = 32;

function spendReread(limits: { attempts: number }) {
  if (limits.attempts++ >= rereadsPerSource) throw new GitHubSourceUnavailable('github-unavailable');
}

const accessTargetConcurrency = 8;

async function verifyGitHubProof(
  workspaceId: string,
  actor: HumanActor,
  source: PersonalSource,
  proof: Proof,
  bindings: ReturnType<typeof githubRuntimeConfiguration>['readBindings'],
  withCredential: <T>(operation: (credential: GitHubCredential) => Promise<T>) => Promise<T>,
  limits: { attempts: number; deadline: number },
) {
  const pinnedSearch = proof.transport === 'rest' && proof.accessTargets !== undefined && !proof.download;
  const fixedAccess =
    pinnedSearch ||
    (!proof.download &&
      (proof.projectList !== undefined ||
        proof.projectIdentity !== undefined ||
        hasFixedAccessTarget(proof.operation)));
  const authorizationOnly = fixedAccess && proof.transport === 'rest' && !proof.discussionIdentity;
  let transient: GitHubSourceUnavailable['code'] | null = null;
  try {
    const output = await withCredential(async credential => {
      const timedFetch: typeof fetch = (url, init) =>
        fetch(url, {
          ...init,
          signal: AbortSignal.any([
            AbortSignal.timeout(Math.max(1, limits.deadline - Date.now())),
            ...(init?.signal ? [init.signal] : []),
          ]),
        });
      const fetcher: typeof fetch = async (url, init) => {
        let response: Response;
        try {
          response = await timedFetch(url, init);
        } catch (error) {
          transient ??= 'github-unavailable';
          throw error;
        }
        if (githubRateLimited(response)) transient = 'github-rate-limited';
        else if (response.status >= 500) transient ??= 'github-unavailable';
        return response;
      };
      if (proof.projectList) {
        if (proof.operation.kind !== 'project.list' || proof.transport !== 'graphql') throw new AccessDenied();
        const output = await dispatchGitHubRead({
          operation: { ...proof.operation, perPage: 1 },
          credential,
          bindings: [],
          fetcher,
        });
        z.object({ ownerIdentity: z.object({ id: z.literal(proof.projectList.ownerNodeId) }) }).parse(output.data);
        for (const identity of proof.projectList.projects) {
          spendReread(limits);
          if (identity.deleted)
            await checkDeletedProjectOwner(identity, credential, projectReader(credential, fetcher));
          else {
            const current = await dispatchGitHubRead({
              operation: {
                kind: 'project.read',
                owner: identity.owner,
                ownerType: identity.ownerType,
                number: identity.projectNumber,
              },
              credential,
              bindings: [],
              fetcher,
            });
            z.object({
              id: z.literal(identity.projectId),
              owner: z.object({ id: z.literal(identity.ownerNodeId) }),
            }).parse(current.data);
          }
        }
        return output;
      }
      if (proof.projectIdentity) {
        const identity = proof.projectIdentity;
        if (proof.transport !== 'graphql') throw new AccessDenied();
        for (const repository of identity.repositories) {
          spendReread(limits);
          const [owner, repo] = repository.nameWithOwner.split('/');
          const operation = githubReadSchema.parse({ kind: 'repository.read', owner, repo });
          const output = await dispatchGitHubRead({ operation, credential, bindings: [], fetcher });
          z.object({
            id: z.literal(repository.databaseId),
            node_id: z.literal(repository.id),
            owner: z.object({ node_id: z.literal(repository.owner.id) }),
          }).parse(output.data);
        }
        if (identity.deleted) {
          await checkDeletedProjectOwner(identity, credential, projectReader(credential, fetcher));
          return { transport: 'graphql' as const, data: { deletedProjectReceipt: true } };
        }
        const operation = projectSourceOperation(source);
        if (!operation) throw new AccessDenied();
        const output = await dispatchGitHubRead({ operation, credential, bindings: [], fetcher });
        const current = projectSourceIdentity(operation, output.data);
        if (
          !current ||
          current.projectId !== identity.projectId ||
          current.ownerNodeId !== identity.ownerNodeId ||
          current.ownerType !== identity.ownerType ||
          current.projectNumber !== identity.projectNumber
        )
          throw new AccessDenied();
        return output;
      }
      if (pinnedSearch && proof.accessTargets) {
        const pending: { operation: Proof['operation']; key: string }[] = [];
        const seen = new Set<string>();
        for (const operation of proof.accessTargets) {
          if (!hasFixedAccessTarget(operation)) throw new AccessDenied();
          spendReread(limits);
          const key = accessTargetKey(workspaceId, actor, source, operation);
          if (seen.has(key) || isRemoteSourceCheckRemembered(key)) continue;
          seen.add(key);
          pending.push({ operation, key });
        }
        const confirmed = new Set(
          await confirmGitHubTargets({
            operations: pending.map(target => target.operation),
            credential,
            fetcher: timedFetch,
          }),
        );
        for (const target of pending) if (confirmed.has(target.operation)) rememberRemoteSourceCheck(target.key);
        const targets = pending.filter(target => !confirmed.has(target.operation));
        let failure: { error: unknown } | undefined;
        await Promise.all(
          Array.from({ length: Math.min(accessTargetConcurrency, targets.length) }, async () => {
            for (let target = targets.shift(); target && !failure; target = targets.shift())
              await dispatchGitHubRead({
                operation: target.operation,
                credential,
                bindings: [],
                fetcher,
                accessCheck: true,
              })
                .then(() => {
                  rememberRemoteSourceCheck(target.key);
                })
                .catch((error: unknown) => {
                  failure ??= { error };
                });
          }),
        );
        if (failure) throw failure.error;
        if (proof.accessTargets.length > 0 && !proof.discussionIdentity)
          return { transport: 'rest' as const, data: null };
      }
      return dispatchGitHubRead({
        operation: proof.operation,
        credential,
        bindings: proof.transport === 'official-mcp' ? bindings : [],
        fetcher,
        accessCheck: authorizationOnly,
      });
    });
    const data = proof.download ? downloadIdentity(proof.download.operation, output.data) : output.data;
    if (proof.discussionIdentity) {
      if (proof.operation.kind === 'repository.read') {
        z.object({
          id: z.literal(proof.discussionIdentity.repositoryId),
          node_id: z.literal(proof.discussionIdentity.repositoryNodeId),
          owner: z.object({ node_id: z.literal(proof.discussionIdentity.ownerNodeId) }),
        }).parse(output.data);
      } else {
        const identity = discussionSourceIdentity(proof.operation, output.data);
        if (
          !identity ||
          identity.discussionId !== proof.discussionIdentity.discussionId ||
          identity.repositoryId !== proof.discussionIdentity.repositoryId ||
          identity.repositoryNodeId !== proof.discussionIdentity.repositoryNodeId ||
          identity.ownerNodeId !== proof.discussionIdentity.ownerNodeId
        )
          throw new AccessDenied();
      }
    }
    if (output.transport !== proof.transport) throw new AccessDenied();
    if (!fixedAccess && githubSourceDigest(data) !== proof.digest) throw new GitHubSourceDenied('source-changed');
    if (Date.now() >= limits.deadline) throw new GitHubSourceUnavailable('github-unavailable');
    if (proof.download) {
      if (
        proof.transport !== 'rest' ||
        JSON.stringify(githubReadSchema.parse(downloadMetadataOperation(proof.download.operation))) !==
          JSON.stringify(githubReadSchema.parse(proof.operation))
      )
        throw new AccessDenied();
    }
  } catch (error) {
    if (transient) throw new GitHubSourceUnavailable(transient);
    if (error instanceof StorageUnavailableError) throw error;
    if (error instanceof GitHubReadError && error.code === 'read-rate-limited')
      throw new GitHubSourceUnavailable('github-rate-limited');
    if (
      error instanceof GitHubReadError &&
      (error.code === 'read-unavailable' || error.code === 'read-limit' || error.code === 'read-unqualified')
    )
      throw new GitHubSourceUnavailable('github-unavailable');
    if (accountUnavailable(error)) throw new GitHubSourceUnavailable('github-unavailable');
    if (error instanceof GitHubSourceDenied || error instanceof GitHubSourceUnavailable) throw error;
    if (Date.now() >= limits.deadline) throw new GitHubSourceUnavailable('github-unavailable');
    throw new GitHubSourceDenied('source-access-revoked');
  }
}

export function withGitHubSourceAuthorization<T extends AccountRuntime>(
  runtime: T,
  env: NodeJS.ProcessEnv = process.env,
): T {
  const { oauth: configuration, readBindings: bindings } = githubRuntimeConfiguration(env);
  const keyring = configuration ? integrationCredentialKeyring(env) : null;
  const outside = createGitHubAccounts({ runtime, configuration, keyring });
  let batches: ReturnType<typeof createGitHubBatches> | undefined;
  const inFlight = new Map<string, Promise<void>>();
  const once = (key: string, check: () => Promise<void>) => {
    let pending = inFlight.get(key);
    if (!pending) {
      pending = check().finally(() => inFlight.delete(key));
      inFlight.set(key, pending);
    }
    return pending;
  };
  const outsideBatches = () =>
    (batches ??= createGitHubBatches({
      runtime: sourceReads,
      accounts: createGitHubAccounts({ runtime: sourceReads, configuration, keyring }),
      bindings: githubWriteBindings(env),
      requireSources: async (local, owner, sources) => {
        for (const dependency of sources)
          if (dependency.kind === 'personal-memory') await requirePersonalMemorySource(local, owner, dependency);
          else await requireProtectedSource(local, owner, dependency);
      },
    }));
  const wrapped: T = {
    ...runtime,
    transaction: (workspaceId, range, operation) =>
      runtime.transaction(workspaceId, range, async tx => {
        let deferred = false;
        const bound: AccountRuntime = {
          transaction: async (workspace, compatibility, action) => {
            if (
              workspace !== workspaceId ||
              tx.commonVersion < compatibility.minimum ||
              tx.commonVersion > compatibility.maximum
            )
              throw new AccessDenied();
            const readOnly = { ...tx, readOnly: true };
            return action(readOnly);
          },
        };
        const accounts = createGitHubAccounts({ runtime: bound, configuration, keyring });
        const checked = new Set<string>();
        let attempts = 0;
        let deadline: number | undefined;
        const check =
          (mode: 'snapshot' | 'access'): NonNullable<AuthorizationTransaction['requireGitHubSource']> =>
          async (actor, source) => {
            const key = JSON.stringify([mode, actor, source]);
            if (deadline !== undefined && Date.now() >= deadline)
              throw new GitHubSourceUnavailable('github-unavailable');
            if (checked.has(key)) return;
            if (source.origin === 'task' && source.proof && mode === 'snapshot') {
              const rows = await tx.client.query(
                `SELECT id FROM ${batchTable(tx, 'batches')} WHERE task_id=$1 AND membership_id=$2 AND account_id=$3 AND snapshot->'sources' @> $4::jsonb ORDER BY created_at,id LIMIT 101`,
                [source.taskId, actor.membershipId, source.accountId, JSON.stringify([source])],
              );
              if (rows.rows.length > 100) throw new SourceAuthorizationUnavailable();
              let current: typeof source | null = source;
              let changed = false;
              for (const row of rows.rows) {
                const view = await batchView(
                  tx,
                  await loadBatch(tx, actor, { taskId: source.taskId }, z.uuid().parse(row.id)),
                );
                if (!view.actions.some(action => action.status === 'succeeded')) continue;
                changed = true;
                const next: ReturnType<typeof receiptSource> = current && receiptSource(current, view);
                if (next && next.origin !== 'task') throw new AccessDenied();
                current = next;
              }
              if (changed) {
                if (current) await check('access')(actor, current);
                checked.add(key);
                return;
              }
            }
            if (source.origin === 'task' && source.batchId) {
              if (attempts++ >= 32) throw new SourceAuthorizationUnavailable();
              const batchId = source.batchId;
              const remote = remoteSourceCheck(
                remoteSourceCheckKey(['github-batch', workspaceId, actor, source]),
                async () => {
                  const view = await deferRemoteSourceChecks(() =>
                    outsideBatches().verify(workspaceId, actor, { taskId: source.taskId }, batchId),
                  ).catch(error => {
                    if (
                      accountUnavailable(error) ||
                      (error instanceof GitHubBatchError &&
                        (error.code === 'batch-conflict' || error.code === 'batch-unavailable'))
                    )
                      throw new GitHubSourceUnavailable('github-unavailable');
                    throw error;
                  });
                  if (!sameBatch(view.snapshot, source)) throw new AccessDenied();
                },
              );
              if (remote === 'deferred') {
                deferred = true;
                return;
              }
              if (remote === 'verified') {
                await requireGitHubOrigin({ ...tx, readOnly: true }, actor, { taskId: source.taskId });
                const row = await loadBatch(tx, actor, { taskId: source.taskId }, batchId);
                if (!sameBatch(row.snapshot, source)) throw new AccessDenied();
                await requirePersonalGitHubSelection({ ...tx, readOnly: true }, actor, selectionSource(row.snapshot));
                await requireUsable(accounts, workspaceId, actor, source);
                checked.add(key);
                return;
              }
              const batchRuntime: AccountRuntime = {
                transaction: (workspace, compatibility, action) =>
                  bound.transaction(workspace, compatibility, local => {
                    const guarded = {
                      ...local,
                      requireGitHubSource: check('snapshot'),
                      requireGitHubSourceAccess: check('access'),
                    };
                    return action(guarded);
                  }),
              };
              const batch = await createGitHubBatches({
                runtime: batchRuntime,
                accounts: createGitHubAccounts({ runtime: batchRuntime, configuration, keyring }),
                bindings: githubWriteBindings(env),
                requireSources: async (local, owner, sources) => {
                  for (const dependency of sources)
                    if (dependency.kind === 'personal-memory')
                      await requirePersonalMemorySource(local, owner, dependency);
                    else await requireProtectedSource(local, owner, dependency);
                },
              }).read(workspaceId, actor, { taskId: source.taskId }, batchId);
              if (!sameBatch(batch.snapshot, source)) throw new AccessDenied();
              checked.add(key);
              return;
            }
            if (!source.proof) throw new AccessDenied();
            if (attempts++ >= 32) throw new SourceAuthorizationUnavailable();
            const proof = source.proof;
            if (
              proof.transport === 'official-mcp' &&
              !bindings.some(binding => binding.operation === proof.operation.kind)
            )
              throw new AccessDenied();
            const remoteKey = personalCheckKey(workspaceId, actor, source);
            const remote = remoteSourceCheck(remoteKey, () =>
              once(remoteKey, () =>
                verifyGitHubProof(
                  workspaceId,
                  actor,
                  source,
                  proof,
                  bindings,
                  operation =>
                    outside.withReadCredential(workspaceId, actor, source.accountId, operation, source.generation),
                  { attempts: 0, deadline: remoteSourceCheckDeadline() },
                ),
              ),
            );
            if (remote === 'deferred') {
              deferred = true;
              return;
            }
            if (remote === 'verified') {
              await requireUsable(accounts, workspaceId, actor, source);
            } else {
              deadline ??= remoteSourceCheckDeadline();
              await verifyGitHubProof(
                workspaceId,
                actor,
                source,
                proof,
                bindings,
                operation =>
                  accounts.withCredential(
                    workspaceId,
                    actor,
                    source.accountId,
                    operation,
                    source.generation,
                    undefined,
                    true,
                  ),
                { attempts: 0, deadline },
              );
              rememberRemoteSourceCheck(remoteKey);
            }
            checked.add(key);
          };
        const shared = (mode: 'snapshot' | 'access'): ReturnType<typeof check> => {
          const run = check(mode);
          const pending = new Map<string, Promise<void>>();
          return (actor, source) => {
            const key = JSON.stringify([actor, source]);
            let current = pending.get(key);
            if (!current) {
              current = run(actor, source).finally(() => pending.delete(key));
              pending.set(key, current);
            }
            return current;
          };
        };
        let teamSourceCheck: ReturnType<typeof createTeamGitHubSourceCheck> | undefined;
        const guarded: typeof tx & AuthorizationTransaction = {
          ...tx,
          requireGitHubSource: shared('snapshot'),
          requireGitHubSourceAccess: shared('access'),
          requireTeamGitHubSource: (actor, source) => {
            teamSourceCheck ??= createTeamGitHubSourceCheck({
              runtime: bound,
              outside: runtime,
              workspaceId,
              keyring: keyring ?? integrationCredentialKeyring(env),
              deferred: () => {
                deferred = true;
              },
            });
            return teamSourceCheck(actor, source);
          },
        };
        let result: Awaited<ReturnType<typeof operation>>;
        try {
          result = await withinSourceTransaction(() => operation(guarded));
        } catch (error) {
          if (deferred) throw new RemoteSourceChecksDeferred();
          throw error;
        }
        if (deferred) throw new RemoteSourceChecksDeferred();
        return result;
      }),
  };
  const sourceReads: AccountRuntime = {
    transaction: (workspaceId, range, operation) =>
      wrapped.transaction(workspaceId, range, tx => {
        const readOnly = { ...tx, readOnly: true };
        return operation(readOnly);
      }),
  };
  return wrapped;
}

const accountUnavailable = (error: unknown) =>
  error instanceof GitHubAccountError && error.code === 'account-unavailable';

async function requireUsable(
  accounts: ReturnType<typeof createGitHubAccounts>,
  workspaceId: string,
  actor: HumanActor,
  source: { accountId: string; generation: number },
) {
  try {
    await accounts.requireUsable(workspaceId, actor, source.accountId, source.generation);
  } catch (error) {
    if (error instanceof StorageUnavailableError) throw error;
    if (accountUnavailable(error)) throw new GitHubSourceUnavailable('github-unavailable');
    throw new GitHubSourceDenied('source-access-revoked');
  }
}

const sameBatch = (
  snapshot: { accountId: string; generation: number; selectionVersion: number },
  source: { accountId: string; generation: number; selectionVersion?: number },
) =>
  snapshot.accountId === source.accountId &&
  snapshot.generation === source.generation &&
  snapshot.selectionVersion === source.selectionVersion;
