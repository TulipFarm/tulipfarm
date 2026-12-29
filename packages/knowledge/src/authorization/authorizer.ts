import { z } from 'zod';
import {
  AccessDenied,
  type Actor,
  actorSchema,
  type AuthorizationTransaction,
  currentMember,
  denyMcpEgress,
  type HumanActor,
  KnowledgeAuthorizationUnavailable,
  type KnowledgeSourceCheck,
  SourceAuthorizationUnavailable,
  lockAndResolvePrincipal,
  protectedSourceClosure,
  remoteSourceCheck,
  remoteSourceCheckDeadline,
  remoteSourceCheckKey,
  requireNoMcpDerived,
  requirePersonalMemorySource,
  requireProtectedSource,
  sourceDependenciesSchema,
  type SourceDependency,
  uuidSchema,
} from '@tulipfarm/access';
import { requireReadableFile } from '@tulipfarm/files';
import { qualified } from '@tulipfarm/workspace-storage/runtime';
import { requireAccess, type AccessDecision, type Authorizer } from '@tulipfarm/memory-core/ports/authorizer';
import { KnowledgeError, originalSchema } from '../internal/contracts.ts';
import type { ExternalSource, KnowledgeDocument, KnowledgeOptions } from '../internal/store.ts';
import type { approvedDependencies } from './approval.ts';
import { requireConversationReader, requireConversationRevision } from './conversation.ts';
import { relationInstalled, sharedLookup } from '@tulipfarm/workspace-storage/transaction-reads';

type Transaction = AuthorizationTransaction & { workspaceId: string; commonVersion: number };
type Dependency = Extract<SourceDependency, { kind: 'knowledge-document' }>;
type ExternalAuthority = Pick<KnowledgeOptions, 'requireExternalSource' | 'requireExternalProof' | 'renewal'>;
type Checks = {
  source: { input: { value: ExternalSource | undefined; writing: boolean }; value: ExternalSource };
  dependencies: {
    input: { original: z.infer<typeof originalSchema>; sources: SourceDependency[] };
    value: SourceDependency[];
  };
  observation: { input: { sources: SourceDependency[]; conversation: boolean; documentId: string }; value: void };
  protectedSource: { input: SourceDependency; value: void };
  file: { input: string; value: Awaited<ReturnType<typeof requireReadableFile>> };
  member: { input: undefined; value: Awaited<ReturnType<typeof currentMember>> };
  task: { input: string; value: void };
  conversation: { input: { revisionId: string; writing: boolean }; value: void };
  proof: { input: { document: KnowledgeDocument; source: ExternalSource }; value: void };
  tenant: { input: string; value: void };
  binding: { input: { document: KnowledgeDocument; source: ExternalSource; dependency: Dependency }; value: void };
};

async function decision<Value>(operation: () => Value | Promise<Value>): Promise<AccessDecision<Value>> {
  try {
    return { kind: 'allowed', value: await operation() };
  } catch (error) {
    if (error instanceof AccessDenied || error instanceof KnowledgeError) return { kind: 'denied', error };
    throw error;
  }
}

export const knowledgeEgressPolicy = { deny: denyMcpEgress };

export function authorizeKnowledgeDocument(value: KnowledgeDocument | undefined) {
  return decision(() => {
    if (!value || value.tombstoned_at) throw new AccessDenied();
    return value;
  });
}

export function admitKnowledgePrincipal(
  tx: AuthorizationTransaction,
  actorInput: Actor | string,
  mode: 'read' | 'write',
) {
  return decision(async () => {
    const actor = await lockAndResolvePrincipal(
      tx,
      typeof actorInput === 'string' ? actorInput : actorSchema.parse(actorInput),
      mode,
    );
    if (actor.kind !== 'human') throw new AccessDenied();
    await currentMember(tx, actor);
    return actor;
  });
}

export async function requireTaskRun(tx: AuthorizationTransaction, actor: HumanActor, runId: string) {
  const runs = qualified(tx.schema, 'tf_agent_task_runs');
  if (!(await relationInstalled(tx.client, runs))) throw new AccessDenied();
  const bound = await tx.client.query(
    `SELECT 1 FROM ${runs} b JOIN ${qualified(tx.schema, 'tf_agent_tasks')} t ON t.id=b.task_id AND t.generation=b.generation
    WHERE b.run_id=$1 AND t.owner_membership_id=$2 AND t.owner_user_id=$3`,
    [uuidSchema.parse(runId), actor.membershipId, actor.userId],
  );
  if (!bound.rowCount) throw new AccessDenied();
}

export async function hasLapsedProof(tx: AuthorizationTransaction, actor: HumanActor, documentId: string) {
  const table = (name: string) => qualified(tx.schema, `tf_knowledge_${name}`);
  const lapsed = await tx.client.query(
    `SELECT 1 FROM ${table('access_proofs')} a JOIN ${table('documents')} d ON d.id=a.document_id
      JOIN ${table('sources')} s ON s.id=d.source_id AND s.access_epoch=a.access_epoch
      WHERE a.document_id=$1 AND a.membership_id=$2 AND a.expires_at<=clock_timestamp()`,
    [documentId, actor.membershipId],
  );
  return !!lapsed.rowCount;
}

export function createKnowledgeAuthorizer(
  tx: Transaction,
  actor: HumanActor,
  external: ExternalAuthority = {},
): Authorizer<Checks> {
  const { requireExternalSource, requireExternalProof, renewal } = external;
  async function requireLiveProof(doc: KnowledgeDocument, origin: ExternalSource) {
    if (requireExternalProof) await requireExternalProof(tx, actor, doc.id);
    const proof = await tx.client.query(
      `SELECT 1 FROM ${qualified(tx.schema, 'tf_knowledge_access_proofs')}
      WHERE document_id=$1 AND membership_id=$2 AND access_epoch=$3
        AND acl_checked_at<=clock_timestamp() AND membership_checked_at<=clock_timestamp()
        AND expires_at>clock_timestamp()`,
      [doc.id, actor.membershipId, origin.access_epoch],
    );
    if (!proof.rowCount) throw new KnowledgeError('permission-expired');
  }
  async function deferLapsedProof(doc: KnowledgeDocument, origin: ExternalSource) {
    if (!renewal) return false;
    if (!(await hasLapsedProof(tx, actor, doc.id))) return false;
    const { workspaceId } = tx;
    try {
      const check = remoteSourceCheck(
        remoteSourceCheckKey(['knowledge-access', workspaceId, actor.membershipId, doc.id, origin.access_epoch]),
        () => renewal.require({ workspaceId, actor, documentId: doc.id, deadlineAt: remoteSourceCheckDeadline() }),
        { concurrent: true },
      );
      return check === 'deferred';
    } catch (error) {
      if (error instanceof SourceAuthorizationUnavailable) throw new KnowledgeAuthorizationUnavailable();
      throw error;
    }
  }
  const handlers: { [Check in keyof Checks]: (input: Checks[Check]['input']) => Promise<Checks[Check]['value']> } = {
    async source({ value, writing }) {
      if (!value || ['removed', 'disconnected'].includes(value.state)) throw new AccessDenied();
      if (
        value.provider !== 'conversation' &&
        (writing || !['google', 'slack', 'github', 'confluence', 'jira'].includes(value.provider)) &&
        value.owner_membership_id !== actor.membershipId
      )
        throw new AccessDenied();
      if (writing && value.state !== 'active') throw new KnowledgeError('conflict');
      if (value.provider === 'conversation') await requireConversationReader(tx, actor, value.id);
      else if (value.provider !== 'note' && value.provider !== 'file') {
        if (!requireExternalSource) throw new KnowledgeError('adapter-required');
        await requireExternalSource(tx, actor, value);
      }
      return value;
    },
    async dependencies(revision) {
      if (revision.original.kind === 'file') {
        const file = await requireReadableFile(tx, actor, revision.original.fileId);
        if (file.sha256 !== revision.original.sha256 || file.size !== revision.original.bytes) throw new AccessDenied();
      }
      return protectedSourceClosure(tx, revision.sources);
    },
    async observation({ sources, conversation, documentId }) {
      await requireNoMcpDerived(tx, sources);
      const closure = await protectedSourceClosure(tx, sources);
      if (
        !conversation &&
        closure.some(item =>
          ['github-personal', 'personal-memory', 'private-task', 'private-conversation', 'knowledge-document'].includes(
            item.kind,
          ),
        )
      )
        throw new AccessDenied();
      if (conversation && closure.some(item => item.kind === 'knowledge-document' && item.documentId === documentId))
        throw new AccessDenied();
    },
    protectedSource: source =>
      source.kind === 'personal-memory'
        ? requirePersonalMemorySource(tx, actor, source)
        : requireProtectedSource(tx, actor, source),
    file: fileId => requireReadableFile(tx, actor, fileId),
    member: () => currentMember(tx, actor),
    task: runId => requireTaskRun(tx, actor, runId),
    conversation: ({ revisionId, writing }) => requireConversationRevision(tx, actor, revisionId, writing),
    async proof({ document: doc, source: origin }) {
      if (origin.provider === 'note' || origin.provider === 'file') return;
      if (origin.provider === 'conversation') {
        if (!doc.observed_revision_id) throw new AccessDenied();
        await requireConversationRevision(tx, actor, doc.observed_revision_id);
        return;
      }
      try {
        await requireLiveProof(doc, origin);
      } catch (error) {
        if (!(error instanceof KnowledgeError) || error.code !== 'permission-expired') throw error;
        if (!(await deferLapsedProof(doc, origin))) throw error;
      }
    },
    async tenant(tenantId) {
      if (tenantId !== tx.workspaceId) throw new AccessDenied();
    },
    async binding({ document: doc, source: origin, dependency }) {
      if (origin.id !== dependency.sourceId || origin.access_epoch !== dependency.accessEpoch) throw new AccessDenied();
      if (doc.observed_revision_id !== dependency.revisionId || doc.lexical_publication_id !== dependency.publicationId)
        throw new KnowledgeError('superseded');
    },
  };
  return {
    decide: (check, input) => decision(() => handlers[check](input)),
  };
}

export function bindKnowledgeAuthorization<X extends Transaction>(
  tx: X,
  eligible: (tx: Transaction, actor: HumanActor, dependency: Dependency) => Promise<unknown>,
  approve?: typeof approvedDependencies,
): X {
  const bound: X = { ...tx };
  bound.knowledgeSourceDependencies = async dependency => {
    if (dependency.workspaceId !== tx.workspaceId) throw new AccessDenied();
    const table = (name: string) => qualified(tx.schema, `tf_knowledge_${name}`);
    const row = (
      await sharedLookup(
        tx.client,
        `SELECT r.sources FROM ${table('revisions')} r
        JOIN ${table('documents')} d ON d.id=r.document_id
        JOIN ${table('publications')} p ON p.document_id=d.id AND p.revision_id=r.id
        WHERE r.id=$1 AND d.id=$2 AND d.source_id=$3 AND p.id=$4`,
        ['uuid', 'uuid', 'uuid', 'uuid'],
        [dependency.revisionId, dependency.documentId, dependency.sourceId, dependency.publicationId],
      )
    ).rows[0];
    if (!row) throw new AccessDenied();
    return sourceDependenciesSchema.parse(row.sources);
  };
  const requireKnowledgeSource: KnowledgeSourceCheck = async (actor, dependency, context) => {
    const authorizer = createKnowledgeAuthorizer(bound, actor);
    requireAccess(await authorizer.decide('member', undefined));
    if (context.runId) requireAccess(await authorizer.decide('task', context.runId));
    try {
      await eligible(bound, actor, dependency);
    } catch (error) {
      if (error instanceof KnowledgeError) throw Object.assign(new AccessDenied(), { cause: error });
      throw error;
    }
  };
  if (approve) requireKnowledgeSource.approved = (actor, sources) => approve(tx, actor, sources);
  bound.requireKnowledgeSource = requireKnowledgeSource;
  return bound;
}

export async function selectedKnowledgeReaders(
  tx: Transaction,
  actor: HumanActor,
  providers: { slack: boolean; github: boolean; atlassian: boolean },
) {
  const table = (name: string) => qualified(tx.schema, `tf_knowledge_${name}`);
  const slack =
    providers.slack &&
    !!(
      await tx.client.query(`SELECT 1 FROM ${table('slack_members')} WHERE membership_id=$1 LIMIT 1`, [
        actor.membershipId,
      ])
    ).rowCount;
  const github =
    providers.github &&
    !!(
      await tx.client.query(`SELECT 1 FROM ${table('github_members')} WHERE membership_id=$1 LIMIT 1`, [
        actor.membershipId,
      ])
    ).rowCount;
  const atlassian =
    providers.atlassian &&
    !!(
      await tx.client.query(`SELECT 1 FROM ${table('atlassian_members')} WHERE membership_id=$1 LIMIT 1`, [
        actor.membershipId,
      ])
    ).rowCount;
  return { slack, github, atlassian };
}
