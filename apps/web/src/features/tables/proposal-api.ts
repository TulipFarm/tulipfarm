import { apiOrigin } from '@/lib/auth';
import { jsonResponse, readJson, responseError } from '@/lib/http';
import { TableRequestError } from './request-state';
import { memberMessages } from './api';
import {
  tableProposalOutcomeSchema,
  proposalEffectsSchema,
  proposalStatusSchema,
  proposalViewSchema,
  type ProposalCommand,
} from './review-contracts';

export const proposalMessages: Readonly<Record<string, string>> = {
  'table-activation-unavailable':
    "This table change couldn't be applied, and your table hasn't changed. Select Resume unfinished work to try again.",
  'table-creation-definition-changed':
    'This table could not be activated because its saved schema did not match the approved proposal. Ask the assistant for a new proposal.',
  'skill-unavailable':
    'This change uses a skill that is disabled or that you no longer have access to. Ask a workspace admin to enable it or give you access, then try again.',
  'proposal-stale':
    'Affected data or permissions changed. Ask the assistant for a new proposal and review its updated effects.',
  'proposal-expired': 'This proposal expired. Ask the assistant for a new proposal before approving.',
  'proposal-conflict': 'This proposal already has a different decision or command. Check its current status.',
  'proposal-superseded': 'A newer version of these table changes replaced this one. Review the latest version instead.',
  'proposal-cancelled': 'This proposal is cancelled. Check its status before resuming unfinished work.',
  'proposal-storage-unavailable': 'Table changes are temporarily unavailable. Retry loading this proposal.',
  'table-title-immutable':
    'Table names and titles are fixed. Ask the assistant for a new proposal that changes only the fields or records.',
  'table-name-unavailable': 'A linked table is not ready. Wait for its setup to finish, then retry.',
  'table-unique-conflict':
    'This change conflicts with an existing unique value or identity. Ask the assistant to check the current schema and values, then prepare a corrected proposal.',
  'table-reference-conflict':
    'A team, table, or record referenced by this change is no longer available. Ask the assistant to refresh those references and prepare a new proposal.',
  'table-input-invalid':
    'A value does not fit the current table schema. Ask the assistant to check the fields and correct the proposal.',
  'table-schema-unavailable':
    'Table storage needs an administrator to investigate. No further changes will be applied until the problem is resolved; check the proposal status before resuming.',
};

export function proposalApi(workspaceId: string, chatId: string, proposalId: string, admin = false) {
  const base = `${apiOrigin}/v1/workspaces/${encodeURIComponent(workspaceId)}/conversations/${encodeURIComponent(chatId)}/table-changes/${encodeURIComponent(proposalId)}`;
  async function request(path: string, signal: AbortSignal, body?: ProposalCommand) {
    const response = await jsonResponse(`${base}${path}`, {
      method: body ? 'PUT' : 'GET',
      body,
      signal,
      cache: 'no-store',
    });
    const value = await readJson(response, true);
    if (!response.ok) {
      const code = responseError(value, 'proposal-unavailable');
      throw new TableRequestError(
        response.status,
        code,
        (admin && code === 'skill-unavailable'
          ? 'Enable the skill or give yourself access in Skills, then try again.'
          : proposalMessages[code]) ??
          memberMessages[code] ??
          (response.status === 401
            ? 'Your session expired. Sign in to continue.'
            : [403, 404].includes(response.status)
              ? 'This proposal is missing or your permission changed. A workspace admin can review your access.'
              : 'The proposal request could not be confirmed. Check status before retrying.'),
      );
    }
    return value;
  }
  return {
    outcome: async (signal: AbortSignal) => tableProposalOutcomeSchema.parse(await request('/outcome', signal)),
    read: async (signal: AbortSignal) => {
      const view = proposalViewSchema.parse(await request('', signal));
      if (
        view.id !== proposalId ||
        view.manifest.id !== proposalId ||
        view.manifest.workspaceId !== workspaceId ||
        view.manifest.conversationId !== chatId
      )
        throw new Error('Proposal identity mismatch');
      return view;
    },
    status: async (signal: AbortSignal) => proposalStatusSchema.parse(await request('/status', signal)),
    effects: async (tableId: string, after: number, signal: AbortSignal) =>
      proposalEffectsSchema.parse(
        await request(`/tables/${encodeURIComponent(tableId)}/effects?after=${after}&limit=20`, signal),
      ),
    command: async (input: ProposalCommand) =>
      proposalStatusSchema.parse(
        await request('decision' in input ? '/decision' : '/control', AbortSignal.timeout(15_000), input),
      ),
  };
}
export type ProposalApi = ReturnType<typeof proposalApi>;
