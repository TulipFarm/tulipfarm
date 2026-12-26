import {
  ApplicationFailure,
  continueAsNew,
  isCancellation,
  patched,
  proxyActivities,
  sleep,
} from '@temporalio/workflow';
import type { KnowledgeKeepFailureKind } from '@tulipfarm/knowledge';
import type { createKnowledgeKeepActivities } from './knowledge-keep-activities.ts';
import { knowledgeKeepFailures } from './knowledge-keep-failures.ts';

type Activities = ReturnType<typeof createKnowledgeKeepActivities>;
const { dueKnowledgeKeep, recordKnowledgeKeepFailure } = proxyActivities<Activities>({
  startToCloseTimeout: '1 minute',
  retry: { maximumAttempts: 3 },
});
const { syncKnowledgeKeep } = proxyActivities<Activities>({
  startToCloseTimeout: '60 minutes',
  heartbeatTimeout: '2 minutes',
  retry: { initialInterval: '10 seconds', backoffCoefficient: 2, maximumInterval: '1 minute', maximumAttempts: 3 },
});
const { deliverKnowledgeKeep, forgetKnowledgeKeep } = proxyActivities<Activities>({
  startToCloseTimeout: '2 minutes',
  heartbeatTimeout: '1 minute',
  retry: { maximumAttempts: 1 },
});
const page = 100;
const batchPage = 250;
const deliverBatch = 100;
const deliverBatchMinimum = 10;
const stepsPerRun = 2000;
const longestWait = 30 * 60_000;

function failureKind(error: unknown): KnowledgeKeepFailureKind {
  const cause = error instanceof Error ? error.cause : undefined;
  if (cause instanceof ApplicationFailure) {
    if (cause.type === knowledgeKeepFailures.keep) return 'keep';
    if (cause.type === knowledgeKeepFailures.busy) return 'busy';
    if (cause.type === knowledgeKeepFailures.permanent) return 'permanent';
  }
  return 'document';
}

export async function knowledgeKeepSync(input: {
  workspaceId: string;
  after?: string | null;
  wait?: number;
  outageWait?: number;
}): Promise<void> {
  let after = input.after ?? null;
  let wait = input.wait ?? 0;
  const firstWait = input.outageWait ?? 60_000;
  let steps = 0;
  let batches = true;
  let deliverBatches = true;
  while (steps < stepsPerRun) {
    const batching = patched('keep-forget-batch');
    const pageForgetBatch = batching && patched('keep-forget-page-batch');
    const limit = batching ? batchPage : page;
    const due = await dueKnowledgeKeep(input.workspaceId, after, limit);
    steps++;
    let remaining = due;
    if (pageForgetBatch && batches) {
      const forgets = due.filter(work => work.action === 'forget').map(work => work.document_id);
      if (forgets.length) {
        steps++;
        const outcome = await forgetKnowledgeKeep(input.workspaceId, forgets).catch((error: unknown) => {
          if (isCancellation(error)) throw error;
          return undefined;
        });
        if (outcome?.status === 'disabled') return;
        if (outcome?.status === 'forgotten') {
          wait = 0;
          remaining = due.filter(work => work.action !== 'forget');
        } else if (outcome?.status === 'unsupported') batches = false;
      }
    }
    if (pageForgetBatch && patched('keep-deliver-page-batch') && deliverBatches) {
      const delivers = remaining.filter(work => work.action === 'deliver').map(work => work.document_id);
      const delivered = new Set<string>();
      for (let start = 0; delivers.length - start >= deliverBatchMinimum; start += deliverBatch) {
        steps++;
        const outcome = await deliverKnowledgeKeep(
          input.workspaceId,
          delivers.slice(start, start + deliverBatch),
        ).catch((error: unknown) => {
          if (isCancellation(error)) throw error;
          return undefined;
        });
        if (outcome?.status === 'disabled') return;
        if (outcome?.status === 'unsupported') deliverBatches = false;
        if (outcome?.status !== 'delivered') break;
        if (outcome.documentIds.length) wait = 0;
        for (const document of outcome.documentIds) delivered.add(document);
      }
      remaining = remaining.filter(work => !delivered.has(work.document_id));
    }
    let outage = false;
    for (let index = 0; index < remaining.length;) {
      if (!pageForgetBatch && batching && batches && remaining[index]!.action === 'forget') {
        let end = index;
        while (end < remaining.length && remaining[end]!.action === 'forget') end++;
        const documents = remaining.slice(index, end).map(work => work.document_id);
        steps++;
        const outcome = await forgetKnowledgeKeep(input.workspaceId, documents).catch((error: unknown) => {
          if (isCancellation(error)) throw error;
          return undefined;
        });
        if (outcome?.status === 'disabled') return;
        if (outcome?.status === 'forgotten') {
          wait = 0;
          after = documents.at(-1)!;
          index = end;
          continue;
        }
        if (outcome?.status === 'unsupported') batches = false;
      }
      const work = remaining[index]!;
      index++;
      steps++;
      try {
        const outcome = await syncKnowledgeKeep(input.workspaceId, work.document_id);
        if (outcome.status === 'disabled') return;
        wait = 0;
      } catch (error) {
        const kind = failureKind(error);
        const recorded = await recordKnowledgeKeepFailure(
          input.workspaceId,
          work.document_id,
          error instanceof Error ? (error.cause instanceof Error ? error.cause.message : error.message) : 'failed',
          kind,
        );
        if ((recorded ?? kind) === 'keep') {
          wait = Math.min(Math.max(wait * 2, firstWait), longestWait);
          await sleep(wait);
          outage = true;
          break;
        }
      }
      after = work.document_id;
    }
    if (!outage && pageForgetBatch && due.length) after = due.at(-1)!.document_id;
    if (!outage && due.length < limit) return;
  }
  await continueAsNew<typeof knowledgeKeepSync>({ ...input, after, wait });
}
