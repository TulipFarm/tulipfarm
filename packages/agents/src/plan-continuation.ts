import { z } from 'zod';
import { turnRequester } from '@tulipfarm/conversations/turn-requester';
import { GitHubSourceDenied } from '@tulipfarm/github/source-runtime';
import type { ConversationPlanning, ReplyFence } from '@tulipfarm/conversations/runtime';
import { relation, type AgentTransaction } from './store.ts';
import {
  createAgentPlans,
  notifyPlanChange,
  planCompatibility,
  loadTasks,
  toNode,
  pausePlanWork,
  persist,
} from './plans.ts';
import { settledPlanApprovals } from './plan-approvals.ts';
import {
  advancePlan,
  applyPlanningPrerequisites,
  planLifecycleSchema,
  neededPrerequisites,
  planSpecificationSchema,
} from './plan-contracts.ts';
import { boundRuntime } from './task-approval-gate.ts';

type Transaction = AgentTransaction & { commonVersion: number };

async function activePlan(tx: Transaction, fence: ReplyFence, linked: boolean, lock = linked) {
  if (tx.commonVersion < planCompatibility.minimum) return null;
  const actor = await turnRequester(tx, fence.conversationId, fence.turnId);
  return z
    .object({ id: z.uuid(), version: z.number().int(), lifecycle: planLifecycleSchema })
    .nullable()
    .parse(
      (
        await tx.client.query(
          `SELECT id,version,lifecycle FROM ${relation(tx, 'tf_agent_plans')} p
      WHERE conversation_id=$1 AND starter_membership_id=$2 AND planning IS NOT NULL
        AND (NOT $4 OR source_turn_id=$3 OR EXISTS (SELECT 1 FROM ${relation(tx, 'tf_conversation_turns')} t WHERE t.id=$3 AND t.plan_id=p.id)
          OR EXISTS (SELECT 1 FROM ${relation(tx, 'tf_agent_plan_attempts')} a WHERE a.plan_id=p.id AND a.turn_id=$3 AND a.coordinator))
      ORDER BY created_at DESC,id DESC LIMIT 1 ${lock ? 'FOR UPDATE' : ''}`,
          [fence.conversationId, actor.membershipId, fence.turnId, linked],
        )
      ).rows[0] ?? null,
    );
}

async function archiveDecisions(tx: AgentTransaction, fence: ReplyFence, planId: string) {
  return (
    await tx.client.query<{ task: string; decided: boolean; archived: string[] | null }>(
      `SELECT a.task_key AS task, decision.draft_id IS NOT NULL AS decided,
       CASE WHEN decision.outcome->>'kind'='agent-archive' THEN decision.outcome->'agentIds' END AS archived
     FROM ${relation(tx, 'tf_agent_plan_attempts')} a
     JOIN ${relation(tx, 'tf_agent_plans')} p ON p.id=a.plan_id
     JOIN ${relation(tx, 'tf_agent_plan_tasks')} task ON task.plan_id=a.plan_id AND task.key=a.task_key
     JOIN ${relation(tx, 'tf_chat_authoring_drafts')} d ON d.turn_id=a.turn_id AND d.conversation_id=p.conversation_id
       AND d.membership_id=p.starter_membership_id AND d.user_id=p.starter_user_id
     LEFT JOIN ${relation(tx, 'tf_chat_authoring_decisions')} decision
       ON decision.draft_id=d.id AND decision.membership_id=d.membership_id
     WHERE a.plan_id=$1 AND a.turn_id=$2 AND p.conversation_id=$3 AND a.coordinator AND a.status='yielded'
       AND task.state IN ('waiting-approval','ready') AND d.proposal->>'kind'='agent-archive'
       AND a.report->'checks' @> jsonb_build_array(jsonb_build_object('evidence',
         jsonb_build_array(jsonb_build_object('callId',d.id))))
       AND NOT EXISTS (SELECT 1 FROM ${relation(tx, 'tf_agent_plan_attempts')} later
         WHERE later.plan_id=a.plan_id AND later.task_key=a.task_key AND later.generation>a.generation)`,
      [planId, fence.turnId, fence.conversationId],
    )
  ).rows;
}

async function planSpecification(tx: AgentTransaction, planId: string) {
  return planSpecificationSchema
    .nullable()
    .parse(
      (await tx.client.query(`SELECT planning FROM ${relation(tx, 'tf_agent_plans')} WHERE id=$1`, [planId])).rows[0]
        ?.planning ?? null,
    );
}

async function releaseArchived(tx: Transaction, fence: ReplyFence) {
  const plan = await activePlan(tx, fence, true);
  if (plan?.lifecycle !== 'active') return false;
  const reviews = await archiveDecisions(tx, fence, plan.id);
  const archived = new Set(reviews.filter(review => review.archived).map(review => review.task));
  for (const review of reviews) if (!review.archived) archived.delete(review.task);
  if (!archived.size) return false;
  const actor = await turnRequester(tx, fence.conversationId, fence.turnId);
  const applied = new Set(
    (await settledPlanApprovals(tx, actor, { id: plan.id, chatId: fence.conversationId }))
      .filter(item => archived.has(item.task) && item.applied && !item.declined && !item.failed)
      .map(item => item.task),
  );
  if (!applied.size) return false;
  const planning = (await planSpecification(tx, plan.id)) ?? undefined;
  const before = applyPlanningPrerequisites((await loadTasks(tx, plan.id)).map(toNode), planning);
  const nodes = before.map(node =>
    applied.has(node.key) ? { ...node, state: 'pending' as const, reason: null } : { ...node },
  );
  for (const change of advancePlan(nodes, planning))
    Object.assign(
      nodes.find(node => node.key === change.key)!,
      { state: change.to, reason: change.reason },
    );
  const version = plan.version + 1;
  const changes = await persist(tx, plan.id, version, new Map(before.map(node => [node.key, node])), nodes);
  await tx.client.query(
    `UPDATE ${relation(tx, 'tf_agent_plans')} SET version=$2,updated_at=clock_timestamp() WHERE id=$1`,
    [plan.id, version],
  );
  await tx.client.query(
    `INSERT INTO ${relation(tx, 'tf_agent_plan_events')} (plan_id,version,actor,kind,changes) VALUES ($1,$2,'runtime','advanced',$3)`,
    [plan.id, version, JSON.stringify(changes)],
  );
  await notifyPlanChange(tx, fence.workspaceId, { id: plan.id, chatId: fence.conversationId });
  return true;
}

export const coordinatorContext: NonNullable<ConversationPlanning['context']> = async (tx, fence) => {
  const plan = await activePlan(tx, fence, false);
  if (!plan || !['draft', 'active', 'paused'].includes(plan.lifecycle)) return null;
  if (plan.lifecycle === 'active') await releaseArchived(tx, fence);
  const actor = await turnRequester(tx, fence.conversationId, fence.turnId);
  const view = await createAgentPlans(boundRuntime(tx, fence.workspaceId))
    .read(fence.workspaceId, actor.userId, plan.id)
    .catch(async (error: unknown) => {
      if (!(error instanceof GitHubSourceDenied) || error.code !== 'source-changed') throw error;
      if (await activePlan(tx, fence, true, false)) throw error;
      return null;
    });
  if (!view) return null;
  const attempt =
    (
      await tx.client.query(
        `SELECT id AS "attemptId",task_key AS task FROM ${relation(tx, 'tf_agent_plan_attempts')}
    WHERE plan_id=$1 AND turn_id=$2 AND coordinator AND settled_at IS NULL`,
        [plan.id, fence.turnId],
      )
    ).rows[0] ?? null;
  const decisions = plan.lifecycle === 'active' ? await archiveDecisions(tx, fence, plan.id) : [];
  const autoApplyNote = decisions.length
    ? ` Archive review decisions: ${JSON.stringify(decisions)}. For each decided task with archived IDs, claim that task again with plans.claim, verify the IDs using fresh reads including archived agents, then use plans.report with those fresh receipts. Never archive again. Leave undecided tasks waiting; report declined tasks as blocked.`
    : plan.lifecycle === 'active' && view.approval && view.approval.revision === view.contentRevision
      ? ' This plan is approved and active: table, workflow, agent, and skill creations apply automatically without asking for per-step approval. Propose one table per tables.propose call so each applies immediately.'
      : '';
  const attemptNote = attempt
    ? ' You hold an open claim. Submit plans.report for it before you reply, with the honest outcome.'
    : '';
  const asked = view.tasks.filter(task => task.assignee?.kind === 'coordinator' && task.state === 'waiting-input');
  const inputNote = asked.length
    ? ` Steps waiting for the person: ${asked.map(task => task.key).join(', ')}. Their state reason says what is needed. If this message gives it, ${plan.lifecycle === 'paused' ? 'resume with plans.start, then ' : ''}claim that step again with plans.claim and continue. Otherwise answer the message and ask for it.`
    : '';
  const needed = view.planning ? neededPrerequisites(view.tasks, view.planning) : [];
  const answerNote = needed.some(check => check.userInput && check.status !== 'verified')
    ? ' If this message answers an unresolved userInput check, mark it verified with plans.update, resume with plans.start, and continue the work. Otherwise ask for it.'
    : '';
  return `Existing saved plan and main-agent claim. Continue the same plan when this request asks to act on it; a changed user request takes priority. Plan-only mode never permits execution. Claim ready work with plans.claim, use normal tools, and submit plans.report with fresh receipt evidence. Use plans.read to review delegated results, never as proof. Verify each result independently after the claim in this turn. If the person chooses to skip or finish without a step, do that in one plans.update: cancel the step and anything that needs it, and revise the final verification so its criteria cover only the remaining work. Then claim and report the final verification with the skipped requirement marked failed, and tell the person what was left out. Never cancel a step on your own to finish sooner. Do not say the request is complete until final verification passes.${autoApplyNote}${attemptNote}${inputNote}${answerNote}\n${JSON.stringify({ plan: view, attempt })}`;
};

async function unresolvedChecks(tx: Transaction, planId: string) {
  const planning = await planSpecification(tx, planId);
  const open = (planning ? neededPrerequisites(await loadTasks(tx, planId), planning) : []).filter(
    check => check.status !== 'verified' && !check.optional,
  );
  const list = (checks: typeof open) => checks.map(check => `- ${check.title}: ${check.reason}`).join('\n');
  const questions = open.filter(check => check.userInput);
  const others = open.filter(check => !check.userInput);
  return [
    ...(questions.length ? [`Reply in this chat with:\n${list(questions)}`] : []),
    ...(others.length ? [`Still blocked:\n${list(others)}`] : []),
  ].join('\n\n');
}

export const continueCoordinator: NonNullable<ConversationPlanning['finish']> = async (tx, fence, ended) => {
  const plan = await activePlan(tx, fence, true);
  if (!plan || plan.lifecycle === 'draft' || plan.lifecycle === 'completed') return { kind: 'complete' };
  if (plan.lifecycle !== 'active') {
    const open = plan.lifecycle === 'paused' ? await unresolvedChecks(tx, plan.id) : '';
    return {
      kind: 'complete',
      text: open
        ? `The plan is paused. ${open}`
        : `The plan is ${plan.lifecycle}. Its remaining requirements are not complete. Review the plan before continuing.`,
    };
  }
  const state = z
    .object({
      calls: z.number().int(),
      advanced: z.boolean(),
      previous: z.number().int(),
      slices: z.number().int(),
      incomplete: z.boolean(),
      newer: z.boolean(),
      ready: z.boolean(),
      failed: z.boolean(),
      workers: z.boolean(),
      waitingApproval: z.boolean(),
      waitingInput: z.boolean(),
    })
    .parse(
      (
        await tx.client.query(
          `SELECT
      (SELECT count(*)::integer FROM ${relation(tx, 'tf_conversation_tool_calls')} WHERE turn_id=t.id) AS calls,
      EXISTS (SELECT 1 FROM ${relation(tx, 'tf_conversation_tool_calls')} c
        JOIN ${relation(tx, 'tf_conversation_execution_steps')} s ON s.call_id=c.id
        WHERE c.turn_id=t.id AND c.sequence>t.planning_sequence AND c.tool IN ('plans.claim','plans.report')
          AND s.output->'result'->>'attemptId' IS NOT NULL) AS advanced,
      t.planning_sequence AS previous,t.planning_slices AS slices,
      EXISTS (SELECT 1 FROM ${relation(tx, 'tf_conversation_tool_calls')} c LEFT JOIN ${relation(tx, 'tf_conversation_execution_steps')} s ON s.call_id=c.id
        WHERE c.turn_id=t.id AND (c.status='running' OR s.output IS NULL)) AS incomplete,
      EXISTS (SELECT 1 FROM ${relation(tx, 'tf_conversation_turns')} n WHERE n.conversation_id=t.conversation_id AND n.accepted_sequence>t.accepted_sequence) AS newer,
      EXISTS (SELECT 1 FROM ${relation(tx, 'tf_agent_plan_tasks')} w WHERE w.plan_id=$2
        AND (w.state='verifying' OR w.coordinator AND w.state IN ('ready','running'))) AS ready,
      EXISTS (SELECT 1 FROM ${relation(tx, 'tf_agent_plan_tasks')} w WHERE w.plan_id=$2 AND w.coordinator AND w.state='failed') AS failed,
      (EXISTS (SELECT 1 FROM ${relation(tx, 'tf_agent_plan_attempts')} a WHERE a.plan_id=$2 AND NOT a.coordinator AND a.settled_at IS NULL)
        OR EXISTS (SELECT 1 FROM ${relation(tx, 'tf_agent_plan_tasks')} w WHERE w.plan_id=$2 AND w.kind='work' AND NOT w.coordinator AND w.state='ready')) AS workers,
      EXISTS (SELECT 1 FROM ${relation(tx, 'tf_agent_plan_tasks')} w WHERE w.plan_id=$2
        AND w.coordinator AND w.state='waiting-approval') AS "waitingApproval",
      EXISTS (SELECT 1 FROM ${relation(tx, 'tf_agent_plan_tasks')} w WHERE w.plan_id=$2
        AND w.coordinator AND w.state='waiting-input') AS "waitingInput"
      FROM ${relation(tx, 'tf_conversation_turns')} t WHERE t.id=$1`,
          [fence.turnId, plan.id],
        )
      ).rows[0],
    );
  const budgetSpent = ended === 'plan-budget';
  const mayContinue = !budgetSpent && !state.newer && !state.incomplete;
  const released = mayContinue && state.waitingApproval && state.slices < 100 && (await releaseArchived(tx, fence));
  const archiveReviews = mayContinue && state.waitingApproval ? await archiveDecisions(tx, fence, plan.id) : [];
  const pendingArchive = archiveReviews.some(review => !review.decided);
  const reviewed = archiveReviews.length > 0 && !pendingArchive;
  if (
    released ||
    (mayContinue &&
      (state.ready || ((reviewed || state.failed) && state.advanced)) &&
      state.calls > state.previous &&
      state.slices < 100)
  ) {
    await tx.client.query(
      `UPDATE ${relation(tx, 'tf_conversation_turns')} SET status='queued',generation=generation+1,
      attempts=0,lease_until=NULL,retry_at=NULL,planning_slices=planning_slices+1,planning_sequence=$2 WHERE id=$1`,
      [fence.turnId, state.calls],
    );
    await tx.client.query(
      `INSERT INTO ${relation(tx, 'tf_conversation_outbox')} (turn_id,conversation_id,generation)
      SELECT id,conversation_id,generation FROM ${relation(tx, 'tf_conversation_turns')} WHERE id=$1`,
      [fence.turnId],
    );
    return { kind: 'continue' };
  }
  if (mayContinue && (pendingArchive || (state.workers && !state.ready))) {
    await tx.client.query(
      `UPDATE ${relation(tx, 'tf_conversation_turns')} SET status='waiting',lease_until=NULL,error_code='plan-worker-waiting',attempts=0,planning_sequence=$2 WHERE id=$1`,
      [fence.turnId, pendingArchive ? state.calls : state.previous],
    );
    return { kind: 'continue' };
  }
  if (mayContinue && ((state.waitingApproval && !reviewed) || state.waitingInput) && !state.ready)
    return { kind: 'complete' };
  const version = plan.version + 1;
  const before = (await loadTasks(tx, plan.id)).map(toNode),
    nodes = before.map(node => ({ ...node }));
  await pausePlanWork(tx, plan.id, nodes);
  const changes = await persist(tx, plan.id, version, new Map(before.map(node => [node.key, node])), nodes);
  await tx.client.query(
    `UPDATE ${relation(tx, 'tf_agent_plans')} SET lifecycle='paused',version=$2,updated_at=clock_timestamp() WHERE id=$1`,
    [plan.id, version],
  );
  await tx.client.query(
    `INSERT INTO ${relation(tx, 'tf_agent_plan_events')} (plan_id,version,actor,kind,changes)
    VALUES ($1,$2,'coordinator','advanced',$3)`,
    [
      plan.id,
      version,
      JSON.stringify([...changes, { op: 'lifecycle', to: 'paused', reason: budgetSpent ? 'budget' : 'progress' }]),
    ],
  );
  await notifyPlanChange(tx, fence.workspaceId, { id: plan.id, chatId: fence.conversationId });
  if (budgetSpent)
    return {
      kind: 'complete',
      text: state.incomplete
        ? 'The plan is paused because it reached its budget, and an action has no confirmed result. Check that action before you raise the budget and resume the plan.'
        : 'The plan is paused because it reached its budget. Completed actions were kept. Raise the budget on the plan to continue.',
    };
  const open = await unresolvedChecks(tx, plan.id);
  return {
    kind: 'complete',
    text: state.newer
      ? 'The plan is paused for your newer message. Completed actions were kept; the remaining requirements are not complete.'
      : state.incomplete
        ? 'The plan is paused because an action has no confirmed result. Check its existing receipt before retrying; do not repeat the action.'
        : open
          ? `The plan is paused. ${open}`
          : 'The plan is paused. Remaining work needs a decision, a prerequisite, or a checked worker result. Review the plan before continuing.',
  };
};
