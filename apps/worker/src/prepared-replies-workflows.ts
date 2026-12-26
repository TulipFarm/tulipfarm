import { proxyActivities } from '@temporalio/workflow';
import type { ReplyWork } from '@tulipfarm/google-workspace/replies-contracts';
import type { createPreparedReplyActivities } from './prepared-replies-activities.ts';

const { prepareGmailReplies } = proxyActivities<ReturnType<typeof createPreparedReplyActivities>>({
  startToCloseTimeout: '8 minutes',
  retry: { maximumAttempts: 2, initialInterval: '1 minute' },
});
export async function gmailPreparedReplies(work: ReplyWork): Promise<void> {
  await prepareGmailReplies(work);
}
