import { escapeMarkdown } from '@tulipfarm/memory-core/parser/tokens';
import { commonCompatibility } from '@tulipfarm/workspace-storage/runtime';
import { notifyConversationChange } from './event-publisher.ts';
import { tableChangeUpdate, tableChangeUpdatePrefix } from './results.ts';
import { privateReply, table, type ConversationRuntime, type RuntimeTransaction } from './runtime-helpers.ts';
import { tablePolicyReceipt, tablePolicyState } from './tool-activity-history.ts';
import { standaloneTurn } from './turn-requester.ts';

const replyKnowledgeGrace = '5 seconds';

type Reply = { conversationId: string; turnId: string; messageId: string };

async function appendText(tx: RuntimeTransaction, reply: Reply, text: string, latest = '') {
  await tx.client.query(
    `INSERT INTO ${table(tx, 'tf_conversation_parts')} (conversation_id,message_id,ordinal,kind,text)
      SELECT $1::uuid,$2::uuid,next.ordinal,'text',$3::text
      FROM (SELECT COALESCE(max(ordinal)+1,0) AS ordinal FROM ${table(tx, 'tf_conversation_parts')} WHERE message_id=$2::uuid) next
      WHERE next.ordinal<=31 AND NOT EXISTS (
        SELECT 1 FROM (SELECT text FROM ${table(tx, 'tf_conversation_parts')}
          WHERE message_id=$2::uuid AND strpos(text,$4::text)>0
          ORDER BY ordinal DESC LIMIT CASE WHEN $4::text='' THEN NULL ELSE 1 END) said
        WHERE strpos(said.text,$3::text)>0)`,
    [reply.conversationId, reply.messageId, text, latest],
  );
}

export async function appendCreatedLinks(tx: RuntimeTransaction, reply: Reply) {
  const links = (
    await tx.client.query<{ action: string; url: string; name: string | null }>(
      `SELECT action,target.url,
        CASE action
          WHEN 'create-table' THEN (SELECT display_name FROM ${table(tx, 'tf_table_catalog')} WHERE id::text=target.table_id)
          WHEN 'create-skill' THEN result->>'skillName'
          ELSE (SELECT proposal#>>'{input,definition,name}' FROM ${table(tx, 'tf_chat_authoring_drafts')} WHERE id=a.call_id)
        END AS name
      FROM ${table(tx, 'tf_action_review_receipts')} a
      CROSS JOIN LATERAL (
        SELECT NULL AS table_id,a.result->>'url' AS url,0::bigint AS position WHERE a.action<>'create-table'
        UNION ALL
        SELECT item.id,replace(a.result->>'url',a.result->>'tableId',item.id),item.position
        FROM jsonb_array_elements_text(COALESCE(a.result->'tableIds',jsonb_build_array(a.result->>'tableId')))
          WITH ORDINALITY item(id,position) WHERE a.action='create-table'
      ) target
      WHERE conversation_id=$1 AND turn_id=$2 AND result ? 'url'
      AND (action<>'create-table' OR EXISTS (
        SELECT 1 FROM ${table(tx, 'tf_table_proposal_receipts')} published WHERE published.proposal_id=a.call_id
        AND published.table_id::text=target.table_id AND published.receipt->>'status'='completed'))
      AND NOT EXISTS (
        SELECT 1 FROM ${table(tx, 'tf_conversation_parts')} part WHERE part.message_id=$3 AND strpos(part.text,target.url)>0)
      AND action IN ('create-table','create-agent','create-skill','create-workflow') ORDER BY created_at,target.position`,
      [reply.conversationId, reply.turnId, reply.messageId],
    )
  ).rows;
  for (const { action, url, name } of links) {
    if (!/^\/[a-zA-Z0-9_%.-]+\/(?:tables|agents|skills|workflows)\/[a-f0-9-]{36}$/.test(url)) continue;
    const label = escapeMarkdown(name?.replace(/\s+/g, ' ').trim() ?? '') || action.slice(7);
    await appendText(tx, reply, `[Open ${label}](${url})`);
  }
}

export async function appendTableOutcome(
  tx: RuntimeTransaction,
  reply: Reply,
  { unseenOnly = false, interruptedId = null }: { unseenOnly?: boolean; interruptedId?: string | null } = {},
): Promise<'running' | 'interrupted' | 'settled'> {
  if (tx.commonVersion < 113) return 'running';
  const name = (value: string) => table(tx, value);
  const changes = (
    await tx.client.query<{ status: string; unseen: boolean }>(
      `SELECT CASE
          WHEN r.completed=jsonb_array_length(p.manifest->'plans') THEN 'completed'
          WHEN EXISTS (SELECT 1 FROM ${name('tf_table_proposal_decisions')} WHERE proposal_id=p.id AND decision='reject')
            OR control.operation='cancel' OR p.expires_at<=clock_timestamp()
            THEN CASE WHEN r.completed>0 THEN 'partial' ELSE 'cancelled' END
          WHEN EXISTS (SELECT 1 FROM ${name('tf_table_executions')} e WHERE e.proposal_id=p.id AND e.phase='blocked'
            AND NOT (control.operation IS NOT DISTINCT FROM 'resume' AND control.sequence>e.resumed_sequence))
            THEN CASE WHEN r.completed>0 THEN 'partial' ELSE 'failed' END
          WHEN ${tablePolicyState(name, tx.commonVersion)}='stopped'
            THEN CASE WHEN r.completed>0 THEN 'partial' ELSE 'cancelled' END
          WHEN p.id=$3::uuid THEN 'interrupted'
          ELSE 'running' END AS status,
        COALESCE(r.settled_at>(SELECT created_at FROM ${name('tf_conversation_results')} WHERE turn_id=p.turn_id)
          -interval '${replyKnowledgeGrace}',true) AS unseen
      FROM ${name('tf_table_proposals')} p
      LEFT JOIN LATERAL (SELECT operation,sequence FROM ${name('tf_table_proposal_controls')}
        WHERE proposal_id=p.id ORDER BY sequence DESC LIMIT 1) control ON true
      CROSS JOIN LATERAL (SELECT count(DISTINCT table_id) FILTER (WHERE receipt->>'status'='completed') AS completed,
        max(created_at) AS settled_at FROM ${name('tf_table_proposal_receipts')} WHERE proposal_id=p.id) r
      WHERE p.conversation_id=$1 AND p.turn_id=$2 AND (${tablePolicyReceipt(name, tx.commonVersion)}
        OR EXISTS (SELECT 1 FROM ${name('tf_table_proposal_decisions')} WHERE proposal_id=p.id AND decision='approve'
          AND created_at<=COALESCE((SELECT created_at FROM ${name('tf_conversation_results')} WHERE turn_id=p.turn_id),clock_timestamp())))`,
      [reply.conversationId, reply.turnId, interruptedId],
    )
  ).rows;
  if (!changes.length || changes.some(change => change.status === 'running')) return 'running';
  const interrupted = changes.some(change => change.status === 'interrupted');
  if (!unseenOnly || interrupted || changes.some(change => change.unseen))
    await appendText(tx, reply, tableChangeUpdate(changes.map(change => change.status)), tableChangeUpdatePrefix);
  return interrupted ? 'interrupted' : 'settled';
}

export function createTableReplyUpdates(runtime: ConversationRuntime) {
  return (workspaceId: string, proposalId: string, interrupted = false) =>
    runtime.transaction(workspaceId, commonCompatibility, async tx => {
      if (tx.commonVersion < 113) return;
      const chat = (
        await tx.client.query<{ id: string; project_id: string | null }>(
          `SELECT c.id,c.project_id FROM ${table(tx, 'tf_conversations')} c
            WHERE c.id=(SELECT conversation_id FROM ${table(tx, 'tf_table_proposals')} WHERE id=$1) AND c.kind='private' AND c.deleted_at IS NULL
            AND NOT EXISTS (SELECT 1 FROM ${table(tx, 'tf_slack_default_turns')} s WHERE s.conversation_id=c.id)
            AND NOT EXISTS (SELECT 1 FROM ${table(tx, 'tf_slack_dm_roots')} s WHERE s.conversation_id=c.id)
            FOR UPDATE`,
          [proposalId],
        )
      ).rows[0];
      if (!chat) return;
      const turn = (
        await tx.client.query<{ id: string; message_id: string }>(
          `SELECT t.id,t.response_message_id AS message_id FROM ${table(tx, 'tf_conversation_turns')} t
            WHERE t.id=(SELECT turn_id FROM ${table(tx, 'tf_table_proposals')} WHERE id=$1) AND t.conversation_id=$2
            AND t.status='completed' AND t.response_message_id IS NOT NULL
            AND NOT EXISTS (SELECT 1 FROM ${table(tx, 'tf_conversation_parts')} WHERE message_id=t.response_message_id AND text=$3)`,
          [proposalId, chat.id, privateReply],
        )
      ).rows[0];
      if (!turn) return;
      const reply = { conversationId: chat.id, turnId: turn.id, messageId: turn.message_id };
      const outcome = await appendTableOutcome(tx, reply, {
        unseenOnly: true,
        interruptedId: interrupted ? proposalId : null,
      });
      if (outcome === 'running') return;
      if (outcome === 'settled' && !chat.project_id && !(await standaloneTurn(tx, chat.id, turn.id)))
        await appendCreatedLinks(tx, reply);
      await notifyConversationChange(tx, {
        workspaceId,
        conversationId: chat.id,
        turnId: turn.id,
        settled: true,
      });
    });
}
