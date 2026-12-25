import { createWorkspaceTableAuthoring } from '@tulipfarm/workspaces/table-authoring';
import { withGitHubSourceAuthorization } from '@tulipfarm/github/source-runtime';
import { createAgentAuthoring } from '@tulipfarm/agents/authoring';
import { createTableReplyUpdates } from '@tulipfarm/conversations/table-updates';
import { createTableProposalCompletionTelemetry, createTablePublication } from '@tulipfarm/tables/execution';
import { createAuthoringGitHubSubscriptions } from '@tulipfarm/workflows/github-triggers';
import { inBackgroundJob, retryError } from '@tulipfarm/observability';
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

export function createTableAuthoringComposition() {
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
        if (!interrupted) await trackTableProposalCompleted(workspaceId, proposalId);
      },
      async prepareAgentDefinition(workspaceId: string, commandId: string) {
        return (await agents.prepare(workspaceId, commandId)).status;
      },
    },
    close: tables.close,
  };
}
