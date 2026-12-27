import { proxyActivities } from '@temporalio/workflow';
import type { createOperationDispatch } from './operation-dispatch.ts';
import type { EmailMessage } from '@tulipfarm/email';
import type * as activities from './activities.ts';
import type { createEmailDeliveryComposition } from './email-delivery-composition.ts';
export { executeTableProposal } from './table-execution-workflows.ts';
export { boundedAgentTool } from '@tulipfarm/agents/workflows';
export { prepareAgentSave } from './agent-authoring-workflows.ts';
export { conversationReply } from './conversation-workflows.ts';
export { conversationMaintenance } from './conversation-maintenance-workflows.ts';
export { slackLinkPrompt, slackDirectMessage, slackDirectMessageFiles, slackChannelAgent } from './slack-workflows.ts';
export { gmailHeartbeat } from './google-heartbeat-workflows.ts';
export { gmailPreparedReplies, messageCheck } from './messages-workflows.ts';
export { businessWorkflowV1 } from '@tulipfarm/workflows/temporal';
export async function businessOperationV1(workspace: string, id: string) {
  const activities = proxyActivities<ReturnType<typeof createOperationDispatch>['activities']>({
    startToCloseTimeout: '45 seconds',
    retry: { maximumAttempts: 3 },
  });
  await activities.evaluateBusinessOperation(workspace, id);
}
export { agentTaskStep, agentTaskRecovery } from './task-workflows.ts';
export { agentPlanStep, agentPlanRecovery } from './plan-workflows.ts';
export { planDocument } from './plan-document-workflows.ts';
export { knowledgeIngest } from './knowledge-workflows.ts';
export { suggestAssistantNames } from './assistant-name-workflows.ts';
export { learnFromRating } from './reply-lesson-workflows.ts';
export { skillImport } from './skill-workflows.ts';
export { agentEvalRun } from './eval-workflows.ts';
export { workspaceMcpDiscovery } from './workspace-mcp-workflows.ts';
export { codingRun, taskCodingRun } from './coding-run-workflows.ts';
export { codeSession } from './code-session-workflows.ts';
export { workflowCodingStepV1 } from './workflow-coding-step-workflows.ts';
export {
  appBuild,
  appPublish,
  appRollback,
  appProjectEdge,
  appServerPublish,
  appServerRollback,
  appServerResize,
  appDraftHost,
} from './app-workflows.ts';

const { ping } = proxyActivities<typeof activities>({
  startToCloseTimeout: '2 seconds',
  retry: { maximumAttempts: 1 },
});

export async function healthCheck() {
  return ping();
}

const { sendEmail } = proxyActivities<typeof activities>({
  startToCloseTimeout: '1 minute',
  retry: { maximumAttempts: 5, initialInterval: '2 seconds' },
});
export async function sendEmailWorkflow(to: string, message: EmailMessage) {
  return sendEmail(to, message);
}

const { deliverEmail } = proxyActivities<Awaited<ReturnType<typeof createEmailDeliveryComposition>>['activities']>({
  startToCloseTimeout: '1 minute',
  retry: { maximumAttempts: 1 },
});
export async function deliverEmailWorkflow(id: string): Promise<void> {
  await deliverEmail(id);
}
