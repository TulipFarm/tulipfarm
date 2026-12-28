import { z } from 'zod';
import { commonCompatibility, qualified } from '@tulipfarm/workspace-storage/runtime';
import { deferRemoteSourceChecks, flushDeferredRemoteSourceChecks, lockAndResolveHuman } from '@tulipfarm/access';
import {
  AccessDenied,
  SourceAuthorizationUnavailable,
  uuidSchema,
  type HumanActor,
} from '../authorization/contracts.ts';
import { hasLapsedProof } from '../authorization/authorizer.ts';
import type { KnowledgeRuntime } from '../storage-ports.ts';
import { citationSchema, KnowledgeError } from './contracts.ts';
import { logSyncFailure } from './provider-common.ts';

export type KnowledgeAccessOutcome = 'renewed' | 'denied' | 'unavailable';
export type KnowledgeAccessRequest = {
  workspaceId: string;
  actor: HumanActor;
  documentIds: readonly string[];
  deadlineAt?: number;
  signal?: AbortSignal;
};
type RenewAccess = (
  workspaceId: string,
  actor: HumanActor,
  sourceId: string,
  target: { documentId: string; key: string },
) => Promise<boolean>;
export type KnowledgeAccessProviders = Partial<
  Record<'google' | 'slack' | 'github' | 'atlassian', { renewAccess: RenewAccess }>
>;
type KnowledgeReads = {
  evidence: (workspaceId: string, userId: string, value: unknown) => Promise<unknown>;
  original: (workspaceId: string, userId: string, documentId: string, revisionId: string) => Promise<unknown>;
};
type Target = { documentId: string; sourceId: string; provider: keyof KnowledgeAccessProviders; key: string };

export const knowledgeAccessRenewalLimits = {
  concurrent: 8,
  attempts: 3,
  milliseconds: 10_000,
  retryMilliseconds: 20_000,
  remembered: 2000,
} as const;

const families = {
  google: 'google',
  slack: 'slack',
  github: 'github',
  confluence: 'atlassian',
  jira: 'atlassian',
} as const;
const targetSql = {
  google: { from: 'documents', document: 'id', key: 'native_id' },
  slack: { from: 'slack_items', document: 'document_id', key: 'conversation_id' },
  github: { from: 'github_items', document: 'document_id', key: 'repository_id' },
  atlassian: { from: 'atlassian_items', document: 'document_id', key: 'native_id' },
} as const;

export async function settleKnowledgeAccess(check: () => Promise<boolean>, denied: (error: unknown) => boolean) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await check();
    } catch (error) {
      if (error instanceof SourceAuthorizationUnavailable) throw error;
      if (error instanceof KnowledgeError && ['superseded', 'permission-expired'].includes(error.code)) {
        if (attempt < knowledgeAccessRenewalLimits.attempts) continue;
        throw error;
      }
      if (error instanceof AccessDenied || error instanceof KnowledgeError || denied(error)) return false;
      throw error;
    }
  }
}

export function abortingDeferredChecks<T extends KnowledgeRuntime>(runtime: T): T {
  return {
    ...runtime,
    transaction: (workspaceId, compatibility, operation) =>
      runtime.transaction(workspaceId, compatibility, async tx => {
        try {
          return await operation(tx);
        } finally {
          flushDeferredRemoteSourceChecks();
        }
      }),
  };
}

export function renewingRuntime<T extends KnowledgeRuntime>(runtime: T): T {
  const aborting = abortingDeferredChecks(runtime);
  return {
    ...aborting,
    transaction: (workspaceId, compatibility, operation) =>
      deferRemoteSourceChecks(() => aborting.transaction(workspaceId, compatibility, operation)),
  };
}

function retryAfter(error: unknown) {
  if (!(error instanceof Error) || !('code' in error) || error.code !== 'rate-limited') return undefined;
  return 'retryAfterMs' in error && typeof error.retryAfterMs === 'number' ? error.retryAfterMs : 0;
}

async function within<T>(operation: Promise<T>, deadlineAt: number, signal: AbortSignal | undefined) {
  let stop = () => {};
  const stopped = new Promise<undefined>(resolve => {
    const timer = setTimeout(() => resolve(undefined), Math.max(0, deadlineAt - Date.now()));
    const abort = () => resolve(undefined);
    signal?.addEventListener('abort', abort, { once: true });
    if (signal?.aborted) abort();
    stop = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', abort);
    };
  });
  try {
    return await Promise.race([operation, stopped]);
  } finally {
    stop();
  }
}

export function createKnowledgeAccessRenewal({
  runtime,
  providers = () => ({}),
}: {
  runtime: KnowledgeRuntime;
  providers?: () => KnowledgeAccessProviders;
}) {
  const running = new Map<string, Promise<KnowledgeAccessOutcome>>();
  const blocked = new Map<string, number>();

  function block(key: string, milliseconds: number) {
    const now = Date.now();
    if (blocked.size >= knowledgeAccessRenewalLimits.remembered)
      for (const [id, until] of blocked) if (until <= now) blocked.delete(id);
    if (blocked.size >= knowledgeAccessRenewalLimits.remembered) {
      const oldest = blocked.keys().next().value;
      if (oldest !== undefined) blocked.delete(oldest);
    }
    blocked.set(key, now + milliseconds);
  }
  const isBlocked = (key: string) => (blocked.get(key) ?? 0) > Date.now();

  async function locate(workspaceId: string, documentIds: string[]) {
    return runtime.transaction(workspaceId, commonCompatibility, async tx => {
      const table = (name: string) => qualified(tx.schema, `tf_knowledge_${name}`);
      const documents = z.array(z.object({ id: uuidSchema, source_id: uuidSchema, provider: z.string() })).parse(
        (
          await tx.client.query(
            `SELECT d.id,d.source_id,s.provider FROM ${table('documents')} d JOIN ${table('sources')} s ON s.id=d.source_id
              WHERE d.id=ANY($1::uuid[]) AND d.tombstoned_at IS NULL`,
            [documentIds],
          )
        ).rows,
      );
      const targets = new Map<string, Target>();
      for (const family of new Set(Object.values(families))) {
        const owned = documents.filter(row => families[row.provider as keyof typeof families] === family);
        if (!owned.length) continue;
        const { from, document, key } = targetSql[family];
        const rows = z
          .array(z.object({ document_id: uuidSchema, source_id: uuidSchema, key: z.string() }))
          .parse(
            (
              await tx.client.query(
                `SELECT ${document} AS document_id,source_id,${key} AS key FROM ${table(from)} WHERE ${document}=ANY($1::uuid[])`,
                [owned.map(row => row.id)],
              )
            ).rows,
          );
        for (const row of rows)
          targets.set(row.document_id, {
            documentId: row.document_id,
            sourceId: row.source_id,
            provider: family,
            key: row.key,
          });
      }
      return targets;
    });
  }

  async function check(workspaceId: string, actor: HumanActor, target: Target): Promise<KnowledgeAccessOutcome> {
    const provider = providers()[target.provider];
    if (!provider) return 'unavailable';
    const source = JSON.stringify([workspaceId, actor.membershipId, target.sourceId]);
    const key = JSON.stringify([workspaceId, actor.membershipId, target.sourceId, target.key]);
    if (isBlocked(source) || isBlocked(key)) return 'unavailable';
    const existing = running.get(key);
    if (existing) return existing;
    const operation = (async () => {
      try {
        return (await provider.renewAccess(workspaceId, actor, target.sourceId, target)) ? 'renewed' : 'denied';
      } catch (error) {
        logSyncFailure(target.provider, 'access', error);
        const wait = retryAfter(error);
        block(wait === undefined ? key : source, Math.max(wait ?? 0, knowledgeAccessRenewalLimits.retryMilliseconds));
        return 'unavailable';
      } finally {
        running.delete(key);
      }
    })();
    running.set(key, operation);
    return operation;
  }

  async function renew({
    workspaceId,
    actor,
    documentIds,
    deadlineAt = Date.now() + knowledgeAccessRenewalLimits.milliseconds,
    signal,
  }: KnowledgeAccessRequest): Promise<Map<string, KnowledgeAccessOutcome>> {
    const ids = [...new Set(documentIds)];
    const outcomes = new Map<string, KnowledgeAccessOutcome>(ids.map(id => [id, 'unavailable']));
    if (!ids.length || signal?.aborted || Date.now() >= deadlineAt) return outcomes;
    const targets = await within(locate(workspaceId, ids), deadlineAt, signal);
    if (!targets) return outcomes;
    const queue = ids.values();
    await Promise.all(
      Array.from({ length: Math.min(knowledgeAccessRenewalLimits.concurrent, ids.length) }, async () => {
        for (const id of queue) {
          const target = targets.get(id);
          if (!target) {
            outcomes.set(id, 'denied');
            continue;
          }
          if (signal?.aborted || Date.now() >= deadlineAt) continue;
          outcomes.set(id, (await within(check(workspaceId, actor, target), deadlineAt, signal)) ?? 'unavailable');
        }
      }),
    );
    return outcomes;
  }

  async function require(input: Omit<KnowledgeAccessRequest, 'documentIds'> & { documentId: string }) {
    const { documentId, ...request } = input;
    const outcome = (await renew({ ...request, documentIds: [documentId] })).get(documentId);
    if (outcome === 'denied') throw new AccessDenied();
    if (outcome !== 'renewed') throw new SourceAuthorizationUnavailable();
  }

  function renewingReads<T extends KnowledgeReads>(service: T): T {
    async function read<R>(workspaceId: string, userId: string, documentId: string, operation: () => Promise<R>) {
      try {
        return await operation();
      } catch (error) {
        if (!(error instanceof KnowledgeError) || error.code !== 'permission-expired') throw error;
        const actor = await runtime.transaction(workspaceId, commonCompatibility, async tx => {
          const human = await lockAndResolveHuman(tx, userId);
          return (await hasLapsedProof(tx, human, documentId)) ? human : undefined;
        });
        if (!actor) throw error;
        await require({ workspaceId, actor, documentId });
        return operation();
      }
    }
    return {
      ...service,
      evidence: (workspaceId, userId, value) =>
        read(workspaceId, userId, citationSchema.parse(value).documentId, () =>
          service.evidence(workspaceId, userId, value),
        ),
      original: (workspaceId, userId, documentId, revisionId) =>
        read(workspaceId, userId, documentId, () => service.original(workspaceId, userId, documentId, revisionId)),
    };
  }

  const attach = (services: KnowledgeAccessProviders) => {
    providers = () => services;
  };

  return { renew, require, renewingReads, attach };
}
export type KnowledgeAccessRenewal = ReturnType<typeof createKnowledgeAccessRenewal>;
