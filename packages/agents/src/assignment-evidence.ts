import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import {
  reconciliationObservationSchema,
  requirementVerifierSchema,
  readbackTargetSchema,
} from './assignment-evidence-contracts.ts';
import { hasAssignmentEvidence, relation, type AgentTransaction } from './store.ts';

export const maxEvidenceRetries = 2;
export const heldReasons = Object.freeze({
  reconcile: 'Needs reconciliation: an action outcome is unconfirmed',
  approval: 'Waiting for approval before closing',
  person: 'Waiting for a person to verify the work',
  evidence: 'Needs verification evidence before closing',
});
export type AssignmentIdentity = { table_id: string; row_id: string; generation: number };

export type RequirementVerifier = z.infer<typeof requirementVerifierSchema>;

export type HeldItem =
  | { kind: 'approval'; operationId: string; tool: string; next: 'person' }
  | { kind: 'approved'; operationId: string; tool: string; next: 'agent' }
  | { kind: 'effect'; operationId: string; tool: string; state: string; next: 'reconcile' }
  | { kind: 'conflict'; operationId: string; tool: string; next: 'reconcile' }
  | {
      kind: 'requirement';
      requirementId: string;
      description: string;
      verifier: RequirementVerifier;
      next: 'person' | 'agent';
    };
export type CompletionGate = {
  requirements: Awaited<ReturnType<typeof activeRequirements>>;
  held: HeldItem[];
  reason: string | null;
  next: 'reconcile' | 'person' | 'agent' | null;
};

const operationRowSchema = z.object({
  id: z.uuid(),
  tool: z.string(),
  call: z.record(z.string(), z.unknown()),
  status: z.string(),
  current: z.boolean(),
  state: z.string().nullable(),
});

const effectTools = ['mcp.call', 'google.propose', 'google.execute', 'atlassian.propose', 'atlassian.execute'];

async function operations(tx: AgentTransaction, tableId: string, rowId: string, generation: number) {
  return z.array(operationRowSchema).parse(
    (
      await tx.client.query(
        `WITH calls AS (
          SELECT c.id,c.call->>'tool' AS tool,c.call,c.status,r.generation=$3 AS current
          FROM ${relation(tx, 'tf_row_assignment_runs')} r
          JOIN ${relation(tx, 'tf_agent_task_runs')} b ON b.task_id=r.task_id
          JOIN ${relation(tx, 'tf_agent_tool_calls')} c ON c.run_id=b.run_id
          WHERE r.table_id=$1 AND r.row_id=$2
            AND (c.status IN ('pending','waiting') OR c.call->>'tool' LIKE 'slack.%' OR c.call->>'tool' = ANY($4::text[]))
        )
        SELECT calls.*,CASE
          WHEN calls.tool='mcp.call' THEN (
            SELECT CASE
              WHEN rc.status='succeeded' THEN NULL
              WHEN rc.status='outcome-unknown' AND NOT EXISTS (SELECT 1 FROM ${relation(tx, 'tf_mcp_reconciliations')} x WHERE x.action_id=a.id AND x.observation<>'still-unknown') THEN 'outcome-unknown'
              WHEN rc.action_id IS NULL AND cl.action_id IS NOT NULL THEN 'dispatched'
              WHEN cl.action_id IS NULL AND a.requires_consent AND a.expires_at>clock_timestamp()
                AND NOT EXISTS (SELECT 1 FROM ${relation(tx, 'tf_mcp_decisions')} d WHERE d.action_id=a.id)
                AND NOT EXISTS (SELECT 1 FROM ${relation(tx, 'tf_mcp_cancellations')} x WHERE x.action_id=a.id) THEN 'awaiting-approval'
              END
            FROM ${relation(tx, 'tf_mcp_actions')} a
            LEFT JOIN ${relation(tx, 'tf_mcp_claims')} cl ON cl.action_id=a.id
            LEFT JOIN ${relation(tx, 'tf_mcp_receipts')} rc ON rc.action_id=a.id
            WHERE a.id=calls.id)
          WHEN calls.tool LIKE 'slack.%' THEN (
            SELECT CASE
              WHEN e.state IN ('sending','retry','unknown') THEN e.state
              WHEN e.state='reauthorization-required' THEN e.state
              WHEN e.state='pending' AND a.approval_required AND a.expires_at>clock_timestamp()
                AND NOT EXISTS (SELECT 1 FROM ${relation(tx, 'tf_slack_action_decisions')} d WHERE d.action_id=a.id) THEN 'awaiting-approval'
              END
            FROM ${relation(tx, 'tf_slack_actions')} a
            JOIN ${relation(tx, 'tf_slack_action_effects')} e ON e.action_id=a.id
            WHERE a.id=calls.id)
          WHEN calls.tool='google.propose' THEN (
            SELECT CASE
              WHEN g.proposal_id IS NULL AND p.expires_at>clock_timestamp() AND d.decision IS NULL THEN 'awaiting-approval'
              WHEN g.proposal_id IS NULL AND p.expires_at>clock_timestamp() AND d.decision='approve' THEN 'approved'
              END
            FROM ${relation(tx, 'tf_google_proposals')} p
            LEFT JOIN ${relation(tx, 'tf_google_decisions')} d ON d.proposal_id=p.id
            LEFT JOIN ${relation(tx, 'tf_google_receipts')} g ON g.proposal_id=p.id
            WHERE p.command_id=calls.id ORDER BY p.created_at DESC LIMIT 1)
          WHEN calls.tool='google.execute' AND calls.call->>'proposalId' ~ '^[0-9a-fA-F-]{36}$' THEN (
            SELECT g.status FROM ${relation(tx, 'tf_google_receipts')} g
            WHERE g.proposal_id=(calls.call->>'proposalId')::uuid AND g.status IN ('executing','outcome-unknown'))
          WHEN calls.tool='atlassian.propose' THEN (
            SELECT CASE
              WHEN g.proposal_id IS NULL AND p.expires_at>clock_timestamp() AND d.decision IS NULL THEN 'awaiting-approval'
              WHEN g.proposal_id IS NULL AND p.expires_at>clock_timestamp() AND d.decision='approve' THEN 'approved'
              END
            FROM ${relation(tx, 'tf_atlassian_proposals')} p
            LEFT JOIN ${relation(tx, 'tf_atlassian_decisions')} d ON d.proposal_id=p.id
            LEFT JOIN ${relation(tx, 'tf_atlassian_receipts')} g ON g.proposal_id=p.id
            WHERE p.command_id=calls.id ORDER BY p.created_at DESC LIMIT 1)
          WHEN calls.tool='atlassian.execute' AND calls.call->>'proposalId' ~ '^[0-9a-fA-F-]{36}$' THEN (
            SELECT g.status FROM ${relation(tx, 'tf_atlassian_receipts')} g
            WHERE g.proposal_id=(calls.call->>'proposalId')::uuid AND g.status IN ('executing','outcome-unknown'))
          END AS state
        FROM calls`,
        [tableId, rowId, generation, effectTools],
      )
    ).rows,
  );
}

async function reconciliations(tx: AgentTransaction, tableId: string, rowId: string) {
  const rows = z.array(z.object({ operation_id: z.uuid(), observation: reconciliationObservationSchema })).parse(
    (
      await tx.client.query(
        `SELECT DISTINCT operation_id,observation FROM (
          SELECT operation_id,observation,ordinal,max(ordinal) FILTER (WHERE resolves_conflict) OVER (PARTITION BY operation_id) AS resolved
          FROM ${relation(tx, 'tf_row_assignment_reconciliations')}
          WHERE table_id=$1 AND row_id=$2 AND observation<>'still-unknown'
        ) history WHERE resolved IS NULL OR ordinal>=resolved`,
        [tableId, rowId],
      )
    ).rows,
  );
  const observed = new Map<string, Set<string>>();
  for (const row of rows)
    observed.set(row.operation_id, (observed.get(row.operation_id) ?? new Set()).add(row.observation));
  return observed;
}

async function activeRequirements(
  tx: AgentTransaction,
  { table_id: tableId, row_id: rowId, generation }: AssignmentIdentity,
) {
  return z
    .array(
      z.object({
        id: z.uuid(),
        description: z.string(),
        verifier: requirementVerifierSchema,
        target: readbackTargetSchema.nullable(),
        satisfied: z.boolean(),
      }),
    )
    .parse(
      (
        await tx.client.query(
          `SELECT q.id,q.description,q.verifier,q.target,EXISTS (
            SELECT 1 FROM ${relation(tx, 'tf_row_assignment_evidence')} e
            WHERE e.requirement_id=q.id AND e.generation=q.generation AND (q.verifier='readback' OR e.source='person')
          ) AS satisfied
          FROM ${relation(tx, 'tf_row_assignment_requirements')} q
          WHERE q.table_id=$1 AND q.row_id=$2 AND q.generation=$3 AND q.withdrawn_at IS NULL
          ORDER BY q.created_at,q.id`,
          [tableId, rowId, generation],
        )
      ).rows,
    );
}

export async function completionGate(tx: AgentTransaction, assignment: AssignmentIdentity): Promise<CompletionGate> {
  if (!hasAssignmentEvidence(tx)) return { requirements: [], held: [], reason: null, next: null };
  const held: HeldItem[] = [];
  const { readOnlyCall } = await import('./tools-catalog.ts');
  const observed = await reconciliations(tx, assignment.table_id, assignment.row_id);
  for (const operation of await operations(tx, assignment.table_id, assignment.row_id, assignment.generation)) {
    const reconciled = observed.get(operation.id);
    if (reconciled && reconciled.size > 1) {
      held.push({ kind: 'conflict', operationId: operation.id, tool: operation.tool, next: 'reconcile' });
      continue;
    }
    if (
      operation.state === 'awaiting-approval' ||
      (operation.status === 'waiting' && operation.current && !reconciled)
    ) {
      held.push({ kind: 'approval', operationId: operation.id, tool: operation.tool, next: 'person' });
      continue;
    }
    if (operation.state === 'approved') {
      held.push({ kind: 'approved', operationId: operation.id, tool: operation.tool, next: 'agent' });
      continue;
    }
    const uncertain =
      operation.state !== null || (operation.status === 'pending' && !readOnlyCall(operation.call as { tool: string }));
    if (uncertain && !reconciled)
      held.push({
        kind: 'effect',
        operationId: operation.id,
        tool: operation.tool,
        state: operation.state ?? 'no-recorded-outcome',
        next: 'reconcile',
      });
  }
  const requirements = await activeRequirements(tx, assignment);
  for (const requirement of requirements) {
    if (requirement.satisfied) continue;
    held.push({
      kind: 'requirement',
      requirementId: requirement.id,
      description: requirement.description,
      verifier: requirement.verifier,
      next: requirement.verifier === 'person' ? 'person' : 'agent',
    });
  }
  const next = held.some(item => item.next === 'reconcile')
    ? 'reconcile'
    : held.some(item => item.next === 'person')
      ? 'person'
      : held.length
        ? 'agent'
        : null;
  const reason =
    next === 'reconcile'
      ? heldReasons.reconcile
      : next === 'person'
        ? held.some(item => item.kind === 'approval')
          ? heldReasons.approval
          : heldReasons.person
        : next === 'agent'
          ? heldReasons.evidence
          : null;
  return { requirements, held, reason, next };
}

const evidenceLine = /^\s*\**EVIDENCE:\**\s*([0-9a-fA-F-]{36})\s+(\S{1,500})\s*(.*)$/i;
export type EvidenceClaim = { requirementId: string; recordId: string; summary: string };
export function parseEvidenceLine(line: string): EvidenceClaim | null {
  const match = evidenceLine.exec(line);
  if (!match) return null;
  const requirementId = z.uuid().safeParse(match[1]!.toLowerCase());
  if (!requirementId.success) return null;
  return {
    requirementId: requirementId.data,
    recordId: match[2]!,
    summary: (match[3]?.trim() || `Read back ${match[2]}`).slice(0, 2000),
  };
}

export async function recordReadbackEvidence(
  tx: AgentTransaction,
  assignment: AssignmentIdentity,
  taskId: string,
  claims: readonly EvidenceClaim[],
) {
  if (!hasAssignmentEvidence(tx) || claims.length === 0) return [];
  const accepted: string[] = [];
  for (const claim of claims.slice(0, 16)) {
    const requirement = z
      .object({ created_at: z.date(), target: readbackTargetSchema })
      .optional()
      .parse(
        (
          await tx.client.query(
            `SELECT created_at,target FROM ${relation(tx, 'tf_row_assignment_requirements')}
            WHERE id=$1 AND table_id=$2 AND row_id=$3 AND generation=$4 AND withdrawn_at IS NULL AND verifier='readback'`,
            [claim.requirementId, assignment.table_id, assignment.row_id, assignment.generation],
          )
        ).rows[0],
      );
    if (!requirement || claim.recordId !== requirement.target.recordId) continue;
    const readback = z
      .object({ id: z.uuid() })
      .optional()
      .parse(
        (
          await tx.client.query(
            `SELECT c.id FROM ${relation(tx, 'tf_row_assignment_runs')} r
            JOIN ${relation(tx, 'tf_agent_task_runs')} b ON b.task_id=r.task_id
            JOIN ${relation(tx, 'tf_agent_runs')} ar ON ar.id=b.run_id
            JOIN ${relation(tx, 'tf_agent_tool_calls')} c ON c.run_id=b.run_id
            WHERE r.task_id=$1 AND r.table_id=$4 AND r.row_id=$5 AND r.generation=$6
              AND ar.created_at>=$2 AND c.status='completed' AND c.result IS NOT NULL
              AND NOT (jsonb_typeof(c.result)='object' AND c.result ? 'error')
              AND c.call->>'tool'='rows.get' AND c.call->>'tableId'=$7 AND c.call->>'recordId'=$3
              AND c.result#>>'{record,id}'=$3
              AND c.result#>ARRAY['record','values',$8::text,'value']=to_jsonb($9::text)
            ORDER BY c.sequence DESC LIMIT 1`,
            [
              taskId,
              requirement.created_at,
              claim.recordId,
              assignment.table_id,
              assignment.row_id,
              assignment.generation,
              requirement.target.tableId,
              requirement.target.fieldId,
              requirement.target.expected,
            ],
          )
        ).rows[0],
      );
    if (!readback) continue;
    const inserted = await tx.client.query(
      `INSERT INTO ${relation(tx, 'tf_row_assignment_evidence')}(id,requirement_id,generation,source,task_id,call_id,record_id,summary)
      VALUES($1,$2,$3,'tool-call',$4,$5,$6,$7) ON CONFLICT DO NOTHING`,
      [randomUUID(), claim.requirementId, assignment.generation, taskId, readback.id, claim.recordId, claim.summary],
    );
    if (inserted.rowCount) accepted.push(claim.requirementId);
  }
  return accepted;
}

export async function heldRetries(tx: AgentTransaction, tableId: string, rowId: string, generation: number) {
  return z.coerce.number().parse(
    (
      await tx.client.query(
        `SELECT count(*) AS count FROM ${relation(tx, 'tf_row_thread_items')}
        WHERE table_id=$1 AND row_id=$2 AND kind='event' AND event->>'type'='completion-held'
          AND event->>'generation'=$3 AND (event->>'retry')::boolean`,
        [tableId, rowId, String(generation)],
      )
    ).rows[0]?.count ?? 0,
  );
}

export async function evidenceBrief(tx: AgentTransaction, assignment: AssignmentIdentity) {
  if (!hasAssignmentEvidence(tx)) return [];
  const gate = await completionGate(tx, assignment);
  const { requirements } = gate;
  const lines: string[] = [];
  if (requirements.length) {
    lines.push('Verification requirements (the row closes only when each one has evidence):');
    for (const requirement of requirements)
      lines.push(
        `- ${requirement.id} [${requirement.satisfied ? 'verified' : requirement.verifier === 'person' ? 'needs a person to verify' : 'needs your readback'}]: ${requirement.description.slice(0, 300)}${requirement.target ? ` rows.get ${JSON.stringify(requirement.target)}` : ''}`,
      );
    lines.push(
      'For a readback requirement, read the authoritative record back with a read-only tool, then add a line "EVIDENCE: <requirement id> <record id> <short summary>" naming the record ID exactly as that readback returned it.',
    );
  }
  const unresolved = gate.held.filter(item => item.kind === 'effect' || item.kind === 'conflict');
  if (unresolved.length) {
    lines.push(
      'Actions with an unconfirmed outcome. Never repeat them, even under a new request; read them back and report:',
    );
    for (const item of unresolved.slice(0, 10))
      lines.push(
        `- operation ${item.operationId} (${item.tool}): ${item.kind === 'effect' ? item.state : 'conflicting reconciliation'}`,
      );
  }
  const approvals = gate.held.filter(item => item.kind === 'approval' || item.kind === 'approved');
  if (approvals.length) {
    lines.push('Approval-gated actions (a request is not an approval):');
    for (const item of approvals.slice(0, 10))
      lines.push(
        `- operation ${item.operationId} (${item.tool}): ${item.kind === 'approval' ? 'awaiting a decision' : 'approved, not yet executed'}`,
      );
  }
  return lines.length ? [...lines, ''] : [];
}

export async function rowOperationExists(tx: AgentTransaction, tableId: string, rowId: string, operationId: string) {
  return Boolean(
    (
      await tx.client.query(
        `SELECT 1 FROM ${relation(tx, 'tf_row_assignment_runs')} r
        JOIN ${relation(tx, 'tf_agent_task_runs')} b ON b.task_id=r.task_id
        JOIN ${relation(tx, 'tf_agent_tool_calls')} c ON c.run_id=b.run_id
        WHERE r.table_id=$1 AND r.row_id=$2 AND c.id=$3 LIMIT 1`,
        [tableId, rowId, operationId],
      )
    ).rowCount,
  );
}
