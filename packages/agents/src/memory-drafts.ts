import type { HumanActor } from '@tulipfarm/access';
import {
  forgetOwnPersonalMemory,
  MemoryFileNotFound,
  PersonalMemoryConflict,
  PersonalMemoryRejected,
  PersonalMemoryUnavailable,
  readPersonalMemory,
  replaceOwnPersonalMemory,
} from '@tulipfarm/conversations/personal-memory';
import { ZodError } from 'zod';
import { AgentError } from './saved-contracts.ts';
import type { DraftOutcome, MemoryProposal } from './draft-contracts.ts';
import { relation, type AgentTransaction } from './store.ts';

export async function requireMemoryChat(tx: AgentTransaction, actor: HumanActor, chatId: string) {
  if (
    !(
      await tx.client.query(
        `SELECT 1 FROM ${relation(tx, 'tf_conversations')} c WHERE c.id=$1 AND c.kind='private' AND c.owner_user_id=$2 AND c.owner_membership_id=$3 AND c.project_id IS NULL AND NOT EXISTS (SELECT 1 FROM ${relation(tx, 'tf_slack_dm_roots')} WHERE conversation_id=c.id) AND NOT EXISTS (SELECT 1 FROM ${relation(tx, 'tf_slack_default_turns')} WHERE conversation_id=c.id)`,
        [chatId, actor.userId, actor.membershipId],
      )
    ).rowCount
  )
    throw new AgentError('memory-unavailable', 409);
}

export async function memoryStale(tx: AgentTransaction, actor: HumanActor, proposal: MemoryProposal) {
  if (proposal.input.operation === 'restore') return true;
  try {
    return (await readPersonalMemory(tx, actor)).revision !== proposal.input.expectedRevision;
  } catch (error) {
    throw memoryError(error);
  }
}

export async function applyMemory(
  tx: AgentTransaction,
  actor: HumanActor,
  proposal: MemoryProposal,
): Promise<DraftOutcome> {
  const { input } = proposal;
  if ((input.operation === 'forget' && !input.forgotten) || input.operation === 'restore')
    throw new AgentError('draft-stale');
  try {
    const saved =
      input.operation === 'forget'
        ? await forgetOwnPersonalMemory(tx, actor, input.expectedRevision, input.forgotten)
        : await replaceOwnPersonalMemory(tx, actor, input.content, input.expectedRevision);
    return { kind: 'memory', operation: input.operation, revision: saved.revision };
  } catch (error) {
    throw memoryError(error);
  }
}

export function memoryError(error: unknown) {
  if (error instanceof PersonalMemoryConflict) return new AgentError('draft-stale');
  if (error instanceof PersonalMemoryUnavailable) return new AgentError('memory-service-unavailable', 503);
  if (error instanceof PersonalMemoryRejected) return new AgentError('memory-rejected');
  if (error instanceof MemoryFileNotFound) return new AgentError('memory-file-not-found', 404);
  if (error instanceof ZodError) return new AgentError('memory-invalid', 400);
  return error;
}
