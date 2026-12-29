import { setTimeout as delay } from 'node:timers/promises';
import { escapeIdentifier, type Client } from 'pg';
import { z } from 'zod';
import { recordAuthorizationLock, recordAuthorizationLockHold } from '@tulipfarm/observability';
import {
  actorSchema,
  assetPermissionSchema,
  uuidSchema,
  type Actor,
  type HumanActor,
  type TablePermission,
  type AssetPermission,
} from './contracts.ts';
import type { SourceDependency } from './source-dependencies.ts';
import { canInvokeAgent, requireAgentRunInvocation } from './agent-permissions.ts';
import {
  forgetInTransaction,
  knownInTransaction,
  memoizeInTransaction,
  onTransactionEnd,
  pipelined,
  relationInstalled,
  rememberInTransaction,
  sharedLookup,
  transactionCaller,
} from '@tulipfarm/workspace-storage/transaction-reads';
export * from './agent-permissions.ts';
export * from './contracts.ts';
export * from './source-dependencies.ts';
export * from './github-source.ts';
export * from './github-task.ts';
export * from './github-read.ts';
export * from './mcp-provenance.ts';
export * from './mcp-source.ts';
export * from './checked-sources.ts';
export * from './protected-source.ts';
export * from './workflow-source.ts';
export * from './team-permissions.ts';
export * from './manager-handoff.ts';
export * from './remote-checks.ts';
export * from './tool-errors.ts';
export type AuthorizationTransaction = {
  client: Pick<Client, 'query'>;
  schema: string;
  requireGitHubSource?: GitHubSourceCheck;
  requireTeamGitHubSource?: (
    actor: HumanActor,
    source: Extract<SourceDependency, { kind: 'github-source' }>,
  ) => Promise<void>;
  requireGitHubSourceAccess?: GitHubSourceCheck;
  requireKnowledgeSource?: KnowledgeSourceCheck;
  requireTulipFarmFile?: (
    actor: HumanActor,
    reference: { fileId: string; item?: boolean; cited?: boolean },
  ) => Promise<void>;
  requireFileSource?: (
    actor: HumanActor,
    source: Extract<SourceDependency, { kind: 'library-file' | 'tulipfarm-file' }>,
  ) => Promise<void>;
  requireWorkflowSource?: (
    actor: HumanActor,
    source: Extract<SourceDependency, { kind: 'workflow-definition' | 'workflow-provider' }>,
  ) => Promise<void>;
  knowledgeSourceDependencies?: (
    source: Extract<SourceDependency, { kind: 'knowledge-document' }>,
  ) => Promise<SourceDependency[]>;
  readOnly?: boolean;
};
export type KnowledgeDocumentDependency = Extract<
  import('./source-dependencies.ts').SourceDependency,
  { kind: 'knowledge-document' }
>;
export type KnowledgeSourceCheck = {
  (
    actor: HumanActor,
    source: KnowledgeDocumentDependency,
    context: { runId?: string; publicOnly: boolean },
  ): Promise<void>;
  approved?: (
    actor: HumanActor,
    sources: readonly KnowledgeDocumentDependency[],
  ) => Promise<readonly KnowledgeDocumentDependency[]>;
};
type GitHubSourceCheck = (
  actor: HumanActor,
  source: Extract<import('./source-dependencies.ts').SourceDependency, { kind: 'github-personal' }>,
) => Promise<void>;
const membershipSchema = z.object({ id: uuidSchema, user_id: z.string(), role: z.enum(['admin', 'member']) });

export class AccessDenied extends Error {
  constructor() {
    super('Resource not found');
  }
}

export function unhandledActor(_actor: never): never {
  throw new AccessDenied();
}

export class WorkspaceMembershipDenied extends AccessDenied {
  readonly userId: string;

  constructor(userId: string) {
    super();
    this.userId = userId;
  }
}

export class SourceAuthorizationUnavailable extends AccessDenied {}
export class KnowledgeAuthorizationUnavailable extends SourceAuthorizationUnavailable {}
export class SkillUnavailable extends AccessDenied {
  readonly code = 'skill-unavailable';
}
export class PersonalMemoryDenied extends AccessDenied {}
export class McpEgressDenied extends AccessDenied {
  readonly code = 'mcp-egress-denied';
}
export class SourceLimitExceeded extends AccessDenied {
  readonly code = 'source-limit';
}
export class ProjectAudienceDenied extends AccessDenied {
  readonly code = 'project-audience-denied';
}
export class InvestigationBoundaryDenied extends AccessDenied {
  readonly code = 'investigation-boundary-denied';
}
export class TurnSuperseded extends AccessDenied {
  readonly code = 'turn-superseded';
}
export class ReplyStopped extends AccessDenied {
  readonly code = 'reply-stopped';
}
export class GitHubChatUnsupported extends AccessDenied {
  readonly code = 'github-chat-unsupported';
}
export class AuthorizationLockUpgradeError extends Error {
  readonly code = 'authorization-lock-upgrade';

  constructor() {
    super('Authorization lock cannot be upgraded from read to write within an active transaction');
  }
}

function table(transaction: AuthorizationTransaction, name: string) {
  return `${escapeIdentifier(transaction.schema)}.${escapeIdentifier(name)}`;
}

const lockBudgetMs = 15_000;

function alreadyLocked(transaction: AuthorizationTransaction, mode: 'read' | 'write') {
  if (knownInTransaction(transaction.client, 'authorization:write')) return true;
  if (knownInTransaction(transaction.client, 'authorization:read')) {
    if (mode === 'write') throw new AuthorizationLockUpgradeError();
    return true;
  }
  return false;
}

export async function chatErased(
  tx: AuthorizationTransaction,
  conversationId: string,
  owner?: { membershipId: string; personal?: boolean },
) {
  const { rowCount } = await tx.client.query(
    `SELECT 1 FROM ${escapeIdentifier(tx.schema)}.${escapeIdentifier('tf_conversations')} c
     WHERE c.id=$1 AND to_jsonb(c)->>'erased_at' IS NOT NULL
       AND ($2::uuid IS NULL OR c.owner_membership_id=$2) AND (NOT $3 OR c.project_id IS NULL)`,
    [conversationId, owner?.membershipId ?? null, owner?.personal ?? false],
  );
  return Boolean(rowCount);
}

export async function lockAuthorization(
  transaction: AuthorizationTransaction,
  mode: 'read' | 'write' = 'read',
  options: { retry?: boolean; budgetMs?: number } = {},
) {
  if (alreadyLocked(transaction, mode)) return;
  await takeAuthorizationLock(transaction, mode, options);
  heldLock(transaction, mode);
}

async function takeAuthorizationLock(
  transaction: AuthorizationTransaction,
  mode: 'read' | 'write',
  { retry = true, budgetMs = lockBudgetMs }: { retry?: boolean; budgetMs?: number },
) {
  const take = waitForLock(transaction, mode);
  if (!retry) {
    if ((await take()).rowCount !== 1) throw new AccessDenied();
    return;
  }
  if (mode === 'read') {
    const free = await tryReadLock(transaction);
    if (free.rowCount === 1) {
      recordAuthorizationLock(mode, 'acquired', 0, 0);
      return;
    }
  }
  if ((await retryLockWait(transaction, mode, budgetMs, take)).taken.rowCount !== 1) throw new AccessDenied();
}

const lockHolds = new WeakMap<object, { mode: 'read' | 'write' }>();

function heldLock(transaction: AuthorizationTransaction, mode: 'read' | 'write') {
  const { client } = transaction;
  rememberInTransaction(client, `authorization:${mode}`, true);
  const known = lockHolds.get(client);
  if (known) {
    if (mode === 'write') known.mode = mode;
    return;
  }
  const hold = { mode };
  const since = performance.now();
  const holder = new Error('authorization lock holder');
  const watched = onTransactionEnd(client, () => {
    lockHolds.delete(client);
    recordAuthorizationLockHold(hold.mode, performance.now() - since, holder, transactionCaller(client));
  });
  if (watched) lockHolds.set(client, hold);
}

function membersStable(transaction: AuthorizationTransaction) {
  return (
    knownInTransaction(transaction.client, 'authorization:read') ||
    knownInTransaction(transaction.client, 'authorization:write')
  );
}

export function forgetMembers(transaction: AuthorizationTransaction) {
  forgetInTransaction(transaction.client, 'member:');
}

function rememberMember(transaction: AuthorizationTransaction, member: z.infer<typeof membershipSchema>) {
  if (!membersStable(transaction)) return;
  rememberInTransaction(transaction.client, `member:${member.id}:${member.user_id}`, member);
  rememberInTransaction(transaction.client, `member:user:${member.user_id}`, member);
}

const waitForLock = (transaction: AuthorizationTransaction, mode: 'read' | 'write') => () =>
  transaction.client.query(
    `SELECT authorization_lock.id FROM (SELECT ${mode === 'write' ? 'pg_advisory_xact_lock' : 'pg_advisory_xact_lock_shared'}(hashtextextended($1, 518204))) queue, ${table(transaction, 'tf_authorization_lock')} authorization_lock WHERE authorization_lock.id = 1 FOR ${mode === 'write' ? 'UPDATE' : 'SHARE'} OF authorization_lock`,
    [transaction.schema],
  );

const tryReadLock = (transaction: AuthorizationTransaction) =>
  transaction.client.query(
    `SELECT authorization_lock.id FROM (SELECT pg_try_advisory_xact_lock_shared(hashtextextended($1, 518204)) AS taken) queue, ${table(transaction, 'tf_authorization_lock')} authorization_lock WHERE queue.taken AND authorization_lock.id = 1 FOR SHARE OF authorization_lock SKIP LOCKED`,
    [transaction.schema],
  );

function lockWaitFailed(error: unknown) {
  const code = (error as { code?: unknown } | null)?.code;
  return code === '55P03' || code === '40P01';
}

async function retryLockWait<T extends { rowCount: number | null }, F = never>(
  transaction: AuthorizationTransaction,
  mode: 'read' | 'write',
  budgetMs: number,
  take: () => Promise<T>,
  follow?: () => Promise<F>,
): Promise<{ taken: T; followed: F | undefined }> {
  const started = performance.now();
  for (let retries = 0; ; retries++) {
    const [saved, taken, released, followed] = await pipelined(transaction.client, () => [
      transaction.client.query('SAVEPOINT tf_authorization_lock'),
      take(),
      transaction.client.query('RELEASE SAVEPOINT tf_authorization_lock'),
      ...(follow ? [follow()] : []),
    ]);
    if (saved?.status === 'rejected') throw saved.reason;
    if (taken?.status === 'fulfilled') {
      if (released?.status === 'rejected') throw released.reason;
      if (followed?.status === 'rejected') throw followed.reason;
      recordAuthorizationLock(mode, retries === 0 ? 'acquired' : 'retried', retries, performance.now() - started);
      return { taken: taken.value as T, followed: followed?.value as F | undefined };
    }
    const error: unknown = taken?.reason;
    if (!lockWaitFailed(error)) throw error;
    const now = performance.now();
    const backoff = Math.min(1_000, 50 * 2 ** retries) * (0.5 + Math.random());
    if (now - started + backoff >= budgetMs) {
      recordAuthorizationLock(mode, 'failed', retries, now - started);
      throw error;
    }
    const [rolledBack, cleared] = await pipelined(transaction.client, () => [
      transaction.client.query('ROLLBACK TO SAVEPOINT tf_authorization_lock'),
      transaction.client.query('RELEASE SAVEPOINT tf_authorization_lock'),
    ]);
    if (rolledBack?.status === 'rejected') throw rolledBack.reason;
    if (cleared?.status === 'rejected') throw cleared.reason;
    await delay(backoff);
  }
}

const readMember = (transaction: AuthorizationTransaction, userId: string) => () =>
  transaction.client.query(
    `SELECT id, user_id, role FROM ${table(transaction, 'tf_memberships')} WHERE user_id = $1 AND removed_at IS NULL`,
    [userId],
  );

export async function resolveHuman(transaction: AuthorizationTransaction, userId: string): Promise<HumanActor> {
  const known = `member:user:${userId}`;
  if (membersStable(transaction) && knownInTransaction(transaction.client, known)) {
    const member = await memoizeInTransaction(
      transaction.client,
      known,
      async (): Promise<z.infer<typeof membershipSchema>> => {
        throw new Error('unreachable');
      },
    );
    return { kind: 'human', userId: member.user_id, membershipId: member.id };
  }
  return humanFrom(transaction, await readMember(transaction, userId)(), userId);
}

export async function lockAndPrefetchHuman(
  transaction: AuthorizationTransaction,
  userId: string,
  mode: 'read' | 'write' = 'read',
) {
  try {
    await lockAndResolveHuman(transaction, userId, mode);
  } catch (error) {
    if (!(error instanceof WorkspaceMembershipDenied)) throw error;
  }
}

function humanFrom(transaction: AuthorizationTransaction, result: { rows: unknown[] }, userId: string): HumanActor {
  const member = membershipSchema.optional().parse(result.rows[0]);
  if (!member) throw new WorkspaceMembershipDenied(userId);
  rememberMember(transaction, member);
  return { kind: 'human', userId: member.user_id, membershipId: member.id };
}

export async function lockAndResolveHuman(
  transaction: AuthorizationTransaction,
  userId: string,
  mode: 'read' | 'write' = 'read',
) {
  if (alreadyLocked(transaction, mode)) return resolveHuman(transaction, userId);
  if (mode === 'write') {
    const { taken, followed } = await retryLockWait(
      transaction,
      'write',
      lockBudgetMs,
      waitForLock(transaction, 'write'),
      readMember(transaction, userId),
    );
    if (taken.rowCount !== 1) throw new AccessDenied();
    heldLock(transaction, 'write');
    return humanFrom(transaction, followed!, userId);
  }
  const [lock, member] = (await pipelined(transaction.client, () => [
    tryReadLock(transaction),
    readMember(transaction, userId)(),
  ])) as [
    PromiseSettledResult<Awaited<ReturnType<typeof tryReadLock>>>,
    PromiseSettledResult<Awaited<ReturnType<ReturnType<typeof readMember>>>>,
  ];
  if (lock.status === 'rejected') throw lock.reason;
  if (member.status === 'rejected') throw member.reason;
  if (lock.value.rowCount !== 1) {
    const { taken, followed } = await retryLockWait(
      transaction,
      'read',
      lockBudgetMs,
      waitForLock(transaction, 'read'),
      readMember(transaction, userId),
    );
    if (taken.rowCount !== 1) throw new AccessDenied();
    heldLock(transaction, 'read');
    return humanFrom(transaction, followed!, userId);
  }
  recordAuthorizationLock('read', 'acquired', 0, 0);
  heldLock(transaction, 'read');
  return humanFrom(transaction, member.value, userId);
}

export async function lockAndResolvePrincipal<A>(
  transaction: AuthorizationTransaction,
  principal: string | A,
  mode: 'read' | 'write' = 'read',
): Promise<HumanActor | A> {
  if (typeof principal === 'string') return lockAndResolveHuman(transaction, principal, mode);
  await lockAuthorization(transaction, mode);
  return principal;
}

export async function currentMember(transaction: AuthorizationTransaction, actor: HumanActor) {
  const read = async () => {
    const result = await sharedLookup(
      transaction.client,
      `SELECT id, user_id, role FROM ${table(transaction, 'tf_memberships')} WHERE id = $1 AND user_id = $2 AND removed_at IS NULL`,
      ['uuid', 'text'],
      [actor.membershipId, actor.userId],
    );
    const member = membershipSchema.optional().parse(result.rows[0]);
    if (!member) throw new WorkspaceMembershipDenied(actor.userId);
    return member;
  };
  if (!membersStable(transaction)) return read();
  return { ...(await memoizeInTransaction(transaction.client, `member:${actor.membershipId}:${actor.userId}`, read)) };
}

export async function requireTaskInvocation(transaction: AuthorizationTransaction, actor: HumanActor, agentId: string) {
  if (!(await canInvokeAgent(transaction, actor, agentId))) throw new AccessDenied();
}

export async function canAccessTable(
  transaction: AuthorizationTransaction,
  actor: Actor,
  assetId: string,
  permission: TablePermission,
): Promise<boolean> {
  return canAccessAsset(transaction, actor, assetId, permission);
}

export async function tablePersonGrantsInstalled(transaction: AuthorizationTransaction) {
  return relationInstalled(transaction.client, table(transaction, 'tf_table_person_grants'));
}

export async function humanTableGrantPredicate(
  transaction: AuthorizationTransaction,
  expressions: { membershipId: string; assetId: string; permissions: string },
) {
  const { membershipId, assetId, permissions } = expressions;
  const team = `EXISTS (SELECT 1 FROM ${table(transaction, 'tf_member_teams')} mt
    JOIN ${table(transaction, 'tf_grants')} g ON g.team_id = mt.team_id
    WHERE mt.membership_id = ${membershipId} AND g.asset_id = ${assetId} AND g.permission = ANY(${permissions}))`;
  const owned = `EXISTS (SELECT 1 FROM ${table(transaction, 'tf_table_catalog')} cat
    JOIN ${table(transaction, 'tf_grants')} og ON og.asset_id = cat.owning_team_id
    JOIN ${table(transaction, 'tf_member_teams')} omt ON omt.team_id = og.team_id
    WHERE cat.id = ${assetId} AND omt.membership_id = ${membershipId}
      AND og.permission <> 'table.create' AND og.permission = ANY(${permissions}))`;
  const alternatives = [team, owned];
  if (await tablePersonGrantsInstalled(transaction))
    alternatives.push(
      `EXISTS (SELECT 1 FROM ${table(transaction, 'tf_table_person_grants')} pg
    WHERE pg.membership_id = ${membershipId} AND pg.asset_id = ${assetId} AND pg.permission = ANY(${permissions}))`,
      `EXISTS (SELECT 1 FROM ${table(transaction, 'tf_table_catalog')} pcat
    JOIN ${table(transaction, 'tf_table_person_grants')} opg ON opg.asset_id = pcat.owning_team_id
    WHERE pcat.id = ${assetId} AND opg.membership_id = ${membershipId}
      AND opg.permission <> 'table.create' AND opg.permission = ANY(${permissions}))`,
    );
  const installed = await relationInstalled(transaction.client, table(transaction, 'tf_system_tables'));
  if (installed)
    alternatives.push(`('table.row.read'=ANY(${permissions}) AND EXISTS (
    SELECT 1 FROM ${table(transaction, 'tf_system_tables')} directory
    JOIN ${table(transaction, 'tf_memberships')} reader ON reader.id=${membershipId} AND reader.removed_at IS NULL
    WHERE directory.kind='workspace-members' AND directory.table_id=${assetId}))`);
  if (installed)
    alternatives.push(`(${permissions} && ARRAY['table.row.read','table.row.create','table.row.update','table.row.delete'] AND EXISTS (
    SELECT 1 FROM ${table(transaction, 'tf_system_tables')} shared
    JOIN ${table(transaction, 'tf_memberships')} worker ON worker.id=${membershipId} AND worker.removed_at IS NULL
    WHERE shared.kind='tasks' AND shared.table_id=${assetId}))`);
  return `(${alternatives.join(' OR ')})`;
}

function grantTarget(permission: AssetPermission) {
  if (permission.startsWith('github.'))
    return {
      name: 'tf_integration_source_grants',
      column: 'source_id',
      permission,
      people: 'tf_integration_source_person_grants',
    };
  if (permission === 'integration.create')
    return { name: 'tf_integration_creation_grants', column: 'owning_team_id', permission, people: null };
  if (permission.startsWith('integration.'))
    return {
      name: 'tf_integration_grants',
      column: 'integration_id',
      permission: permission.slice('integration.'.length),
      people: 'tf_integration_person_grants',
    };
  return { name: 'tf_grants', column: 'asset_id', permission, people: null };
}

export async function canAccessAsset(
  transaction: AuthorizationTransaction,
  actor: Actor,
  assetId: string,
  permission: AssetPermission,
): Promise<boolean> {
  actor = actorSchema.parse(actor);
  assetId = uuidSchema.parse(assetId);
  if (['table.row.create', 'table.row.update', 'table.row.delete'].includes(permission)) {
    const installed = await relationInstalled(
      transaction.client,
      table(transaction, 'tf_system_package_installations'),
    );
    if (
      installed &&
      (
        await sharedLookup(
          transaction.client,
          `SELECT 1 FROM ${table(transaction, 'tf_system_package_installations')} i,
        LATERAL jsonb_array_elements(i.nodes) node
       WHERE node->>'kind'='table' AND node->>'resourceId'=$1
         AND node->>'state'<>'completed' LIMIT 1`,
          ['text'],
          [assetId],
        )
      ).rowCount
    )
      return false;
  }
  if (
    (permission === 'integration.use' || permission === 'integration.manage') &&
    !(await canAccessAsset(transaction, actor, assetId, 'integration.read'))
  )
    return false;
  switch (actor.kind) {
    case 'human':
      return canMemberAccess(transaction, actor, assetId, permission);
    case 'agent':
      return canAgentAccess(transaction, actor.runId, assetId, permission);
    case 'app':
      return false;
    default:
      return unhandledActor(actor);
  }
}

async function canMemberAccess(
  transaction: AuthorizationTransaction,
  actor: HumanActor,
  assetId: string,
  permission: AssetPermission,
) {
  const member = await currentMember(transaction, actor);
  if (permission.startsWith('table.')) {
    if (member.role === 'admin') return true;
    const predicate = await humanTableGrantPredicate(transaction, {
      membershipId: '$1',
      assetId: '$2',
      permissions: 'ARRAY[$3::text]',
    });
    const result = await sharedLookup(
      transaction.client,
      `SELECT 1 WHERE ${predicate}`,
      ['uuid', 'uuid', 'text'],
      [actor.membershipId, assetId, permission],
    );
    return result.rowCount === 1;
  }
  const target = grantTarget(permission);
  const person = target.people
    ? `SELECT 1 FROM ${table(transaction, target.people)} p WHERE p.membership_id = $1 AND p.${target.column} = $2 AND p.permission = $3 UNION ALL `
    : '';
  const result = await sharedLookup(
    transaction.client,
    `${person}SELECT 1 FROM ${table(transaction, 'tf_member_teams')} mt JOIN ${table(transaction, target.name)} g ON g.team_id = mt.team_id WHERE mt.membership_id = $1 AND g.${target.column} = $2 AND g.permission = $3 LIMIT 1`,
    ['uuid', 'uuid', 'text'],
    [actor.membershipId, assetId, target.permission],
  );
  return Boolean(result.rowCount);
}

export async function requireTablePermission(
  transaction: AuthorizationTransaction,
  actor: Actor,
  assetId: string,
  permission: TablePermission,
) {
  if (!(await canAccessTable(transaction, actor, assetId, permission))) throw new AccessDenied();
}

export async function requireTableCreation(transaction: AuthorizationTransaction, actor: Actor, teamId: string) {
  const team = await transaction.client.query(`SELECT id FROM ${table(transaction, 'tf_teams')} WHERE id = $1`, [
    teamId,
  ]);
  if (!team.rowCount) throw new AccessDenied();
  await requireTablePermission(transaction, actor, teamId, 'table.create');
}

const scopeSchema = z.array(z.strictObject({ assetId: uuidSchema, permissions: z.array(assetPermissionSchema) }));
const runSchema = z.object({
  id: uuidSchema,
  agent_id: uuidSchema,
  activation_id: uuidSchema,
  definition_revision: z.string(),
  kind: z.enum(['delegated', 'scheduled']),
  user_id: z.string().nullable(),
  membership_id: uuidSchema.nullable(),
  scope: scopeSchema,
  status: z.enum(['ready', 'running', 'waiting', 'completed', 'blocked', 'cancelled']),
  task_id: uuidSchema.nullish(),
});

async function agentAuthority(transaction: AuthorizationTransaction, runId: string) {
  const builtIn = await relationInstalled(transaction.client, table(transaction, 'tf_private_tasks'));
  const row = (
    await transaction.client.query(
      `SELECT r.*, a.enabled, ${builtIn ? 'a.built_in,' : 'NULL::text AS built_in,'} v.scope AS activation_scope, COALESCE(l.scope, '[]'::jsonb) AS limit_scope, l.agent_id IS NOT NULL AS has_limits FROM ${table(transaction, 'tf_agent_runs')} r JOIN ${table(transaction, 'tf_agents')} a ON a.id = r.agent_id JOIN ${table(transaction, 'tf_agent_activations')} v ON v.id = r.activation_id AND v.agent_id = r.agent_id AND v.definition_revision = r.definition_revision LEFT JOIN ${table(transaction, 'tf_agent_limits')} l ON l.agent_id = r.agent_id WHERE r.id = $1 AND v.revoked_at IS NULL`,
      [runId],
    )
  ).rows[0];
  const authority = runSchema
    .extend({
      enabled: z.boolean(),
      built_in: z.string().nullable(),
      activation_scope: scopeSchema,
      limit_scope: scopeSchema,
      has_limits: z.boolean(),
    })
    .optional()
    .parse(row);
  if (!authority || !authority.enabled || !['ready', 'running', 'waiting'].includes(authority.status))
    throw new AccessDenied();
  const isBuiltIn = authority.built_in === 'bud';
  if (!isBuiltIn && !authority.has_limits) throw new AccessDenied();
  if (
    !(
      await transaction.client.query(
        `SELECT 1 FROM ${table(transaction, 'tf_agents')} WHERE id = $1 AND (${isBuiltIn ? `built_in = 'bud'` : 'saved_revision IS NOT NULL'}) AND deleted_at IS NULL`,
        [authority.agent_id],
      )
    ).rowCount
  )
    throw new AccessDenied();
  if (authority.kind !== 'delegated' || !authority.user_id || !authority.membership_id) throw new AccessDenied();
  const owner: HumanActor = { kind: 'human', userId: authority.user_id, membershipId: authority.membership_id };
  await currentMember(transaction, owner);
  if (!isBuiltIn) await requireAgentRunInvocation(transaction, owner, authority.agent_id, runId);
  return { authority, owner };
}

export async function requireCurrentActor(transaction: AuthorizationTransaction, actor: Actor) {
  switch (actor.kind) {
    case 'human':
      await currentMember(transaction, actor);
      return;
    case 'agent':
      await agentAuthority(transaction, actor.runId);
      return;
    case 'app':
      throw new AccessDenied();
    default:
      unhandledActor(actor);
  }
}

export async function agentRunOwner(transaction: AuthorizationTransaction, runId: string): Promise<HumanActor> {
  return (await agentAuthority(transaction, runId)).owner;
}

export async function queryHumanContext(
  transaction: AuthorizationTransaction,
  actor: Actor,
): Promise<HumanActor | null> {
  switch (actor.kind) {
    case 'human':
      await currentMember(transaction, actor);
      return actor;
    case 'agent':
      return (await agentAuthority(transaction, actor.runId)).owner;
    case 'app':
      return null;
    default:
      return unhandledActor(actor);
  }
}

export async function resolveActor(transaction: AuthorizationTransaction, principal: string | Actor): Promise<Actor> {
  if (typeof principal === 'string') return resolveHuman(transaction, principal);
  const actor = actorSchema.parse(principal);
  await requireCurrentActor(transaction, actor);
  return actor;
}

export async function lockAndResolveActor(
  transaction: AuthorizationTransaction,
  principal: string | Actor,
  mode: 'read' | 'write' = 'read',
): Promise<Actor> {
  if (typeof principal === 'string') return lockAndResolveHuman(transaction, principal, mode);
  await lockAuthorization(transaction, mode);
  return resolveActor(transaction, principal);
}

export async function requirePersistedIssueCall(
  transaction: AuthorizationTransaction,
  actor: Actor,
  input: { requestId: string; integrationId: string; sourceId: string; issueNumber: number },
) {
  actor = actorSchema.parse(actor);
  switch (actor.kind) {
    case 'human':
      return;
    case 'agent':
      break;
    case 'app':
      throw new AccessDenied();
    default:
      unhandledActor(actor);
  }
  await transaction.client.query(`SELECT id FROM ${table(transaction, 'tf_agent_runs')} WHERE id = $1 FOR UPDATE`, [
    actor.runId,
  ]);
  const { authority } = await agentAuthority(transaction, actor.runId);
  const call = {
    tool: 'github.issue.read',
    integrationId: uuidSchema.parse(input.integrationId),
    sourceId: uuidSchema.parse(input.sourceId),
    issueNumber: input.issueNumber,
  };
  const result = await transaction.client.query(
    `SELECT 1 FROM ${table(transaction, 'tf_agent_tool_calls')} c
    JOIN ${table(transaction, 'tf_agent_definitions')} d ON d.agent_id = $4 AND d.revision = $5
    WHERE c.id = $1 AND c.run_id = $2 AND c.call = $3::jsonb AND c.status IN ('pending', 'waiting', 'completed')
      AND d.definition->'tools' ? 'github.issue.read'
      AND NOT EXISTS (SELECT 1 FROM ${table(transaction, 'tf_agent_tool_calls')} predecessor WHERE predecessor.run_id = c.run_id AND predecessor.sequence < c.sequence AND predecessor.status <> 'completed')`,
    [input.requestId, actor.runId, JSON.stringify(call), authority.agent_id, authority.definition_revision],
  );
  if (!result.rowCount) throw new AccessDenied();
}

async function canAgentAccess(
  transaction: AuthorizationTransaction,
  runId: string,
  assetId: string,
  permission: AssetPermission,
) {
  const { authority, owner } = await agentAuthority(transaction, runId);
  const permits = (scope: z.infer<typeof scopeSchema>) =>
    scope.some(entry => entry.assetId === assetId && entry.permissions.includes(permission));
  if (![authority.scope, authority.activation_scope, authority.limit_scope].every(permits)) return false;
  return canUseAgentEnrollment(transaction, owner, authority.agent_id, assetId, permission, authority.activation_id);
}

export async function canUseAgentEnrollment(
  transaction: AuthorizationTransaction,
  owner: HumanActor,
  agentId: string,
  assetId: string,
  permission: AssetPermission,
  activationId?: string,
) {
  const target = grantTarget(permission);
  const owned =
    target.name === 'tf_grants' && permission.startsWith('table.') && permission !== 'table.create'
      ? ` OR g.asset_id = (SELECT owning_team_id FROM ${table(transaction, 'tf_table_catalog')} WHERE id = $2)`
      : '';
  const grant = await transaction.client.query(
    `SELECT 1 FROM ${table(transaction, 'tf_agent_teams')} t JOIN ${table(transaction, target.name)} g ON g.team_id = t.team_id WHERE t.agent_id = $1 AND (g.${target.column} = $2${owned}) AND g.permission = $3 LIMIT 1`,
    [agentId, assetId, target.permission],
  );
  if (!grant.rowCount) {
    if (!permission.startsWith('table.') || !activationId) return false;
    const admin = await transaction.client.query(
      `SELECT 1 FROM ${table(transaction, 'tf_agent_teams')} enrolled
       JOIN ${table(transaction, 'tf_teams')} team ON team.id=enrolled.team_id AND team.name='_admin'
       JOIN ${table(transaction, 'tf_agent_activations')} activation ON activation.agent_id=enrolled.agent_id
       JOIN ${table(transaction, 'tf_memberships')} activator
         ON activator.id::text=to_jsonb(activation)->>'activated_by_membership_id'
       WHERE enrolled.agent_id=$1 AND activation.id=$2 AND activation.revoked_at IS NULL
         AND activator.role='admin' AND activator.removed_at IS NULL`,
      [agentId, activationId],
    );
    if (!admin.rowCount) return false;
  }
  return canAccessAsset(transaction, owner, assetId, permission);
}
