import type { HumanActor } from '@tulipfarm/access';
import { relation, type AgentTransaction } from './store.ts';

const compatibility = { minimum: 105 };

const supported = (tx: AgentTransaction) => 'commonVersion' in tx && Number(tx.commonVersion) >= compatibility.minimum;

const ownerSentTurns = (tx: AgentTransaction) => `SELECT t.id FROM ${relation(tx, 'tf_conversation_turns')} t
  JOIN ${relation(tx, 'tf_conversations')} c ON c.id=t.conversation_id
  JOIN ${relation(tx, 'tf_conversation_messages')} m ON m.id=t.source_message_id AND m.conversation_id=c.id
  WHERE c.kind='private' AND c.project_id IS NULL AND c.deleted_at IS NULL
    AND c.owner_membership_id=$2 AND c.owner_user_id=$3
    AND m.author_kind='human' AND m.membership_id=$2
    AND NOT EXISTS (SELECT 1 FROM ${relation(tx, 'tf_follow_ups')} f WHERE f.fired_message_id=m.id)
    AND NOT EXISTS (SELECT 1 FROM ${relation(tx, 'tf_slack_default_turns')} s WHERE s.conversation_id=c.id)
    AND NOT EXISTS (SELECT 1 FROM ${relation(tx, 'tf_slack_dm_roots')} s WHERE s.conversation_id=c.id)`;

export async function ownerSentTurn(tx: AgentTransaction, actor: HumanActor, turnId: string): Promise<boolean> {
  if (!supported(tx)) return false;
  return !!(await tx.client.query(`${ownerSentTurns(tx)} AND t.id=$1`, [turnId, actor.membershipId, actor.userId]))
    .rowCount;
}

export async function ownerStartedTask(tx: AgentTransaction, actor: HumanActor, taskId: string): Promise<boolean> {
  if (!supported(tx)) return false;
  return !!(
    await tx.client.query(
      `WITH RECURSIVE lineage AS (
        SELECT id,parent_task_id,generation,knowledge_root,0 AS depth FROM ${relation(tx, 'tf_agent_tasks')}
          WHERE id=$1 AND owner_membership_id=$2 AND owner_user_id=$3
        UNION ALL
        SELECT p.id,p.parent_task_id,p.generation,p.knowledge_root,l.depth+1 FROM ${relation(tx, 'tf_agent_tasks')} p
          JOIN lineage l ON p.id=l.parent_task_id
          WHERE p.owner_membership_id=$2 AND p.owner_user_id=$3 AND l.depth<16
      ), root AS (SELECT * FROM lineage WHERE parent_task_id IS NULL),
      origins AS (
        SELECT knowledge_root FROM root
        UNION ALL
        SELECT b.knowledge_root FROM root JOIN ${relation(tx, 'tf_agent_task_runs')} b ON b.task_id=root.id AND b.generation=root.generation
      ), turns AS (
        SELECT CASE WHEN knowledge_root->>'kind'='chat' THEN (knowledge_root->>'id')::uuid END AS id FROM origins
      )
      SELECT 1 FROM root WHERE (
        SELECT m.typed FROM ${relation(tx, 'tf_agent_task_messages')} m
          WHERE m.task_id=root.id AND m.generation=root.generation AND m.role='owner' ORDER BY m.sequence LIMIT 1
      ) OR EXISTS (
        ${ownerSentTurns(tx)} AND t.id IN (SELECT id FROM turns)
      )`,
      [taskId, actor.membershipId, actor.userId],
    )
  ).rowCount;
}

export async function ownerStartedRun(tx: AgentTransaction, actor: HumanActor, runId: string): Promise<boolean> {
  const run = (
    await tx.client.query(
      `SELECT r.task_id FROM ${relation(tx, 'tf_agent_runs')} r
        WHERE r.id=$1 AND r.membership_id=$2 AND r.user_id=$3 AND r.sponsor_membership_id IS NULL
          AND NOT EXISTS (SELECT 1 FROM ${relation(tx, 'tf_slack_agent_turns')} s WHERE s.run_id=r.id)`,
      [runId, actor.membershipId, actor.userId],
    )
  ).rows[0];
  if (!run) return false;
  return run.task_id ? ownerStartedTask(tx, actor, run.task_id) : true;
}

export async function chatListedTables(
  tx: AgentTransaction,
  actor: HumanActor,
  runId: string,
): Promise<ReadonlySet<string>> {
  if (!(await ownerStartedRun(tx, actor, runId))) return new Set();
  const rows = await tx.client.query(
    `WITH RECURSIVE lineage AS (
      SELECT id,parent_task_id,knowledge_root,created_at,0 AS depth FROM ${relation(tx, 'tf_agent_tasks')}
        WHERE id=(SELECT task_id FROM ${relation(tx, 'tf_agent_runs')} WHERE id=$1)
      UNION ALL
      SELECT p.id,p.parent_task_id,p.knowledge_root,p.created_at,l.depth+1 FROM ${relation(tx, 'tf_agent_tasks')} p
        JOIN lineage l ON p.id=l.parent_task_id WHERE l.depth<16
    ), started AS (
      SELECT t.id AS turn_id,t.conversation_id,r.created_at FROM lineage r
        JOIN ${relation(tx, 'tf_conversation_turns')} t
          ON t.id=CASE WHEN r.knowledge_root->>'kind'='chat' THEN (r.knowledge_root->>'id')::uuid END
        WHERE r.parent_task_id IS NULL AND t.id IN (${ownerSentTurns(tx)})
    ), calls AS (
      SELECT c.status,s.output FROM started
        JOIN ${relation(tx, 'tf_conversation_turns')} t ON t.conversation_id=started.conversation_id
        JOIN ${relation(tx, 'tf_conversation_tool_calls')} c ON c.turn_id=t.id AND c.created_at<=started.created_at
        LEFT JOIN ${relation(tx, 'tf_conversation_execution_steps')} s ON s.call_id=c.id
    )
    SELECT DISTINCT source->>'tableId' AS id FROM started
      JOIN ${relation(tx, 'tf_conversation_model_sources')} m ON m.turn_id=started.turn_id
      CROSS JOIN LATERAL jsonb_array_elements(m.sources) source
      WHERE source->>'kind'='table-schema'
        AND NOT EXISTS (SELECT 1 FROM calls WHERE status='completed' AND output IS NULL)
        AND NOT EXISTS (
          SELECT 1 FROM calls
            WHERE output->'sources' @> jsonb_build_array(jsonb_build_object('tableId',source->>'tableId'))
        )`,
    [runId, actor.membershipId, actor.userId],
  );
  return new Set(rows.rows.map(row => String(row.id)));
}
