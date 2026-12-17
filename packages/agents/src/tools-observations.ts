import { randomUUID } from 'node:crypto';
import { createFiles, fileRole, requireFileManager } from '@tulipfarm/files';
import { z } from 'zod';
import { type ToolObservation, type ToolOutcome } from '@tulipfarm/observability';
import { AccessDenied, requireProtectedSource, type HumanActor, type SourceDependency } from '@tulipfarm/access';
import { workspaceMembersInstruction } from './record-contracts.ts';
import { recordConflict } from './contracts.ts';
import { withHuman } from './saved-policy.ts';
import { AgentError } from './saved-contracts.ts';
import { createAuthoringDrafts } from './drafts.ts';
import { relation, type AgentStorage } from './store.ts';
import { GitHubReadError } from '@tulipfarm/github/read-contracts';
import { type GitHubSourceFailure } from '@tulipfarm/github/source-runtime';
import type { TableProposalError } from '@tulipfarm/tables/proposal-contracts';
import { TableError } from '@tulipfarm/tables/service-contracts';
import { TableValidationError } from '@tulipfarm/tables/definition';
import { GenerationError } from '@tulipfarm/tables/store';
import { WorkspaceMemberError, type workspaceMemberErrorCodeSchema } from '@tulipfarm/tables/workspace-members';
import { AgentPlanError } from './plan-contracts.ts';
import { type DraftView, type FilesProposal, type KnowledgeProposal } from './draft-contracts.ts';
import { createKnowledgeDrafts } from './knowledge-drafts.ts';

import { type FrameworkCall, type ToolName } from './tools-catalog.ts';

type Runtime = AgentStorage;

export function privateChatResults(
  runtime: AgentStorage,
  workspaceId: string,
  actor: HumanActor,
  conversationId: string,
) {
  return withHuman(runtime, workspaceId, actor, 'read', tx =>
    requireProtectedSource(tx, actor, { kind: 'private-conversation', conversationId }),
  ).then(
    () => true,
    error => {
      if (error instanceof AccessDenied) return false;
      throw error;
    },
  );
}

export function rowReviewSummary(review: DraftView) {
  if (review.status !== 'pending' || review.proposal.kind !== 'row' || !review.rowTable) return undefined;
  const { input, written } = review.proposal;
  const count = input.tool === 'rows.create.batch' || input.tool === 'rows.update.batch' ? input.rows.length : 1;
  const operation =
    input.tool === 'rows.update' || input.tool === 'rows.update.batch'
      ? 'update'
      : input.tool === 'rows.delete'
        ? 'delete'
        : 'create';
  return `A review card for ${count} ${count === 1 ? 'row' : 'rows'} in ${JSON.stringify(review.rowTable.name)} is ready in this chat. No rows from this card have been written.${written?.count ? ` ${written.count} ${written.count === 1 ? 'row was' : 'rows were'} already written earlier in this chat and are not included in this card.` : ''} Review and approve it to ${operation} these rows.`;
}

export function toolObservation(value: unknown, tool?: ToolName): ToolObservation {
  let outcome: ToolOutcome = 'success';
  if (!value || typeof value !== 'object') return { outcome };
  const envelope = value as Record<string, unknown>;
  if (envelope.error === 'rows-already-added') return { outcome, errorCode: envelope.error };
  const nested = tool === undefined || tool === 'google.execute' || tool === 'google.status';
  const result =
    nested && envelope.data && typeof envelope.data === 'object'
      ? (envelope.data as Record<string, unknown>)
      : envelope;
  const statuses = [envelope.state, result.status, ...(Array.isArray(envelope.statuses) ? envelope.statuses : [])];
  const branchFailure = knowledgeBranchFailure(result);
  if (
    envelope.error ||
    result.error ||
    statuses.some(
      status =>
        typeof status === 'string' && ['failed', 'error', 'conflict', 'outcome-unknown', 'unknown'].includes(status),
    ) ||
    result.kind === 'error' ||
    branchFailure
  )
    outcome = 'result_error';
  else if (
    statuses.some(
      status => typeof status === 'string' && ['blocked', 'rejected', 'cancelled', 'expired'].includes(status),
    )
  )
    outcome = 'blocked';
  else if (
    result.kind === 'waiting' ||
    statuses.some(
      status =>
        typeof status === 'string' &&
        [
          'waiting',
          'waiting-approval',
          'selection-required',
          'tool-limit',
          'unresolved',
          'pending',
          'unattempted',
          'executing',
          'retry',
          'sending',
        ].includes(status),
    )
  )
    outcome = 'waiting';
  return {
    outcome,
    errorCode:
      (result.error === 'import-file-failed' && typeof result.code === 'string' ? result.code : undefined) ??
      envelope.error ??
      result.error ??
      result.code ??
      statuses.find(
        status =>
          typeof status === 'string' &&
          [
            'failed',
            'error',
            'conflict',
            'outcome-unknown',
            'unknown',
            'blocked',
            'rejected',
            'cancelled',
            'expired',
          ].includes(status),
      ) ??
      branchFailure,
    ...((envelope.issues ?? result.issues) === undefined ? {} : { issues: envelope.issues ?? result.issues }),
  };
}

export function knowledgeBranchFailure(
  result: Record<string, unknown>,
): 'failed' | 'knowledge-unavailable' | undefined {
  if (result.provider !== 'knowledge' || !Array.isArray(result.branches)) return undefined;
  const branches = result.branches.filter(
    (branch): branch is Record<string, unknown> => typeof branch === 'object' && branch !== null,
  );
  const evidence = branches.some(
    branch =>
      Array.isArray(branch.documents) &&
      branch.documents.some(
        document =>
          typeof document === 'object' &&
          document !== null &&
          Array.isArray((document as { passages?: unknown }).passages) &&
          (document as { passages: unknown[] }).passages.length > 0,
      ),
  );
  if (evidence) return undefined;
  if (branches.some(branch => branch.status === 'failed')) return 'failed';
  return branches.some(branch => branch.status === 'unavailable') ? 'knowledge-unavailable' : undefined;
}

export function toolOutcome(value: unknown, tool?: ToolName): ToolOutcome {
  return toolObservation(value, tool).outcome;
}

export const githubReadRecovery: Record<GitHubReadError['code'], string> = {
  'read-rate-limited':
    'GitHub rate-limited this credential. Preserve authorized partial evidence, report the uninspected scope, and retry later with this same source. Do not switch credentials.',
  'selection-required': 'Call github.personal.account to show the account picker.',
  'selection-conflict': 'Call github.personal.account to show the account picker.',
  'read-limit':
    'The GitHub integration works, but the response was too large. Retry now with a smaller perPage, a narrower query, or a single-item read. Do not ask the human to check Integrations.',
  'read-forbidden':
    'GitHub refused access (403 or 404). Report the blocked repository and ask the human to check the selected account or repository permissions. Do not switch credentials.',
  'read-unavailable':
    'GitHub returned no usable response, for example a provider outage or a malformed reply. Retry once; if it fails again, tell the human GitHub is unavailable right now. It is not a permission denial or an empty result.',
  'read-invalid':
    'GitHub rejected the request arguments (HTTP 422). For a search, a user:, org: or repo: qualifier names an account or repository that does not exist or has no repositories this connection can see, or the syntax is invalid. To list the selected account’s own repositories use repository.list instead of searching. Otherwise fix the arguments and retry once. Do not tell the human GitHub denied access or that there are no results.',
  'read-unqualified':
    'The reviewed GitHub tool rejected this read. Retry once with simpler arguments; if it fails again, tell the human this read is unavailable.',
};
export const githubSourceRecovery: Record<GitHubSourceFailure, string> = {
  'source-access-revoked':
    'GitHub answered, but rereading at least one returned repository or item with the selected account was refused, so the whole page was withheld. This is not GitHub denying the request or an empty result. To list the selected account’s own repositories use repository.list; otherwise narrow the query to repositories this account can read (for example with user:, org: or repo:) and retry once. If it fails again, tell the human which read was withheld and that a result could not be reread with this account.',
  'source-changed':
    'The GitHub result changed while it was being verified, so it was withheld. Retry the same read once; if it changes again, tell the human the data is changing too quickly to verify.',
  'github-unavailable':
    'GitHub answered, but it could not be reached again in time to confirm access to what it returned, so the result was withheld. This is not an empty result or revoked access. Retry the same read once; if it fails again, tell the human GitHub is not responding and to try again shortly.',
  'github-rate-limited':
    'GitHub rate-limited this account while access to the result was being confirmed, so it was withheld. Do not retry now; tell the human to try again in a few minutes. Do not switch credentials.',
};
export const workflowChanged = {
  error: 'draft-stale',
  instruction: 'The workflow changed or already exists. Call workflows.list and draft against its current revision.',
};
export const privateMemoryDefinition = {
  error: 'private-to-author',
  instruction:
    'Nothing was read. This workflow or skill was saved from a chat that used its author’s private memory, so only its author can read it. Do not retry. Tell the person it is private to whoever saved it and that only that person can open it.',
};
export const planErrorInstructions: Record<AgentPlanError['code'], string> = {
  'idempotency-conflict': 'Nothing changed. Make a new call with the intended input.',
  'version-conflict':
    'Nothing changed. The plan changed meanwhile. Call plans.read and apply your change to its current version.',
  'budget-lowered': 'Nothing changed. Only the person who started the plan can change its budget.',
  'plan-open':
    'Nothing changed. You already have an open plan in this chat. Call plans.read and extend it with plans.update.',
  'plan-closed': 'Nothing changed. This plan is closed. Create a new plan for new work.',
  'not-starter': 'Nothing changed. Only the person who started this plan can change it.',
  'approval-required':
    'Nothing changed. The person who started this plan must approve its current revision in the plan, with Approve and start or Approve and resume. Ask them to review it.',
  'revision-conflict': 'Nothing changed. The plan changed meanwhile. Call plans.read to see its current revision.',
  'document-unavailable':
    'Nothing changed. Plan documents are not available in this workspace. Leave out document and make the call again.',
};
export const trustedSourceKinds: ReadonlySet<string> = new Set([
  'private-conversation',
  'shared-slack-turn',
  'table',
  'table-rows',
  'table-schema',
  'agent-definition',
  'workspace-skill',
  'creation-team',
]);
const workspaceOrTrustedSourceKinds: ReadonlySet<string> = new Set([
  ...trustedSourceKinds,
  'workflow-definition',
  'workflow-provider',
  'project',
]);
export const hasThirdPartyUntrustedSources = (sources: readonly SourceDependency[], membershipId?: string): boolean =>
  sources.some(source => {
    if (workspaceOrTrustedSourceKinds.has(source.kind)) return false;
    if (source.kind === 'personal-memory' && membershipId && 'membershipId' in source) {
      return source.membershipId !== membershipId;
    }
    return true;
  });
export const usedUntrustedContent = (sources: readonly SourceDependency[], actor: HumanActor) =>
  sources.some(source =>
    source.kind === 'personal-memory'
      ? source.membershipId !== actor.membershipId
      : !trustedSourceKinds.has(source.kind),
  );
export const unreviewableSourceKinds: ReadonlySet<string> = new Set([
  'unknown',
  'unavailable',
  'mcp-integration',
  'private-task',
]);
export const rowReviewUnavailable = {
  error: 'review-unavailable',
  instruction:
    'No row has been changed. This chat used content that cannot be shown for review, such as MCP tools or agent task results, so row changes are unavailable here. Ask the member to make the change in the table.',
};

export type UnpublishedTableExecution = {
  proposalId: string;
  phase: string;
  errorCode: TableProposalError['code'] | (string & {}) | null;
  displayName: string;
};

const blockedTableInstructions: Partial<
  Record<TableProposalError['code'], (displayName: string, errorCode: string) => string>
> = {
  'table-activation-unavailable': displayName =>
    `Table "${displayName}" failed to activate because of a temporary conflict (error: table-activation-unavailable) and is not live yet. Do not treat it as missing or wire dependent workflows or rows to it; tell the person they can select Resume unfinished work on the proposal or approve a retry.`,
  'table-creation-definition-changed': displayName =>
    `Table "${displayName}" failed to activate because its stored schema definition did not match the approved proposal (error: table-creation-definition-changed). The table is not live yet. Do not wire dependent workflows or rows to it; explain the failure clearly and offer to create a fresh proposal.`,
  'proposal-stale': (displayName, errorCode) =>
    `Table "${displayName}" failed to apply (error: ${errorCode}) and is not live yet. Do not wire dependent workflows or rows to it; inspect current tables and propose a fresh table creation if needed, or explain the failure clearly to the person.`,
  'proposal-conflict': (displayName, errorCode) =>
    `Table "${displayName}" failed to apply (error: ${errorCode}) and is not live yet. Do not wire dependent workflows or rows to it; inspect current tables and propose a fresh table creation if needed, or explain the failure clearly to the person.`,
};

export function formatUnpublishedTableSignal(tableId: string, execution: UnpublishedTableExecution) {
  if (execution.phase === 'blocked') {
    const formatter = execution.errorCode
      ? blockedTableInstructions[execution.errorCode as TableProposalError['code']]
      : undefined;
    const instruction = formatter
      ? formatter(execution.displayName, execution.errorCode!)
      : `Table "${execution.displayName}" failed to apply${execution.errorCode ? ` (error: ${execution.errorCode})` : ''} and is not live yet. Do not treat it as missing or wire dependent workflows or rows to it; explain the failure clearly and offer to retry or propose a fresh table.`;
    return {
      error: 'table-creation-failed' as const,
      tableId,
      tableName: execution.displayName,
      proposalId: execution.proposalId,
      phase: 'blocked' as const,
      executionErrorCode: execution.errorCode,
      instruction,
    };
  }
  return {
    error: 'table-still-applying' as const,
    tableId,
    tableName: execution.displayName,
    proposalId: execution.proposalId,
    phase: execution.phase,
    instruction: `Table "${execution.displayName}" is still being created and applied (phase: ${execution.phase}). Wait briefly and check schema.status again before wiring dependent workflows or writing rows.`,
  };
}

export async function unpublishedTableSignal(
  runtime: AgentStorage,
  workspaceId: string,
  actor: HumanActor,
  tableId: string,
) {
  if (!z.uuid().safeParse(tableId).success) return null;
  const execution = await withHuman(runtime, workspaceId, actor, 'read', async tx => {
    const row = (
      await tx.client.query<{
        proposal_id: string;
        phase: string;
        error_code: string | null;
        display_name: string;
      }>(
        `SELECT
           e.proposal_id,
           e.phase,
           e.error_code,
           COALESCE(
             c.display_name,
             (
               SELECT plan->'after'->>'label'
               FROM jsonb_array_elements(p.manifest->'plans') plan
               WHERE plan->'input'->>'tableId' = $1::text
               LIMIT 1
             ),
             'Untitled table'
           ) AS display_name
         FROM ${relation(tx, 'tf_table_executions')} e
         JOIN ${relation(tx, 'tf_table_proposals')} p ON p.id = e.proposal_id
         LEFT JOIN ${relation(tx, 'tf_table_catalog')} c ON c.id = e.table_id
         WHERE e.table_id = $1
           AND (c.id IS NULL OR c.applied_revision IS NULL)
           AND p.redacted_at IS NULL
           AND p.membership_id = $2
           AND p.user_id = $3
         ORDER BY e.created_at DESC
         LIMIT 1`,
        [tableId, actor.membershipId, actor.userId],
      )
    ).rows[0];
    if (!row) return null;
    return {
      proposalId: row.proposal_id,
      phase: row.phase,
      errorCode: row.error_code,
      displayName: row.display_name,
    };
  }).catch(() => null);
  return execution ? formatUnpublishedTableSignal(tableId, execution) : null;
}

export const rowWriteTools = new Set([
  'rows.create',
  'rows.create.batch',
  'rows.update',
  'rows.update.batch',
  'rows.delete',
]);
export const tableIdTools = new Set([
  ...rowWriteTools,
  'schema.inspect',
  'schema.status',
  'rows.list',
  'rows.summarize',
  'rows.classify',
  'rows.resolveReference',
  'rows.reverse',
  'rows.get',
]);
export const tasksRefusedTools: ReadonlySet<string> = new Set([...tableIdTools, 'rows.page', 'schema.context']);
export const taskRowCalls = new WeakSet<object>();
export const taskRowAttachments = new WeakMap<object, string[]>();
export const taskReminderInstructions: Partial<Record<string, string>> = {
  'reminder-target': 'Only the person assignee or a member mentioned in a comment on the task can be reminded.',
  'reminder-limit': 'This task already has 5 active reminders. Cancel one first.',
  'reminder-in-past': 'A one-time reminder must be in the future.',
  'unknown-time-zone': 'Use an IANA time zone such as Europe/London.',
  'tasks-upgrading': 'Tasks are being upgraded. Tell the person and try again later.',
  'not-a-task': 'This row is not a task.',
};
export const tableImportTools = new Set([
  'tables.import.attachments',
  'tables.import.file',
  'tables.import.paste',
  'tables.propose',
]);
export const memberErrorInstructions: Record<z.infer<typeof workspaceMemberErrorCodeSchema>, string> = {
  'member-table-protected': 'The Workspace members table schema is fixed and cannot be changed.',
  'member-field-protected': `${workspaceMembersInstruction} Members linked to an account or with a pending invitation cannot be deleted.`,
  'member-inactive': 'A linked member is inactive. Ask the user to choose an active member.',
  'member-unavailable': 'Workspace members are unavailable right now. Tell the user and do not retry in this reply.',
  'member-link-conflict': 'That member is linked to an account and cannot be changed this way.',
  'member-selection-required': 'Choose an existing member row first.',
  'member-profile-pending': 'Member profiles are still syncing. Tell the user and do not retry in this reply.',
  'member-profile-failed': 'Member profiles failed to sync. Tell the user and do not retry in this reply.',
};
export const freshIds = () => Array.from({ length: 32 }, () => randomUUID());
export const generationErrorInstructions: Partial<Record<string, string>> = {
  'stale-generation': 'The table schema changed. Call schema.inspect again, then retry with the new applied revision.',
  'duplicate-key': 'Another row already has the same value in a unique field. Use or update that row instead.',
  'linked-record': 'A linked row does not exist. Find it again with rows.resolveReference.',
  'not-found': 'The row no longer exists.',
};

export function rowWriteFailure(error: unknown, updating = false) {
  if (error instanceof WorkspaceMemberError)
    return { error: error.code, instruction: `Nothing changed. ${memberErrorInstructions[error.code]}` };
  if (error instanceof TableValidationError)
    return {
      error: 'invalid-values',
      message: error.message,
      ...(error.fieldId ? { fieldId: error.fieldId } : {}),
      instruction: updating
        ? 'No rows changed. Check the requested field against the current schema, then retry only that field. Do not ask for unchanged fields. Tell the person the failed change and one plain next step, without tool names, row IDs or tokens.'
        : 'Nothing changed. Fix the value for this field using the schema from schema.inspect, then try once more. Every required field needs a value.',
    };
  if (error instanceof GenerationError) {
    if (error.code === 'stale-record')
      return updating
        ? {
            ...recordConflict,
            instruction:
              'No rows changed. Read the current rows and retry only the requested fields with their latest tokens. Tell the person no rows changed and ask them to try the change again; never show tool names, row IDs or tokens.',
          }
        : recordConflict;
    const instruction = generationErrorInstructions[error.code];
    return instruction ? { error: error.code, instruction: `Nothing changed. ${instruction}` } : null;
  }
  if (error instanceof TableError && error.code === 'table-maintenance')
    return {
      error: 'table-maintenance',
      instruction: 'Nothing changed. The table is under maintenance. Tell the user and do not retry in this reply.',
    };
  return null;
}

export const unavailableBytes = () => Promise.reject(new Error('Chat file management reads no file bytes'));
type KnowledgeDrafts = ReturnType<typeof createKnowledgeDrafts>;
type KnowledgeEntry = Awaited<ReturnType<KnowledgeDrafts['get']>>;

export function knowledgeEntryView(entry: KnowledgeEntry) {
  return {
    documentId: entry.documentId,
    revisionId: entry.revisionId,
    kind: entry.kind,
    title: entry.title,
    parsing: entry.parsing,
    ...(entry.kind === 'file' ? { fileId: entry.fileId } : {}),
    ...(entry.kind === 'note' && entry.noteText !== undefined ? { noteText: entry.noteText } : {}),
  };
}

export async function ownKnowledgeEntry(
  knowledge: KnowledgeDrafts,
  workspaceId: string,
  userId: string,
  documentId: string,
) {
  try {
    return await knowledge.get(workspaceId, userId, documentId);
  } catch (error) {
    if (!(error instanceof AccessDenied)) throw error;
    return {
      error: 'not-found',
      instruction: "No entry with that ID is in the human's Knowledge. Call knowledge.list for their entries.",
    } as const;
  }
}

export const noKnowledgeChange = (error: string, instruction: string) => ({
  error,
  instruction: `Nothing changed. ${instruction}`,
});

export async function invokeMemory(
  runtime: AgentStorage,
  workspaceId: string,
  actor: HumanActor,
  callId: string,
  origin: Parameters<ReturnType<typeof createAuthoringDrafts>['change']>[3],
  call: Extract<FrameworkCall, { tool: 'memory.read' | 'memory.edit' | 'memory.forget' }>,
) {
  const drafts = createAuthoringDrafts(runtime);
  if (call.tool === 'memory.read') return drafts.readMemory(workspaceId, actor, origin.conversationId, call.path);
  if (call.tool === 'memory.forget') {
    const names = await drafts.forgetMemory(workspaceId, actor, origin, call.text, call.path);
    return names.length > 0
      ? {
          status: 'applied',
          change: { store: 'memory', operation: 'forget', title: names.join(', ').slice(0, 512) },
          instruction:
            'The text is forgotten for good. Confirm it briefly in one sentence without repeating the forgotten text.',
        }
      : {
          error: 'not-found',
          instruction:
            'Nothing was removed: memory does not contain that exact text. Call memory.read and copy it exactly.',
        };
  }
  const saved = await drafts.writeMemory(workspaceId, actor, callId, origin, {
    path: call.path,
    content: call.content,
    expectedRevisionId: call.revisionId,
    ...(call.name === undefined ? {} : { name: call.name }),
    ...(call.description === undefined ? {} : { description: call.description }),
  });
  if (saved.operation === 'unchanged')
    return { error: 'no-change', instruction: 'Nothing changed. The file already says exactly this.' };
  return {
    status: 'applied',
    change: { store: 'memory', operation: 'edit', title: saved.file.name },
    path: saved.file.path,
    revisionId: saved.file.revisionId,
    instruction:
      'Memory is updated. If the human asked for this, confirm it briefly in one sentence; otherwise carry on without mentioning it.',
  };
}
export async function knowledgeProposal(
  knowledge: KnowledgeDrafts,
  workspaceId: string,
  actor: HumanActor,
  call: Extract<FrameworkCall, { tool: 'knowledge.add' | 'knowledge.update' | 'knowledge.remove' }>,
): Promise<KnowledgeProposal | { error: string; instruction: string }> {
  async function file(fileId: string) {
    try {
      return await knowledge.readableFile(actor, fileId);
    } catch (error) {
      if (!(error instanceof AccessDenied)) throw error;
      return noKnowledgeChange(
        'file-unavailable',
        'The human cannot open that file, or it is a folder or in Trash. Pick a file from files.list.',
      );
    }
  }
  if (call.tool === 'knowledge.add') {
    if ((call.text === undefined) === (call.fileId === undefined))
      return noKnowledgeChange('invalid-arguments', 'Give text for a note or fileId for a file, not both.');
    if (call.text !== undefined) {
      if (!call.title) return noKnowledgeChange('invalid-arguments', 'A note needs a title.');
      return {
        kind: 'knowledge',
        targetId: randomUUID(),
        input: { operation: 'add', title: call.title, content: { kind: 'note', text: call.text } },
      };
    }
    const found = await file(call.fileId!);
    if ('error' in found) return found;
    for (let cursor: string | null | undefined; cursor !== null;) {
      const page = await knowledge.list(workspaceId, actor.userId, cursor ? { cursor } : {});
      const added = page.items.find(item => item.kind === 'file' && item.fileId === found.id);
      if (added)
        return noKnowledgeChange(
          'already-added',
          `“${found.name}” is already in Knowledge as documentId ${added.documentId}. Use knowledge.update to rename it.`,
        );
      cursor = page.nextCursor;
    }
    return {
      kind: 'knowledge',
      targetId: randomUUID(),
      input: {
        operation: 'add',
        title: call.title ?? found.name,
        content: { kind: 'file', fileId: found.id, fileName: found.name },
      },
    };
  }
  const current = await ownKnowledgeEntry(knowledge, workspaceId, actor.userId, call.documentId);
  if ('error' in current) return current;
  if (current.revisionId !== call.revisionId)
    return noKnowledgeChange(
      'draft-stale',
      'The entry changed since it was listed. Call knowledge.list and try again.',
    );
  if (call.tool === 'knowledge.remove')
    return {
      kind: 'knowledge',
      targetId: current.documentId,
      input: { operation: 'remove', expectedRevisionId: current.revisionId, title: current.title, entry: current.kind },
    };
  if (call.title === undefined && call.text === undefined)
    return noKnowledgeChange('no-change', 'Give a new title, new note text, or both.');
  const title = call.title ?? current.title;
  let content: Extract<KnowledgeProposal['input'], { operation: 'update' }>['content'];
  if (current.kind === 'file') {
    if (call.text !== undefined)
      return noKnowledgeChange(
        'invalid-arguments',
        'A Files entry takes only a new title. Change the file itself in Files.',
      );
    const found = await file(current.fileId);
    if ('error' in found) return found;
    content = { kind: 'file', fileId: found.id, fileName: found.name };
  } else {
    const text = call.text ?? current.noteText ?? '';
    if (text.length > 100_000)
      return noKnowledgeChange('note-too-long', 'This note is too long to change in chat. Edit it in Knowledge.');
    content = { kind: 'note', text };
  }
  if (
    title === current.title &&
    (current.kind === 'file' || content.kind === 'file' || content.text === current.noteText)
  )
    return noKnowledgeChange('no-change', 'The entry already has that title and text.');
  return {
    kind: 'knowledge',
    targetId: current.documentId,
    input: {
      operation: 'update',
      expectedRevisionId: current.revisionId,
      previousTitle: current.title,
      title,
      content,
    },
  };
}

export const mcpConnectionsUnavailable = {
  error: 'mcp-unavailable',
  instruction:
    'Custom MCP connections are not enabled on this server. Tell the human; an operator has to turn them on first.',
};
export const integrationsUnavailable = {
  error: 'integrations-unavailable',
  instruction: 'Connected accounts cannot be read here. Tell the human to use the Integrations page.',
};

export function libraryFiles(runtime: Runtime) {
  return createFiles(runtime, { putIfAbsent: unavailableBytes, read: unavailableBytes, remove: unavailableBytes });
}

export async function fileDraftItems(runtime: Runtime, workspaceId: string, actor: HumanActor, ids: readonly string[]) {
  return withHuman(runtime, workspaceId, actor, 'read', async (tx, human) => {
    const items: FilesProposal['input']['items'] = [];
    for (const id of ids) {
      const row = z
        .object({
          kind: z.enum(['file', 'folder']),
          name: z.string(),
          parent_id: z.uuid().nullable(),
          trashed: z.boolean(),
          parent_name: z.string().nullable(),
        })
        .optional()
        .parse(
          (
            await tx.client.query(
              `SELECT f.kind,f.name,f.parent_id,f.trashed_at IS NOT NULL AS trashed,p.name AS parent_name FROM ${relation(tx, 'tf_files')} f LEFT JOIN ${relation(tx, 'tf_files')} p ON p.id=f.parent_id WHERE f.id=$1 AND f.ready AND f.deleting_at IS NULL`,
              [id],
            )
          ).rows[0],
        );
      const notFound = {
        error: 'file-not-found',
        instruction: `No draft was created. ${id} is not a file or folder the human can open. Call files.list for current IDs.`,
      };
      if (!row) return notFound;
      try {
        await requireFileManager(tx, human, id);
      } catch (error) {
        if (!(error instanceof AccessDenied)) throw error;
        const readable = await fileRole(tx, human, id).then(
          () => true,
          (denied: unknown) => {
            if (denied instanceof AccessDenied) return false;
            throw denied;
          },
        );
        return readable
          ? {
              error: 'file-manager-required',
              instruction: `No draft was created. Only someone who manages “${row.name}” can change it. Ask its owner.`,
            }
          : notFound;
      }
      const parentReadable =
        row.parent_id !== null &&
        (await fileRole(tx, human, row.parent_id).then(
          () => true,
          (denied: unknown) => {
            if (denied instanceof AccessDenied) return false;
            throw denied;
          },
        ));
      items.push({
        id,
        kind: row.kind,
        name: row.name,
        parentId: row.parent_id,
        parentName: parentReadable ? row.parent_name : null,
        trashed: row.trashed,
      });
    }
    return items;
  });
}

export async function workflowStale<T>(proposal: Promise<T>) {
  try {
    return await proposal;
  } catch (error) {
    if (!(error instanceof AgentError) || error.code !== 'draft-stale') throw error;
    return workflowChanged;
  }
}
