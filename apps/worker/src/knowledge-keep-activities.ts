import { ApplicationFailure } from '@temporalio/common';
import { Context } from '@temporalio/activity';
import { z } from 'zod';
import { knowledgeKeepFailures } from './knowledge-keep-failures.ts';
import { KnowledgeKeepUnavailable, type KnowledgeKeepFeed, type KnowledgeKeepFailureKind } from '@tulipfarm/knowledge';

const workspaceId = z.uuid();
const documentId = z.uuid();

function activityContext() {
  try {
    return Context.current();
  } catch {
    return undefined;
  }
}

async function batched<T>(
  workspace: string,
  documents: string[],
  send: (
    workspaceId: string,
    documentIds: string[],
    options: { signal?: AbortSignal; progress?: () => void },
  ) => Promise<T>,
  fallback: string,
) {
  const context = activityContext();
  try {
    return await send(
      workspaceId.parse(workspace),
      documents.map(document => documentId.parse(document)),
      context ? { signal: context.cancellationSignal, progress: () => context.heartbeat() } : {},
    );
  } catch (error) {
    if (context?.cancellationSignal.aborted) throw error;
    throw ApplicationFailure.nonRetryable(
      error instanceof Error ? error.message : fallback,
      error instanceof KnowledgeKeepUnavailable ? knowledgeKeepFailures[error.scope] : knowledgeKeepFailures.permanent,
    );
  }
}

export function createKnowledgeKeepActivities(
  feed: Pick<KnowledgeKeepFeed, 'due' | 'sync' | 'deliver' | 'forget' | 'recordFailure'>,
) {
  return {
    async dueKnowledgeKeep(workspace: string, after: string | null, limit: number) {
      return feed.due(workspaceId.parse(workspace), after === null ? null : documentId.parse(after), limit);
    },
    async syncKnowledgeKeep(workspace: string, document: string) {
      const context = activityContext();
      try {
        return await feed.sync(
          workspaceId.parse(workspace),
          documentId.parse(document),
          context ? { signal: context.cancellationSignal, progress: () => context.heartbeat() } : {},
        );
      } catch (error) {
        if (error instanceof KnowledgeKeepUnavailable)
          throw ApplicationFailure.nonRetryable(error.message, knowledgeKeepFailures[error.scope]);
        if (context?.cancellationSignal.aborted) throw error;
        throw ApplicationFailure.nonRetryable(
          error instanceof Error ? error.message : 'Knowledge Keep delivery failed',
          knowledgeKeepFailures.permanent,
        );
      }
    },
    async deliverKnowledgeKeep(workspace: string, documents: string[]) {
      return batched(workspace, documents, feed.deliver, 'Knowledge Keep delivery failed');
    },
    async forgetKnowledgeKeep(workspace: string, documents: string[]) {
      return batched(workspace, documents, feed.forget, 'Knowledge Keep forget failed');
    },
    async recordKnowledgeKeepFailure(
      workspace: string,
      document: string,
      error: string,
      kind: KnowledgeKeepFailureKind,
    ) {
      return feed.recordFailure(workspaceId.parse(workspace), documentId.parse(document), error, kind);
    },
  };
}
