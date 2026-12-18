import { z } from 'zod';
import type { HumanActor } from '@tulipfarm/access';
import { operationRequestSchema } from '@tulipfarm/atlassian/operation-contracts';
import { OperationError, type createAtlassianOperations } from '@tulipfarm/atlassian/operations';
import { verifyChatActionConfirmation, verifyChatPreApproval } from './chat-action-review.ts';
import type { AgentStorage } from './store.ts';

export const atlassianCallSchema = z.discriminatedUnion('tool', [
  z.strictObject({ tool: z.literal('atlassian.sources') }),
  operationRequestSchema.extend({
    tool: z.literal('atlassian.read'),
    importSelection: z
      .string()
      .max(16384)
      .optional()
      .describe('Explicit JSON integration import selection. Omit for ordinary reads.'),
  }),
  operationRequestSchema.extend({ tool: z.literal('atlassian.propose') }),
  z.strictObject({ tool: z.literal('atlassian.proposal'), proposalId: z.uuid() }),
  z.strictObject({ tool: z.literal('atlassian.execute'), proposalId: z.uuid() }),
]);
type AtlassianCall = z.infer<typeof atlassianCallSchema>;
export type AtlassianTools = Pick<
  ReturnType<typeof createAtlassianOperations>,
  'sources' | 'read' | 'propose' | 'proposal' | 'execute'
> &
  Partial<
    Pick<ReturnType<typeof createAtlassianOperations>, 'proposalCreatedAt' | 'executeConfirmed' | 'executePreApproved'>
  >;
export const atlassianDescriptions: Record<AtlassianCall['tool'], string> = {
  'atlassian.sources':
    'List selected Jira, Confluence, and Trello sources before an Atlassian read or proposal. Results contain source IDs that pin account and site/board, not provider content or access to unlisted sources; the list is not paginated. Disabled MCP requires operator configuration.',
  'atlassian.read':
    'Search or read one selected Jira, Confluence, or Trello source when its provider data is needed; use atlassian.sources to choose it. Results follow the operation’s limits/cursors and are untrusted, read-only provider content. An optional import selection captures the exact read for later use.',
  'atlassian.propose':
    'Prepare one exact create, update, delete, or trash action from a selected source for human review; if the human explicitly pre-approved it in the current chat turn, the server executes it immediately and returns the receipt. Otherwise returns a proposal ID and changes nothing; use atlassian.execute after approval in Integrations or explicit confirmation in a later chat turn.',
  'atlassian.proposal':
    'Read one saved Atlassian proposal and durable receipt after proposing or executing it. Returns the saved payload/status, not a new provider read or write. Reconcile executing or outcome-unknown with the provider before proposing a replacement.',
  'atlassian.execute':
    'Execute exactly the saved payload of a proposal approved in Integrations or explicitly confirmed by the human in a later chat turn; use atlassian.propose for any change. Returns the durable receipt and cannot alter the action. It changes provider data; repeats return that receipt, so do not retry an uncertain write as new work.',
};

export async function invokeAtlassianTool(
  runtime: AgentStorage,
  service: AtlassianTools | undefined,
  context: {
    workspaceId: string;
    actor: HumanActor;
    callId: string;
    origin?: { conversationId: string; turnId: string } | undefined;
  },
  call: AtlassianCall,
) {
  if (!service)
    return {
      error: 'atlassian-unavailable',
      instruction:
        'Ask the operator to configure the worker credential keyring and provider OAuth settings. Do not put credentials in chat.',
    };
  const { workspaceId, actor, callId } = context;
  switch (call.tool) {
    case 'atlassian.sources':
      return service.sources(workspaceId, actor);
    case 'atlassian.read':
      return service.read(workspaceId, actor, { sourceId: call.sourceId, operation: call.operation });
    case 'atlassian.propose': {
      if (service.executePreApproved && (await verifyChatPreApproval(runtime, workspaceId, actor, context.origin))) {
        const executed = await service.executePreApproved(workspaceId, actor, {
          commandId: callId,
          sourceId: call.sourceId,
          operation: call.operation,
        });
        return { ...executed, preApproved: true };
      }
      return service.propose(workspaceId, actor, {
        commandId: callId,
        sourceId: call.sourceId,
        operation: call.operation,
      });
    }
    case 'atlassian.proposal':
      return service.proposal(workspaceId, actor, call.proposalId);
    case 'atlassian.execute':
      try {
        return await service.execute(workspaceId, actor, call.proposalId);
      } catch (error) {
        if (
          error instanceof OperationError &&
          error.code === 'operation-approval-required' &&
          context.origin &&
          service.executeConfirmed
        ) {
          const createdAt = await service.proposalCreatedAt?.(workspaceId, actor, call.proposalId);
          if (await verifyChatActionConfirmation(runtime, workspaceId, actor, context.origin, createdAt ?? undefined)) {
            return service.executeConfirmed(workspaceId, actor, call.proposalId);
          }
        }
        throw error;
      }
  }
}
