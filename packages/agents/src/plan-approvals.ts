import { z } from 'zod';
import type { HumanActor } from '@tulipfarm/access';
import { replacedProposalDetail, storedToolActivity } from '@tulipfarm/conversations/tool-activity-history';
import { planKeySchema, planReportSchema } from './plan-contracts.ts';
import { relation, type AgentTransaction } from './store.ts';

const waitingSchema = z.object({
  task: planKeySchema,
  title: z.string(),
  turnId: z.uuid(),
  sequence: z.number().int(),
  until: z.number().int().nullable(),
  report: planReportSchema.nullable(),
});
const callSchema = z.object({
  id: z.uuid(),
  tool: z.string(),
  status: z.string(),
  call: z.unknown(),
  output: z.unknown(),
  drafted: z.boolean(),
  decision: z.string().nullable(),
});
const cardStateSchema = z.enum(['completed', 'running', 'failed', 'cancelled', 'waiting']);
const undecided = new Set(['waiting', 'running', 'queued', 'unknown']);

export type SettledApproval = {
  turnId: string;
  task: string;
  title: string;
  applied: number;
  replaced: number;
  declined: number;
  failed: number;
};

async function providerOutcome(tx: AgentTransaction, actor: HumanActor, row: z.infer<typeof callSchema>) {
  if (row.status !== 'completed') return null;
  let query: string;
  switch (row.tool) {
    case 'google.propose':
      query = `SELECT CASE WHEN r.status='succeeded' THEN 'completed' WHEN r.status='executing' THEN 'running'
          WHEN r.status IS NOT NULL THEN 'failed' WHEN d.decision='reject' OR p.expires_at<=clock_timestamp() THEN 'cancelled'
          ELSE 'waiting' END AS state
        FROM ${relation(tx, 'tf_google_proposals')} p
        LEFT JOIN ${relation(tx, 'tf_google_decisions')} d ON d.proposal_id=p.id
        LEFT JOIN ${relation(tx, 'tf_google_receipts')} r ON r.proposal_id=p.id
        WHERE p.command_id=$1 AND p.membership_id=$2`;
      break;
    case 'atlassian.propose':
      query = `SELECT CASE WHEN r.status='succeeded' THEN 'completed' WHEN r.status='executing' THEN 'running'
          WHEN r.status IS NOT NULL THEN 'failed' WHEN d.decision='reject' OR p.expires_at<=clock_timestamp() THEN 'cancelled'
          ELSE 'waiting' END AS state
        FROM ${relation(tx, 'tf_atlassian_proposals')} p
        LEFT JOIN ${relation(tx, 'tf_atlassian_decisions')} d ON d.proposal_id=p.id
        LEFT JOIN ${relation(tx, 'tf_atlassian_receipts')} r ON r.proposal_id=p.id
        WHERE p.command_id=$1 AND p.membership_id=$2`;
      break;
    case 'github.personal.propose':
      query = `SELECT CASE WHEN r.succeeded=jsonb_array_length(b.snapshot->'actions') THEN 'completed' WHEN r.rejected>0 THEN 'failed'
          WHEN d.decision='reject' THEN 'cancelled' WHEN b.expires_at>clock_timestamp() THEN 'waiting'
          WHEN r.attempted>0 THEN 'failed' ELSE 'cancelled' END AS state
        FROM ${relation(tx, 'tf_github_batches')} b
        LEFT JOIN ${relation(tx, 'tf_github_batch_decisions')} d ON d.batch_id=b.id
        CROSS JOIN LATERAL (SELECT count(*) AS attempted,count(*) FILTER (WHERE a.status='succeeded') AS succeeded,
          count(*) FILTER (WHERE a.status='rejected') AS rejected
          FROM ${relation(tx, 'tf_github_action_receipts')} a WHERE a.batch_id=b.id) r
        WHERE b.command_id=$1 AND b.membership_id=$2`;
      break;
    default:
      return null;
  }
  const found = (await tx.client.query(query, [row.id, actor.membershipId])).rows[0];
  return found ? cardStateSchema.parse(found.state) : null;
}

async function cardOutcome(tx: AgentTransaction, actor: HumanActor, row: z.infer<typeof callSchema>) {
  const provider = await providerOutcome(tx, actor, row);
  if (provider) return provider;
  if (row.drafted && !row.decision) return 'waiting';
  if (row.decision === 'dismissed') return 'cancelled';
  if (row.decision === 'unavailable') return 'failed';
  if (row.decision && row.decision !== 'agent') return 'completed';
  const activity = await storedToolActivity(tx, row, { actor });
  if (activity.status === 'completed' && activity.detail === replacedProposalDetail) return 'replaced';
  return row.drafted || activity.proposal ? activity.status : null;
}

export async function settledPlanApprovals(
  tx: AgentTransaction,
  actor: HumanActor,
  plan: { id: string; chatId: string },
): Promise<SettledApproval[]> {
  const waiting = z.array(waitingSchema).parse(
    (
      await tx.client.query(
        `SELECT DISTINCT ON (t.key) t.key AS task,t.title,a.turn_id AS "turnId",a.claim_sequence AS sequence,a.report,
          (SELECT min(later.claim_sequence) FROM ${relation(tx, 'tf_agent_plan_attempts')} later
            WHERE later.turn_id=a.turn_id AND later.claim_sequence>a.claim_sequence) AS until
        FROM ${relation(tx, 'tf_agent_plan_tasks')} t
        JOIN ${relation(tx, 'tf_agent_plan_attempts')} a ON a.plan_id=t.plan_id AND a.task_key=t.key AND a.coordinator AND a.status='yielded'
        WHERE t.plan_id=$1 AND t.coordinator AND t.state='waiting-approval' ORDER BY t.key,a.generation DESC`,
        [plan.id],
      )
    ).rows,
  );
  const settled: SettledApproval[] = [];
  for (const item of waiting) {
    const cited = (item.report?.checks ?? []).flatMap(check => check.evidence.map(entry => entry.callId));
    const calls = z.array(callSchema).parse(
      (
        await tx.client.query(
          `SELECT c.id,c.tool,c.status,s.call,s.output,d.id IS NOT NULL AS drafted,r.outcome->>'kind' AS decision
          FROM ${relation(tx, 'tf_conversation_tool_calls')} c
          LEFT JOIN ${relation(tx, 'tf_conversation_execution_steps')} s ON s.call_id=c.id
          LEFT JOIN ${relation(tx, 'tf_chat_authoring_drafts')} d ON d.id=c.id
          LEFT JOIN ${relation(tx, 'tf_chat_authoring_decisions')} r ON r.draft_id=d.id
          WHERE c.conversation_id=$1 AND (c.id=ANY($2::uuid[]) OR (c.turn_id=$3 AND c.sequence>$4 AND ($5::integer IS NULL OR c.sequence<$5)))
          ORDER BY c.sequence`,
          [plan.chatId, cited, item.turnId, item.sequence, item.until],
        )
      ).rows,
    );
    const outcomes = [];
    for (const call of calls) {
      const outcome = await cardOutcome(tx, actor, call);
      if (outcome) outcomes.push(outcome);
    }
    if (!outcomes.length || outcomes.some(outcome => undecided.has(outcome))) continue;
    const applied = outcomes.filter(outcome => outcome === 'completed').length;
    const declined = outcomes.filter(outcome => outcome === 'cancelled').length;
    const replaced = outcomes.filter(outcome => outcome === 'replaced').length;
    settled.push({
      turnId: item.turnId,
      task: item.task,
      title: item.title,
      applied,
      replaced,
      declined,
      failed: outcomes.length - applied - replaced - declined,
    });
  }
  return settled;
}
