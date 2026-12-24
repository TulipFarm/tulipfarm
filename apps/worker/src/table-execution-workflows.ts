import { continueAsNew, patched, proxyActivities, sleep } from '@temporalio/workflow';
import type { createTableExecution, createTablePublication } from '@tulipfarm/tables/execution';

function tableProposalWaitMs(waits: number) {
  return Math.min(250 * 2 ** Math.max(0, waits - 1), 60_000);
}

export async function executeTableProposal(
  workspaceId: string,
  proposalId: string,
  storageQueue: string,
  waits = 0,
): Promise<void> {
  const { publishTableProposal, recordTableProposalCompleted } = proxyActivities<{
    publishTableProposal: ReturnType<typeof createTablePublication>;
    recordTableProposalCompleted: (workspaceId: string, proposalId: string, interrupted?: boolean) => Promise<void>;
  }>({
    startToCloseTimeout: '60 minutes',
    retry: { initialInterval: '1 second', maximumInterval: '30 seconds', maximumAttempts: 5 },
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
        await recordTableProposalCompleted(workspaceId, proposalId, true).catch(() => undefined);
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
