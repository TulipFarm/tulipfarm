import { proxyActivities } from '@temporalio/workflow';
import type { MessageWork } from '@tulipfarm/messages/contracts';
import type { createMessageActivities } from './messages-activities.ts';

const { checkMessages, prepareGmailReplies } = proxyActivities<ReturnType<typeof createMessageActivities>>({
  startToCloseTimeout: '8 minutes',
  retry: { maximumAttempts: 2, initialInterval: '1 minute' },
});
export async function messageCheck(work: MessageWork): Promise<void> {
  await checkMessages(work);
}
export async function gmailPreparedReplies(): Promise<void> {
  await prepareGmailReplies();
}
