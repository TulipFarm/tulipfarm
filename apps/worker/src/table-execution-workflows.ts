import { continueAsNew, patched, proxyActivities, sleep } from '@temporalio/workflow';
import type { createTableExecution, createTablePublication } from '@tulipfarm/tables/execution';

function tableProposalWaitMs(waits: number) {
  return Math.min(250 * 2 ** Math.max(0, waits - 1), 60_000);
}

type CompletionActivities = {
  recordTableProposalCompleted: (workspaceId: string, proposalId: string, interrupted?: boolean) => Promise<void>;
};

export async function executeTableProposal(
  workspaceId: string,
  proposalId: string,
  storageQueue: string,
  waits = 0,
): Promise<void> {
  const { publishTableProposal, recordTableProposalCompleted: recordInterruption } = proxyActivities<
    { publishTableProposal: ReturnType<typeof createTablePublication> } & CompletionActivities
  >({
    startToCloseTimeout: '60 minutes',
    retry: { initialInterval: '1 second', maximumInterval: '30 seconds', maximumAttempts: 5 },
  });
  const { recordTableProposalCompleted } = proxyActivities<CompletionActivities>({
    startToCloseTimeout: '5 minutes',
    scheduleToCloseTimeout: '24 hours',
    retry: { initialInterval: '1 second', maximumInterval: '1 minute' },
  });
  const { advanceTableProposal } = proxyActivities<{ advanceTableProposal: ReturnType<typeof createTableExecution> }>({
    taskQueue: storageQueue,
    startToCloseTimeout: '30 seconds',
    retry: { initialInterval: '1 second', maximumInterval: '10 seconds', maximumAttempts: 10 },
  });
  for (let i = 0; i < 100; i++) {
    let status: Awaited<ReturnType<typeof advanceTableProposal>>;
    try {
      status = await advanceTableProposal(workspaceId, proposalId);
      if (status === 'publish') await publishTableProposal(workspaceId, proposalId);
    } catch (error) {
      if (patched('table-proposal-interrupted-update-v1'))
        await recordInterruption(workspaceId, proposalId, true).catch(() => undefined);
      throw error;
    }
    if (status === 'completed' || status === 'blocked') {
      await recordTableProposalCompleted(workspaceId, proposalId);
      return;
    }
    waits = status === 'wait' ? waits + 1 : 0;
    await sleep(waits ? tableProposalWaitMs(waits) : 100);
  }
  await continueAsNew<typeof executeTableProposal>(workspaceId, proposalId, storageQueue, waits);
}
