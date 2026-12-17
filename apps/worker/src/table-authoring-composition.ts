import { createWorkspaceTableAuthoring } from '@tulipfarm/workspaces/table-authoring';
import { withGitHubSourceAuthorization } from '@tulipfarm/github/source-runtime';
import { createAgentAuthoring } from '@tulipfarm/agents/authoring';
import { createTableProposalCompletionTelemetry, createTablePublication } from '@tulipfarm/tables/execution';
import { createAuthoringGitHubSubscriptions } from '@tulipfarm/workflows/github-triggers';
import { retryError } from '@tulipfarm/observability';
import { tableExecutionAccess } from './table-access.ts';

export function createTableAuthoringComposition() {
  const tables = createWorkspaceTableAuthoring();
  const runtime = withGitHubSourceAuthorization(tables.runtime);
  const agents = createAgentAuthoring(runtime).withWriter(tables.prepareAgentRevision);
  const githubSubscriptions = createAuthoringGitHubSubscriptions(tables.pool);
  const publishTableProposal = createTablePublication({
    ...tableExecutionAccess,
    runtime,
    prepareRevision: tables.prepareTableDefinition,
  });
  const recordTableProposalCompleted = createTableProposalCompletionTelemetry({ runtime });
  return {
    runtime,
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
      async recordTableProposalCompleted(workspaceId: string, proposalId: string) {
        await recordTableProposalCompleted(workspaceId, proposalId);
      },
      async prepareAgentDefinition(workspaceId: string, commandId: string) {
        return (await agents.prepare(workspaceId, commandId)).status;
      },
    },
    close: tables.close,
  };
}
