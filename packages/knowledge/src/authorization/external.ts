import { z } from 'zod';
import { AccessDenied, type AuthorizationTransaction, type HumanActor } from '@tulipfarm/access';
import { qualified } from '@tulipfarm/workspace-storage/runtime';
import { KnowledgeError } from '../internal/contracts.ts';
import type { ExternalSource } from '../internal/store.ts';
import { approvedDependencies } from './approval.ts';
import { relationInstalled } from '@tulipfarm/workspace-storage/transaction-reads';

type Authority = {
  requireExternalSource: (tx: AuthorizationTransaction, actor: HumanActor, source: ExternalSource) => Promise<void>;
  requireExternalProof: (tx: AuthorizationTransaction, actor: HumanActor, documentId: string) => Promise<void>;
};

export const externalFamilies = {
  google: 'google',
  slack: 'slack',
  github: 'github',
  confluence: 'atlassian',
  jira: 'atlassian',
} as const;
async function installed(tx: AuthorizationTransaction, name: string) {
  return await relationInstalled(tx.client, qualified(tx.schema, name));
}

export function sqlExternalAuthority(): Authority & { approve: typeof approvedDependencies } {
  return {
    approve: approvedDependencies,
    async requireExternalSource(tx, actor, source) {
      const family = externalFamilies[source.provider as keyof typeof externalFamilies];
      const name = family && `tf_knowledge_${family}_readers`;
      if (!name || !(await installed(tx, name))) throw new AccessDenied();
      if (
        !(
          await tx.client.query(
            `SELECT 1 FROM ${qualified(tx.schema, name)} WHERE source_id=$1 AND membership_id=$2 AND user_id=$3`,
            [source.id, actor.membershipId, actor.userId],
          )
        ).rowCount
      )
        throw new AccessDenied();
    },
    async requireExternalProof(tx, actor, documentId) {
      const row = z
        .object({ provider: z.string() })
        .optional()
        .parse(
          (
            await tx.client.query(
              `SELECT s.provider FROM ${qualified(tx.schema, 'tf_knowledge_documents')} d
        JOIN ${qualified(tx.schema, 'tf_knowledge_sources')} s ON s.id=d.source_id WHERE d.id=$1`,
              [documentId],
            )
          ).rows[0],
        );
      const family = row && externalFamilies[row.provider as keyof typeof externalFamilies];
      const name = family && `tf_knowledge_${family}_eligible`;
      if (!name || !(await installed(tx, name))) throw new KnowledgeError('permission-expired');
      if (
        !(
          await tx.client.query(
            `SELECT 1 FROM ${qualified(tx.schema, name)} WHERE document_id=$1 AND membership_id=$2 AND user_id=$3`,
            [documentId, actor.membershipId, actor.userId],
          )
        ).rowCount
      )
        throw new KnowledgeError('permission-expired');
    },
  };
}

export function externalAuthority(
  adapters: Partial<Record<'google' | 'slack' | 'github' | 'confluence' | 'jira', { authority: Authority }>>,
) {
  const entries = Object.entries(adapters).flatMap(([provider, adapter]) =>
    adapter ? [[provider, adapter.authority] as const] : [],
  );
  const fallback = sqlExternalAuthority();
  if (!entries.length) return fallback;
  const owners = new Map<string, Authority>(entries);
  return {
    async requireExternalSource(tx: AuthorizationTransaction, actor: HumanActor, source: ExternalSource) {
      const owner = owners.get(source.provider);
      if (!owner) return fallback.requireExternalSource(tx, actor, source);
      await owner.requireExternalSource(tx, actor, source);
    },
    async requireExternalProof(tx: AuthorizationTransaction, actor: HumanActor, documentId: string) {
      const row = z
        .object({ provider: z.string() })
        .optional()
        .parse(
          (
            await tx.client.query(
              `SELECT s.provider FROM ${qualified(tx.schema, 'tf_knowledge_documents')} d
        JOIN ${qualified(tx.schema, 'tf_knowledge_sources')} s ON s.id=d.source_id WHERE d.id=$1`,
              [documentId],
            )
          ).rows[0],
        );
      const owner = row && owners.get(row.provider);
      if (!owner) return fallback.requireExternalProof(tx, actor, documentId);
      await owner.requireExternalProof(tx, actor, documentId);
    },
  };
}
