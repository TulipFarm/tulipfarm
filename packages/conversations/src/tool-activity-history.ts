import { z } from 'zod';
import { qualified } from '@tulipfarm/workspace-storage/runtime';
import type { AuthorizationTransaction, HumanActor } from '@tulipfarm/access';
import {
  toolPresentation,
  toolOutcomeStatus,
  type ToolPresentation,
  type activityStatusSchema,
} from './tool-activity.ts';

const reference = z.object({ proposalId: z.uuid().optional(), batchId: z.uuid().optional() });
const operationRow = z.object({ operation: z.object({ kind: z.string() }).passthrough() });

export async function storedToolPresentation(
  tx: AuthorizationTransaction,
  actor: HumanActor,
  tool: string,
  call: unknown,
  activity?: string | null,
  callId?: string,
): Promise<ToolPresentation> {
  const table = (name: string) => qualified(tx.schema, name);
  const input = reference.safeParse(call);
  if (
    input.success &&
    input.data.proposalId &&
    ['google.status', 'google.execute', 'atlassian.proposal', 'atlassian.execute'].includes(tool)
  ) {
    const google = tool.startsWith('google.');
    const name = google ? 'tf_google_proposals' : 'tf_atlassian_proposals';
    if ((await tx.client.query('SELECT to_regclass($1) AS name', [table(name)])).rows[0]?.name) {
      const row = operationRow
        .optional()
        .parse(
          (
            await tx.client.query(`SELECT operation FROM ${table(name)} WHERE id=$1 AND membership_id=$2`, [
              input.data.proposalId,
              actor.membershipId,
            ])
          ).rows[0],
        );
      if (row) {
        const provider = google ? 'google' : 'atlassian';
        const value = toolPresentation(`${provider}.propose`, {
          tool: `${provider}.propose`,
          operation: row.operation,
        });
        return {
          ...value,
          label: `${tool.endsWith('.execute') ? 'Executing approved action' : 'Checking approval and outcome'}: ${value.label.replace(/^Preparing: /, '')}`,
        };
      }
    }
  }
  if (
    tool === 'github.personal.execute' &&
    input.success &&
    input.data.batchId &&
    (await tx.client.query('SELECT to_regclass($1) AS name', [table('tf_github_batches')])).rows[0]?.name
  ) {
    const row = (
      await tx.client.query(`SELECT snapshot FROM ${table('tf_github_batches')} WHERE id=$1 AND membership_id=$2`, [
        input.data.batchId,
        actor.membershipId,
      ])
    ).rows[0];
    const snapshot = z.object({ actions: z.array(z.object({ kind: z.string() })) }).safeParse(row?.snapshot);
    if (snapshot.success) {
      const value = toolPresentation('github.personal.propose', {
        tool: 'github.personal.propose',
        actions: snapshot.data.actions,
      });
      return { ...value, label: `Executing approved batch: ${value.label.replace(/^Preparing: /, '')}`.slice(0, 240) };
    }
  }
  if (
    tool === 'mcp.call' &&
    callId &&
    (await tx.client.query('SELECT to_regclass($1) AS name', [table('tf_mcp_actions')])).rows[0]?.name
  ) {
    const row = z
      .object({ tool_name: z.string() })
      .optional()
      .parse(
        (
          await tx.client.query(
            `SELECT tool_name FROM ${table('tf_mcp_actions')} WHERE id=$1 AND requester->>'membershipId'=$2`,
            [callId, actor.membershipId],
          )
        ).rows[0],
      );
    if (row) return { label: `Calling ${row.tool_name}`.slice(0, 240), brand: null };
  }
  const handle = z.object({ handle: z.string() }).safeParse(call);
  if (
    (tool === 'mcp.describe' || tool === 'mcp.call') &&
    callId &&
    handle.success &&
    (await tx.client.query('SELECT to_regclass($1) AS name', [table('tf_conversation_execution_steps')])).rows[0]?.name
  ) {
    const row = (
      await tx.client.query(
        `SELECT item->>'name' AS name FROM ${table('tf_conversation_execution_steps')} previous JOIN ${table('tf_conversation_tool_calls')} current ON current.turn_id=previous.turn_id CROSS JOIN LATERAL jsonb_array_elements(COALESCE(previous.output->'result'->'tools','[]'::jsonb)) item WHERE current.id=$1 AND item->>'handle'=$2 LIMIT 1`,
        [callId, handle.data.handle],
      )
    ).rows[0];
    const name = z.string().max(256).safeParse(row?.name);
    if (name.success)
      return { label: `${tool === 'mcp.describe' ? 'Inspecting' : 'Calling'} ${name.data}`.slice(0, 240), brand: null };
  }
  return toolPresentation(tool, call, activity);
}

export const tableProposalSupersededCondition = (table: (name: string) => string) =>
  `EXISTS (SELECT 1 FROM ${table('tf_table_proposals')} n WHERE n.conversation_id=p.conversation_id AND n.membership_id=p.membership_id AND (n.created_at,n.id)>(p.created_at,p.id)
    AND NOT EXISTS (SELECT 1 FROM ${table('tf_table_proposal_decisions')} nd WHERE nd.proposal_id=n.id AND nd.decision='reject')
    AND (n.manifest->>'revises'=p.id::text OR EXISTS (
      SELECT 1 FROM jsonb_array_elements(n.manifest->'plans') np, jsonb_array_elements(p.manifest->'plans') op
      WHERE np->'input'->>'kind'='schema' AND op->'input'->>'kind'='schema'
        AND (np->'input'->>'tableId'=op->'input'->>'tableId'
          OR (jsonb_typeof(np->'before')='null' AND jsonb_typeof(op->'before')='null'
            AND lower(btrim(np->'after'->>'label'))=lower(btrim(op->'after'->>'label')))))))`;

const autoTablePlansVersion = 175;

function autoAppliedPlans(version: number) {
  if (version < autoTablePlansVersion)
    return `jsonb_array_length(p.manifest->'plans')=1 AND p.manifest#>>'{plans,0,input,kind}' IN ('schema','import')`;
  return `NOT EXISTS (SELECT 1 FROM jsonb_array_elements(p.manifest->'plans') item
      WHERE COALESCE(item#>>'{input,kind}','') NOT IN ('schema','import'))`;
}

export function tablePlanApprovalReceipt(table: (name: string) => string, version: number, current = false) {
  if (version < 149) return 'false';
  return `EXISTS (SELECT 1 FROM ${table('tf_action_review_receipts')} receipt
    WHERE receipt.call_id=p.id AND receipt.conversation_id=p.conversation_id AND receipt.turn_id=p.turn_id
    AND receipt.action='create-table' AND receipt.result->>'digest'=p.digest
    AND receipt.result->>'decision'='plan-approval' AND ${autoAppliedPlans(version)}
    ${
      current
        ? `AND EXISTS (SELECT 1 FROM ${table('tf_agent_plans')} ap
          JOIN ${table('tf_agent_plan_approvals')} apa ON apa.plan_id=ap.id AND apa.revision=ap.content_revision
          WHERE ap.conversation_id=p.conversation_id AND ap.starter_user_id=p.user_id
          AND ap.starter_membership_id=p.membership_id AND ap.lifecycle='active')`
        : ''
    })`;
}

export function tablePolicyReceipt(table: (name: string) => string, version: number, current = false) {
  if (version < 113) return 'false';
  const plans =
    version < autoTablePlansVersion
      ? autoAppliedPlans(version)
      : current
        ? `(policy.mode='auto' OR ${autoAppliedPlans(version)})`
        : 'true';
  const workspacePolicy = `EXISTS (SELECT 1 FROM ${table('tf_action_review_receipts')} receipt
    ${
      current
        ? `JOIN ${table('tf_action_review')} policy ON policy.id=1 AND policy.revision=receipt.revision
      AND (policy.mode='auto' OR (policy.mode='ask' AND NOT ('create-table'=ANY(policy.actions))))`
        : ''
    }
    WHERE receipt.call_id=p.id AND receipt.conversation_id=p.conversation_id AND receipt.turn_id=p.turn_id
    AND receipt.action='create-table' AND receipt.result->>'digest'=p.digest AND ${plans})`;
  if (version < 149) return workspacePolicy;
  return `(${workspacePolicy} OR ${tablePlanApprovalReceipt(table, version, current)})`;
}

export function tablePolicyState(table: (name: string) => string, version: number) {
  return `CASE WHEN ${tablePolicyReceipt(table, version, true)} THEN 'current'
    WHEN ${tablePolicyReceipt(table, version)} THEN 'stopped' ELSE 'none' END`;
}

export const replacedProposalDetail = 'Replaced by a revision.';

async function tableProposalActivity(tx: AuthorizationTransaction, id: string): Promise<StoredToolActivity | null> {
  const table = (name: string) => qualified(tx.schema, name);
  if (!(await tx.client.query('SELECT to_regclass($1) AS name', [table('tf_table_proposals')])).rows[0]?.name)
    return null;
  const row = (
    await tx.client.query(
      `SELECT p.expires_at<=clock_timestamp() AS expired,jsonb_array_length(p.manifest->'plans') AS plans,
        (SELECT decision FROM ${table('tf_table_proposal_decisions')} WHERE proposal_id=p.id) AS decision,
        (SELECT operation FROM ${table('tf_table_proposal_controls')} WHERE proposal_id=p.id ORDER BY sequence DESC LIMIT 1) AS control,
        r.completed,r.failed,${tableProposalSupersededCondition(table)} AS superseded,
        ${tablePolicyState(table, Number('commonVersion' in tx && tx.commonVersion))} AS policy
      FROM ${table('tf_table_proposals')} p
      CROSS JOIN LATERAL (SELECT count(*) FILTER (WHERE receipt->>'status'='completed')::int AS completed,count(*) FILTER (WHERE receipt->>'status'='failed')::int AS failed
        FROM (SELECT DISTINCT ON(table_id) receipt FROM ${table('tf_table_proposal_receipts')} WHERE proposal_id=p.id ORDER BY table_id,attempt DESC) latest) r
      WHERE p.id=$1`,
      [id],
    )
  ).rows[0];
  const proposal = z
    .object({
      expired: z.boolean(),
      plans: z.int(),
      decision: z.enum(['approve', 'reject']).nullable(),
      control: z.enum(['cancel', 'resume']).nullable(),
      completed: z.int(),
      failed: z.int(),
      superseded: z.boolean(),
      policy: z.enum(['none', 'current', 'stopped']),
    })
    .safeParse(row);
  if (!proposal.success) return null;
  const value = proposal.data;
  if (value.completed === value.plans) return { status: 'completed' };
  if (value.decision === 'reject') return { status: 'cancelled', detail: 'Proposal declined.' };
  if (value.control === 'cancel' || value.expired) return { status: 'cancelled' };
  if (value.completed || value.failed) return { status: 'failed' };
  if (value.decision === 'approve' || value.policy === 'current') return { status: 'running' };
  if (value.policy === 'stopped')
    return { status: 'cancelled', detail: 'Workspace permissions changed. Ask Bud to create the table again.' };
  return value.superseded ? { status: 'completed', detail: replacedProposalDetail } : { status: 'waiting' };
}

type StoredToolRow = { id: string; tool: string; status: string; call?: unknown; output?: unknown };
const proposalOutcomes = new Map(
  Object.entries({
    'invalid-arguments': 'Corrected and resubmitted.',
    'workflow-active': 'Not archived: an active workflow uses this table.',
    'table-linked': 'Not archived: another table links to this table.',
    'invalid-transform': 'No review prepared: some row values don’t fit the changed fields.',
    'import-not-prepared': 'No review prepared: the file wasn’t read first.',
  }),
);
const importPlanOutcomes = new Set(['import-values-invalid', 'import-mapping-invalid']);
const askTableAccess = 'Ask a workspace admin to grant';
export const adminTableDenial =
  'This step was refused, and it didn’t change anything. Your admin role already includes full access to tables, so your role isn’t the cause. We don’t know the exact reason. Start a new chat and ask again.';
const proposalPlans = z.object({
  plans: z.array(z.object({ kind: z.string(), expectedRevision: z.string().nullable().optional() })).min(1),
});

export function deniedProposalDetail(call: unknown) {
  const input = z.object({ input: z.string() }).safeParse(call);
  if (!input.success) return undefined;
  let value: unknown;
  try {
    value = JSON.parse(input.data.input);
  } catch {
    return undefined;
  }
  const parsed = proposalPlans.safeParse(value);
  if (!parsed.success) return undefined;
  const plans = parsed.data.plans;
  if (plans.every(plan => plan.kind === 'schema' && plan.expectedRevision === null))
    return `Access denied. Adding this table needs Create tables for its owning team. ${askTableAccess} it to you or your team in Table access, then ask again.`;
  if (
    plans.every(plan => ['archive', 'restore'].includes(plan.kind) || (plan.kind === 'schema' && plan.expectedRevision))
  )
    return `Access denied. This change needs Read rows and Manage schema on the table. ${askTableAccess} them to you or your team in Table access, then ask again.`;
  if (plans.every(plan => plan.kind === 'records' || plan.kind === 'import'))
    return `Access denied. This change needs Read rows plus Create rows, Update rows or Delete rows on the table, depending on the change. ${askTableAccess} them to you or your team in Table access, then ask again.`;
  return undefined;
}
const rowWriteTools = new Set([
  'rows.create',
  'rows.create.batch',
  'rows.update',
  'rows.update.batch',
  'rows.delete',
  'tasks.create',
  'tasks.update',
  'tasks.assign',
]);
const rowReviewReasons: Record<string, (table?: string) => string> = {
  'too-many-rows': () => 'Changes to more than 5 rows in one request need your approval on a chat card.',
  'table-not-named': table =>
    `Rows are written directly only to a table you named${table ? `, and you didn’t name ${table.slice(0, 80)}` : ''}. This change needs your approval on a chat card.`,
  'table-change-pending': () => 'This reply prepared a table change, so row changes need your approval on a chat card.',
};
const rowReviewOutput = z.object({
  error: z.string().optional(),
  draftId: z.string().optional(),
  reason: z.string().optional(),
  table: z.string().optional(),
  alreadyWritten: z.int().positive().optional(),
  waitingDraftId: z.uuid().optional(),
  alreadyAdded: z.array(z.string()).optional(),
});
const rowReviewResult = (tool: string, output: unknown) => {
  if (!rowWriteTools.has(tool)) return undefined;
  const wrapped = z.object({ result: z.unknown() }).safeParse(output);
  return rowReviewOutput.safeParse(wrapped.success ? wrapped.data.result : output).data;
};

export function waitingRowDraft(tool: string, output: unknown) {
  const result = rowReviewResult(tool, output);
  return result?.error === 'approval-pending' && result.waitingDraftId
    ? { id: result.waitingDraftId, ...(result.table && { table: result.table.slice(0, 256) }) }
    : undefined;
}

export function rowReviewDetail(tool: string, output: unknown) {
  const parsed = rowReviewResult(tool, output);
  if (!parsed) return undefined;
  const { error, draftId, reason, table, alreadyWritten, alreadyAdded } = parsed;
  const why = reason ? rowReviewReasons[reason]?.(table) : undefined;
  if (error === 'review-unavailable')
    return 'Not written: this chat used content that can’t be shown for review, so it can’t change rows. Make the change in the table.';
  if (error === 'review-required')
    return `Not written. ${why ?? 'This chat used outside content, so each row change needs your approval on a chat card.'}`;
  if (error === 'approval-pending')
    return `Not written: a row change${table ? ` to ${table.slice(0, 80)}` : ''} in this chat is still waiting for your approval. Approve or dismiss that card first.`;
  if (error === 'rows-already-added')
    return alreadyAdded?.length
      ? `Not added again: ${alreadyAdded.length === 1 ? 'this row is' : 'these rows are'} already in ${table ? table.slice(0, 80) : 'the table'}.`
      : 'Not added: you dismissed these rows on an earlier card.';
  if (error === 'batch-required')
    return 'Not written: several new rows in one reply go together in one change, so they can be approved together.';
  if (draftId && why && alreadyWritten)
    return `Not written yet. This reply already added ${alreadyWritten} ${alreadyWritten === 1 ? 'row' : 'rows'} directly, and those stay. ${why}`;
  if (draftId && why) return `Not written yet. ${why}`;
  return undefined;
}

export type StoredToolActivity = {
  status: z.infer<typeof activityStatusSchema>;
  detail?: string;
  proposal?: true;
  workflows?: BlockingWorkflow[];
};
type BlockingWorkflow = z.infer<typeof blockingWorkflowsSchema>[number];
const blockingWorkflowsSchema = z.array(z.object({ id: z.uuid(), name: z.string().min(1).max(256) })).max(5);
const mcpEgressDeniedSchema = z.union([
  z.object({ error: z.literal('mcp-egress-denied') }),
  z.object({ result: z.object({ error: z.literal('mcp-egress-denied') }) }),
]);
const investigationBoundaryDeniedSchema = z.union([
  z.object({ error: z.literal('investigation-boundary-denied') }),
  z.object({ result: z.object({ error: z.literal('investigation-boundary-denied') }) }),
]);

const projectAudienceDenied = z.object({ error: z.literal('project-audience-denied') });
const projectAudienceDeniedSchema = z.union([projectAudienceDenied, z.object({ result: projectAudienceDenied })]);
export const privateQuestionActivity = {
  status: 'blocked' as const,
  detail:
    'The assistant had a question for you, but it isn’t shown here. Its reply used information that at least one person in this project can’t see. Ask again in a private chat outside this project.',
};
export const storedPrivateQuestion = (row: Pick<StoredToolRow, 'status' | 'output'>) =>
  row.status === 'blocked' && projectAudienceDeniedSchema.safeParse(row.output).success
    ? privateQuestionActivity
    : undefined;

const teamChoice = z.object({
  error: z.literal('agent-table-access-unavailable'),
  repairable: z.literal(true),
  details: z.object({
    reason: z.literal('enrolled-team-grant-incompatible'),
    compatibleTeams: z.array(z.object({ id: z.uuid() })).min(2),
  }),
});

export function teamChoiceActivity(output: unknown) {
  if (z.object({ result: teamChoice }).safeParse(output).success || teamChoice.safeParse(output).success)
    return { status: 'completed' as const, detail: 'Asked which team should provide table access.' };
}

export async function storedToolActivity(
  tx: AuthorizationTransaction,
  row: StoredToolRow,
  viewer: { admin?: boolean; actor?: HumanActor } = {},
): Promise<StoredToolActivity> {
  if (row.status === 'blocked' && row.tool === 'agents.draft') {
    const choice = teamChoiceActivity(row.output);
    if (choice) return choice;
  }
  const privateQuestion = storedPrivateQuestion(row);
  if (privateQuestion) return privateQuestion;
  if (row.status === 'blocked' && mcpEgressDeniedSchema.safeParse(row.output).success)
    return {
      status: 'blocked',
      detail:
        'Not run: this chat includes data from a connected integration, which TulipFarm doesn’t pass to other tools.',
    };
  if (row.status === 'blocked' && investigationBoundaryDeniedSchema.safeParse(row.output).success)
    return {
      status: 'blocked',
      detail:
        'Not run: this chat is in read-only GitHub investigation mode, which blocks other tools. End the investigation or start a new chat to use this tool.',
    };
  if (row.status === 'blocked' && row.tool === 'tables.propose') {
    const detail = viewer.admin ? adminTableDenial : deniedProposalDetail(row.call);
    if (detail) return { status: 'blocked', detail };
  }
  if (row.status === 'completed' && row.tool === 'tables.propose') {
    const result = z.object({ result: z.unknown() }).safeParse(row.output);
    const output = result.success ? result.data.result : row.output;
    const outcome = z
      .object({ error: z.string(), reason: z.string().min(1).optional(), workflows: z.unknown().optional() })
      .safeParse(output);
    const error = outcome.success ? outcome.data.error : undefined;
    const detail =
      error === 'invalid-arguments' && !(await resubmitted(tx, row.id))
        ? 'No review prepared: the request wasn’t valid.'
        : error && importPlanOutcomes.has(error) && outcome.data?.reason
          ? outcome.data.reason.slice(0, 400)
          : error && proposalOutcomes.get(error);
    const workflows =
      error === 'workflow-active' ? blockingWorkflowsSchema.safeParse(outcome.data?.workflows).data : undefined;
    if (detail) return { status: 'completed', detail, ...(workflows?.length ? { workflows } : {}) };
    const proposal = z.object({ id: z.uuid(), status: z.enum(['pending', 'saving']) }).safeParse(output);
    const activity = proposal.success ? await tableProposalActivity(tx, proposal.data.id) : null;
    if (activity) return { ...activity, proposal: true };
    if (proposal.success && proposal.data.status === 'saving')
      return { status: 'blocked', detail: 'Table creation could not be verified.' };
  }
  if (row.status === 'completed' && row.tool === 'tables.import.file') {
    const result = z.object({ result: z.unknown() }).safeParse(row.output);
    const failure = z
      .object({ error: z.literal('import-file-failed'), reason: z.string().min(1) })
      .safeParse(result.success ? result.data.result : row.output);
    if (failure.success) return { status: 'failed', detail: failure.data.reason.slice(0, 400) };
  }
  const status = await savedToolStatus(tx, row, viewer.actor);
  if (row.tool === 'files.read') {
    const wrapped = z.object({ result: z.unknown() }).safeParse(row.output);
    const result = z.object({ error: z.string() }).safeParse(wrapped.success ? wrapped.data.result : row.output);
    const details: Record<string, string> = {
      'file-source-required': "Couldn't tell which file to read",
      'file-not-found': 'File not found or unavailable',
      'file-trashed': 'File is in Trash. Restore it, then try again.',
    };
    const detail = result.success ? details[result.data.error] : undefined;
    if (detail) return { status, detail };
  }
  const detail = row.status === 'completed' ? rowReviewDetail(row.tool, row.output) : undefined;
  return detail ? { status, detail } : { status };
}

async function resubmitted(tx: AuthorizationTransaction, callId: string) {
  const table = qualified(tx.schema, 'tf_conversation_tool_calls');
  const result = await tx.client.query(
    `SELECT 1 FROM ${table} later JOIN ${table} call ON call.id=$1 WHERE later.turn_id=call.turn_id AND later.tool='tables.propose' AND later.sequence>call.sequence LIMIT 1`,
    [callId],
  );
  return Boolean(result.rowCount);
}

export async function storedToolStatus(
  tx: AuthorizationTransaction,
  row: StoredToolRow,
): Promise<z.infer<typeof activityStatusSchema>> {
  return (await storedToolActivity(tx, row)).status;
}

async function agentDraftStatus(
  tx: AuthorizationTransaction,
  actor: HumanActor,
  callId: string,
): Promise<StoredToolActivity['status'] | undefined> {
  const table = (name: string) => qualified(tx.schema, name);
  const receipt = (
    await tx.client.query(
      `SELECT r.outcome->>'kind' AS kind, a.status AS definition,
              r.outcome ? 'setupReceipt' AS has_setup, s.status AS setup
       FROM ${table('tf_conversation_tool_calls')} c
       JOIN ${table('tf_chat_authoring_drafts')} d ON d.id=c.id AND d.turn_id=c.turn_id
         AND d.conversation_id=c.conversation_id AND d.proposal->>'kind'='agent'
       JOIN ${table('tf_chat_authoring_decisions')} r ON r.draft_id=d.id AND r.membership_id=d.membership_id
       LEFT JOIN ${table('tf_agent_commands')} a ON a.id=(r.outcome->'receipt'->>'commandId')::uuid
         AND a.membership_id=d.membership_id AND a.user_id=d.user_id AND a.agent_id::text=d.proposal->>'targetId'
       LEFT JOIN ${table('tf_agent_setup_commands')} s ON s.id=(r.outcome->'setupReceipt'->>'commandId')::uuid
         AND s.membership_id=d.membership_id AND s.user_id=d.user_id AND s.agent_id=a.agent_id
         AND s.definition_command_id=a.id
       WHERE c.id=$1 AND c.tool='agents.draft' AND d.membership_id=$2 AND d.user_id=$3`,
      [callId, actor.membershipId, actor.userId],
    )
  ).rows[0];
  if (!receipt) return undefined;
  if (receipt.kind === 'dismissed') return 'cancelled';
  if (receipt.kind === 'unavailable') return 'blocked';
  if (receipt.kind === 'builder') return 'completed';
  if (receipt.kind !== 'agent') return 'unknown';
  if (receipt.definition === 'failed' || receipt.definition === 'conflict') return 'failed';
  if (receipt.setup === 'blocked') return 'blocked';
  if (receipt.setup === 'failed' || receipt.setup === 'conflict') return 'failed';
  if (receipt.definition === 'preparing' || receipt.setup === 'preparing') return 'running';
  if (receipt.definition !== 'accepted') return 'unknown';
  return !receipt.has_setup || receipt.setup === 'saved' || receipt.setup === 'active' ? 'completed' : 'unknown';
}

async function savedToolStatus(
  tx: AuthorizationTransaction,
  row: StoredToolRow,
  actor?: HumanActor,
): Promise<z.infer<typeof activityStatusSchema>> {
  const table = (name: string) => qualified(tx.schema, name);
  const result = z
    .object({ provider: z.never().optional(), result: z.unknown(), sources: z.array(z.unknown()) })
    .safeParse(row.output);
  if (row.status === 'completed') {
    const output = result.success ? result.data.result : row.output;
    if (row.tool === 'agents.draft' && actor) {
      const draft = z.object({ status: z.enum(['saving', 'pending']) }).safeParse(output);
      if (draft.success) {
        const current = await agentDraftStatus(tx, actor, row.id);
        if (current) return current;
        if (draft.data.status === 'saving') return 'unknown';
      }
    }
    return toolOutcomeStatus(output, row.tool);
  }
  if (row.status === 'blocked' || row.status === 'failed') return row.status;
  if (
    row.tool === 'mcp.call' &&
    (await tx.client.query('SELECT to_regclass($1) AS name', [table('tf_mcp_actions')])).rows[0]?.name
  ) {
    const action = (
      await tx.client.query(
        `SELECT r.status,c.deadline,d.decision,x.action_id AS cancelled,p.action_id AS permitted FROM ${table('tf_mcp_actions')} a LEFT JOIN ${table('tf_mcp_claims')} c ON c.action_id=a.id LEFT JOIN ${table('tf_mcp_receipts')} r ON r.action_id=a.id LEFT JOIN ${table('tf_mcp_decisions')} d ON d.action_id=a.id LEFT JOIN ${table('tf_mcp_cancellations')} x ON x.action_id=a.id LEFT JOIN ${table('tf_mcp_policy_evaluations')} p ON p.action_id=a.id WHERE a.id=$1`,
        [row.id],
      )
    ).rows[0];
    if (action?.status === 'succeeded') return 'completed';
    if (action?.status === 'outcome-unknown') return 'unknown';
    if (action?.cancelled) return 'cancelled';
    if (action?.decision === 'reject') return 'blocked';
    if (action && !action.deadline) return action.decision === 'approve' || action.permitted ? 'queued' : 'waiting';
  }
  if (
    row.tool === 'api.request' &&
    (await tx.client.query('SELECT to_regclass($1) AS name', [table('tf_api_calls')])).rows[0]?.name
  ) {
    const call = (
      await tx.client.query(
        `SELECT a.status,d.decision FROM ${table('tf_api_calls')} a LEFT JOIN ${table('tf_api_call_decisions')} d ON d.call_id=a.id WHERE a.id=$1`,
        [row.id],
      )
    ).rows[0];
    if (call?.status === 'awaiting-approval') return call.decision ? 'queued' : 'waiting';
  }
  if (row.tool === 'coding.run') {
    if ((await tx.client.query('SELECT to_regclass($1) AS name', [table('tf_coding_runs')])).rows[0]?.name) {
      const run = (
        await tx.client.query(`SELECT status, decision FROM ${table('tf_coding_runs')} WHERE id=$1`, [row.id])
      ).rows[0];
      if (run?.status === 'running') return 'running';
      if (run?.status === 'waiting') return run.decision === 'pending' ? 'waiting' : 'queued';
    }
    if (row.status === 'waiting') return 'running';
  }
  if (
    row.status === 'waiting' &&
    [
      'google.read',
      'google.propose',
      'google.status',
      'google.execute',
      'github.personal.read',
      'github.personal.download',
      'github.issue.read',
    ].includes(row.tool)
  )
    return 'running';
  return row.status === 'pending' ? 'queued' : row.status === 'waiting' ? 'waiting' : 'running';
}
