import { z } from 'zod';
import { qualified } from '@tulipfarm/workspace-storage/runtime';
import type { AuthorizationTransaction } from '@tulipfarm/access';
import { KnowledgeParseError } from '../parser.ts';

export type KnowledgeProcessOptions = { signal?: AbortSignal };

export const stoppedBy = (signal: AbortSignal | undefined, error: unknown) =>
  signal?.aborted === true && (error === signal.reason || error instanceof KnowledgeParseError);

export async function requeueStoppedSource(
  tx: AuthorizationTransaction,
  provider: 'google' | 'slack' | 'atlassian',
  work: { sourceId: string; generation: number },
  token: string,
): Promise<{ disposition: 'retry' | 'stale' }> {
  const released = await tx.client.query(
    `UPDATE ${qualified(tx.schema, `tf_knowledge_${provider}_sources`)} SET generation=generation+1,lease_token=NULL,lease_until=NULL,sync_state='queued',next_attempt_at=clock_timestamp() WHERE source_id=$1 AND generation=$2 AND lease_token=$3`,
    [z.uuid().parse(work.sourceId), work.generation, token],
  );
  return { disposition: released.rowCount ? 'retry' : 'stale' };
}
