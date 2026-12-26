import type { HumanActor } from '@tulipfarm/access';
import { isAutoMode } from '@tulipfarm/workspace-storage/action-review';
import { canonicalJson } from '@tulipfarm/tables/canonical';
import { withHuman } from './saved-policy.ts';
import { relation, type AgentStorage, type AgentTransaction } from './store.ts';
import { directChatRowLimit, rowsAlreadyWrittenSchema, type rowReviewReasonSchema } from './draft-contracts.ts';
import type { z } from 'zod';
import { namesTable } from './chat-table-lookup.ts';
import { planApprovalVersion } from './plans.ts';
import { readChosenAssistantName } from '@tulipfarm/conversations/assistant-name';
import { asDefaultAddressedTurns } from './assistant-address.ts';
import { draftFirstRequest, rowReviewPrefilter, type RowReviewTurn } from './row-review-request.ts';

type RowReviewReason = z.infer<typeof rowReviewReasonSchema>;
type RowsAlreadyWritten = z.infer<typeof rowsAlreadyWrittenSchema>;
export { directChatRowLimit, namesTable };

export const outsideContentBatchReply =
  'No rows were added. Because this chat used outside content, each new row needs its own approval. Ask me to add one row at a time, or add the rows in the table yourself.';

type EarlierWrite = { tool: string; call: unknown; output: unknown; drafted: boolean };
const record = (value: unknown): Record<string, unknown> =>
  typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : {};

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const fieldValues = (value: unknown) => {
  const values = record(value);
  return Object.keys(values).every(key => uuid.test(key)) ? values : {};
};

export function earlierRowWrites(writes: readonly EarlierWrite[], tableId?: string) {
  let rows = 0,
    reviewing = false,
    singleCreate = false;
  const created: { recordId: string; values: Record<string, unknown> }[] = [];
  for (const write of writes) {
    const result = record(record(write.output).result);
    if (write.drafted || result.error === 'review-required' || 'draftId' in result) reviewing = true;
    else if (!('error' in result) && write.output != null) {
      const call = record(write.call);
      const sameTable = tableId !== undefined && call.tableId === tableId;
      if (write.tool === 'rows.create.batch') {
        const records = Array.isArray(result.records) ? result.records.map(record) : [];
        rows += records.length;
        const sent = Array.isArray(call.rows) ? call.rows.map(record) : [];
        if (sameTable)
          records.forEach((row, index) => {
            if (typeof row.id === 'string')
              created.push({ recordId: row.id, values: fieldValues(sent[index]?.values) });
          });
      } else if (write.tool === 'rows.update.batch') {
        rows += Array.isArray(result.records) ? result.records.length : 0;
      } else {
        rows += 1;
        if (write.tool === 'rows.create') {
          singleCreate = true;
          if (sameTable && typeof result.id === 'string')
            created.push({ recordId: result.id, values: fieldValues(call.values) });
        }
      }
    }
  }
  return { rows, reviewing, singleCreate, created };
}

function alreadyWritten({ rows, created }: ReturnType<typeof earlierRowWrites>): RowsAlreadyWritten {
  const count = Math.min(rows, directChatRowLimit);
  return (
    rowsAlreadyWrittenSchema.safeParse({ count, rows: created.slice(0, directChatRowLimit) }).data ?? {
      count,
      rows: [],
    }
  );
}

export type ChatRowReview = {
  reason?: RowReviewReason;
  table?: string;
  instruction: string;
  written?: RowsAlreadyWritten;
};
export type ChatRowRefusal = {
  error: 'approval-pending' | 'batch-required' | 'rows-already-added';
  table: string;
  instruction: string;
  waitingDraftId?: string;
  waitingCard?: WaitingCardChange;
  notAdded?: string[];
  alreadyAdded?: string[];
  dismissed?: string[];
};

export type WaitingCardChange = { tool: string; rows: number; sample: string[]; summary: string };

const shownValue = (value: unknown) => {
  const typed = record(value);
  return ['text', 'numeric', 'date', 'timestamp'].includes(String(typed.kind)) && typeof typed.value === 'string'
    ? typed.value.trim().slice(0, 40)
    : typed.kind === 'boolean' && typeof typed.value === 'boolean'
      ? String(typed.value)
      : '';
};
export function rowSummaries(rows: readonly unknown[], limit = 5) {
  return rows
    .slice(0, limit)
    .map(row =>
      Object.values(fieldValues(record(row).values))
        .map(shownValue)
        .filter(Boolean)
        .join(' ')
        .slice(0, 80),
    )
    .filter(Boolean);
}

const rowKey = (row: unknown) =>
  Object.values(fieldValues(record(row).values))
    .map(value => shownValue(value).toLowerCase())
    .filter(Boolean)
    .sort()
    .join('\u0000');

export function waitingCardChange(input: unknown): WaitingCardChange {
  const call = record(input);
  const tool = typeof call.tool === 'string' ? call.tool : 'rows.create';
  const sent =
    (tool === 'rows.create.batch' || tool === 'rows.update.batch') && Array.isArray(call.rows)
      ? call.rows
      : [{ values: call.values }];
  const rows = Math.max(1, sent.length);
  const sample = rowSummaries(sent, 3);
  const listed = sample.length ? ` (${sample.join(', ')}${rows > sample.length ? ', …' : ''})` : '';
  const noun = `${rows} ${rows === 1 ? 'row' : 'rows'}`;
  const summary =
    tool === 'rows.update' || tool === 'rows.update.batch'
      ? `change ${noun}${listed} in`
      : tool === 'rows.delete'
        ? 'delete 1 row from'
        : `add ${noun}${listed} to`;
  return { tool, rows, sample, summary };
}

export async function chatRowReview(
  runtime: AgentStorage,
  workspaceId: string,
  actor: HumanActor,
  origin: { conversationId: string; turnId: string },
  callId: string,
  call: { tool: string; tableId: string; expectedAppliedRevision: string; rows?: readonly unknown[]; values?: unknown },
): Promise<ChatRowReview | ChatRowRefusal | null> {
  return withHuman(runtime, workspaceId, actor, 'read', async tx => {
    const label = (
      await tx.client.query<{ label: string | null }>(
        `SELECT definition->>'label' AS label FROM ${relation(tx, 'tf_table_generations')} WHERE table_id=$1 AND state='active'`,
        [call.tableId],
      )
    ).rows[0]?.label;
    const proposing = (
      await tx.client.query(
        `SELECT 1 FROM ${relation(tx, 'tf_conversation_tool_calls')} WHERE conversation_id=$1 AND turn_id=$2 AND tool='tables.propose' LIMIT 1`,
        [origin.conversationId, origin.turnId],
      )
    ).rowCount;
    const changing = {
      reason: 'table-change-pending',
      instruction:
        'This reply prepared a table change, so row changes need approval on the chat card. A field change never needs new or changed rows: if values block it, show the blocked report and ask the person how to fix them instead.',
    } as const;
    const auto = await isAutoMode(tx);
    if (!label) return proposing && !auto ? changing : null;
    const messages = (
      await tx.client.query<RowReviewTurn>(
        `SELECT CASE m.author_kind WHEN 'human' THEN 'user' ELSE 'assistant' END AS role,
          COALESCE(string_agg(p.text, E'\\n' ORDER BY p.ordinal),'') AS text,
          COALESCE((SELECT jsonb_agg(jsonb_build_object('table',g.definition->>'label','input',d.proposal->'input'))
            FROM ${relation(tx, 'tf_chat_authoring_drafts')} d
            JOIN ${relation(tx, 'tf_conversation_turns')} t ON t.id=d.turn_id AND t.response_message_id=m.id
            JOIN ${relation(tx, 'tf_table_generations')} g ON g.table_id::text=d.proposal->'input'->>'tableId' AND g.state='active'
            WHERE d.conversation_id=m.conversation_id AND d.proposal->>'kind'='row'), '[]'::jsonb) AS "rowReviews"
          FROM ${relation(tx, 'tf_conversation_parts')} p JOIN ${relation(tx, 'tf_conversation_messages')} m ON m.id=p.message_id AND m.conversation_id=p.conversation_id
          WHERE p.conversation_id=$1 AND m.sequence <= (
            SELECT accepted_sequence FROM ${relation(tx, 'tf_conversation_turns')} WHERE conversation_id=$1 AND id=$2
          ) GROUP BY m.id,m.sequence ORDER BY m.sequence`,
        [origin.conversationId, origin.turnId],
      )
    ).rows;
    const turns = asDefaultAddressedTurns(messages, await readChosenAssistantName(tx, actor));
    const texts = turns.filter(turn => turn.role === 'user').map(turn => turn.text);
    const sent = call.tool === 'rows.create' ? [{ values: call.values }] : (call.rows ?? []);
    const direct = auto && !draftFirstRequest(turns);
    const held = direct
      ? null
      : await waitingCardRefusal(
          tx,
          origin.conversationId,
          callId,
          call.tableId,
          call.expectedAppliedRevision,
          label,
          sent,
          auto,
        );
    if (held) return held;
    if (call.tool === 'rows.create' || call.tool === 'rows.create.batch') {
      const repeated = await repeatedRows(tx, origin, callId, call.tableId, label, sent, texts.at(-1) ?? '');
      if (repeated) return repeated;
    }
    if (direct) return null;
    const named =
      namesTable(texts, label) || namesTable(await approvedPlanTexts(tx, origin.conversationId, actor), label);
    const moved = named ? null : await waitingCardElsewhere(tx, origin.conversationId, callId, call.tableId, sent);
    if (moved) return moved;
    if (proposing && !auto) return { ...changing, table: label };
    if (auto || rowReviewPrefilter(turns, [label]))
      return {
        reason: 'review-requested',
        table: label,
        instruction:
          'The person explicitly asked to review these rows first. This change waits on the chat card, even for five rows or fewer. Nothing from this call is written until the person approves the card.',
      };
    if (!named)
      return {
        reason: 'table-not-named',
        table: label,
        instruction: `The person never named the table "${label}" in this chat or in a plan they approved, so this change needs approval on the chat card. Write rows only to the table they named. If that table does not exist or is not ready yet, tell them and write nothing; never use a similar table instead.`,
      };
    const writes = (
      await tx.client.query<EarlierWrite & { turnId: string }>(
        `SELECT c.tool,c.turn_id AS "turnId",s.call,s.output,EXISTS (SELECT 1 FROM ${relation(tx, 'tf_chat_authoring_drafts')} d WHERE d.id=c.id) AS drafted
            FROM ${relation(tx, 'tf_conversation_tool_calls')} c JOIN ${relation(tx, 'tf_conversation_execution_steps')} s ON s.call_id=c.id AND s.turn_id=c.turn_id
            WHERE c.conversation_id=$1 AND c.id<>$3 AND c.tool IN ('rows.create','rows.create.batch','rows.update','rows.update.batch','rows.delete')
            AND (c.turn_id=$2 OR (s.call->>'tableId'=$4 AND s.call->>'expectedAppliedRevision'=$5
              AND c.created_at > COALESCE((
                SELECT max(decision.created_at) FROM ${relation(tx, 'tf_chat_authoring_drafts')} draft
                JOIN ${relation(tx, 'tf_chat_authoring_decisions')} decision ON decision.draft_id=draft.id
                WHERE draft.conversation_id=$1 AND draft.proposal->>'kind'='row' AND draft.proposal->'input'->>'tableId'=$4
                  AND decision.outcome->>'kind' IN ('row','dismissed','rejected','unavailable')
              ),'-infinity'::timestamptz)))`,
        [origin.conversationId, origin.turnId, callId, call.tableId, call.expectedAppliedRevision],
      )
    ).rows;
    const earlier = earlierRowWrites(
      writes.filter(write => write.turnId === origin.turnId),
      call.tableId,
    );
    const tableWrites = earlierRowWrites(
      writes.filter(write => record(write.call).tableId === call.tableId),
      call.tableId,
    );
    const budget = tableWrites.rows > earlier.rows ? tableWrites : earlier;
    if (earlier.reviewing || tableWrites.reviewing || budget.rows + (call.rows?.length ?? 1) > directChatRowLimit)
      return {
        reason: 'too-many-rows',
        table: label,
        instruction: budget.rows
          ? `This chat already wrote ${budget.rows} ${budget.rows === 1 ? 'row' : 'rows'} directly within this write budget, which stay written. More than ${directChatRowLimit} rows need approval, including across continued replies to the same table. The card holds only the rows in this call and tells the person which rows were already added. In your reply, say which rows were already added and that the rest wait on the card.`
          : `This reply changes more than ${directChatRowLimit} rows, so the change needs the person's approval on one chat card.`,
        ...(budget.rows > 0 && { written: alreadyWritten(budget) }),
      };
    if (call.tool === 'rows.create' && earlier.singleCreate)
      return {
        error: 'batch-required',
        table: label,
        instruction: `This row was not created. Several new rows go in one rows.create.batch call, never one rows.create call per row. Call rows.create.batch once with every remaining row the person asked for in "${label}". If those rows and the ones already added in this reply are more than ${directChatRowLimit}, it returns one approval card for the batch instead of writing.`,
      };
    return null;
  });
}

type GuardTransaction = Parameters<Parameters<typeof withHuman>[4]>[0];

async function approvedPlanTexts(tx: GuardTransaction, conversationId: string, actor: HumanActor) {
  if (tx.commonVersion < planApprovalVersion) return [];
  return (
    await tx.client.query<{ text: string }>(
      `SELECT shown.text FROM ${relation(tx, 'tf_agent_plans')} p
        JOIN ${relation(tx, 'tf_agent_plan_revisions')} r ON r.plan_id=p.id AND r.revision=p.content_revision
        CROSS JOIN LATERAL (
          SELECT r.snapshot->>'title' AS text
          UNION ALL SELECT r.snapshot->>'brief'
          UNION ALL SELECT requirement->>'description' FROM jsonb_array_elements(r.snapshot->'requirements') requirement
          UNION ALL SELECT part FROM jsonb_array_elements(r.snapshot->'tasks') task
            CROSS JOIN LATERAL (
              SELECT task->>'title' AS part
              UNION ALL SELECT task->>'brief'
              UNION ALL SELECT jsonb_array_elements_text(task->'criteria')
              UNION ALL SELECT spec->>'name' FROM jsonb_array_elements(COALESCE(task->'specs','[]'::jsonb)) spec
                WHERE spec->>'kind'='table'
            ) parts
        ) shown
        WHERE p.conversation_id=$1 AND p.starter_user_id=$2 AND p.starter_membership_id=$3 AND p.lifecycle='active'
          AND shown.text IS NOT NULL AND EXISTS (
            SELECT 1 FROM ${relation(tx, 'tf_agent_plan_approvals')} a
            WHERE a.plan_id=p.id AND a.revision=p.content_revision AND a.approved_by_membership_id=$3
          )`,
      [conversationId, actor.userId, actor.membershipId],
    )
  ).rows.map(row => row.text);
}

const shownRepeats = 10;
const duplicateRequest = /\b(?:duplicates?|duplicated?|copies|(?:second|another|extra) cop(?:y|ies))\b/i;
const mentioned = (row: unknown, text: string) => {
  const values = rowKey(row).split('\u0000').filter(Boolean);
  const lower = text.toLowerCase();
  return values.length > 0 && values.every(value => lower.includes(value));
};

async function repeatedRows(
  tx: GuardTransaction,
  origin: { conversationId: string; turnId: string },
  callId: string,
  tableId: string,
  label: string,
  sent: readonly unknown[],
  latest: string,
): Promise<ChatRowRefusal | null> {
  if (!sent.some(row => rowKey(row))) return null;
  const direct = (
    await tx.client.query<EarlierWrite>(
      `SELECT c.tool,s.call,s.output,false AS drafted
        FROM ${relation(tx, 'tf_conversation_tool_calls')} c JOIN ${relation(tx, 'tf_conversation_execution_steps')} s ON s.call_id=c.id AND s.turn_id=c.turn_id
          JOIN ${relation(tx, 'tf_conversation_turns')} t ON t.id=c.turn_id AND t.conversation_id=c.conversation_id
        WHERE c.conversation_id=$1 AND c.turn_id<>$2 AND t.status IN ('failed','cancelled','blocked')
          AND c.tool IN ('rows.create','rows.create.batch') AND s.call->>'tableId'=$3
          AND NOT EXISTS (SELECT 1 FROM ${relation(tx, 'tf_chat_authoring_drafts')} d WHERE d.id=c.id)`,
      [origin.conversationId, origin.turnId, tableId],
    )
  ).rows;
  const cards = (
    await tx.client.query<{ input: unknown; outcome: unknown; duringTurn: boolean }>(
      `SELECT d.proposal->'input' AS input,decision.outcome,
          decision.created_at > (SELECT m.created_at FROM ${relation(tx, 'tf_conversation_turns')} t
            JOIN ${relation(tx, 'tf_conversation_messages')} m ON m.id=t.source_message_id WHERE t.id=$2) AS "duringTurn"
        FROM ${relation(tx, 'tf_chat_authoring_drafts')} d JOIN ${relation(tx, 'tf_chat_authoring_decisions')} decision ON decision.draft_id=d.id
        WHERE d.conversation_id=$1 AND d.id<>$3 AND d.proposal->>'kind'='row' AND d.proposal->'input'->>'tableId'=$4
          AND d.proposal->'input'->>'tool' IN ('rows.create','rows.create.batch')
          AND decision.outcome->>'kind' IN ('dismissed','rejected') AND decision.input->>'decision' IS DISTINCT FROM 'workspace-policy'`,
      [origin.conversationId, origin.turnId, callId, tableId],
    )
  ).rows;
  const added = earlierRowWrites(direct, tableId).created.map(row => ({ recordId: row.recordId, row }));
  const dismissed = new Set<string>();
  for (const card of cards) {
    const input = record(card.input);
    const rows =
      input.tool === 'rows.create.batch' && Array.isArray(input.rows) ? input.rows : [{ values: input.values }];
    for (const row of rows)
      if (card.duringTurn || !mentioned(row, latest)) {
        const key = rowKey(row);
        if (key) dismissed.add(key);
      }
  }
  const live = new Set<string>();
  if (added.length && !duplicateRequest.test(latest))
    for (const { row: id } of (
      await tx.client.query<{ row: string }>(
        `SELECT row_id::text AS row FROM ${relation(tx, 'tf_table_identities')} WHERE table_id=$1 AND row_id=ANY($2::uuid[]) AND live`,
        [tableId, added.map(row => row.recordId).filter(id => uuid.test(id))],
      )
    ).rows)
      live.add(id);
  const present = new Set(added.filter(row => live.has(row.recordId)).map(row => rowKey(row.row)));
  const seen = new Set<string>();
  const unique = sent.filter(row => {
    const key = rowKey(row);
    if (!key) return true;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  const inTable = unique.filter(row => present.has(rowKey(row)));
  const declined = unique.filter(row => !present.has(rowKey(row)) && dismissed.has(rowKey(row)));
  if (!inTable.length && !declined.length) return null;
  const rest = rowSummaries(
    unique.filter(row => !inTable.includes(row) && !declined.includes(row)),
    shownRepeats,
  );
  const alreadyAdded = rowSummaries(inTable, shownRepeats),
    dismissedRows = rowSummaries(declined, shownRepeats);
  const reasons = [
    alreadyAdded.length &&
      `${alreadyAdded.join(', ')} ${alreadyAdded.length === 1 ? 'is' : 'are'} already in "${label}": an earlier reply in this chat that failed or was stopped added ${alreadyAdded.length === 1 ? 'it' : 'them'}, and ${alreadyAdded.length === 1 ? 'it is' : 'they are'} still there`,
    dismissedRows.length &&
      `the person dismissed the card that would have added ${dismissedRows.join(', ')} to "${label}"`,
  ].filter(Boolean);
  return {
    error: 'rows-already-added',
    table: label,
    ...(alreadyAdded.length && { alreadyAdded }),
    ...(dismissedRows.length && { dismissed: dismissedRows }),
    ...(rest.length && { notAdded: rest }),
    instruction: `Nothing from this call was written and no card was made: ${reasons.join('; and ')}. Do not add, draft or propose these rows again in this reply. ${
      rest.length
        ? `If the person asked for the other rows (${rest.join(', ')}), call the row tool again with only those.`
        : 'Nothing else is needed for these rows.'
    } Tell the person plainly which rows are already in the table${dismissedRows.length ? ' and which they dismissed' : ''}. Never say anything failed or was denied.`,
  };
}

const rowsOf = (input: Record<string, unknown>) => (Array.isArray(input.rows) ? input.rows : [input]);

export async function settleWrittenRowCards(
  tx: AgentTransaction,
  actor: HumanActor,
  conversationId: string,
  callId: string,
  tableId: string,
  rows: readonly unknown[],
) {
  if (!rows.length || !(await isAutoMode(tx))) return;
  const cells = (row: unknown) =>
    Object.entries(fieldValues(record(row).values)).map(
      ([field, value]) => `${field}:${canonicalJson(value).toLowerCase()}`,
    );
  const written = rows.map(row => new Set(cells(row)));
  const waiting = (
    await tx.client.query<{ id: string; digest: string; input: unknown }>(
      `SELECT d.id,d.digest,d.proposal->'input' AS input FROM ${relation(tx, 'tf_chat_authoring_drafts')} d
        WHERE d.conversation_id=$1 AND d.id<>$2 AND d.proposal->>'kind'='row' AND d.proposal->'input'->>'tableId'=$3
          AND d.proposal->'input'->>'tool' IN ('rows.create','rows.create.batch')
          AND NOT EXISTS (SELECT 1 FROM ${relation(tx, 'tf_chat_authoring_decisions')} c WHERE c.draft_id=d.id)`,
      [conversationId, callId, tableId],
    )
  ).rows.filter(card =>
    rowsOf(record(card.input)).some(row => {
      const wanted = cells(row);
      return wanted.length > 0 && written.some(have => wanted.every(cell => have.has(cell)));
    }),
  );
  for (const card of waiting)
    await tx.client.query(
      `INSERT INTO ${relation(tx, 'tf_chat_authoring_decisions')} (draft_id,membership_id,command_id,input,outcome) VALUES ($1,$2,$1,$3,$4) ON CONFLICT DO NOTHING`,
      [card.id, actor.membershipId, { decision: 'workspace-policy', digest: card.digest }, { kind: 'dismissed' }],
    );
}

async function waitingCardRefusal(
  tx: GuardTransaction,
  conversationId: string,
  excludeId: string,
  tableId: string,
  revision: string,
  label: string,
  sent: readonly unknown[],
  onlyRepeats = false,
): Promise<ChatRowRefusal | null> {
  const waiting = (
    await tx.client.query<{ id: string; input: unknown }>(
      `SELECT d.id,d.proposal->'input' AS input FROM ${relation(tx, 'tf_chat_authoring_drafts')} d WHERE d.conversation_id=$1 AND d.id<>$2 AND d.proposal->>'kind'='row' AND d.proposal->'input'->>'tableId'=$3 AND d.proposal->'input'->>'expectedAppliedRevision'=$4
        AND NOT EXISTS (SELECT 1 FROM ${relation(tx, 'tf_chat_authoring_decisions')} c WHERE c.draft_id=d.id) ORDER BY d.created_at DESC LIMIT 1`,
      [conversationId, excludeId, tableId, revision],
    )
  ).rows[0];
  if (!waiting) return null;
  const card = waitingCardChange(waiting.input);
  const cardRows =
    (card.tool === 'rows.create.batch' || card.tool === 'rows.update.batch') &&
    Array.isArray(record(waiting.input).rows)
      ? (record(waiting.input).rows as unknown[])
      : [record(waiting.input)];
  const onCard = new Set(cardRows.map(rowKey));
  if (
    onlyRepeats &&
    !sent.some(row => {
      const key = rowKey(row);
      return key && onCard.has(key);
    })
  )
    return null;
  const seen = new Set<string>();
  const asked = rowSummaries(
    sent.filter(row => {
      const key = rowKey(row);
      if (!key || onCard.has(key) || seen.has(key)) return false;
      seen.add(key);
      return true;
    }),
  );
  if (sent.some(row => rowKey(row)) && !asked.length)
    return {
      error: 'approval-pending',
      table: label,
      waitingDraftId: waiting.id,
      waitingCard: card,
      instruction: `Nothing from this call was written: these rows are already on the card earlier in this chat that is still waiting to ${card.summary} "${label}", and the chat shows the person a link to it. Tell the person plainly that this card is still waiting and that they can approve or dismiss it. Never say anything was denied, failed or not allowed, and do not draft or write these rows again in this reply.`,
    };
  return {
    error: 'approval-pending',
    table: label,
    waitingDraftId: waiting.id,
    waitingCard: card,
    ...(asked.length && { notAdded: asked }),
    instruction: `Nothing from this call was written, and it is on no card. A card earlier in this chat is still waiting to ${card.summary} "${label}", and the chat shows the person a link to it. That card holds only that change, not the rows or changes from this call. Tell the person plainly: nothing new was added; the waiting card is the one to ${card.summary} "${label}"; approve or dismiss it, then ask again for ${asked.length ? asked.join(', ') : 'this change'}. Never say the waiting card holds this call's rows, never add their counts together, never say anything was denied, failed or not allowed, and do not draft or write these rows again in this reply.`,
  };
}

async function waitingCardElsewhere(
  tx: GuardTransaction,
  conversationId: string,
  excludeId: string,
  tableId: string,
  sent: readonly unknown[],
): Promise<ChatRowRefusal | null> {
  const cards = (
    await tx.client.query<{ tableId: string; revision: string; label: string }>(
      `SELECT DISTINCT ON (d.proposal->'input'->>'tableId') d.proposal->'input'->>'tableId' AS "tableId",d.proposal->'input'->>'expectedAppliedRevision' AS revision,g.definition->>'label' AS label
        FROM ${relation(tx, 'tf_chat_authoring_drafts')} d JOIN ${relation(tx, 'tf_table_generations')} g ON g.table_id::text=d.proposal->'input'->>'tableId' AND g.state='active'
        WHERE d.conversation_id=$1 AND d.id<>$2 AND d.proposal->>'kind'='row' AND d.proposal->'input'->>'tableId'<>$3
        AND NOT EXISTS (SELECT 1 FROM ${relation(tx, 'tf_chat_authoring_decisions')} c WHERE c.draft_id=d.id)
        ORDER BY d.proposal->'input'->>'tableId',d.created_at DESC LIMIT 5`,
      [conversationId, excludeId, tableId],
    )
  ).rows;
  for (const card of cards) {
    const refused = await waitingCardRefusal(
      tx,
      conversationId,
      excludeId,
      card.tableId,
      card.revision,
      card.label,
      sent,
      true,
    );
    if (refused) return refused;
  }
  return null;
}

export async function proposalRepeatsWaitingCard(
  runtime: AgentStorage,
  workspaceId: string,
  actor: HumanActor,
  conversationId: string,
  callId: string,
  plans: readonly { kind: string; tableId: string; expectedRevision?: string | null; changes?: readonly unknown[] }[],
): Promise<ChatRowRefusal | null> {
  const records = plans.filter(plan => plan.kind === 'records' && plan.expectedRevision && plan.changes?.length);
  if (!records.length) return null;
  return withHuman(runtime, workspaceId, actor, 'read', async tx => {
    if (await isAutoMode(tx)) return null;
    for (const plan of records) {
      const label = (
        await tx.client.query<{ label: string | null }>(
          `SELECT definition->>'label' AS label FROM ${relation(tx, 'tf_table_generations')} WHERE table_id=$1 AND state='active'`,
          [plan.tableId],
        )
      ).rows[0]?.label;
      if (!label) continue;
      const refused = await waitingCardRefusal(
        tx,
        conversationId,
        callId,
        plan.tableId,
        plan.expectedRevision ?? '',
        label,
        plan.changes ?? [],
        true,
      );
      if (refused) return refused;
    }
    return null;
  });
}
