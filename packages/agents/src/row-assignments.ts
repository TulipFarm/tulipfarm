import { createHash, randomUUID } from 'node:crypto';
import { checkpointsInstalled, escalateCheckpoints } from './assignment-checkpoints.ts';
import { prerequisiteHold, prerequisitesInstalled } from './assignment-prerequisites.ts';
import { z } from 'zod';
import {
  AccessDenied,
  agentInvocationPredicate,
  requireTablePermission,
  runnableAgentPredicate,
} from '@tulipfarm/access';
import {
  activeGeneration,
  lockCatalogs,
  lockIdentities,
  readRecord,
  tryLockRows,
  writeRunState,
} from '@tulipfarm/tables/store';
import { recordsTypedWrites } from '@tulipfarm/tables/typed-writes';
import { formatTaskKey, taskKeysReady, taskNumberOf } from '@tulipfarm/tables/task-keys';
import { taskFields, type RunState } from '@tulipfarm/tables/tasks-table';
import { canWriteTask, resolveTaskResponders } from '@tulipfarm/tables/task-privacy';
import { enqueueTaskOriginUpdate } from '@tulipfarm/tables/task-origin';
import type { TableDefinition, TableValues } from '@tulipfarm/tables/definition';
import {
  agentCompatibility,
  hasAssignmentEvidence,
  relation,
  type AgentStorage,
  type AgentTransaction,
} from './store.ts';
import { lockTask, tryLockTask } from './task-approval-gate.ts';
import { recordsTaskFailure } from './task-pause.ts';
import { relationInstalled } from '@tulipfarm/workspace-storage/transaction-reads';
import { agentDefinitionSchema, defaultTaskLimits, type taskLimitsSchema } from './contracts.ts';
import { resolveTaskWaitingRecipients } from './escalation-recipients.ts';
import {
  completionGate,
  evidenceBrief,
  type AssignmentIdentity,
  heldRetries,
  maxEvidenceRetries,
  parseEvidenceLine,
  recordReadbackEvidence,
  type EvidenceClaim,
} from './assignment-evidence.ts';
import { listRowAttachments, type RowAttachment } from './row-attachments.ts';
import { isRoundTypedByOwner, isRowPrivateToOwner, lockRowSharing } from './owner-started.ts';
import { createRowClarification, clarificationDraftFor, parseClarificationBlock } from './task-clarifications.ts';
import {
  cancelRowWaitConditions,
  parseWaitForLine,
  replaceRowWaitConditions,
  type WaitConditionSpec,
} from './wait-conditions.ts';

const cappedRunCredits = 200;
const creditUnit = '1000000000000';
const defaultAgentConcurrency = 3;
const defaultWorkspaceConcurrency = 10;
const claimTimeoutSeconds = 120;
const maxWakeDays = 30;
const neutralSummaries = { waiting: 'Needs a person', done: 'Done', failed: 'The run failed' };
const pauseReasons: Record<string, string> = {
  user: 'Paused by a person',
  'limit.toolCalls': 'Run limit reached',
  'limit.activeTime': 'Run limit reached',
  'limit.credits': 'Run limit reached',
  'limit.steps': 'Run limit reached',
  'limit.workspaceCredits': 'Out of credits',
  model: 'The model is unavailable',
  context: 'The context is too large',
  file: "A file couldn't be read",
  plan: 'Its plan was stopped',
  approval: 'Waiting for approval',
  decision: "The agent couldn't continue",
};
const failureReasons: Record<string, string> = {
  'authority-revoked': 'Agent permissions or activation changed before the run could finish',
  internal: 'The run failed unexpectedly',
};

type Starter = (
  workspaceId: string,
  userId: string,
  input: {
    requestId: string;
    agentId: string;
    text: string;
    limits: z.infer<typeof taskLimitsSchema>;
    sources: RowFileSource[];
  },
  tableId: string,
  rowId: string,
) => Promise<{ id: string }>;
type Pauser = (workspaceId: string, userId: string, taskId: string) => Promise<unknown>;

const assignmentSchema = z.object({
  table_id: z.uuid(),
  row_id: z.uuid(),
  agent_id: z.uuid(),
  sponsor_membership_id: z.uuid(),
  generation: z.coerce.number(),
  run_state: z.enum(['queued', 'working', 'waiting', 'done', 'failed', 'stopped']),
  current_task_id: z.uuid().nullable(),
  pending_wakes: z.number(),
});

const requestId = (seed: string) => {
  const hex = createHash('sha256').update(`row-assignment:${seed}`).digest('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-5${hex.slice(13, 16)}-${((parseInt(hex[16]!, 16) & 3) | 8).toString(16)}${hex.slice(17, 20)}-${hex.slice(20, 32)}`;
};

export function readRunReply(text: string, now = new Date()) {
  type Outcome = 'done' | 'waiting' | 'continue';
  let outcome = 'continue' as Outcome;
  let reason: string | null = null;
  let wakeAt: Date | null = null;
  const waitFor: WaitConditionSpec[] = [];
  const evidence: EvidenceClaim[] = [];
  const kept: string[] = [];
  for (const line of text.split('\n')) {
    const status = /^\s*\**STATUS:\**\s*(done|waiting|continue)\b\s*(.*)$/i.exec(line);
    const wake = /^\s*\**WAKE:\**\s*(\S+)\s*$/i.exec(line);
    const wait = parseWaitForLine(line);
    const claim = parseEvidenceLine(line);
    if (status) {
      outcome = status[1]!.toLowerCase() as Outcome;
      reason = status[2]?.trim().slice(0, 200) || null;
    } else if (wake) {
      const at = new Date(wake[1]!);
      if (!Number.isNaN(at.getTime()) && at > now && at.getTime() - now.getTime() <= maxWakeDays * 86400000)
        wakeAt = at;
    } else if (wait) {
      waitFor.push(wait);
    } else if (claim) {
      evidence.push(claim);
    } else kept.push(line);
  }
  return { outcome, reason, wakeAt, waitFor, evidence, note: kept.join('\n').trim() };
}

function displayValue(definition: TableDefinition, fieldId: string, values: TableValues): string | null {
  const field = definition.fields.find(candidate => candidate.id === fieldId);
  const value = values[fieldId as keyof TableValues];
  if (!field || !value) return null;
  switch (value.kind) {
    case 'text':
    case 'numeric':
    case 'date':
    case 'timestamp':
      return value.value;
    case 'boolean':
      return value.value ? 'Yes' : 'No';
    case 'single-select':
      return field.kind === 'single-select'
        ? (field.options.find(option => option.id === value.optionId)?.label ?? null)
        : null;
    case 'multi-select':
      return field.kind === 'multi-select'
        ? field.options
            .filter(option => value.optionIds.includes(option.id))
            .map(option => option.label)
            .join(', ')
        : null;
    case 'relationship':
      return value.recordIds.map(id => `row ${id}`).join(', ');
    case 'actor':
      return `${value.actor.type} ${value.actor.id}`;
    default:
      return null;
  }
}

export async function rowExists(tx: AgentTransaction, tableId: string, rowId: string) {
  const generation = await activeGeneration(tx, tableId).catch(() => null);
  return Boolean(generation && (await readRecord(tx, generation, rowId)));
}

export async function rowTitle(tx: AgentTransaction, tableId: string, rowId: string) {
  const generation = await activeGeneration(tx, tableId);
  const row = await readRecord(tx, generation, rowId);
  if (!row) return null;
  const { definition } = generation;
  const field =
    definition.fields.find(candidate => candidate.id === taskFields.title) ??
    definition.fields.find(candidate => candidate.kind === 'text');
  return {
    table: definition.label,
    title: field ? (displayValue(definition, field.id, row.values)?.slice(0, 200) ?? null) : null,
  };
}

async function loadAgentSetup(tx: AgentTransaction, agentId: string) {
  const row = (
    await tx.client.query(
      `SELECT d.definition,a.scope
       FROM ${relation(tx, 'tf_agent_activations')} a
       JOIN ${relation(tx, 'tf_agent_definitions')} d
         ON d.agent_id = a.agent_id AND d.revision = a.definition_revision
       WHERE a.agent_id = $1 AND a.revoked_at IS NULL AND a.superseded_by_activation_id IS NULL
       ORDER BY a.activated_at DESC NULLS LAST, a.id DESC
       LIMIT 1`,
      [agentId],
    )
  ).rows[0] as { definition?: unknown; scope?: unknown } | undefined;
  const parsed = agentDefinitionSchema.safeParse(row?.definition);
  const scope = z.array(z.object({ assetId: z.string(), permissions: z.array(z.string()) })).safeParse(row?.scope);
  return {
    defaults: parsed.success ? (parsed.data.defaults ?? null) : null,
    readsTable: (tableId: string) =>
      scope.success &&
      scope.data.some(entry => entry.assetId === tableId && entry.permissions.includes('table.row.read')),
  };
}

type RowFileSource = { kind: 'row-attachment'; tableId: string; attachmentId: string };
const briefFiles = 8;
const fileNames = (files: readonly RowAttachment[] | undefined) =>
  files?.length ? ` [files: ${files.map(file => `${file.filename} (${file.mediaType}, ${file.id})`).join('; ')}]` : '';
const rowFileSources = (tableId: string, files: readonly RowAttachment[]): RowFileSource[] =>
  files.map(file => ({ kind: 'row-attachment', tableId, attachmentId: file.id }));

async function runBrief(
  tx: AgentTransaction,
  tableId: string,
  rowId: string,
  agentName: string,
  agentId?: string,
  assignmentGeneration?: number,
) {
  const generation = await activeGeneration(tx, tableId);
  const row = await readRecord(tx, generation, rowId);
  if (!row) return null;
  const taskNumber = (await taskKeysReady(tx)) ? await taskNumberOf(tx, tableId, rowId) : null;
  const taskKey = taskNumber !== null ? formatTaskKey(taskNumber) : null;
  const { definition } = generation;
  const fields = definition.fields
    .filter(field => field.id !== taskFields.runState)
    .map(field => {
      const value = displayValue(definition, field.id, row.values);
      return value === null
        ? null
        : `- ${field.label}: ${value.slice(0, field.id === taskFields.description ? 3000 : 400)}`;
    })
    .filter(Boolean);
  const files = await listRowAttachments(tx, tableId, rowId);
  if (files.description.length) fields.push(`- Files on the description:${fileNames(files.description)}`);
  const items = z
    .array(
      z.object({
        id: z.string(),
        kind: z.string(),
        body: z.string().nullable(),
        event: z.record(z.string(), z.unknown()).nullable(),
        author: z.string().nullable(),
        deleted_at: z.date().nullable(),
      }),
    )
    .parse(
      (
        await tx.client.query(
          `SELECT * FROM (SELECT i.kind,i.body,i.event,i.created_at,i.id,i.deleted_at,
            COALESCE(ag.display_name,CASE WHEN i.author_membership_id IS NOT NULL THEN 'member ' || i.author_membership_id END) AS author
          FROM ${relation(tx, 'tf_row_thread_items')} i
          LEFT JOIN ${relation(tx, 'tf_agents')} ag ON ag.id=i.author_agent_id
          WHERE i.table_id=$1 AND i.row_id=$2 ORDER BY i.created_at DESC,i.id DESC LIMIT 20) recent ORDER BY created_at,id`,
          [tableId, rowId],
        )
      ).rows,
    )
    .filter(item => !item.deleted_at);
  const thread = items.map(item =>
    item.kind === 'event'
      ? `- event: ${JSON.stringify(item.event)}`
      : `- ${item.kind} by ${item.author ?? 'a member'}: ${(item.body ?? '').slice(0, 600)}${fileNames(files.comments.get(item.id))}`,
  );
  const sources = rowFileSources(tableId, [
    ...files.description,
    ...[...items].reverse().flatMap(item => files.comments.get(item.id) ?? []),
  ]).slice(0, briefFiles);
  const setup = agentId ? await loadAgentSetup(tx, agentId) : null;
  const defaults = setup?.defaults ?? null;
  const defaultLines: string[] = [];
  if (defaults?.context) defaultLines.push(`- Default context: ${defaults.context.slice(0, 1200)}`);
  if (defaults?.githubRepository) defaultLines.push(`- Default GitHub repository: ${defaults.githubRepository}`);
  if (defaults?.githubConnection) {
    defaultLines.push(
      `- Default GitHub connection: ${defaults.githubConnection.kind} (${defaults.githubConnection.id})${defaults.githubConnection.allowWrites ? ', authorized for commits and pull requests' : ', read-only'}`,
    );
  }
  const evidenceLines =
    assignmentGeneration === undefined
      ? []
      : await evidenceBrief(tx, { table_id: tableId, row_id: rowId, generation: assignmentGeneration });
  const text = [
    `You are ${agentName}, assigned to a row in the table "${definition.label}" (${taskKey ? `task ${taskKey}, ` : ''}table ${tableId}, row ${rowId}). Work on it now, on behalf of the member who assigned it.`,
    '',
    ...(defaultLines.length ? ['Agent defaults:', ...defaultLines, ''] : []),
    'Row fields:',
    ...fields,
    '',
    ...evidenceLines,
    thread.length ? 'Row thread, oldest first:' : 'The row thread is empty.',
    ...thread,
    '',
    'The row and its thread are your only memory between runs.',
    setup && !setup.readsTable(tableId)
      ? 'You cannot open this table, so do not call table tools for this table or row. Work from the fields and thread above; your reply and STATUS line still update the row.'
      : 'Use your table tools to read or edit the row when you have access.',
    ...(taskKey
      ? [
          `To delegate a subtask to another agent and be notified when it needs input or finishes, call tasks.create with parentKey "${taskKey}" and assignee "agent:<id>". To answer a subtask that is waiting for input, call tasks.comment with that subtask's key.`,
        ]
      : []),
    ...(sources.length
      ? [
          'Files on the row are attached to this message, so you can see screenshots and read documents directly. Read any other listed file with files.read and its id as the source.',
        ]
      : []),
    'Before asking a person for missing details, first check your Agent defaults, the row thread, workspace Knowledge, and memory to infer anything unambiguous on your own (such as which repository, project, or channel applies).',
    'If inputs are still genuinely missing or ambiguous, gather ALL missing items into ONE structured clarification form instead of asking piecemeal. Include a fenced JSON block right after a "CLARIFICATION:" line with shape {"title":"...","summary":"...","fields":[{"id":"...","kind":"github_account|github_repository|select|text","label":"Plain label","description":"optional","required":true}]} (for select include "options":[{"value":"...","label":"..."}]). Use plain-language labels like "GitHub account" or "Repository", never vague terms like "GitHub source".',
    'Your reply is posted to the row thread as a progress note: say what you did, what you are waiting for and what comes next.',
    'End your reply with exactly one line: "STATUS: done" when the work is finished, "STATUS: waiting <short reason>" when you need a person, or "STATUS: continue" to keep working later.',
    `With "STATUS: continue" you may add a line "WAKE: <ISO 8601 time>" up to ${maxWakeDays} days ahead to be woken then, and optional "WAIT_FOR: http <https://...>" or "WAIT_FOR: email from=<addr> subject=<text> thread=<id>" lines to wake on external events.`,
  ].join('\n');
  return { text: text.length > 8000 ? `${text.slice(0, 7000)}\n…\n${text.slice(-900)}` : text, sources };
}

const visibleState = (state: string): RunState | null => (state === 'stopped' ? null : (state as RunState));

async function syncRunState(tx: AgentTransaction, tableId: string, rowId: string, state: string) {
  await writeRunState(tx, { tableId, recordId: rowId, state: visibleState(state) });
}

async function postNote(
  tx: AgentTransaction,
  assignment: { table_id: string; row_id: string; agent_id: string },
  taskId: string,
  kind: 'progress' | 'event',
  content: string | Record<string, unknown>,
) {
  await tx.client.query(
    `INSERT INTO ${relation(tx, 'tf_row_thread_items')}(id,table_id,row_id,kind,author_agent_id,agent_task_id,body,event) VALUES($1,$2,$3,$4,$5,$6,$7,$8)`,
    [
      randomUUID(),
      assignment.table_id,
      assignment.row_id,
      kind,
      assignment.agent_id,
      taskId,
      typeof content === 'string' ? content.slice(0, 20000) : null,
      typeof content === 'string' ? null : JSON.stringify(content),
    ],
  );
}

async function parentRowOf(tx: AgentTransaction, row: { table_id: string; row_id: string }): Promise<string | null> {
  const generation = await activeGeneration(tx, row.table_id);
  const parent = (await readRecord(tx, generation, row.row_id))?.values[taskFields.parent];
  return parent?.kind === 'relationship' ? (parent.recordIds[0] ?? null) : null;
}

async function tryLockAssignment(tx: AgentTransaction, tableId: string, rowId: string): Promise<boolean> {
  const assignment = `FROM ${relation(tx, 'tf_row_assignments')} WHERE table_id=$1 AND row_id=$2`;
  const locked = await tx.client.query(`SELECT current_task_id ${assignment} FOR UPDATE SKIP LOCKED`, [tableId, rowId]);
  if (!locked.rowCount) return !(await tx.client.query(`SELECT 1 ${assignment}`, [tableId, rowId])).rowCount;
  const taskId = locked.rows[0].current_task_id;
  return !taskId || tryLockTask(tx, taskId);
}

async function notifyDelegatorAgent(
  tx: AgentTransaction,
  assignment: { table_id: string; row_id: string; agent_id: string },
  state: 'waiting' | 'done' | 'failed',
  sourceId: string,
  reply: string,
  parentRowId: string | null,
  privateTo: string | null,
): Promise<boolean> {
  const generation = await activeGeneration(tx, assignment.table_id);
  const record = await readRecord(tx, generation, assignment.row_id);
  if (!parentRowId || parentRowId === assignment.row_id) return false;
  const parentAssignment = (
    await tx.client.query<{ table_id: string; row_id: string; agent_id: string; sponsor_membership_id: string }>(
      `SELECT table_id, row_id, agent_id, sponsor_membership_id FROM ${relation(tx, 'tf_row_assignments')}
       WHERE table_id=$1 AND row_id=$2 AND run_state<>'stopped'`,
      [assignment.table_id, parentRowId],
    )
  ).rows[0];
  if (!parentAssignment || parentAssignment.agent_id === assignment.agent_id) return false;
  if (await blocker(tx, parentAssignment)) return false;
  if (prerequisitesInstalled(tx)) {
    const edge = await tx.client.query(
      `SELECT 1 FROM ${relation(tx, 'tf_assignment_prerequisites')} e
      JOIN ${relation(tx, 'tf_row_assignments')} a USING(table_id,row_id,generation)
      WHERE e.table_id=$1 AND e.row_id=$2 AND e.required_row_id=$3 AND e.removed_at IS NULL`,
      [assignment.table_id, parentRowId, assignment.row_id],
    );
    if (edge.rowCount) return false;
  }
  const alreadySent = await tx.client.query(
    `SELECT 1 FROM ${relation(tx, 'tf_row_thread_items')}
     WHERE table_id=$1 AND row_id=$2 AND author_agent_id=$3 AND agent_task_id=$4
     LIMIT 1`,
    [assignment.table_id, parentRowId, assignment.agent_id, sourceId],
  );
  if (alreadySent.rowCount) return true;
  const childNumber = (await taskKeysReady(tx)) ? await taskNumberOf(tx, assignment.table_id, assignment.row_id) : null;
  const childKey = childNumber !== null ? formatTaskKey(childNumber) : assignment.row_id;
  const titleField = record?.values[taskFields.title];
  const childTitle = titleField?.kind === 'text' ? titleField.value.slice(0, 120) : null;
  const label = childTitle ? `${childKey} ("${childTitle}")` : childKey;
  const readable =
    privateTo === null ||
    (await isRowPrivateToOwner(tx, {
      tableId: assignment.table_id,
      rowId: parentRowId,
      ownerMembershipId: privateTo,
    }));
  const trimmedSummary = (readable ? reply : neutralSummaries[state]).slice(0, 2000);
  const body =
    state === 'waiting'
      ? `Subtask ${label} needs input: ${trimmedSummary}\nReply on ${childKey} using tasks.comment if you can answer, or end with STATUS: waiting if you need a person.`
      : state === 'done'
        ? `Subtask ${label} finished: ${trimmedSummary}`
        : `Subtask ${label} failed: ${trimmedSummary}`;
  await tx.client.query(
    `INSERT INTO ${relation(tx, 'tf_row_thread_items')}(id,table_id,row_id,kind,author_agent_id,agent_task_id,body) VALUES($1,$2,$3,'progress',$4,$5,$6)`,
    [randomUUID(), assignment.table_id, parentRowId, assignment.agent_id, sourceId, body.slice(0, 20000)],
  );
  const delivered = await sendToWorkingTask(
    tx,
    assignment.table_id,
    parentRowId,
    { agentId: assignment.agent_id },
    body,
    [],
  );
  if (delivered === 'sent') return true;
  return wakeRow(tx, assignment.table_id, parentRowId);
}

async function notifySponsor(
  tx: AgentTransaction,
  assignment: { table_id: string; row_id: string; sponsor_membership_id: string; agent_id?: string },
  kind: 'waiting' | 'finished' | 'failed',
  sourceId: string,
  summary: string,
) {
  const effectiveKind =
    kind === 'failed' && !(await relationInstalled(tx.client, relation(tx, 'tf_workflow_failure_notifications')))
      ? 'finished'
      : kind;
  let recipients: string[];
  if (kind === 'waiting') {
    recipients = (
      await resolveTaskWaitingRecipients(tx, {
        tableId: assignment.table_id,
        rowId: assignment.row_id,
        sponsorMembershipId: assignment.sponsor_membership_id,
        ...(assignment.agent_id ? { agentId: assignment.agent_id } : {}),
      })
    ).recipients;
  } else {
    const { watchers, responders } = await resolveTaskResponders(tx, assignment.table_id, assignment.row_id);
    if (watchers.length > 0) {
      recipients = responders;
    } else {
      recipients = (await canWriteTask(tx, assignment.sponsor_membership_id, assignment.table_id, assignment.row_id))
        ? [assignment.sponsor_membership_id]
        : [];
    }
  }
  for (const membershipId of recipients) {
    await tx.client.query(
      `INSERT INTO ${relation(tx, 'tf_inbox_items')} AS item(id,membership_id,kind,table_id,row_id,source_id,summary) VALUES($1,$2,$3,$4,$5,$6,$7)
       ON CONFLICT (membership_id,kind,source_id) DO UPDATE
         SET resolved_at=NULL,done_at=NULL,notified_at=NULL,summary=EXCLUDED.summary,created_at=clock_timestamp()
         WHERE item.kind='waiting' AND (item.resolved_at IS NOT NULL OR item.summary<>EXCLUDED.summary)`,
      [
        randomUUID(),
        membershipId,
        effectiveKind,
        assignment.table_id,
        assignment.row_id,
        sourceId,
        summary.slice(0, 500),
      ],
    );
  }
}

const resolveWaitingItems = (tx: AgentTransaction, taskId: string) =>
  tx.client.query(
    `UPDATE ${relation(tx, 'tf_inbox_items')} SET resolved_at=clock_timestamp() WHERE kind='waiting' AND source_id=$1 AND resolved_at IS NULL`,
    [taskId],
  );

async function blocker(
  tx: AgentTransaction,
  row: { table_id: string; agent_id: string; sponsor_membership_id: string },
) {
  const facts = z
    .object({ agent_usable: z.boolean(), user_id: z.string().nullable(), may_invoke: z.boolean().nullable() })
    .optional()
    .parse(
      (
        await tx.client.query(
          `SELECT (${await runnableAgentPredicate(tx, 'ag')} AND ag.enabled) AS agent_usable,m.user_id,
            ${await agentInvocationPredicate(tx, 'ag', '$2::uuid')} AS may_invoke
          FROM ${relation(tx, 'tf_agents')} ag
          LEFT JOIN ${relation(tx, 'tf_memberships')} m ON m.id=$2 AND m.removed_at IS NULL
          WHERE ag.id=$1`,
          [row.agent_id, row.sponsor_membership_id],
        )
      ).rows[0],
    );
  if (!facts?.agent_usable) return 'Agent unavailable';
  if (!facts.user_id || !facts.may_invoke) return 'Needs reassignment';
  const canEdit = await requireTablePermission(
    tx,
    { kind: 'human', userId: facts.user_id, membershipId: row.sponsor_membership_id },
    row.table_id,
    'table.row.update',
  ).then(
    () => true,
    error => {
      if (error instanceof AccessDenied) return false;
      throw error;
    },
  );
  return canEdit ? null : 'Needs reassignment';
}

async function releaseHeld(tx: AgentTransaction) {
  if (!hasAssignmentEvidence(tx)) return;
  const assignments = relation(tx, 'tf_row_assignments');
  const rows = z
    .array(
      z.object({ table_id: z.uuid(), row_id: z.uuid(), generation: z.coerce.number(), completion_hold: z.string() }),
    )
    .parse(
      (
        await tx.client.query(
          `WITH batch AS (SELECT table_id,row_id FROM ${assignments}
          WHERE current_task_id IS NULL AND run_state='waiting' AND pending_wakes=0 AND completion_hold IS NOT NULL
          ORDER BY hold_checked_at NULLS FIRST,table_id,row_id LIMIT 50 FOR UPDATE SKIP LOCKED)
          UPDATE ${assignments} a SET hold_checked_at=clock_timestamp() FROM batch b
          WHERE a.table_id=b.table_id AND a.row_id=b.row_id RETURNING a.table_id,a.row_id,a.generation,a.completion_hold`,
        )
      ).rows,
    );
  for (const row of rows) await releaseHeldRow(tx, row);
}

export async function releaseHeldRow(
  tx: AgentTransaction,
  row: AssignmentIdentity & { completion_hold: string | null },
) {
  if (!row.completion_hold) return false;
  const gate = await completionGate(tx, row);
  if (gate.next !== null && (gate.next !== 'agent' || row.completion_hold === 'agent')) return false;
  return (await tryLockRows(tx, row.table_id, [row.row_id])) && wakeRow(tx, row.table_id, row.row_id);
}

async function markPrerequisiteHold(tx: AgentTransaction, row: { table_id: string; row_id: string }) {
  await tx.client.query(
    `UPDATE ${relation(tx, 'tf_row_assignments')} SET prerequisite_hold=generation WHERE table_id=$1 AND row_id=$2`,
    [row.table_id, row.row_id],
  );
}

export async function coordinate(tx: AgentTransaction, target?: { tableId: string; rowId: string }) {
  if (!prerequisitesInstalled(tx)) return;
  const assignments = relation(tx, 'tf_row_assignments');
  const rows = (
    await tx.client.query(
      `SELECT a.table_id,a.row_id,a.generation,a.reason,a.run_state,a.agent_id,a.sponsor_membership_id FROM ${assignments} a
    WHERE ($1::uuid IS NULL OR (a.table_id=$1 AND a.row_id=$2)) AND a.current_task_id IS NULL AND ((a.run_state='waiting' AND a.prerequisite_hold=a.generation)
      OR (a.run_state='queued' AND EXISTS (SELECT FROM ${relation(tx, 'tf_assignment_prerequisites')} e
        WHERE e.table_id=a.table_id AND e.row_id=a.row_id AND e.generation=a.generation AND e.removed_at IS NULL)))
    ORDER BY a.hold_checked_at NULLS FIRST,a.table_id,a.row_id LIMIT 50 FOR UPDATE OF a SKIP LOCKED`,
      [target?.tableId ?? null, target?.rowId ?? null],
    )
  ).rows;
  for (const row of rows) {
    const reason = await prerequisiteHold(tx, {
      table_id: row.table_id,
      row_id: row.row_id,
      generation: Number(row.generation),
    });
    const changes = !reason ? row.run_state === 'waiting' : row.run_state !== 'waiting' || row.reason !== reason;
    if (changes && !(await tryLockRows(tx, row.table_id, [row.row_id]))) continue;
    await tx.client.query(
      `UPDATE ${assignments} SET hold_checked_at=clock_timestamp(),
      prerequisite_hold=CASE WHEN $3::text IS NULL THEN NULL ELSE generation END
      WHERE table_id=$1 AND row_id=$2`,
      [row.table_id, row.row_id, reason],
    );
    if (!changes) continue;
    if (!reason) await wakeRow(tx, row.table_id, row.row_id);
    else {
      await tx.client.query(
        `UPDATE ${assignments} SET run_state='waiting',reason=$3,pending_wakes=0,wake_at=NULL,
        updated_at=clock_timestamp() WHERE table_id=$1 AND row_id=$2`,
        [row.table_id, row.row_id, reason],
      );
      await syncRunState(tx, row.table_id, row.row_id, 'waiting');
      if (reason === 'Prerequisite blocked') {
        const checkpoint = await tx.client.query(
          `SELECT 1 FROM ${relation(tx, 'tf_assignment_checkpoints')}
          WHERE table_id=$1 AND row_id=$2 AND generation=$3 AND retired_at IS NULL`,
          [row.table_id, row.row_id, row.generation],
        );
        if (!checkpoint.rowCount)
          await notifySponsor(
            tx,
            {
              table_id: row.table_id,
              row_id: row.row_id,
              agent_id: row.agent_id,
              sponsor_membership_id: row.sponsor_membership_id,
            },
            'waiting',
            randomUUID(),
            reason,
          );
      }
    }
  }
}

export function createRowAssignments(options: {
  runtime: AgentStorage;
  start: Starter;
  pause: Pauser;
  wake: (workspaceId: string, taskId: string) => Promise<unknown>;
}) {
  const { runtime } = options;

  async function settle(workspaceId: string) {
    return runtime.transaction(workspaceId, agentCompatibility, async tx => {
      const installed = await relationInstalled(tx.client, relation(tx, 'tf_row_assignments'));
      if (!installed) return { stops: [], installed: false };
      await releaseHeld(tx);
      await tx.client.query(
        `UPDATE ${relation(tx, 'tf_row_assignments')} SET run_state='queued',pending_wakes=pending_wakes+1,wake_at=NULL,queued_at=clock_timestamp(),updated_at=clock_timestamp()
        WHERE wake_at<=clock_timestamp() AND current_task_id IS NULL AND run_state<>'stopped'`,
      );
      await tx.client.query(
        `UPDATE ${relation(tx, 'tf_row_assignments')} SET run_state='queued',pending_wakes=GREATEST(pending_wakes,1),queued_at=COALESCE(queued_at,clock_timestamp()),updated_at=clock_timestamp()
        WHERE current_task_id IS NULL AND ((pending_wakes>0 AND run_state IN ('done','failed','waiting'))
          OR (run_state='working' AND updated_at<clock_timestamp()-make_interval(secs=>${claimTimeoutSeconds})))
          AND NOT (run_state='waiting' AND reason IN ('Needs reassignment','Agent unavailable','Out of credits') AND pending_wakes=0)`,
      );
      const rows = z
        .array(
          assignmentSchema.extend({
            status: z.string().nullable(),
            pause_reason: z.string().nullable(),
            failure_reason: z.string().nullable(),
            run_generation: z.coerce.number().nullable(),
            owner_user: z.string().nullable(),
            owner_member: z.string().nullable(),
            flow_id: z.string().nullable(),
          }),
        )
        .parse(
          (
            await tx.client.query(
              `SELECT a.*,t.status,t.pause_reason,${recordsTaskFailure(tx) ? 't.failure_reason' : 'NULL::text AS failure_reason'},r.generation AS run_generation,t.owner_user_id AS owner_user,t.owner_membership_id AS owner_member,t.flow_id::text AS flow_id
              FROM ${relation(tx, 'tf_row_assignments')} a
              LEFT JOIN ${relation(tx, 'tf_agent_tasks')} t ON t.id=a.current_task_id
              LEFT JOIN ${relation(tx, 'tf_row_assignment_runs')} r ON r.task_id=a.current_task_id
              WHERE a.current_task_id IS NOT NULL ORDER BY a.table_id,a.row_id FOR UPDATE OF a`,
            )
          ).rows,
        );
      const stops: { taskId: string; userId: string }[] = [];
      for (const row of rows) {
        const taskId = row.current_task_id!;
        const close = async (outcome: string, state: string, reason: string | null, hold: string | null = null) => {
          await tx.client.query(
            `UPDATE ${relation(tx, 'tf_row_assignment_runs')} SET ended_at=clock_timestamp(),outcome=$2 WHERE task_id=$1 AND ended_at IS NULL`,
            [taskId, outcome],
          );
          await tx.client.query(
            `UPDATE ${relation(tx, 'tf_row_assignments')} SET current_task_id=NULL,run_state=$3,reason=$4,updated_at=clock_timestamp() ${hasAssignmentEvidence(tx) ? ',completion_hold=$5,hold_checked_at=NULL' : ''} WHERE table_id=$1 AND row_id=$2`,
            [row.table_id, row.row_id, state, reason, ...(hasAssignmentEvidence(tx) ? [hold] : [])],
          );
        };
        const lockRow = () => lockRowSharing(tx, row.table_id, [row.row_id]);
        if (row.run_state === 'stopped' || row.run_generation !== row.generation) {
          if (row.run_state === 'stopped' && !(await lockRow())) continue;
          if (row.owner_user && ['pending', 'waiting-approval', 'waiting-clarification'].includes(row.status ?? ''))
            stops.push({ taskId, userId: row.owner_user });
          await tx.client.query(
            `UPDATE ${relation(tx, 'tf_row_assignment_runs')} SET ended_at=clock_timestamp(),outcome='stopped' WHERE task_id=$1 AND ended_at IS NULL`,
            [taskId],
          );
          await tx.client.query(
            `UPDATE ${relation(tx, 'tf_row_assignments')} SET current_task_id=NULL,updated_at=clock_timestamp() WHERE table_id=$1 AND row_id=$2`,
            [row.table_id, row.row_id],
          );
          if (await rowExists(tx, row.table_id, row.row_id))
            await postNote(tx, row, taskId, 'event', { type: 'run-stopped' });
          if (row.run_state === 'stopped') await syncRunState(tx, row.table_id, row.row_id, 'stopped');
          continue;
        }
        const active = ['pending', 'waiting-approval', 'waiting-clarification'].includes(row.status ?? '');
        const prerequisite = await prerequisiteHold(tx, row);
        const blocked = active ? ((await blocker(tx, row)) ?? prerequisite) : null;
        if (blocked) {
          if (!(await lockRow())) continue;
          if (row.owner_user) stops.push({ taskId, userId: row.owner_user });
          await close('stopped', 'waiting', blocked);
          if (blocked === prerequisite) await markPrerequisiteHold(tx, row);
          await tx.client.query(
            `UPDATE ${relation(tx, 'tf_row_assignments')} SET pending_wakes=0 WHERE table_id=$1 AND row_id=$2`,
            [row.table_id, row.row_id],
          );
          await postNote(tx, row, taskId, 'event', { type: 'run-stopped' });
          await syncRunState(tx, row.table_id, row.row_id, 'waiting');
          await notifySponsor(tx, row, 'waiting', taskId, blocked);
          continue;
        }
        if (row.status === 'pending') {
          if (row.run_state !== 'working') {
            if (!(await lockRow())) continue;
            await tx.client.query(
              `UPDATE ${relation(tx, 'tf_row_assignments')} SET run_state='working',reason=NULL,updated_at=clock_timestamp() ${hasAssignmentEvidence(tx) ? ',completion_hold=NULL' : ''} WHERE table_id=$1 AND row_id=$2`,
              [row.table_id, row.row_id],
            );
            await resolveWaitingItems(tx, taskId);
            await syncRunState(tx, row.table_id, row.row_id, 'working');
          }
          continue;
        }
        if (row.status === 'waiting-approval' || (row.status === 'paused' && row.pause_reason === 'approval')) {
          if (row.run_state !== 'waiting') {
            if (!(await lockRow())) continue;
            await tx.client.query(
              `UPDATE ${relation(tx, 'tf_row_assignments')} SET run_state='waiting',reason='Waiting for approval',updated_at=clock_timestamp() WHERE table_id=$1 AND row_id=$2`,
              [row.table_id, row.row_id],
            );
            await syncRunState(tx, row.table_id, row.row_id, 'waiting');
            await postNote(tx, row, taskId, 'event', { type: 'approval-requested' });
            const handoff = await tx.client.query(
              `SELECT 1 FROM ${relation(tx, 'tf_agent_task_runs')} b JOIN ${relation(tx, 'tf_agent_tool_calls')} c ON c.run_id=b.run_id JOIN ${relation(tx, 'tf_agent_tasks')} t ON t.id=b.task_id AND t.generation=b.generation WHERE b.task_id=$1 AND c.status='waiting' AND c.call->>'tool'='browser.handoff'`,
              [taskId],
            );
            await notifySponsor(
              tx,
              row,
              'waiting',
              taskId,
              handoff.rowCount ? 'An agent needs you in its browser' : 'An agent run is waiting for your approval',
            );
          }
          continue;
        }
        const reply = z
          .object({ text: z.string() })
          .optional()
          .parse(
            (
              await tx.client.query(
                `SELECT text FROM ${relation(tx, 'tf_agent_task_messages')} WHERE task_id=$1 AND role='agent' ORDER BY sequence DESC LIMIT 1`,
                [taskId],
              )
            ).rows[0],
          );
        const privateTo = (await isRoundTypedByOwner(tx, taskId)) ? row.owner_member : null;
        const parentRowId = await parentRowOf(tx, row);
        if (!(await lockRowSharing(tx, row.table_id, [row.row_id, ...(parentRowId ? [parentRowId] : [])]))) continue;
        if ((await parentRowOf(tx, row)) !== parentRowId) continue;
        if (parentRowId && parentRowId !== row.row_id && !(await tryLockAssignment(tx, row.table_id, parentRowId)))
          continue;
        const withheld =
          privateTo !== null &&
          !(await isRowPrivateToOwner(tx, {
            tableId: row.table_id,
            rowId: row.row_id,
            ownerMembershipId: privateTo,
          }));
        const rawReply = reply?.text ?? '';
        const { draft: clarificationDraft, text: replyWithoutClarification } = parseClarificationBlock(rawReply);
        const parsed = readRunReply(replyWithoutClarification);
        let outcome: string;
        let state: string;
        let reason: string | null = null;
        if (row.status === 'completed') {
          if (clarificationDraft)
            [outcome, state, reason] = [
              'waiting',
              'waiting',
              withheld ? neutralSummaries.waiting : (parsed.reason ?? clarificationDraft.title),
            ];
          else if (parsed.outcome === 'done') [outcome, state] = ['done', 'done'];
          else if (parsed.outcome === 'waiting')
            [outcome, state, reason] = [
              'waiting',
              'waiting',
              (withheld ? null : parsed.reason) ?? neutralSummaries.waiting,
            ];
          else [outcome, state] = ['finished', parsed.wakeAt ? 'working' : 'done'];
        } else if (row.status === 'waiting-clarification')
          [outcome, state, reason] = ['waiting', 'waiting', 'Asked a question'];
        else if (row.status === 'paused')
          [outcome, state, reason] = ['waiting', 'waiting', pauseReasons[row.pause_reason ?? ''] ?? 'Paused'];
        else
          [outcome, state, reason] = ['failed', 'failed', failureReasons[row.failure_reason ?? ''] ?? 'The run failed'];
        let held: Awaited<ReturnType<typeof completionGate>> | null = null;
        let retry = false;
        if (row.status === 'completed')
          await recordReadbackEvidence(
            tx,
            row,
            taskId,
            withheld ? parsed.evidence.map(claim => ({ ...claim, summary: 'Read back' })) : parsed.evidence,
          );
        if (row.status === 'completed' && state === 'done' && prerequisite) {
          [outcome, state, reason] = ['waiting', 'waiting', prerequisite];
          await markPrerequisiteHold(tx, row);
        } else if (row.status === 'completed' && state === 'done') {
          const gate = await completionGate(tx, row);
          if (gate.held.length) {
            held = gate;
            retry =
              gate.next === 'agent' &&
              (await heldRetries(tx, row.table_id, row.row_id, row.generation)) < maxEvidenceRetries;
            [outcome, state, reason] = ['waiting', 'waiting', gate.reason];
          }
        }
        let persistedClarification = false;
        if (state === 'waiting' && !withheld) {
          const draft = clarificationDraftFor(rawReply);
          if (draft) {
            const created = await createRowClarification(tx, {
              tableId: row.table_id,
              rowId: row.row_id,
              agentTaskId: taskId,
              agentId: row.agent_id,
              sponsorMembershipId: row.sponsor_membership_id,
              draft,
            });
            persistedClarification = created !== null;
          }
        }
        const note =
          persistedClarification || !clarificationDraft
            ? parsed.note
            : [parsed.note, clarificationDraft.summary].filter(Boolean).join('\n\n');
        const visibleNote = withheld ? '' : note;
        if (withheld && rawReply) await postNote(tx, row, taskId, 'event', { type: 'reply-withheld' });
        if (visibleNote) await postNote(tx, row, taskId, 'progress', visibleNote);
        await close(outcome, state, reason, held?.next);
        if (held) {
          await postNote(tx, row, taskId, 'event', {
            type: 'completion-held',
            generation: row.generation,
            retry,
            reason,
            next: held.next,
            held: held.held.slice(0, 20),
          });
          if (retry)
            await tx.client.query(
              `UPDATE ${relation(tx, 'tf_row_assignments')} SET pending_wakes=pending_wakes+1 WHERE table_id=$1 AND row_id=$2`,
              [row.table_id, row.row_id],
            );
        }
        const unseen = (
          await tx.client.query(
            `SELECT 1 FROM ${relation(tx, 'tf_agent_task_messages')} m WHERE m.task_id=$1 AND m.role='owner' AND m.sequence>0
              AND m.created_at>COALESCE((SELECT max(u.created_at) FROM ${relation(tx, 'tf_credit_usage')} u WHERE u.flow_id=$2),'-infinity')`,
            [taskId, row.flow_id],
          )
        ).rowCount;
        if (unseen)
          await tx.client.query(
            `UPDATE ${relation(tx, 'tf_row_assignments')} SET pending_wakes=pending_wakes+1 WHERE table_id=$1 AND row_id=$2`,
            [row.table_id, row.row_id],
          );
        if (parsed.wakeAt && row.status === 'completed')
          await tx.client.query(
            `UPDATE ${relation(tx, 'tf_row_assignments')} SET wake_at=$3 WHERE table_id=$1 AND row_id=$2`,
            [row.table_id, row.row_id, parsed.wakeAt],
          );
        if (row.status === 'completed' && parsed.outcome === 'continue' && parsed.waitFor.length > 0 && !withheld) {
          const expiresAt = parsed.wakeAt ?? new Date(Date.now() + maxWakeDays * 86400000);
          await replaceRowWaitConditions(tx, row.table_id, row.row_id, parsed.waitFor, expiresAt);
        } else if (state === 'done' || state === 'failed' || state === 'stopped') {
          await cancelRowWaitConditions(tx, row.table_id, row.row_id);
        }
        await syncRunState(tx, row.table_id, row.row_id, state);
        if (state === 'waiting' && !retry) {
          const summary = (held ? reason : visibleNote || reason) || 'Waiting for a person';
          const wokeDelegator = await notifyDelegatorAgent(tx, row, 'waiting', taskId, summary, parentRowId, privateTo);
          if (wokeDelegator) await resolveWaitingItems(tx, taskId);
          else await notifySponsor(tx, row, 'waiting', taskId, reason ?? 'Waiting for a person');
          await enqueueTaskOriginUpdate(tx, {
            tableId: row.table_id,
            rowId: row.row_id,
            milestone: 'waiting',
            sourceId: taskId,
            summary,
          });
        }
        if (state !== 'waiting' || retry) await resolveWaitingItems(tx, taskId);
        if (state === 'done' || state === 'failed') {
          const summary = visibleNote || (state === 'done' ? 'Done' : (reason ?? 'Failed'));
          const wokeDelegator = await notifyDelegatorAgent(tx, row, state, taskId, summary, parentRowId, privateTo);
          if (!wokeDelegator) {
            await notifySponsor(
              tx,
              row,
              state === 'failed' ? 'failed' : 'finished',
              taskId,
              state === 'done' ? 'Done' : (reason ?? 'The run failed'),
            );
          }
          await enqueueTaskOriginUpdate(tx, {
            tableId: row.table_id,
            rowId: row.row_id,
            milestone: state,
            sourceId: taskId,
            summary,
          });
        }
      }
      await coordinate(tx);
      await escalateCheckpoints(tx, stops);
      return { stops, installed: true };
    });
  }

  async function claim(workspaceId: string) {
    return runtime.transaction(workspaceId, agentCompatibility, async tx => {
      await tx.client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 648301))', [`${tx.schema}:assignments`]);
      const limits = z
        .object({ workspace: z.number().nullable(), daily_credits: z.number().nullable(), day_start: z.date() })
        .parse(
          (
            await tx.client.query(
              `SELECT l.concurrent AS workspace,l.daily_credits,
                date_trunc('day',clock_timestamp() AT TIME ZONE COALESCE(l.time_zone,'UTC')) AT TIME ZONE COALESCE(l.time_zone,'UTC') AS day_start
              FROM (SELECT 1) one LEFT JOIN ${relation(tx, 'tf_workspace_assignment_limits')} l ON true`,
            )
          ).rows[0],
        );
      const spent = z.array(z.object({ agent_id: z.uuid(), credits: z.coerce.number() })).parse(
        (
          await tx.client.query(
            `WITH runs AS (
                SELECT r.agent_id,t.flow_id::text AS flow,(t.limits->>'credits')::numeric*${creditUnit} AS budget,
                  (a.run_state='working' AND a.current_task_id=r.task_id) AS working
                FROM ${relation(tx, 'tf_row_assignment_runs')} r
                JOIN ${relation(tx, 'tf_agent_tasks')} t ON t.id=r.task_id
                LEFT JOIN ${relation(tx, 'tf_row_assignments')} a ON a.table_id=r.table_id AND a.row_id=r.row_id
                WHERE (a.run_state='working' AND a.current_task_id=r.task_id)
                  OR t.flow_id::text IN (SELECT flow_id FROM ${relation(tx, 'tf_credit_usage')} WHERE created_at>=$1)
              )
              SELECT runs.agent_id,(sum(CASE WHEN runs.working THEN GREATEST(runs.budget-used.before,used.today) ELSE used.today END)/${creditUnit})::float8 AS credits
              FROM runs CROSS JOIN LATERAL (
                SELECT COALESCE(sum(COALESCE(u.charged,u.reserved)) FILTER (WHERE u.created_at>=$1),0) AS today,
                  COALESCE(sum(COALESCE(u.charged,u.reserved)) FILTER (WHERE u.created_at<$1),0) AS before
                FROM ${relation(tx, 'tf_credit_usage')} u WHERE u.flow_id=runs.flow
              ) used
              GROUP BY runs.agent_id`,
            [limits.day_start],
          )
        ).rows,
      );
      const creditsToday = new Map(spent.map(row => [row.agent_id, row.credits]));
      let workspaceCredits = spent.reduce((sum, row) => sum + row.credits, 0);
      const working = z
        .array(z.object({ agent_id: z.uuid(), count: z.number() }))
        .parse(
          (
            await tx.client.query(
              `SELECT agent_id,count(*)::integer AS count FROM ${relation(tx, 'tf_row_assignments')} WHERE run_state='working' GROUP BY agent_id`,
            )
          ).rows,
        );
      const perAgent = new Map(working.map(row => [row.agent_id, row.count]));
      let total = working.reduce((sum, row) => sum + row.count, 0);
      const queued = z
        .array(
          assignmentSchema.extend({
            agent_name: z.string(),
            agent_limit: z.number().nullable(),
            daily_runs: z.number().nullable(),
            daily_credits: z.number().nullable(),
            runs_today: z.number(),
            sponsor_user: z.string().nullable(),
            run_count: z.number(),
          }),
        )
        .parse(
          (
            await tx.client.query(
              `SELECT a.*,ag.display_name AS agent_name,
                l.concurrent AS agent_limit,l.daily_runs,l.daily_credits,
                (SELECT count(*)::integer FROM ${relation(tx, 'tf_row_assignment_runs')} r WHERE r.agent_id=a.agent_id AND r.started_at>=$1) AS runs_today,
                (SELECT count(*)::integer FROM ${relation(tx, 'tf_row_assignment_runs')} r WHERE r.table_id=a.table_id AND r.row_id=a.row_id AND r.generation=a.generation) AS run_count,
                m.user_id AS sponsor_user
              FROM ${relation(tx, 'tf_row_assignments')} a
              JOIN ${relation(tx, 'tf_agents')} ag ON ag.id=a.agent_id
              LEFT JOIN ${relation(tx, 'tf_agent_assignment_limits')} l ON l.agent_id=a.agent_id
              LEFT JOIN ${relation(tx, 'tf_memberships')} m ON m.id=a.sponsor_membership_id AND m.removed_at IS NULL
              WHERE a.run_state='queued' AND a.current_task_id IS NULL
              ${
                checkpointsInstalled(tx)
                  ? `AND NOT EXISTS (SELECT FROM ${relation(tx, 'tf_assignment_checkpoints')} c
                WHERE c.table_id=a.table_id AND c.row_id=a.row_id AND c.generation=a.generation AND c.retired_at IS NULL
                AND (c.escalated_at IS NOT NULL OR c.deadline<=clock_timestamp()))`
                  : ''
              }
              ORDER BY a.queued_at,a.table_id,a.row_id LIMIT 50 FOR UPDATE OF a`,
              [limits.day_start],
            )
          ).rows,
        );
      const claims: {
        tableId: string;
        rowId: string;
        agentId: string;
        generation: number;
        userId: string;
        requestId: string;
        text: string;
        credits: number | undefined;
        sources: RowFileSource[];
      }[] = [];
      const startedToday = new Map<string, number>();
      const hold = async (row: (typeof queued)[number], state: 'queued' | 'waiting', reason: string) => {
        if (state === 'waiting' && !(await tryLockRows(tx, row.table_id, [row.row_id]))) return false;
        await tx.client.query(
          `UPDATE ${relation(tx, 'tf_row_assignments')} SET run_state=$3,reason=$4,pending_wakes=CASE WHEN $3='waiting' THEN 0 ELSE pending_wakes END,updated_at=clock_timestamp() WHERE table_id=$1 AND row_id=$2`,
          [row.table_id, row.row_id, state, reason],
        );
        if (state === 'waiting') {
          await syncRunState(tx, row.table_id, row.row_id, 'waiting');
          await notifySponsor(tx, row, 'waiting', randomUUID(), reason);
        }
        return true;
      };
      for (const row of queued) {
        const prerequisite = await prerequisiteHold(tx, row);
        if (prerequisite) {
          if (await hold(row, 'waiting', prerequisite)) await markPrerequisiteHold(tx, row);
          continue;
        }
        const blocked = row.sponsor_user ? await blocker(tx, row) : 'Needs reassignment';
        if (blocked || !row.sponsor_user) {
          await hold(row, 'waiting', blocked ?? 'Needs reassignment');
          continue;
        }
        const agentLimit = row.agent_limit ?? defaultAgentConcurrency;
        if ((perAgent.get(row.agent_id) ?? 0) >= agentLimit) {
          await hold(
            row,
            'queued',
            `Waiting: this assignee is already working on ${agentLimit} ${agentLimit === 1 ? 'row' : 'rows'}`,
          );
          continue;
        }
        if (row.daily_runs !== null && row.runs_today + (startedToday.get(row.agent_id) ?? 0) >= row.daily_runs) {
          await hold(row, 'queued', 'Waiting: this assignee reached its daily run limit');
          continue;
        }
        const agentLeft =
          row.daily_credits === null ? Infinity : row.daily_credits - (creditsToday.get(row.agent_id) ?? 0);
        if (agentLeft < 1) {
          await hold(row, 'queued', 'Waiting: this assignee reached its daily credit limit');
          continue;
        }
        const workspaceLeft = limits.daily_credits === null ? Infinity : limits.daily_credits - workspaceCredits;
        if (workspaceLeft < 1) {
          await hold(row, 'queued', 'Waiting: the workspace reached its daily credit limit for assigned work');
          continue;
        }
        if (total >= (limits.workspace ?? defaultWorkspaceConcurrency)) {
          await hold(row, 'queued', 'Waiting: the workspace limit on working rows is reached');
          continue;
        }
        if (!(await tryLockRows(tx, row.table_id, [row.row_id]))) continue;
        const brief = await runBrief(tx, row.table_id, row.row_id, row.agent_name, row.agent_id, row.generation);
        if (!brief) {
          await hold(row, 'waiting', 'Row unavailable');
          continue;
        }
        perAgent.set(row.agent_id, (perAgent.get(row.agent_id) ?? 0) + 1);
        total += 1;
        startedToday.set(row.agent_id, (startedToday.get(row.agent_id) ?? 0) + 1);
        const creditsLeft = Math.min(agentLeft, workspaceLeft);
        const credits = creditsLeft === Infinity ? undefined : Math.floor(Math.min(cappedRunCredits, creditsLeft));
        creditsToday.set(row.agent_id, (creditsToday.get(row.agent_id) ?? 0) + (credits ?? 0));
        workspaceCredits += credits ?? 0;
        await tx.client.query(
          `UPDATE ${relation(tx, 'tf_row_assignments')} SET run_state='working',reason=NULL,pending_wakes=0,updated_at=clock_timestamp() WHERE table_id=$1 AND row_id=$2`,
          [row.table_id, row.row_id],
        );
        await syncRunState(tx, row.table_id, row.row_id, 'working');
        claims.push({
          tableId: row.table_id,
          rowId: row.row_id,
          agentId: row.agent_id,
          generation: row.generation,
          userId: row.sponsor_user,
          requestId: requestId(`${row.table_id}:${row.row_id}:${row.generation}:${row.run_count}`),
          ...brief,
          credits,
        });
      }
      return claims;
    });
  }

  async function record(
    workspaceId: string,
    claimed: Awaited<ReturnType<typeof claim>>[number],
    taskId: string | null,
    failure?: string,
  ): Promise<void> {
    const recorded = await runtime.transaction(workspaceId, agentCompatibility, async tx => {
      const row = { table_id: claimed.tableId, row_id: claimed.rowId };
      const parentRowId = taskId ? null : await parentRowOf(tx, row);
      const rowIds = [claimed.rowId, ...(parentRowId ? [parentRowId] : [])];
      await lockCatalogs(tx, [claimed.tableId]);
      await lockIdentities(
        tx,
        rowIds.map(recordId => ({ tableId: claimed.tableId, recordId })),
      );
      if (!taskId && (await parentRowOf(tx, row)) !== parentRowId) return false;
      const current = z
        .array(assignmentSchema)
        .parse(
          (
            await tx.client.query(
              `SELECT * FROM ${relation(tx, 'tf_row_assignments')} WHERE table_id=$1 AND row_id=ANY($2::uuid[]) ORDER BY table_id,row_id FOR UPDATE`,
              [claimed.tableId, rowIds],
            )
          ).rows,
        )
        .find(assignment => assignment.row_id === claimed.rowId);
      if (!current) return true;
      if (taskId) {
        await tx.client.query(
          `INSERT INTO ${relation(tx, 'tf_row_assignment_runs')}(task_id,table_id,row_id,agent_id,generation) VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING`,
          [taskId, claimed.tableId, claimed.rowId, claimed.agentId, claimed.generation],
        );
        await tx.client.query(
          `UPDATE ${relation(tx, 'tf_row_assignments')} SET current_task_id=$3,updated_at=clock_timestamp() WHERE table_id=$1 AND row_id=$2 AND current_task_id IS NULL`,
          [claimed.tableId, claimed.rowId, taskId],
        );
        await enqueueTaskOriginUpdate(tx, {
          tableId: claimed.tableId,
          rowId: claimed.rowId,
          milestone: 'working',
          sourceId: taskId,
          summary: 'Started working',
        });
        return true;
      }
      if (current.generation !== claimed.generation || current.run_state !== 'working') return true;
      const failureId = randomUUID();
      await tx.client.query(
        `UPDATE ${relation(tx, 'tf_row_assignments')} SET run_state='waiting',reason=$3,updated_at=clock_timestamp() WHERE table_id=$1 AND row_id=$2`,
        [claimed.tableId, claimed.rowId, failure ?? 'The run could not start'],
      );
      await syncRunState(tx, claimed.tableId, claimed.rowId, 'waiting');
      const failureSummary = failure ?? 'The run could not start';
      const wokeDelegator = await notifyDelegatorAgent(
        tx,
        current,
        'waiting',
        failureId,
        failureSummary,
        parentRowId,
        null,
      );
      if (!wokeDelegator) await notifySponsor(tx, current, 'waiting', failureId, failureSummary);
      await enqueueTaskOriginUpdate(tx, {
        tableId: claimed.tableId,
        rowId: claimed.rowId,
        milestone: 'waiting',
        sourceId: failureId,
        summary: failureSummary,
      });
      return true;
    });
    if (!recorded) await record(workspaceId, claimed, taskId, failure);
  }

  async function step(workspaceId: string) {
    const settled = await settle(workspaceId);
    if (!settled.installed) return;
    for (const stop of settled.stops) await options.pause(workspaceId, stop.userId, stop.taskId).catch(() => undefined);
    for (const claimed of await claim(workspaceId)) {
      let task: { id: string };
      try {
        task = await options.start(
          workspaceId,
          claimed.userId,
          {
            requestId: claimed.requestId,
            agentId: claimed.agentId,
            text: claimed.text,
            sources: claimed.sources,
            limits: { ...defaultTaskLimits, ...(claimed.credits === undefined ? {} : { credits: claimed.credits }) },
          },
          claimed.tableId,
          claimed.rowId,
        );
      } catch (error) {
        const code = error instanceof Error ? ('code' in error ? String(error.code) : error.name) : '';
        await record(
          workspaceId,
          claimed,
          null,
          error instanceof AccessDenied
            ? "The sponsor can't use this agent"
            : code
              ? `The run could not start (${code})`
              : undefined,
        );
        continue;
      }
      await record(workspaceId, claimed, task.id);
      await options.wake(workspaceId, task.id);
    }
  }

  return { step };
}

export async function wakeRow(tx: AgentTransaction, tableId: string, rowId: string, sponsorMembershipId?: string) {
  const changed = await tx.client.query(
    `UPDATE ${relation(tx, 'tf_row_assignments')} SET pending_wakes=pending_wakes+1,
      run_state=CASE WHEN current_task_id IS NULL THEN 'queued' ELSE run_state END,
      queued_at=CASE WHEN current_task_id IS NULL THEN clock_timestamp() ELSE queued_at END,
      reason=CASE WHEN current_task_id IS NULL THEN NULL ELSE reason END,
      sponsor_membership_id=COALESCE($3,sponsor_membership_id),updated_at=clock_timestamp()
    WHERE table_id=$1 AND row_id=$2 AND run_state<>'stopped' RETURNING current_task_id`,
    [tableId, rowId, sponsorMembershipId ?? null],
  );
  if (changed.rowCount && !changed.rows[0]?.current_task_id) await syncRunState(tx, tableId, rowId, 'queued');
  return Boolean(changed.rowCount);
}

export async function deliverComment(
  tx: AgentTransaction,
  tableId: string,
  rowId: string,
  author: { membershipId: string; agentId: string | null; typed: boolean },
  body: string,
  attachmentIds: readonly string[] = [],
) {
  const { agentId: authorAgentId } = author;
  let authorLabel = `member ${author.membershipId}`;
  if (authorAgentId) {
    const selfAssigned = await tx.client.query(
      `SELECT 1 FROM ${relation(tx, 'tf_row_assignments')} WHERE table_id=$1 AND row_id=$2 AND agent_id=$3`,
      [tableId, rowId, authorAgentId],
    );
    if (selfAssigned.rowCount) return false;
    const name = (
      await tx.client.query<{ display_name: string }>(
        `SELECT display_name FROM ${relation(tx, 'tf_agents')} WHERE id=$1`,
        [authorAgentId],
      )
    ).rows[0]?.display_name;
    authorLabel = name ? `agent ${name}` : `agent ${authorAgentId}`;
  }
  const text = `New comment on the row from ${authorLabel}:\n${body.slice(0, 20000)}${attachmentIds.length ? `\n[files: ${attachmentIds.join(', ')}, attached to this message]` : ''}`;
  const writer = authorAgentId
    ? { agentId: authorAgentId }
    : author.typed && (await areFilesTypedBy(tx, author.membershipId, attachmentIds))
      ? { membershipId: author.membershipId }
      : 'unknown';
  if ((await sendToWorkingTask(tx, tableId, rowId, writer, text, attachmentIds)) === 'sent') return true;
  return wakeRow(tx, tableId, rowId);
}

async function areFilesTypedBy(tx: AgentTransaction, membershipId: string, attachmentIds: readonly string[]) {
  const ids = [...new Set(attachmentIds)];
  if (!ids.length) return true;
  if (!recordsTypedWrites(tx)) return false;
  const typed = await tx.client.query(
    `SELECT 1 FROM ${relation(tx, 'tf_row_attachments')} WHERE id=ANY($1::uuid[]) AND creator_membership_id=$2 AND typed`,
    [ids, membershipId],
  );
  return typed.rowCount === ids.length;
}

export async function deliverRowFiles(
  tx: AgentTransaction,
  tableId: string,
  rowId: string,
  { membershipId, typed }: { membershipId: string; typed: boolean },
  attachmentIds: readonly string[],
) {
  if (!attachmentIds.length) return false;
  const delivery = await sendToWorkingTask(
    tx,
    tableId,
    rowId,
    typed && (await areFilesTypedBy(tx, membershipId, attachmentIds)) ? { membershipId } : 'unknown',
    `Member ${membershipId} added files to the row.\n[files: ${attachmentIds.join(', ')}, attached to this message]`,
    attachmentIds,
  );
  return delivery === 'refused' ? wakeRow(tx, tableId, rowId) : delivery === 'sent';
}

type TextAuthor = { membershipId: string } | { agentId: string } | 'unknown';

async function sendToWorkingTask(
  tx: AgentTransaction,
  tableId: string,
  rowId: string,
  author: TextAuthor,
  text: string,
  attachmentIds: readonly string[],
): Promise<'sent' | 'refused' | 'not-running'> {
  const working = z
    .object({ current_task_id: z.uuid() })
    .optional()
    .parse(
      (
        await tx.client.query(
          `SELECT current_task_id FROM ${relation(tx, 'tf_row_assignments')} WHERE table_id=$1 AND row_id=$2 AND run_state='working' AND current_task_id IS NOT NULL FOR UPDATE`,
          [tableId, rowId],
        )
      ).rows[0],
    );
  if (!working) return 'not-running';
  await lockTask(tx, working.current_task_id);
  const task = z
    .object({ generation: z.number(), owner_membership_id: z.uuid() })
    .optional()
    .parse(
      (
        await tx.client.query(
          `SELECT generation,owner_membership_id FROM ${relation(tx, 'tf_agent_tasks')} WHERE id=$1 AND status='pending'`,
          [working.current_task_id],
        )
      ).rows[0],
    );
  if (!task) return 'not-running';
  const byOwner = author !== 'unknown' && 'membershipId' in author && author.membershipId === task.owner_membership_id;
  if (!byOwner && (await isRoundTypedByOwner(tx, working.current_task_id))) return 'refused';
  await tx.client.query(
    `INSERT INTO ${relation(tx, 'tf_agent_task_messages')}(task_id,sequence,generation,role,text,sources)
    SELECT $1,COALESCE(max(sequence)+1,0),$2,'owner',$3,$4 FROM ${relation(tx, 'tf_agent_task_messages')} WHERE task_id=$1`,
    [
      working.current_task_id,
      task.generation,
      text,
      JSON.stringify(attachmentIds.map(attachmentId => ({ kind: 'row-attachment', tableId, attachmentId }))),
    ],
  );
  return 'sent';
}
