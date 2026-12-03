import type { WorkflowProposal } from '@tulipfarm/agents/draft-contracts';
import { WorkflowStepOutline } from '@/components/workflow-diagram';
import { workflowGraph } from '@/features/workflows/diagram-model';
import { useWorkflowLabels } from '@/features/workflows/named-viewer';

export function WorkflowDraftPreview({
  workspaceId,
  definition,
}: {
  workspaceId: string;
  definition: WorkflowProposal['input']['definition'];
}) {
  const { labels } = useWorkflowLabels(workspaceId, definition);
  return <WorkflowStepOutline nodes={workflowGraph(definition, { ...labels, actor: 'you' }).nodes} />;
}
