import { proxyActivities, sleep } from '@temporalio/workflow';

export async function executeTableProposal(workspaceId, proposalId, storageQueue) {
  const { publishTableProposal, recordTableProposalCompleted } = proxyActivities({
    startToCloseTimeout: '60 minutes',
    retry: { initialInterval: '1 second', maximumInterval: '30 seconds', maximumAttempts: 5 },
  });
  const { advanceTableProposal } = proxyActivities({
    taskQueue: storageQueue,
    startToCloseTimeout: '30 seconds',
    retry: { initialInterval: '1 second', maximumInterval: '10 seconds', maximumAttempts: 10 },
  });
  for (let i = 0; i < 100; i++) {
    const status = await advanceTableProposal(workspaceId, proposalId);
    if (status === 'completed' || status === 'blocked') {
      await recordTableProposalCompleted(workspaceId, proposalId);
      return;
    }
    if (status === 'publish') await publishTableProposal(workspaceId, proposalId);
    await sleep(100);
  }
}
