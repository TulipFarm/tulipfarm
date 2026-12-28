import { createWorkspaceTableAuthoring } from '@tulipfarm/workspaces/table-authoring';
import { withGitHubSourceAuthorization } from '@tulipfarm/github/source-runtime';
import { createAgentAuthoring } from '@tulipfarm/agents/authoring';
import { activeChatPlans } from '@tulipfarm/agents/plans';
import { createTableReplyUpdates } from '@tulipfarm/conversations/table-updates';
import { createTableProposalCompletionTelemetry, createTablePublication } from '@tulipfarm/tables/execution';
import { createAuthoringGitHubSubscriptions } from '@tulipfarm/workflows/github-triggers';
import { errorAttributes, inBackgroundJob, log, retryError } from '@tulipfarm/observability';
import { asyncLocalStorage } from '@temporalio/activity';
import { tableExecutionAccess } from './table-access.ts';
import { workerRole } from './worker-role.ts';

const maintenance = new Set([
  'generateConversationTitle',
  'processConversationMaintenance',
  'processGmailHeartbeat',
  'runAgentEval',
]);

function backgroundActivity() {
  const info = asyncLocalStorage.getStore()?.info;
  if (inBackgroundJob()) return true;
  if (!info) return false;
  const queue = process.env.TEMPORAL_TASK_QUEUE ?? 'tulipfarm';
  return (
    info.taskQueue === `${queue}-knowledge` ||
    info.taskQueue === `${queue}-recommendations` ||
    maintenance.has(info.activityType)
  );
}

export function createTableAuthoringComposition(
  wakePlan?: (workspaceId: string, planId: string) => Promise<void> | undefined,
) {
  const tables = createWorkspaceTableAuthoring(workerRole() === 'knowledge' ? undefined : backgroundActivity);
  const runtime = withGitHubSourceAuthorization(tables.runtime);
  const agents = createAgentAuthoring(runtime).withWriter(tables.prepareAgentRevision);
  const githubSubscriptions = createAuthoringGitHubSubscriptions(tables.pool);
  const publishTableProposal = createTablePublication({
    ...tableExecutionAccess,
    runtime,
    prepareRevision: tables.prepareTableDefinition,
  });
  const updateTableReply = createTableReplyUpdates(runtime);
  const trackTableProposalCompleted = createTableProposalCompletionTelemetry({ runtime });
  async function wakePlans(workspaceId: string, proposalId: string) {
    if (!wakePlan) return;
    try {
      for (const planId of await activeChatPlans(runtime, workspaceId, { table: proposalId }))
        await wakePlan(workspaceId, planId);
    } catch (error) {
      log('warn', 'activity', 'dispatch_failed', { ...errorAttributes(error), operation: 'plan.dispatch' });
    }
  }
  return {
    runtime,
    platformPool: tables.pool,
    githubSubscriptions,
    readyTaskWorkspaces: tables.readyTaskWorkspaces,
    convertTableName: tables.convertTableName,
    syncWorkflowSoul: tables.syncWorkflowSoul,
    memberProfiles: tables.memberProfiles,
    flagContext: tables.flagContext,
    activities: {
      async publishTableProposal(workspaceId: string, proposalId: string) {
        try {
          return await publishTableProposal(workspaceId, proposalId);
        } catch (error) {
          throw retryError('table-publication-retry', error);
        }
      },
      async recordTableProposalCompleted(workspaceId: string, proposalId: string, interrupted = false) {
        await updateTableReply(workspaceId, proposalId, interrupted);
        await wakePlans(workspaceId, proposalId);
        if (!interrupted) await trackTableProposalCompleted(workspaceId, proposalId);
      },
      async prepareAgentDefinition(workspaceId: string, commandId: string) {
        return (await agents.prepare(workspaceId, commandId)).status;
      },
    },
    close: tables.close,
  };
}
