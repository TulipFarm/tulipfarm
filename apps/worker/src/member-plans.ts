import { turnPlanConnection, turnRequester } from '@tulipfarm/conversations/turn-requester';
import type { ConversationRuntime, ReplyFence } from '@tulipfarm/conversations/runtime';
import { AccessDenied } from '@tulipfarm/access';
import { commonCompatibility } from '@tulipfarm/workspace-storage/runtime';
export {
  findCandidateModel,
  isUnusablePlan,
  memberPlans,
  planCredentialsFromEnvironment,
  subscriptionsFromEnvironment,
  type PlanCredentials,
} from '@tulipfarm/agents/member-plans';

export async function turnCaller(runtime: ConversationRuntime, fence: ReplyFence) {
  try {
    const requester = await runtime.transaction(fence.workspaceId, commonCompatibility, tx =>
      turnRequester(tx, fence.conversationId, fence.turnId),
    );
    return requester.membershipId;
  } catch (error) {
    if (error instanceof AccessDenied) return null;
    throw error;
  }
}

export function turnPreferredPlan(runtime: ConversationRuntime, fence: ReplyFence) {
  return runtime.transaction(fence.workspaceId, commonCompatibility, tx =>
    turnPlanConnection(tx, fence.conversationId, fence.turnId),
  );
}
