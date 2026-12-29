import { z } from 'zod';
import { createHash, randomUUID } from 'node:crypto';
import {
  AccessDenied,
  ToolExecutionError,
  TurnSuperseded,
  deferRemoteSourceChecks,
  lockAuthorization,
  withRemoteSourceCheckBudget,
  requireTaskInvocation,
  resolveHuman,
  SourceAuthorizationUnavailable,
  uuidSchema,
  type HumanActor,
} from '@tulipfarm/access';
import { sourceDependencySchema, type SourceDependency } from '@tulipfarm/access/source-dependencies';
import { authorizeChat } from '@tulipfarm/conversations/chat-access';
import { createConversations } from '@tulipfarm/conversations';
import { ConversationConflict } from '@tulipfarm/conversations/contracts';
import { turnRequester } from '@tulipfarm/conversations/turn-requester';
import { canonicalJson } from '@tulipfarm/tables/canonical';
import { isAutoMode } from '@tulipfarm/workspace-storage/action-review';
import { reserveCredits } from '@tulipfarm/workspace-storage/credits';
import { readExecutionBudgetSettings } from '@tulipfarm/workspace-storage/execution-budgets';
import {
  advancePlan,
  awaitsSkippedRepair,
  applyPlanningPrerequisites,
  neededPrerequisites,
  planBudgetSchema,
  planLifecycleSchema,
  planSpecificationSchema,
  planLimits,
  PlanGraphError,
  specialistInputSchema,
  summarizePlan,
  AgentPlanError,
  coordinatorOriginSchema,
  planClaimSchema,
  planSubmitReportSchema,
  validatePlanReport,
  type CoordinatorOrigin,
  type PlanNode,
  type PlanTaskState,
  type PlanWorkerReport,
} from './plan-contracts.ts';
import { settledPlanApprovals, type SettledApproval } from './plan-approvals.ts';
import { requirePlanEvidence } from './plan-evidence.ts';
import {
  loadTasks,
  notifyPlanChange,
  pausePlanWork,
  ownerEndedPause,
  persist,
  planCompatibility,
  toNode,
  wakePlanWait,
} from './plans.ts';
import { boundRuntime } from './task-approval-gate.ts';
import { currentActivation, relation, type AgentStorage, type AgentTransaction } from './store.ts';
import { AgentTaskError } from './task-contracts.ts';
import type { createAgentTasks } from './tasks.ts';
import { taskTransition } from './task-telemetry.ts';
import type { ReplyFence } from '@tulipfarm/conversations/runtime';
import { requireDraftSources } from './draft-sources.ts';
import { planContinuationPrefix } from './row-review-request.ts';

class AttemptClosed extends Error {}
export const specialistLeaseMilliseconds = 120000;
export const specialistAttemptLimits = { toolCalls: 32, activeMilliseconds: 1200000 } as const;
export const planTaskAttempts = 3;
export const sourceCheckBackoff = { minimumSeconds: 30, maximumSeconds: 1800, pauseSeconds: 3600 } as const;
const minimumAllowance = { toolCalls: 1, activeMilliseconds: 1000 } as const;

const allowanceSchema = z.strictObject({
  toolCalls: z.number().int().nonnegative(),
  activeMilliseconds: z.number().int().nonnegative(),
  credits: z.number().int().nonnegative().optional(),
});
export type PlanAllowance = z.infer<typeof allowanceSchema>;
const planSchema = z.object({
  id: uuidSchema,
  chatId: uuidSchema,
  starterUserId: z.string(),
  starterMembershipId: uuidSchema,
  lifecycle: planLifecycleSchema,
  planning: planSpecificationSchema.nullable(),
  version: z.number().int().nonnegative(),
  budget: planBudgetSchema,
  toolCalls: z.number().int().nonnegative(),
  activeMilliseconds: z.coerce.number().int().nonnegative(),
});
type Plan = z.infer<typeof planSchema>;
const planColumns = `id, conversation_id AS "chatId", starter_user_id AS "starterUserId", starter_membership_id AS "starterMembershipId", lifecycle, planning, version, budget, tool_calls AS "toolCalls", active_milliseconds AS "activeMilliseconds"`;
const attemptSchema = z.object({
  id: uuidSchema,
  taskKey: z.string(),
  generation: z.number().int().nonnegative(),
  agentId: uuidSchema.nullable(),
  activationId: uuidSchema.nullable(),
  coordinator: z.boolean(),
  specialist: z.string().nullable(),
  status: z.enum(['running', 'waiting-input', 'waiting-approval', 'yielded', 'completed', 'failed', 'cancelled']),
  agentTaskId: uuidSchema.nullable(),
  allowance: allowanceSchema.nullable(),
  leaseExpired: z.boolean(),
  open: z.boolean(),
  toolCalls: z.number().int().nonnegative(),
  activeMilliseconds: z.coerce.number().int().nonnegative(),
  checkAfterMs: z.number().int().positive().nullable(),
});
type Attempt = z.infer<typeof attemptSchema>;
const attemptColumns = `id, task_key AS "taskKey", generation, coordinator, agent_id AS "agentId", activation_id AS "activationId", specialist_key AS specialist, status,
  agent_task_id AS "agentTaskId", allowance, COALESCE(lease_until <= clock_timestamp(), false) AS "leaseExpired", settled_at IS NULL AS open,
  tool_calls AS "toolCalls", active_milliseconds AS "activeMilliseconds",
  CASE WHEN source_check_after > clock_timestamp() THEN ceil(extract(epoch FROM source_check_after - clock_timestamp()) * 1000)::integer END AS "checkAfterMs"`;

export type SavedTaskObservation =
  | { attemptId: string; status: string; result?: string }
  | { attemptId: string; failure: string }
  | { attemptId: string; unavailable: true };
export type PlanProgress = { kind: 'waiting' | 'terminal'; specialists: string[]; retryAfterMs?: number };
export type SpecialistAssignment = {
  attemptId: string;
  planId: string;
  chatId: string;
  generation: number;
  starterUserId: string;
  starterMembershipId: string;
  name: string;
  role: string;
  instructions: string;
  modelFamilyId?: string | undefined;
  tools: readonly string[];
  title: string;
  brief: string;
  criteria: readonly string[];
  planning: boolean;
  inputs: readonly { title: string; result: string }[];
  inputSources: readonly SourceDependency[];
  allowance: PlanAllowance;
};
export type SpecialistOutcome =
  | { kind: 'completed'; result: string; sources: readonly unknown[]; report?: PlanWorkerReport }
  | { kind: 'failed'; code: string };
const nonRetryableSpecialistFailures = new Set([
  'credits-exhausted',
  'step-not-admitted',
  'access-revoked',
  'model-unavailable',
  'model-unpriced',
  'context-overflow',
  'time-limit',
  'tool-limit',
]);

const reasons = {
  agentAccess: 'The person who started this plan can no longer use this saved agent.',
  agentInactive: 'This saved agent has no active version.',
  attemptsExhausted: `This task did not finish after ${planTaskAttempts} attempts.`,
  savedPaused: 'The saved agent paused this task at its limits.',
  savedFailed: 'The saved agent could not finish this task.',
  waitingInput: 'The saved agent asked a question in its task.',
  waitingApproval: 'The saved agent is waiting for an approval in its task.',
} as const;

function share(total: number, parts: number) {
  return Math.max(0, Math.floor(total / Math.max(1, parts)));
}

export async function coordinatorAdmission(
  tx: AgentTransaction & { commonVersion: number },
  fence: ReplyFence,
  input: { tool?: string; requiresClaim?: boolean } = {},
) {
  return (await admitCoordinator(tx, fence, input))?.id ?? null;
}

export async function coordinatorReplyBudget(tx: AgentTransaction & { commonVersion: number }, fence: ReplyFence) {
  const admitted = await admitCoordinator(tx, fence, {});
  if (!admitted) return null;
  return {
    attemptId: admitted.id,
    remainingMilliseconds: admitted.allowance.activeMilliseconds - admitted.activeMilliseconds,
  };
}

export async function recordCoordinatorReplyTime(tx: AgentTransaction, attemptId: string, elapsedMilliseconds: number) {
  if (elapsedMilliseconds <= 0) return;
  await tx.client.query(
    `UPDATE ${relation(tx, 'tf_agent_plan_attempts')} SET active_milliseconds=active_milliseconds+$2 WHERE id=$1`,
    [attemptId, Math.ceil(elapsedMilliseconds)],
  );
}

async function admitCoordinator(
  tx: AgentTransaction & { commonVersion: number },
  fence: ReplyFence,
  input: { tool?: string; requiresClaim?: boolean },
) {
  if (tx.commonVersion < planCompatibility.minimum) return null;
  const binding = z
    .object({
      linked: z.boolean(),
      coordinatedPlan: uuidSchema.nullable(),
      lifecycle: planLifecycleSchema.nullable(),
      newer: z.boolean(),
    })
    .optional()
    .parse(
      (
        await tx.client.query(
          `SELECT p.id IS NOT NULL AS linked,p.lifecycle,CASE WHEN p.planning IS NOT NULL THEN p.id END AS "coordinatedPlan",
      EXISTS (SELECT 1 FROM ${relation(tx, 'tf_conversation_turns')} n
        WHERE n.conversation_id=t.conversation_id AND n.accepted_sequence>t.accepted_sequence) AS newer
      FROM ${relation(tx, 'tf_conversation_turns')} t LEFT JOIN LATERAL (
        SELECT id,lifecycle,planning FROM ${relation(tx, 'tf_agent_plans')}
        WHERE id=t.plan_id OR source_turn_id=t.id AND (execution='execute' OR ($5 AND lifecycle='draft'))
        ORDER BY (id=t.plan_id) DESC NULLS LAST,created_at DESC,id DESC LIMIT 1) p ON true
      WHERE t.id=$1 AND t.conversation_id=$2 AND t.generation=$3 AND t.attempt_epoch=$4
        AND t.status='processing' AND t.lease_until>clock_timestamp()`,
          [
            fence.turnId,
            fence.conversationId,
            fence.generation,
            fence.epoch,
            input.requiresClaim === true && !(await isAutoMode(tx)),
          ],
        )
      ).rows[0],
    );
  if (!binding) throw new AccessDenied();
  const planLookup = input.tool === 'plans.read' || input.tool === 'plans.pdf';
  if (binding.newer && (binding.linked || input.tool?.startsWith('plans.'))) throw new TurnSuperseded();
  if (input.requiresClaim && binding.lifecycle === 'draft')
    throw new ToolExecutionError('Conflict', 'plan-approval-required');
  if (binding.linked && binding.lifecycle === 'failed') {
    if (input.requiresClaim) throw new ToolExecutionError('Conflict', 'plan-ended');
    return null;
  }
  if (binding.linked && binding.lifecycle !== 'active' && binding.lifecycle !== 'completed' && !planLookup)
    throw new AccessDenied();
  const row = z
    .object({
      id: uuidSchema,
      planId: uuidSchema,
      lifecycle: planLifecycleSchema,
      turnGeneration: z.number().int(),
      turnEpoch: z.number().int(),
      open: z.boolean(),
      status: z.string(),
      allowance: allowanceSchema,
      toolCalls: z.number().int(),
      activeMilliseconds: z.coerce.number(),
    })
    .optional()
    .parse(
      (
        await tx.client.query(
          `SELECT a.id,a.plan_id AS "planId",p.lifecycle,a.turn_generation AS "turnGeneration",a.turn_epoch AS "turnEpoch",
    a.settled_at IS NULL AS open,a.status,a.allowance,
    (SELECT count(*)::integer FROM ${relation(tx, 'tf_conversation_tool_calls')} c
      WHERE c.turn_id=a.turn_id AND c.sequence>a.claim_sequence AND c.tool NOT LIKE 'plans.%') AS "toolCalls",
    a.active_milliseconds AS "activeMilliseconds"
    FROM ${relation(tx, 'tf_agent_plan_attempts')} a JOIN ${relation(tx, 'tf_agent_plans')} p ON p.id=a.plan_id
    WHERE a.turn_id=$1 AND a.coordinator ORDER BY a.created_at DESC,a.id DESC LIMIT 1 FOR UPDATE OF p,a`,
          [fence.turnId],
        )
      ).rows[0],
    );
  if (input.requiresClaim && binding.coordinatedPlan && (!row?.open || row.planId !== binding.coordinatedPlan))
    throw new ToolExecutionError('Conflict', 'plan-claim-required');
  if (!row) return null;
  if (row.status === 'cancelled' && !planLookup) throw new AccessDenied();
  if (!row.open && row.lifecycle === 'completed') return null;
  if (row.lifecycle !== 'active' && !planLookup) throw new AccessDenied();
  if (!row.open) return null;
  if (row.turnGeneration > fence.generation) throw new AccessDenied();
  const turn = await tx.client.query(
    `SELECT 1 FROM ${relation(tx, 'tf_conversation_turns')}
    WHERE id=$1 AND conversation_id=$2 AND generation=$3 AND attempt_epoch=$4 AND status='processing' AND lease_until>clock_timestamp()
      AND NOT EXISTS (SELECT 1 FROM ${relation(tx, 'tf_conversation_turns')} n WHERE n.conversation_id=$2
        AND n.accepted_sequence>(SELECT accepted_sequence FROM ${relation(tx, 'tf_conversation_turns')} WHERE id=$1))`,
    [fence.turnId, fence.conversationId, fence.generation, fence.epoch],
  );
  if (!turn.rowCount) throw new AccessDenied();
  if (row.turnEpoch !== fence.epoch || row.turnGeneration !== fence.generation)
    await tx.client.query(
      `UPDATE ${relation(tx, 'tf_agent_plan_attempts')} SET turn_epoch=$2,turn_generation=$3 WHERE id=$1`,
      [row.id, fence.epoch, fence.generation],
    );
  await tx.client.query(`UPDATE ${relation(tx, 'tf_agent_plan_attempts')} SET tool_calls=$2 WHERE id=$1`, [
    row.id,
    row.toolCalls,
  ]);
  if (
    !input.tool?.startsWith('plans.') &&
    ((input.tool !== undefined && row.toolCalls > row.allowance.toolCalls) ||
      row.activeMilliseconds >= row.allowance.activeMilliseconds)
  ) {
    throw new PlanGraphError('planning-budget');
  }
  return row;
}

export async function reserveCoordinatorModel(
  tx: AgentTransaction & { commonVersion: number },
  fence: ReplyFence,
  input: Omit<Parameters<typeof reserveCredits>[1], 'flowId'>,
) {
  const attemptId = await coordinatorAdmission(tx, fence);
  const admitted = await reserveCredits(tx, { ...input, flowId: fence.conversationId });
  if (admitted && attemptId)
    await tx.client.query(`UPDATE ${relation(tx, 'tf_credit_usage')} SET plan_attempt_id=$2 WHERE id=$1`, [
      input.id,
      attemptId,
    ]);
  return { admitted, attemptId };
}

export async function recordCoordinatorModelTime(
  tx: AgentTransaction,
  usageId: string,
  attemptId: string,
  elapsedMilliseconds: number,
) {
  await tx.client.query(
    `WITH recorded AS (
    UPDATE ${relation(tx, 'tf_credit_usage')} SET plan_milliseconds=$3
    WHERE id=$1 AND plan_attempt_id=$2 AND plan_milliseconds IS NULL RETURNING plan_attempt_id)
    UPDATE ${relation(tx, 'tf_agent_plan_attempts')} a SET active_milliseconds=active_milliseconds+$3
    FROM recorded WHERE a.id=recorded.plan_attempt_id`,
    [usageId, attemptId, Math.ceil(elapsedMilliseconds)],
  );
}

export function createPlanRuntime(
  runtime: AgentStorage,
  tasks?: Pick<ReturnType<typeof createAgentTasks>, 'startForWorkflow' | 'readResult'>,
) {
  function system<T>(workspaceId: string, operation: (tx: AgentTransaction & { commonVersion: number }) => Promise<T>) {
    return runtime.transaction(uuidSchema.parse(workspaceId), planCompatibility, async tx => {
      await lockAuthorization(tx, 'read');
      return operation(tx);
    });
  }
  async function loadPlan(tx: AgentTransaction, planId: string, lock: boolean) {
    return planSchema
      .optional()
      .parse(
        (
          await tx.client.query(
            `SELECT ${planColumns} FROM ${relation(tx, 'tf_agent_plans')} WHERE id=$1 ${lock ? 'FOR UPDATE' : ''}`,
            [uuidSchema.parse(planId)],
          )
        ).rows[0],
      );
  }
  async function loadAttempts(tx: AgentTransaction, planId: string, open: boolean) {
    return z
      .array(attemptSchema)
      .parse(
        (
          await tx.client.query(
            `SELECT ${attemptColumns} FROM ${relation(tx, 'tf_agent_plan_attempts')} WHERE plan_id=$1 ${open ? 'AND settled_at IS NULL' : ''} ORDER BY created_at, id`,
            [planId],
          )
        ).rows,
      );
  }
  async function starter(tx: AgentTransaction, plan: Plan): Promise<HumanActor | null> {
    try {
      const actor = await resolveHuman(tx, plan.starterUserId);
      if (actor.membershipId !== plan.starterMembershipId) return null;
      const chat = z
        .object({ owner: z.boolean(), projectId: uuidSchema.nullable() })
        .optional()
        .parse(
          (
            await tx.client.query(
              `SELECT (owner_user_id=$2 AND owner_membership_id=$3) AS owner, project_id AS "projectId"
        FROM ${relation(tx, 'tf_conversations')} WHERE id=$1 AND kind='private' AND deleted_at IS NULL`,
              [plan.chatId, actor.userId, actor.membershipId],
            )
          ).rows[0],
        );
      if (!chat) return null;
      await authorizeChat(tx, actor, chat, 'turn');
      return actor;
    } catch (error) {
      if (error instanceof AccessDenied || error instanceof ConversationConflict) return null;
      throw error;
    }
  }
  async function committed(tx: AgentTransaction, attempts: readonly Attempt[]) {
    let toolCalls = 0,
      activeMilliseconds = 0;
    for (const attempt of attempts) {
      const allowance = (attempt.open ? attempt.allowance : null) ?? { toolCalls: 0, activeMilliseconds: 0 };
      toolCalls += Math.max(allowance.toolCalls, attempt.toolCalls);
      activeMilliseconds += Math.max(allowance.activeMilliseconds, attempt.activeMilliseconds);
    }
    return { toolCalls, activeMilliseconds };
  }
  async function settle(
    tx: AgentTransaction,
    attemptId: string,
    status: 'yielded' | 'completed' | 'failed' | 'cancelled',
    fields: {
      result?: string;
      failure?: string;
      sources?: readonly unknown[];
      liveSpecialist?: boolean;
      usage?: { toolCalls: number; activeMilliseconds: number };
    } = {},
  ) {
    return (
      (
        await tx.client.query(
          `UPDATE ${relation(tx, 'tf_agent_plan_attempts')} SET status=$2, result=$3, failure_code=$4, sources=$5, lease_until=NULL, settled_at=clock_timestamp(),
      tool_calls=GREATEST(tool_calls,$6), active_milliseconds=GREATEST(active_milliseconds,$7) WHERE id=$1 AND settled_at IS NULL ${fields.liveSpecialist ? 'AND lease_until>clock_timestamp()' : ''}`,
          [
            attemptId,
            status,
            fields.result?.slice(0, 16000) ?? null,
            fields.failure ?? null,
            JSON.stringify(fields.sources ?? []),
            fields.usage?.toolCalls ?? 0,
            fields.usage?.activeMilliseconds ?? 0,
          ],
        )
      ).rowCount === 1
    );
  }
  async function failures(tx: AgentTransaction, planId: string, taskKey: string) {
    return z.coerce
      .number()
      .int()
      .parse(
        (
          await tx.client.query(
            `SELECT count(*) AS failed FROM ${relation(tx, 'tf_agent_plan_attempts')} WHERE plan_id=$1 AND task_key=$2 AND status='failed'`,
            [planId, taskKey],
          )
        ).rows[0]?.failed,
      );
  }
  async function savedUsage(tx: AgentTransaction, taskId: string) {
    return z
      .object({ toolCalls: z.number().int(), activeMilliseconds: z.coerce.number().int() })
      .parse(
        (
          await tx.client.query(
            `SELECT tool_calls AS "toolCalls", active_milliseconds AS "activeMilliseconds" FROM ${relation(tx, 'tf_agent_tasks')} WHERE id=$1`,
            [taskId],
          )
        ).rows[0],
      );
  }
  async function liveActivation(tx: AgentTransaction, agentId: string) {
    return z
      .object({ id: uuidSchema, revision: z.string() })
      .optional()
      .parse(
        (
          await tx.client.query(
            `SELECT a.id, a.definition_revision AS revision FROM ${relation(tx, 'tf_agent_activations')} a
      WHERE a.agent_id=$1 AND a.revoked_at IS NULL AND ${currentActivation(tx)} ORDER BY a.activated_at DESC NULLS LAST, a.id DESC LIMIT 1`,
            [agentId],
          )
        ).rows[0],
      );
  }

  async function advance(workspaceId: string, planId: string, observations: readonly SavedTaskObservation[] = []) {
    return deferRemoteSourceChecks(() => advanceOnce(workspaceId, planId, observations));
  }
  async function advanceOnce(workspaceId: string, planId: string, observations: readonly SavedTaskObservation[]) {
    return system(workspaceId, async tx => {
      await tx.client.query(
        `SELECT c.id FROM ${relation(tx, 'tf_conversations')} c JOIN ${relation(tx, 'tf_agent_plans')} p ON p.conversation_id=c.id WHERE p.id=$1 FOR UPDATE OF c`,
        [planId],
      );
      const plan = await loadPlan(tx, planId, true);
      if (!plan)
        return { progress: { kind: 'terminal', specialists: [] } satisfies PlanProgress, starts: [] as string[] };
      const rows = await loadTasks(tx, plan.id);
      const before = new Map(rows.map(row => [row.key, toNode(row)]));
      const nodes = new Map(
        applyPlanningPrerequisites(rows.map(toNode), plan.planning ?? undefined).map(node => [node.key, node]),
      );
      const lifecycleChanges: unknown[] = [];
      let lifecycle = plan.lifecycle;
      const setState = (key: string, state: PlanTaskState, reason: string | null) => {
        const node = nodes.get(key);
        if (node && node.kind === 'work') {
          node.state = state;
          node.reason = reason;
        }
      };
      const reported = new Map(observations.map(item => [item.attemptId, item]));
      for (const attempt of await loadAttempts(tx, plan.id, true)) {
        if (attempt.coordinator) {
          const turn = z
            .object({ status: z.string(), error: z.string().nullable() })
            .parse(
              (
                await tx.client.query(
                  `SELECT t.status,t.error_code AS error FROM ${relation(tx, 'tf_conversation_turns')} t JOIN ${relation(tx, 'tf_agent_plan_attempts')} a ON a.turn_id=t.id WHERE a.id=$1`,
                  [attempt.id],
                )
              ).rows[0],
            );
          if (['completed', 'cancelled', 'failed', 'blocked'].includes(turn.status)) {
            await settle(tx, attempt.id, 'cancelled', { failure: 'turn-ended' });
            setState(
              attempt.taskKey,
              'verifying',
              'The reply stopped. Check existing action results before continuing.',
            );
            if (lifecycle === 'active') {
              lifecycle = 'paused';
              lifecycleChanges.push({
                op: 'lifecycle',
                to: 'paused',
                reason: turn.error === 'plan-budget' ? 'budget' : 'progress',
              });
            }
          }
          continue;
        }
        if (attempt.specialist) {
          if (attempt.status !== 'running' || !attempt.leaseExpired) continue;
          await settle(tx, attempt.id, 'failed', { failure: 'lease-expired' });
          const exhausted = (await failures(tx, plan.id, attempt.taskKey)) >= planTaskAttempts;
          setState(attempt.taskKey, exhausted ? 'failed' : 'pending', exhausted ? reasons.attemptsExhausted : null);
          continue;
        }
        const observed = reported.get(attempt.id);
        if (!observed || !attempt.agentTaskId) continue;
        if ('unavailable' in observed) {
          if ((await sourcesUnavailable(tx, attempt.id)) && lifecycle === 'active') {
            await pausePlanWork(tx, plan.id, [...nodes.values()]);
            await tx.client.query(
              `UPDATE ${relation(tx, 'tf_agent_plan_attempts')} SET source_check_after=NULL, sources_unavailable_since=NULL WHERE plan_id=$1 AND settled_at IS NULL`,
              [plan.id],
            );
            lifecycle = 'paused';
            lifecycleChanges.push({ op: 'lifecycle', to: 'paused', reason: 'sources-unavailable' });
          }
          continue;
        }
        await tx.client.query(
          `UPDATE ${relation(tx, 'tf_agent_plan_attempts')} SET source_check_after=NULL, sources_unavailable_since=NULL WHERE id=$1 AND sources_unavailable_since IS NOT NULL`,
          [attempt.id],
        );
        if ('failure' in observed) {
          await settle(tx, attempt.id, 'failed', {
            failure: observed.failure,
            usage: await savedUsage(tx, attempt.agentTaskId),
          });
          setState(attempt.taskKey, 'failed', reasons.agentAccess);
          continue;
        }
        const usage = await savedUsage(tx, attempt.agentTaskId);
        switch (observed.status) {
          case 'completed':
            await settle(tx, attempt.id, 'completed', { result: observed.result ?? '', usage });
            setState(
              attempt.taskKey,
              plan.planning ? 'verifying' : 'completed',
              plan.planning ? 'The main agent must check this report against the task criteria.' : null,
            );
            break;
          case 'failed':
          case 'paused':
            await settle(tx, attempt.id, 'failed', {
              failure: observed.status === 'paused' ? 'saved-task-paused' : 'saved-task-failed',
              usage,
            });
            setState(
              attempt.taskKey,
              'failed',
              observed.status === 'paused' ? reasons.savedPaused : reasons.savedFailed,
            );
            break;
          case 'waiting-clarification':
          case 'waiting-approval': {
            const status = observed.status === 'waiting-approval' ? 'waiting-approval' : 'waiting-input';
            await tx.client.query(
              `UPDATE ${relation(tx, 'tf_agent_plan_attempts')} SET status=$2 WHERE id=$1 AND settled_at IS NULL`,
              [attempt.id, status],
            );
            setState(
              attempt.taskKey,
              status,
              status === 'waiting-approval' ? reasons.waitingApproval : reasons.waitingInput,
            );
            break;
          }
          default:
            await tx.client.query(
              `UPDATE ${relation(tx, 'tf_agent_plan_attempts')} SET status='running' WHERE id=$1 AND settled_at IS NULL`,
              [attempt.id],
            );
            setState(attempt.taskKey, 'running', null);
        }
      }
      if (
        lifecycle === 'active' &&
        plan.planning &&
        !awaitsOnlyReply([...nodes.values()]) &&
        (
          await tx.client.query(
            `SELECT 1
        FROM ${relation(tx, 'tf_conversation_turns')} n WHERE n.conversation_id=$1 AND n.accepted_sequence>(
          SELECT max(t.accepted_sequence) FROM ${relation(tx, 'tf_conversation_turns')} t
          WHERE t.conversation_id=$1 AND (t.plan_id=$2 OR t.id=(SELECT source_turn_id FROM ${relation(tx, 'tf_agent_plans')} WHERE id=$2)
            OR EXISTS (SELECT 1 FROM ${relation(tx, 'tf_agent_plan_attempts')} a WHERE a.plan_id=$2 AND a.turn_id=t.id)))
        LIMIT 1`,
            [plan.chatId, plan.id],
          )
        ).rowCount
      ) {
        await pausePlanWork(tx, plan.id, [...nodes.values()]);
        lifecycle = 'paused';
        lifecycleChanges.push({ op: 'lifecycle', to: 'paused', reason: 'progress' });
      }
      const actor = lifecycle === 'active' ? await starter(tx, plan) : null;
      if (actor)
        for (const check of plan.planning ? neededPrerequisites([...nodes.values()], plan.planning) : []) {
          if (check.status !== 'verified' || check.optional) continue;
          try {
            await requirePlanEvidence(tx, actor, plan, check.evidence);
          } catch (error) {
            if (!(error instanceof AccessDenied) && !(error instanceof PlanGraphError)) throw error;
            const block =
              error instanceof SourceAuthorizationUnavailable
                ? `Recheck ${check.title}: its evidence can't be checked right now.`
                : `Recheck ${check.title}: its evidence is no longer available.`;
            for (const key of check.tasks) {
              const node = nodes.get(key);
              if (node) {
                node.prerequisiteBlock = block;
                if (node.state === 'ready' || node.state === 'pending' || node.state === 'blocked')
                  setState(key, 'blocked', node.prerequisiteBlock);
              }
            }
          }
        }
      if (lifecycle === 'active' && !actor) {
        lifecycle = 'paused';
        lifecycleChanges.push({ op: 'lifecycle', to: 'paused', reason: 'starter-access' });
      }
      const settled =
        lifecycle === 'active' && actor && plan.planning && !(await liveReply(tx, plan))
          ? await settledPlanApprovals(tx, actor, plan)
          : [];
      for (const item of settled) setState(item.task, 'pending', null);
      for (const change of advancePlan([...nodes.values()], plan.planning ?? undefined))
        setState(change.key, change.to, change.reason);

      const open = await loadAttempts(tx, plan.id, true);
      const all = await loadAttempts(tx, plan.id, false);
      const specialists: string[] = [];
      const starts = open.filter(attempt => attempt.agentId && !attempt.agentTaskId).map(attempt => attempt.id);
      if (lifecycle === 'active' && actor) {
        const used = await committed(tx, all);
        const headroom = {
          toolCalls: plan.budget.toolCalls - used.toolCalls,
          activeMilliseconds: plan.budget.activeMilliseconds - used.activeMilliseconds,
        };
        const slots = planLimits.workers - open.filter(attempt => attempt.status === 'running').length;
        const ready = [...nodes.values()].filter(
          node =>
            node.kind === 'work' && node.state === 'ready' && node.assignee && node.assignee.kind !== 'coordinator',
        );
        const workspaceBudgets = await readExecutionBudgetSettings(tx);
        let claimed = 0;
        for (const node of ready) {
          if (claimed >= slots) break;
          const parts = Math.min(slots - claimed, ready.length - claimed);
          const allowance = {
            toolCalls: Math.min(
              share(headroom.toolCalls, parts),
              node.assignee?.kind === 'specialist'
                ? workspaceBudgets.planSliceToolCalls
                : workspaceBudgets.taskToolCalls,
            ),
            activeMilliseconds: Math.min(
              share(headroom.activeMilliseconds, parts),
              node.assignee?.kind === 'specialist'
                ? specialistAttemptLimits.activeMilliseconds
                : workspaceBudgets.taskActiveMilliseconds,
            ),
          };
          if (
            allowance.toolCalls < minimumAllowance.toolCalls ||
            allowance.activeMilliseconds < minimumAllowance.activeMilliseconds
          )
            break;
          const generation = z
            .number()
            .int()
            .parse(
              (
                await tx.client.query(
                  `SELECT COALESCE(max(generation)+1,0)::integer AS next FROM ${relation(tx, 'tf_agent_plan_attempts')} WHERE plan_id=$1 AND task_key=$2`,
                  [plan.id, node.key],
                )
              ).rows[0]?.next,
            );
          const id = randomUUID();
          if (node.assignee?.kind === 'agent') {
            try {
              await requireTaskInvocation(tx, actor, node.assignee.agentId);
            } catch (error) {
              if (!(error instanceof AccessDenied)) throw error;
              setState(node.key, 'blocked', reasons.agentAccess);
              continue;
            }
            const activation = await liveActivation(tx, node.assignee.agentId);
            if (!activation) {
              setState(node.key, 'blocked', reasons.agentInactive);
              continue;
            }
            await tx.client.query(
              `INSERT INTO ${relation(tx, 'tf_agent_plan_attempts')} (id,plan_id,task_key,generation,agent_id,activation_id,definition_revision,allowance) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
              [id, plan.id, node.key, generation, node.assignee.agentId, activation.id, activation.revision, allowance],
            );
            starts.push(id);
          } else if (node.assignee?.kind === 'specialist') {
            await tx.client.query(
              `INSERT INTO ${relation(tx, 'tf_agent_plan_attempts')} (id,plan_id,task_key,generation,specialist_key,allowance,lease_until) VALUES ($1,$2,$3,$4,$5,$6,clock_timestamp()+make_interval(secs => $7))`,
              [
                id,
                plan.id,
                node.key,
                generation,
                node.assignee.specialist,
                allowance,
                specialistLeaseMilliseconds / 1000,
              ],
            );
            specialists.push(id);
          }
          headroom.toolCalls -= allowance.toolCalls;
          headroom.activeMilliseconds -= allowance.activeMilliseconds;
          setState(node.key, 'running', null);
          claimed += 1;
        }
        const stillOpen = open.length + claimed;
        if (
          ready.length > 0 &&
          claimed === 0 &&
          stillOpen === 0 &&
          slots > 0 &&
          ready.some(node => nodes.get(node.key)?.state === 'ready')
        ) {
          lifecycle = 'paused';
          lifecycleChanges.push({ op: 'lifecycle', to: 'paused', reason: 'budget' });
        }
      }
      if (settled.length && actor && lifecycle === 'active') {
        if (
          !settled.some(item => item.applied || item.replaced) ||
          !(await continueAfterApproval(tx, workspaceId, actor, plan, settled))
        ) {
          lifecycle = 'paused';
          lifecycleChanges.push({ op: 'lifecycle', to: 'paused', reason: 'progress' });
        }
      }
      const finalNodes = [...nodes.values()];
      const outcome = summarizePlan(finalNodes, plan.planning ?? undefined).outcome;
      const repairable =
        plan.planning &&
        outcome === 'failed' &&
        (awaitsSkippedRepair(finalNodes) ||
          (
            await Promise.all(
              finalNodes
                .filter(node => node.kind === 'work' && node.state === 'failed')
                .map(async node => (await failures(tx, plan.id, node.key)) < planTaskAttempts),
            )
          ).some(Boolean));
      if (lifecycle === 'active' && (outcome === 'completed' || (outcome === 'failed' && !repairable))) {
        lifecycle = outcome;
        lifecycleChanges.push({ op: 'lifecycle', to: outcome });
      }
      if (
        lifecycle === 'active' &&
        plan.planning &&
        !finalNodes.some(
          node => node.kind === 'work' && node.assignee?.kind === 'coordinator' && awaitsPerson(node.state),
        ) &&
        (await loadAttempts(tx, plan.id, true)).length === 0 &&
        (await ownerEnded(tx, plan))
      ) {
        lifecycle = 'paused';
        lifecycleChanges.push(ownerEndedPause);
      }
      const version = plan.version + 1;
      const changes = [...(await persist(tx, plan.id, version, before, finalNodes)), ...lifecycleChanges];
      if (changes.length) {
        await tx.client.query(
          `UPDATE ${relation(tx, 'tf_agent_plans')} SET lifecycle=$2, version=$3, updated_at=clock_timestamp() WHERE id=$1`,
          [plan.id, lifecycle, version],
        );
        await tx.client.query(
          `INSERT INTO ${relation(tx, 'tf_agent_plan_events')} (plan_id,version,actor,kind,changes) VALUES ($1,$2,'runtime','advanced',$3)`,
          [plan.id, version, JSON.stringify(changes)],
        );
        await notifyPlanChange(tx, workspaceId, plan);
      }
      const remaining = await loadAttempts(tx, plan.id, true);
      const workNodes = finalNodes.filter(node => node.kind === 'work');
      const awaitsOnlyCards =
        workNodes.some(node => node.assignee?.kind === 'coordinator' && node.state === 'waiting-approval') &&
        !workNodes.some(node => node.assignee?.kind !== 'coordinator' && node.state === 'failed');
      if (
        lifecycle !== 'active' ||
        (remaining.length === 0 && !awaitsOnlyCards) ||
        finalNodes.some(
          node =>
            node.kind === 'work' &&
            (node.state === 'verifying' || (node.assignee?.kind === 'coordinator' && node.state === 'ready')),
        )
      ) {
        await wakePlanWait(tx, plan);
      }
      const backedOff = remaining.map(attempt => attempt.checkAfterMs);
      const progress: PlanProgress = {
        kind: lifecycle === 'active' && remaining.length > 0 ? 'waiting' : 'terminal',
        specialists,
        ...(lifecycle === 'active' && backedOff.length && backedOff.every(wait => wait !== null)
          ? { retryAfterMs: Math.max(sourceCheckBackoff.minimumSeconds * 1000, Math.min(...backedOff)) }
          : {}),
      };
      return { progress, starts: lifecycle === 'active' ? starts : [] };
    });
  }

  async function sourcesUnavailable(tx: AgentTransaction, attemptId: string) {
    const row = z
      .object({ exhausted: z.boolean() })
      .optional()
      .parse(
        (
          await tx.client.query(
            `UPDATE ${relation(tx, 'tf_agent_plan_attempts')} SET sources_unavailable_since=COALESCE(sources_unavailable_since, clock_timestamp()),
            source_check_after=clock_timestamp() + LEAST(GREATEST(clock_timestamp() - COALESCE(sources_unavailable_since, clock_timestamp()),
              make_interval(secs => $2)), make_interval(secs => $3))
          WHERE id=$1 AND settled_at IS NULL
          RETURNING clock_timestamp() - sources_unavailable_since >= make_interval(secs => $4) AS exhausted`,
            [
              attemptId,
              sourceCheckBackoff.minimumSeconds,
              sourceCheckBackoff.maximumSeconds,
              sourceCheckBackoff.pauseSeconds,
            ],
          )
        ).rows[0],
      );
    return row?.exhausted ?? false;
  }

  async function liveReply(tx: AgentTransaction, plan: { chatId: string }) {
    return Boolean(
      (
        await tx.client.query(
          `SELECT 1 FROM ${relation(tx, 'tf_conversation_turns')} WHERE conversation_id=$1 AND status IN ('queued','processing','waiting','reconciling') LIMIT 1`,
          [plan.chatId],
        )
      ).rowCount,
    );
  }

  async function continueAfterApproval(
    tx: AgentTransaction & { commonVersion: number },
    workspaceId: string,
    actor: HumanActor,
    plan: Plan,
    settled: readonly SettledApproval[],
  ) {
    const outcomes = settled.map(item => {
      const counts = [
        `${item.applied} applied`,
        ...(item.replaced ? [`${item.replaced} replaced by a newer proposal`] : []),
        ...(item.declined ? [`${item.declined} declined or expired`] : []),
        ...(item.failed ? [`${item.failed} failed`] : []),
      ].join(', ');
      return `${item.title}: ${counts}`;
    });
    const messageId = randomUUID();
    await tx.client.query('SAVEPOINT plan_continuation');
    try {
      const conversations = createConversations(boundRuntime(tx, workspaceId));
      const failed = await tx.client.query<{ id: string; generation: number; confirmed: boolean }>(
        `SELECT t.id,t.generation,t.plan_id=$2 AND t.error_code='transient-failure'
          AND (SELECT c.tool='agents.list' AND c.status='blocked'
            FROM ${relation(tx, 'tf_conversation_tool_calls')} c
            WHERE c.turn_id=t.id ORDER BY c.sequence DESC LIMIT 1)
          AND EXISTS (SELECT 1 FROM ${relation(tx, 'tf_conversation_tool_calls')} c
            WHERE c.turn_id=t.id AND c.tool='agents.archive')
          AND NOT EXISTS (
            SELECT 1 FROM ${relation(tx, 'tf_conversation_tool_calls')} c
            WHERE c.turn_id=t.id AND NOT (
              (c.tool IN ('plans.claim','plans.report') AND c.status='completed')
              OR (c.tool='agents.list' AND c.status IN ('completed','blocked'))
              OR (c.tool='agents.archive' AND c.status='completed' AND EXISTS (
                SELECT 1 FROM ${relation(tx, 'tf_chat_authoring_drafts')} d
                JOIN ${relation(tx, 'tf_chat_authoring_decisions')} r ON r.draft_id=d.id AND r.membership_id=d.membership_id
                JOIN ${relation(tx, 'tf_conversation_execution_steps')} s ON s.call_id=d.id AND s.turn_id=t.id
                JOIN ${relation(tx, 'tf_agent_plan_attempts')} a ON a.id=s.plan_attempt_id AND a.plan_id=$2 AND a.turn_id=t.id
                JOIN unnest($3::uuid[],$6::text[]) approved(turn_id,task) ON approved.turn_id=a.turn_id AND approved.task=a.task_key
                WHERE d.id=c.id AND d.turn_id=t.id AND d.conversation_id=$1 AND d.membership_id=$4 AND d.user_id=$5
                  AND d.proposal->>'kind'='agent-archive' AND r.outcome->>'kind'='agent-archive'
                  AND a.coordinator AND a.status='yielded' AND a.turn_generation=t.generation
                  AND a.report->'checks' @> jsonb_build_array(jsonb_build_object('evidence',jsonb_build_array(jsonb_build_object('callId',d.id))))
              ))
            )
          ) AS confirmed
         FROM ${relation(tx, 'tf_conversation_turns')} t
         WHERE t.conversation_id=$1 AND t.status='failed' ORDER BY t.accepted_sequence FOR UPDATE OF t`,
        [
          plan.chatId,
          plan.id,
          settled.map(item => item.turnId),
          actor.membershipId,
          actor.userId,
          settled.map(item => item.task),
        ],
      );
      if (failed.rows.some(turn => !turn.confirmed)) throw new AccessDenied();
      for (const turn of failed.rows)
        await conversations.cancel(workspaceId, actor.userId, plan.chatId, turn.id, {
          commandId: randomUUID(),
          expectedGeneration: turn.generation,
        });
      const { turnId } = await conversations.send(workspaceId, actor.userId, plan.chatId, {
        commandId: messageId,
        messageId,
        mode: 'normal',
        parts: [{ kind: 'text', text: `${planContinuationPrefix}${outcomes.join('; ')}.` }],
      });
      await tx.client.query(`UPDATE ${relation(tx, 'tf_conversation_turns')} SET plan_id=$2 WHERE id=$1`, [
        turnId,
        plan.id,
      ]);
      await tx.client.query('RELEASE SAVEPOINT plan_continuation');
      return true;
    } catch (error) {
      if (!(error instanceof AccessDenied) && !(error instanceof ConversationConflict)) throw error;
      await tx.client.query('ROLLBACK TO SAVEPOINT plan_continuation');
      await tx.client.query('RELEASE SAVEPOINT plan_continuation');
      return false;
    }
  }

  async function ownerEnded(tx: AgentTransaction, plan: { id: string; chatId: string }) {
    const row = z.object({ owners: z.number().int(), live: z.number().int() }).parse(
      (
        await tx.client.query(
          `SELECT count(*)::integer AS owners,
          count(*) FILTER (WHERE t.status IN ('queued','processing','waiting','reconciling'))::integer AS live
        FROM ${relation(tx, 'tf_conversation_turns')} t
        WHERE t.conversation_id=$1 AND (t.plan_id=$2 OR t.id=(SELECT source_turn_id FROM ${relation(tx, 'tf_agent_plans')} WHERE id=$2)
          OR EXISTS (SELECT 1 FROM ${relation(tx, 'tf_agent_plan_attempts')} a WHERE a.plan_id=$2 AND a.turn_id=t.id))`,
          [plan.chatId, plan.id],
        )
      ).rows[0],
    );
    return row.owners > 0 && row.live === 0;
  }

  async function brief(tx: AgentTransaction, planId: string, taskKey: string) {
    const rows = await loadTasks(tx, planId);
    const task = rows.find(row => row.key === taskKey);
    if (!task) throw new AccessDenied();
    const prerequisites = z
      .array(
        z.object({
          title: z.string(),
          result: z.string(),
          sources: z.array(sourceDependencySchema),
          agentTaskId: uuidSchema.nullable(),
        }),
      )
      .parse(
        (
          await tx.client.query(
            `SELECT t.title, a.result, a.sources, a.agent_task_id AS "agentTaskId" FROM ${relation(tx, 'tf_agent_plan_dependencies')} d
      JOIN ${relation(tx, 'tf_agent_plan_tasks')} t ON t.plan_id=d.plan_id AND t.key=d.depends_on_key
      JOIN ${relation(tx, 'tf_agent_plan_attempts')} a ON a.plan_id=t.plan_id AND a.task_key=t.key AND a.status='completed'
      WHERE d.plan_id=$1 AND d.task_key=$2 AND a.result IS NOT NULL ORDER BY t.position, t.key, a.generation DESC`,
            [planId, taskKey],
          )
        ).rows,
      );
    const inputs = prerequisites.map(row => ({ title: row.title, result: row.result }));
    const sources = [
      ...new Map(
        prerequisites
          .flatMap(row =>
            row.agentTaskId
              ? [...row.sources, { kind: 'private-task' as const, taskId: row.agentTaskId }]
              : row.sources,
          )
          .map(source => [JSON.stringify(source), source]),
      ).values(),
    ];
    return { task, inputs, sources };
  }
  function savedText(
    task: { title: string; brief: string; criteria: readonly string[] },
    inputs: readonly { title: string; result: string }[],
  ) {
    return [
      `Plan task: ${task.title}`,
      task.brief,
      task.criteria.length ? `Done when:\n${task.criteria.map(item => `- ${item}`).join('\n')}` : '',
      ...inputs.map(input => `Result of "${input.title}":\n${input.result}`),
    ]
      .filter(Boolean)
      .join('\n\n')
      .slice(0, 30000);
  }

  async function coordinatorContext(tx: AgentTransaction, user: string, origin: CoordinatorOrigin, planId: string) {
    await tx.client.query(`SELECT id FROM ${relation(tx, 'tf_conversations')} WHERE id=$1 FOR UPDATE`, [
      origin.conversationId,
    ]);
    const actor = await turnRequester(tx, origin.conversationId, origin.turnId);
    if (
      actor.userId !== user ||
      !(
        await tx.client.query(
          `SELECT 1 FROM ${relation(tx, 'tf_conversation_turns')}
      WHERE id=$1 AND conversation_id=$2 AND generation=$3 AND attempt_epoch=$4 AND status='processing'
        AND lease_until>clock_timestamp() AND NOT planning_mode
        AND NOT EXISTS (SELECT 1 FROM ${relation(tx, 'tf_conversation_turns')} n WHERE n.conversation_id=$2
          AND n.accepted_sequence>(SELECT accepted_sequence FROM ${relation(tx, 'tf_conversation_turns')} WHERE id=$1))`,
          [origin.turnId, origin.conversationId, origin.generation, origin.epoch],
        )
      ).rowCount
    )
      throw new AccessDenied();
    const plan = await loadPlan(tx, planId, true);
    if (
      !plan ||
      plan.chatId !== origin.conversationId ||
      plan.starterUserId !== actor.userId ||
      plan.starterMembershipId !== actor.membershipId ||
      !(await starter(tx, plan))
    )
      throw new AccessDenied();
    return { actor, plan };
  }
  async function coordinatorChange(
    tx: AgentTransaction,
    workspaceId: string,
    plan: Plan,
    before: readonly PlanNode[],
    after: PlanNode[],
  ) {
    for (const change of advancePlan(after, plan.planning ?? undefined))
      Object.assign(
        after.find(node => node.key === change.key)!,
        { state: change.to, reason: change.reason },
      );
    const version = plan.version + 1;
    const changes = await persist(tx, plan.id, version, new Map(before.map(node => [node.key, node])), after);
    const lifecycle =
      summarizePlan(after, plan.planning ?? undefined).outcome === 'completed' ? 'completed' : plan.lifecycle;
    await tx.client.query(
      `UPDATE ${relation(tx, 'tf_agent_plans')} SET version=$2,lifecycle=$3,updated_at=clock_timestamp() WHERE id=$1`,
      [plan.id, version, lifecycle],
    );
    await tx.client.query(
      `INSERT INTO ${relation(tx, 'tf_agent_plan_events')} (plan_id,version,actor,kind,changes) VALUES ($1,$2,'coordinator','advanced',$3)`,
      [plan.id, version, JSON.stringify(changes)],
    );
    await notifyPlanChange(tx, workspaceId, plan);
    return { version, lifecycle };
  }
  const awaitsPerson = (state: PlanNode['state']) => state === 'waiting-approval' || state === 'waiting-input';
  const awaitsOnlyReply = (nodes: readonly PlanNode[]) => {
    const work = nodes.filter(node => node.kind === 'work');
    return (
      work.some(node => node.assignee?.kind === 'coordinator' && node.state === 'waiting-input') &&
      work.every(
        node => node.assignee?.kind === 'coordinator' || node.state === 'completed' || node.state === 'cancelled',
      )
    );
  };
  async function answeredSince(tx: AgentTransaction, planId: string, taskKey: string, turnId: string) {
    return z.boolean().parse(
      (
        await tx.client.query(
          `SELECT COALESCE(bool_and(asked.accepted_sequence<replying.accepted_sequence),true) AS answered
          FROM ${relation(tx, 'tf_conversation_turns')} replying
          LEFT JOIN ${relation(tx, 'tf_agent_plan_attempts')} a ON a.plan_id=$1 AND a.task_key=$2 AND a.coordinator
            AND a.report->>'outcome'='waiting-input'
          LEFT JOIN ${relation(tx, 'tf_conversation_turns')} asked ON asked.id=a.turn_id
          WHERE replying.id=$3`,
          [planId, taskKey, turnId],
        )
      ).rows[0]?.answered,
    );
  }
  const coordinatorReceiptSchema = z.object({
    planId: uuidSchema,
    attemptId: uuidSchema,
    task: z.string(),
    version: z.number().int(),
    lifecycle: z.literal('completed').optional(),
  });
  async function coordinatorCommand(tx: AgentTransaction, planId: string, requestId: string, command: unknown) {
    const digest = createHash('sha256').update(canonicalJson(command)).digest('hex');
    const prior = z
      .object({ input_digest: z.string(), receipt: coordinatorReceiptSchema })
      .optional()
      .parse(
        (
          await tx.client.query(
            `SELECT input_digest,receipt FROM ${relation(tx, 'tf_agent_plan_commands')} WHERE plan_id=$1 AND request_id=$2`,
            [planId, requestId],
          )
        ).rows[0],
      );
    if (prior && prior.input_digest !== digest) throw new AgentPlanError('idempotency-conflict');
    return {
      prior: prior?.receipt,
      save: async (receipt: z.infer<typeof coordinatorReceiptSchema>) => {
        await tx.client.query(
          `INSERT INTO ${relation(tx, 'tf_agent_plan_commands')} (plan_id,request_id,input_digest,receipt) VALUES ($1,$2,$3,$4)`,
          [planId, requestId, digest, receipt],
        );
        return receipt;
      },
    };
  }
  return {
    async claimCoordinator(workspaceId: string, user: string, source: unknown, input: unknown) {
      const origin = coordinatorOriginSchema.parse(source),
        command = planClaimSchema.parse(input);
      return system(workspaceId, async tx => {
        const { plan, actor } = await coordinatorContext(tx, user, origin, command.planId);
        const recorded = await coordinatorCommand(tx, plan.id, origin.callId, { kind: 'claim', ...command });
        if (recorded.prior) return recorded.prior;
        if (plan.lifecycle !== 'active') throw new AgentPlanError('plan-closed');
        if (plan.version !== command.expectedVersion) throw new AgentPlanError('version-conflict');
        if (!plan.planning) throw new PlanGraphError('planning-required');
        const before = applyPlanningPrerequisites((await loadTasks(tx, plan.id)).map(toNode), plan.planning);
        const nodes = before.map(node => ({ ...node }));
        const task = nodes.find(node => node.key === command.task);
        if (
          !task ||
          task.prerequisiteBlock ||
          !(
            ((task.state === 'ready' || awaitsPerson(task.state)) && task.assignee?.kind === 'coordinator') ||
            task.state === 'verifying'
          )
        )
          throw new PlanGraphError('invalid-transition', command.task);
        if (task.state === 'waiting-input' && !(await answeredSince(tx, plan.id, task.key, origin.turnId)))
          throw new PlanGraphError('answer-required', task.key);
        for (const check of neededPrerequisites(nodes, plan.planning))
          if (check.tasks.includes(task.key) && !check.optional)
            await requirePlanEvidence(tx, actor, plan, check.evidence);
        const attempts = await loadAttempts(tx, plan.id, false);
        if (
          attempts.some(attempt => attempt.open && attempt.coordinator) ||
          attempts.filter(attempt => attempt.taskKey === task.key && attempt.status === 'failed').length >=
            planTaskAttempts
        )
          throw new PlanGraphError('invalid-transition', task.key);
        const used = await committed(tx, attempts);
        const allowance = {
          toolCalls: Math.max(0, plan.budget.toolCalls - used.toolCalls),
          activeMilliseconds: Math.max(0, plan.budget.activeMilliseconds - used.activeMilliseconds),
        };
        if (!allowance.toolCalls || allowance.activeMilliseconds < 1000) throw new PlanGraphError('planning-budget');
        const sequence = z
          .number()
          .int()
          .parse(
            (
              await tx.client.query(
                `SELECT sequence FROM ${relation(tx, 'tf_conversation_tool_calls')} WHERE id=$1 AND turn_id=$2 AND tool='plans.claim'`,
                [origin.callId, origin.turnId],
              )
            ).rows[0]?.sequence,
          );
        const attemptId = randomUUID();
        const generation =
          Math.max(-1, ...attempts.filter(attempt => attempt.taskKey === task.key).map(attempt => attempt.generation)) +
          1;
        await tx.client.query(
          `INSERT INTO ${relation(tx, 'tf_agent_plan_attempts')}
          (id,plan_id,task_key,generation,coordinator,turn_id,turn_generation,turn_epoch,claim_sequence,allowance)
          VALUES ($1,$2,$3,$4,true,$5,$6,$7,$8,$9)`,
          [
            attemptId,
            plan.id,
            task.key,
            generation,
            origin.turnId,
            origin.generation,
            origin.epoch,
            sequence,
            allowance,
          ],
        );
        task.state = 'running';
        task.reason = null;
        const { version } = await coordinatorChange(tx, workspaceId, plan, before, nodes);
        return recorded.save({ planId: plan.id, attemptId, task: task.key, version });
      });
    },
    async reportCoordinator(workspaceId: string, user: string, source: unknown, input: unknown) {
      const origin = coordinatorOriginSchema.parse(source),
        command = planSubmitReportSchema.parse(input);
      return system(workspaceId, async tx => {
        const { plan, actor } = await coordinatorContext(tx, user, origin, command.planId);
        const recorded = await coordinatorCommand(tx, plan.id, origin.callId, { kind: 'report', ...command });
        if (recorded.prior) return recorded.prior;
        if (plan.lifecycle !== 'active') throw new AgentPlanError('plan-closed');
        if (!plan.planning) throw new PlanGraphError('planning-required');
        const attempts = relation(tx, 'tf_agent_plan_attempts');
        const open = await tx.client.query(
          `SELECT id,task_key AS task,claim_sequence AS sequence FROM ${attempts}
           WHERE plan_id=$1 AND coordinator AND settled_at IS NULL AND turn_id=$2 AND turn_generation=$3 AND turn_epoch=$4 LIMIT 2`,
          [plan.id, origin.turnId, origin.generation, origin.epoch],
        );
        if (!open.rows.length) throw new PlanGraphError('claim-required');
        if (open.rows.length !== 1) throw new AccessDenied();
        const attempt = z.object({ id: uuidSchema, task: z.string(), sequence: z.number().int() }).parse(open.rows[0]);
        if (attempt.id !== command.attemptId) {
          const mismatch = () =>
            new PlanGraphError(
              'attempt-mismatch',
              attempt.task,
              undefined,
              `This attempt ID is not your open claim. Your open claim is task ${attempt.task} with attempt ID ${attempt.id}. If this report is about that task, call plans.report again with that attempt ID and the same receipts. Otherwise finish and report that task first. Do not repeat the work itself.`,
            );
          if (attempt.task !== plan.planning.verificationTask || command.report.outcome !== 'passed') throw mismatch();
          const evidenceIds = [
            ...new Set(
              [...command.report.checks, ...command.report.requirements].flatMap(check =>
                check.evidence.map(item => item.callId),
              ),
            ),
          ];
          if (!evidenceIds.length) throw mismatch();
          const bound = await tx.client.query(
            `SELECT call_id FROM ${relation(tx, 'tf_conversation_execution_steps')}
             WHERE turn_id=$1 AND plan_attempt_id=$2 AND call_id=ANY($3::uuid[])
               AND NOT EXISTS (SELECT 1 FROM ${attempts} WHERE id=$4)`,
            [origin.turnId, attempt.id, evidenceIds, command.attemptId],
          );
          if (bound.rows.length !== evidenceIds.length) throw mismatch();
        }
        const before = applyPlanningPrerequisites((await loadTasks(tx, plan.id)).map(toNode), plan.planning);
        const nodes = before.map(node => ({ ...node })),
          task = nodes.find(node => node.key === attempt.task);
        if (!task || task.state !== 'running') throw new PlanGraphError('invalid-transition', attempt.task);
        validatePlanReport(task, plan.planning, command.report, nodes);
        const sources: SourceDependency[] = [];
        for (const check of [...command.report.checks, ...command.report.requirements])
          sources.push(
            ...(await requirePlanEvidence(tx, actor, plan, check.evidence, check.outcome === 'passed', {
              turnId: origin.turnId,
              afterSequence: attempt.sequence,
            })),
          );
        if (command.report.outcome === 'passed')
          for (const check of neededPrerequisites(nodes, plan.planning)) {
            if (task.key === plan.planning.verificationTask || check.tasks.includes(task.key))
              await requirePlanEvidence(tx, actor, plan, check.evidence);
          }
        const coordinatorOutcome = {
          passed: { attempt: 'completed' as const, task: 'completed' as const },
          'waiting-approval': { attempt: 'yielded' as const, task: 'waiting-approval' as const },
          'waiting-input': { attempt: 'yielded' as const, task: 'waiting-input' as const },
          blocked: { attempt: 'failed' as const, task: 'failed' as const },
          failed: { attempt: 'failed' as const, task: 'failed' as const },
          unknown: { attempt: 'failed' as const, task: 'failed' as const },
        }[command.report.outcome];
        await tx.client.query(`UPDATE ${relation(tx, 'tf_agent_plan_attempts')} SET report=$2 WHERE id=$1`, [
          attempt.id,
          command.report,
        ]);
        await settle(tx, attempt.id, coordinatorOutcome.attempt, {
          result: command.report.summary,
          sources,
        });
        task.state = coordinatorOutcome.task;
        task.reason = command.report.outcome === 'passed' ? null : command.report.summary.slice(0, planLimits.reason);
        const { version, lifecycle } = await coordinatorChange(tx, workspaceId, plan, before, nodes);
        return recorded.save({
          planId: plan.id,
          attemptId: attempt.id,
          task: task.key,
          version,
          ...(lifecycle === 'completed' ? { lifecycle } : {}),
        });
      });
    },
    async due(workspaceId: string, after?: string) {
      return runtime.transaction(uuidSchema.parse(workspaceId), planCompatibility, async tx => {
        const plans = z
          .array(
            z.object({
              id: uuidSchema,
              version: z.number().int().nonnegative(),
              quiet: z.boolean(),
              liveOwners: z.number().int().nonnegative(),
              approvals: z.boolean(),
            }),
          )
          .parse(
            (
              await tx.client.query(
                `SELECT p.id,p.version,NOT EXISTS (SELECT 1 FROM ${relation(tx, 'tf_agent_plan_attempts')} a WHERE a.plan_id=p.id AND a.settled_at IS NULL
                  AND COALESCE(a.source_check_after <= clock_timestamp(), true)) AS quiet,
                CASE WHEN p.planning IS NULL THEN 0 ELSE (SELECT count(*)::integer FROM ${relation(tx, 'tf_conversation_turns')} t
                  WHERE t.conversation_id=p.conversation_id AND t.status IN ('queued','processing','waiting','reconciling')
                    AND (t.plan_id=p.id OR t.id=p.source_turn_id
                      OR EXISTS (SELECT 1 FROM ${relation(tx, 'tf_agent_plan_attempts')} a WHERE a.plan_id=p.id AND a.turn_id=t.id))) END AS "liveOwners",
                EXISTS (SELECT 1 FROM ${relation(tx, 'tf_agent_plan_tasks')} w WHERE w.plan_id=p.id AND w.coordinator AND w.state='waiting-approval') AS approvals
                FROM ${relation(tx, 'tf_agent_plans')} p WHERE p.lifecycle='active' AND ($1::uuid IS NULL OR p.id>$1) ORDER BY p.id LIMIT 100`,
                [after ?? null],
              )
            ).rows,
          );
        const due = [];
        for (const { approvals, ...item } of plans) {
          const plan = approvals && item.quiet && !item.liveOwners ? await loadPlan(tx, item.id, false) : null;
          const actor = plan ? await starter(tx, plan) : null;
          const settled = plan && actor ? await settledPlanApprovals(tx, actor, plan) : [];
          due.push({ ...item, quiet: item.quiet && !settled.length });
        }
        return due;
      });
    },
    advance,
    async step(
      workspaceId: string,
      planId: string,
      wakeTask?: (workspaceId: string, taskId: string) => Promise<unknown>,
      startReply?: (workspaceId: string, chatId: string) => Promise<unknown>,
    ): Promise<PlanProgress> {
      const watched = await runtime.transaction(uuidSchema.parse(workspaceId), planCompatibility, async tx => ({
        plan: await loadPlan(tx, planId, false),
        attempts: (await loadAttempts(tx, uuidSchema.parse(planId), true)).filter(
          attempt => attempt.agentTaskId && attempt.checkAfterMs === null,
        ),
      }));
      if (!watched.plan) return { kind: 'terminal', specialists: [] };
      const observations: SavedTaskObservation[] = [];
      await withRemoteSourceCheckBudget(async () => {
        for (const attempt of watched.attempts) {
          if (!tasks) break;
          try {
            const read = await deferRemoteSourceChecks(() =>
              tasks.readResult(workspaceId, watched.plan!.starterUserId, attempt.agentTaskId!),
            );
            observations.push({
              attemptId: attempt.id,
              status: read.status,
              ...(read.result === undefined ? {} : { result: read.result }),
            });
          } catch (error) {
            if (error instanceof SourceAuthorizationUnavailable)
              observations.push({ attemptId: attempt.id, unavailable: true });
            else if (error instanceof AccessDenied)
              observations.push({ attemptId: attempt.id, failure: 'access-revoked' });
            else throw error;
          }
        }
      });
      const advanced = await advance(workspaceId, planId, observations);
      await startReply?.(workspaceId, watched.plan.chatId);
      for (const attemptId of advanced.starts) {
        if (!tasks) break;
        const work = await runtime.transaction(uuidSchema.parse(workspaceId), planCompatibility, async tx => {
          const attempt = z
            .object({ taskKey: z.string(), agentId: uuidSchema, activationId: uuidSchema, allowance: allowanceSchema })
            .parse(
              (
                await tx.client.query(
                  `SELECT task_key AS "taskKey", agent_id AS "agentId", activation_id AS "activationId", allowance FROM ${relation(tx, 'tf_agent_plan_attempts')} WHERE id=$1`,
                  [attemptId],
                )
              ).rows[0],
            );
          const { task, inputs, sources } = await brief(tx, planId, attempt.taskKey);
          return { ...attempt, text: savedText(task, inputs), sources };
        });
        let taskId: string | null = null;
        let failure: string | null = null;
        try {
          taskId = (
            await tasks.startForWorkflow(
              workspaceId,
              watched.plan.starterUserId,
              {
                requestId: attemptId,
                agentId: work.agentId,
                activationId: work.activationId,
                text: work.text,
                sources: [],
                limits: {
                  toolCalls: work.allowance.toolCalls,
                  activeMilliseconds: Math.max(work.allowance.activeMilliseconds, 1000),
                },
              },
              work.sources,
              async tx => {
                const open = await tx.client.query(
                  `SELECT 1 FROM ${relation(tx, 'tf_agent_plan_attempts')} WHERE id=$1 AND settled_at IS NULL FOR SHARE`,
                  [attemptId],
                );
                if (!open.rowCount) throw new AttemptClosed();
              },
              { kind: 'plan-attempt', attemptId },
            )
          ).id;
        } catch (error) {
          if (error instanceof AttemptClosed) failure = 'stopped';
          else if (error instanceof AccessDenied) failure = 'access-revoked';
          else if (error instanceof AgentTaskError) failure = error.code;
          else throw error;
        }
        const wake = await system(workspaceId, async tx => {
          const plan = await loadPlan(tx, planId, true);
          if (!plan) return false;
          if (taskId) {
            const attempt = z
              .object({ linked: z.boolean(), settled: z.boolean() })
              .parse(
                (
                  await tx.client.query(
                    `SELECT agent_task_id IS NOT NULL AS linked, settled_at IS NOT NULL AS settled FROM ${relation(tx, 'tf_agent_plan_attempts')} WHERE id=$1 FOR UPDATE`,
                    [attemptId],
                  )
                ).rows[0],
              );
            if (!attempt.linked)
              await tx.client.query(
                `UPDATE ${relation(tx, 'tf_agent_plan_attempts')} SET agent_task_id=$2 WHERE id=$1`,
                [attemptId, taskId],
              );
            if (!attempt.settled && plan.lifecycle !== 'stopped') return true;
            if (attempt.linked) return false;
            const paused = await tx.client.query(
              `UPDATE ${relation(tx, 'tf_agent_tasks')} SET status='paused',pause_reason='plan' WHERE id=$1 AND status NOT IN ('completed','failed','paused')`,
              [taskId],
            );
            taskTransition(tx, 'paused', paused.rowCount);
            return false;
          }
          if (!(await settle(tx, attemptId, 'failed', { failure: failure ?? 'start-failed' }))) return false;
          const rows = await loadTasks(tx, planId);
          const before = new Map(rows.map(row => [row.key, toNode(row)]));
          const after = rows.map(row => ({ ...toNode(row) }));
          const node = after.find(item => item.key === work.taskKey);
          if (node) {
            node.state = 'failed';
            node.reason = failure === 'access-revoked' ? reasons.agentAccess : reasons.savedFailed;
          }
          const version = plan.version + 1;
          const changes = await persist(tx, planId, version, before, after);
          await tx.client.query(
            `UPDATE ${relation(tx, 'tf_agent_plans')} SET version=$2, updated_at=clock_timestamp() WHERE id=$1`,
            [planId, version],
          );
          await tx.client.query(
            `INSERT INTO ${relation(tx, 'tf_agent_plan_events')} (plan_id,version,actor,kind,changes) VALUES ($1,$2,'runtime','advanced',$3)`,
            [planId, version, JSON.stringify(changes)],
          );
          await notifyPlanChange(tx, workspaceId, plan);
          return false;
        });
        if (taskId && wake) await wakeTask?.(workspaceId, taskId);
      }
      return {
        ...advanced.progress,
        kind: advanced.starts.length && advanced.progress.kind === 'terminal' ? 'waiting' : advanced.progress.kind,
      };
    },
    async claimSpecialist(workspaceId: string, attemptId: string): Promise<SpecialistAssignment | null> {
      return system(workspaceId, async tx => {
        const row = z
          .object({
            planId: uuidSchema,
            taskKey: z.string(),
            generation: z.number().int(),
            specialist: z.string(),
            allowance: allowanceSchema,
          })
          .optional()
          .parse(
            (
              await tx.client.query(
                `SELECT plan_id AS "planId", task_key AS "taskKey", generation, specialist_key AS specialist, allowance FROM ${relation(tx, 'tf_agent_plan_attempts')}
           WHERE id=$1 AND status='running' AND settled_at IS NULL AND specialist_key IS NOT NULL AND lease_until > clock_timestamp()`,
                [uuidSchema.parse(attemptId)],
              )
            ).rows[0],
          );
        if (!row) return null;
        const plan = await loadPlan(tx, row.planId, false);
        if (!plan || plan.lifecycle !== 'active') return null;
        const definition = specialistInputSchema.parse(
          (
            await tx.client.query(
              `SELECT definition FROM ${relation(tx, 'tf_agent_plan_specialists')} WHERE plan_id=$1 AND key=$2`,
              [row.planId, row.specialist],
            )
          ).rows[0]?.definition,
        );
        const { task, inputs, sources: inputSources } = await brief(tx, row.planId, row.taskKey);
        return {
          attemptId,
          planId: row.planId,
          chatId: plan.chatId,
          generation: row.generation,
          starterUserId: plan.starterUserId,
          starterMembershipId: plan.starterMembershipId,
          name: definition.name,
          role: definition.role,
          instructions: definition.instructions,
          ...(definition.modelFamilyId ? { modelFamilyId: definition.modelFamilyId } : {}),
          tools: definition.tools,
          title: task.title,
          brief: task.brief,
          criteria: task.criteria,
          inputs,
          inputSources,
          allowance: row.allowance,
          planning: plan.planning !== null,
        };
      });
    },
    async admitSpecialistStep(
      workspaceId: string,
      attemptId: string,
      reserve: (tx: AgentTransaction) => Promise<boolean>,
    ) {
      return system(workspaceId, async tx => {
        const row = z
          .object({ planId: uuidSchema })
          .optional()
          .parse(
            (
              await tx.client.query(
                `SELECT plan_id AS "planId" FROM ${relation(tx, 'tf_agent_plan_attempts')}
          WHERE id=$1 AND status='running' AND settled_at IS NULL AND lease_until > clock_timestamp() FOR UPDATE`,
                [uuidSchema.parse(attemptId)],
              )
            ).rows[0],
          );
        if (!row) return false;
        const plan = await loadPlan(tx, row.planId, false);
        if (!plan || plan.lifecycle !== 'active' || !(await starter(tx, plan))) return false;
        await tx.client.query(
          `UPDATE ${relation(tx, 'tf_agent_plan_attempts')} SET lease_until=clock_timestamp()+make_interval(secs => $2) WHERE id=$1`,
          [attemptId, specialistLeaseMilliseconds / 1000],
        );
        return reserve(tx);
      });
    },
    compatibility: planCompatibility,
    async guardSpecialist(tx: AgentTransaction, attemptId: string) {
      await lockAuthorization(tx, 'read');
      await tx.client.query(
        `SELECT c.id FROM ${relation(tx, 'tf_conversations')} c JOIN ${relation(tx, 'tf_agent_plans')} p ON p.conversation_id=c.id JOIN ${relation(tx, 'tf_agent_plan_attempts')} a ON a.plan_id=p.id WHERE a.id=$1 FOR UPDATE OF c`,
        [attemptId],
      );
      const row = z
        .object({ planId: uuidSchema })
        .optional()
        .parse(
          (
            await tx.client.query(
              `SELECT plan_id AS "planId" FROM ${relation(tx, 'tf_agent_plan_attempts')} WHERE id=$1 AND status='running' AND specialist_key IS NOT NULL AND settled_at IS NULL AND lease_until>clock_timestamp()`,
              [uuidSchema.parse(attemptId)],
            )
          ).rows[0],
        );
      if (!row) throw new AccessDenied();
      const plan = await loadPlan(tx, row.planId, true);
      if (!plan || plan.lifecycle !== 'active') throw new AccessDenied();
      const actor = await starter(tx, plan);
      if (!actor) throw new AccessDenied();
      const live = (
        await tx.client.query(
          `SELECT id FROM ${relation(tx, 'tf_agent_plan_attempts')} WHERE id=$1 AND status='running' AND settled_at IS NULL AND lease_until>clock_timestamp() FOR UPDATE`,
          [attemptId],
        )
      ).rowCount;
      if (!live) throw new AccessDenied();
      return actor;
    },
    async renewSpecialistLease(tx: AgentTransaction, attemptId: string) {
      const renewed = await tx.client.query(
        `UPDATE ${relation(tx, 'tf_agent_plan_attempts')} SET lease_until=clock_timestamp()+make_interval(secs => $2)
          WHERE id=$1 AND status='running' AND settled_at IS NULL AND lease_until>clock_timestamp()`,
        [uuidSchema.parse(attemptId), specialistLeaseMilliseconds / 1000],
      );
      if (!renewed.rowCount) throw new AccessDenied();
    },
    async settleSpecialist(
      workspaceId: string,
      attemptId: string,
      outcome: SpecialistOutcome,
      usage: { toolCalls: number; activeMilliseconds: number },
    ) {
      return system(workspaceId, async tx => {
        const row = z
          .object({ planId: uuidSchema, taskKey: z.string(), generation: z.number().int() })
          .optional()
          .parse(
            (
              await tx.client.query(
                `SELECT plan_id AS "planId", task_key AS "taskKey", generation FROM ${relation(tx, 'tf_agent_plan_attempts')} WHERE id=$1 AND status='running' AND settled_at IS NULL AND specialist_key IS NOT NULL AND lease_until>clock_timestamp()`,
                [uuidSchema.parse(attemptId)],
              )
            ).rows[0],
          );
        if (!row) return false;
        const plan = await loadPlan(tx, row.planId, true);
        if (!plan || plan.lifecycle !== 'active') return false;
        const retainedUsage = z
          .object({ toolCalls: z.number().int(), activeMilliseconds: z.coerce.number().int() })
          .optional()
          .parse(
            (
              await tx.client.query(
                `SELECT tool_calls AS "toolCalls",active_milliseconds AS "activeMilliseconds" FROM ${relation(tx, 'tf_agent_plan_attempts')} WHERE id=$1 AND status='running' AND settled_at IS NULL AND lease_until>clock_timestamp() FOR UPDATE`,
                [attemptId],
              )
            ).rows[0],
          );
        if (!retainedUsage) return false;
        usage = {
          toolCalls: Math.max(usage.toolCalls, retainedUsage.toolCalls),
          activeMilliseconds: Math.max(usage.activeMilliseconds, retainedUsage.activeMilliseconds),
        };
        if (outcome.kind === 'completed') {
          const actor = await starter(tx, plan);
          if (!actor) return false;
          try {
            await requireDraftSources(tx, actor, z.array(sourceDependencySchema).parse(outcome.sources));
          } catch (error) {
            if (!(error instanceof AccessDenied)) throw error;
            outcome = { kind: 'failed', code: 'access-revoked' };
          }
        }
        const sources = z.array(sourceDependencySchema).parse(outcome.kind === 'completed' ? outcome.sources : []);
        const report = outcome.kind === 'completed' ? outcome.report : undefined;
        const incomplete = !!report && report.outcome !== 'passed';
        const nonRetryable = outcome.kind === 'failed' && nonRetryableSpecialistFailures.has(outcome.code);
        if (
          !(await settle(
            tx,
            attemptId,
            incomplete ? 'failed' : outcome.kind,
            outcome.kind === 'completed'
              ? {
                  liveSpecialist: true,
                  result: outcome.result,
                  sources,
                  usage,
                  ...(incomplete ? { failure: `worker-${report.outcome}` } : {}),
                }
              : { liveSpecialist: true, failure: outcome.code, usage },
          ))
        )
          return false;
        if (report)
          await tx.client.query(`UPDATE ${relation(tx, 'tf_agent_plan_attempts')} SET report=$2 WHERE id=$1`, [
            attemptId,
            {
              outcome: report.outcome,
              summary: report.summary,
              checks: report.checks.map(check => ({
                criterion: check.criterion,
                outcome: check.outcome,
                evidence: [],
              })),
              requirements: [],
            },
          ]);
        await tx.client.query(
          `UPDATE ${relation(tx, 'tf_agent_plans')} SET tool_calls=tool_calls+$2, active_milliseconds=active_milliseconds+$3 WHERE id=$1`,
          [row.planId, usage.toolCalls, usage.activeMilliseconds],
        );
        const rows = await loadTasks(tx, row.planId);
        const before = new Map(rows.map(item => [item.key, toNode(item)]));
        const after = rows.map(item => ({ ...toNode(item) }));
        const node = after.find(item => item.key === row.taskKey);
        if (node && node.state === 'running') {
          const exhausted = (await failures(tx, row.planId, row.taskKey)) >= planTaskAttempts;
          node.state =
            incomplete || nonRetryable
              ? 'failed'
              : outcome.kind === 'completed'
                ? plan.planning
                  ? 'verifying'
                  : 'completed'
                : exhausted
                  ? 'failed'
                  : 'pending';
          node.reason = incomplete
            ? report.summary.slice(0, planLimits.reason)
            : nonRetryable && outcome.kind === 'failed'
              ? `Worker stopped: ${outcome.code}. Resolve this before retrying.`
              : node.state === 'verifying'
                ? 'The main agent must check this report against the task criteria.'
                : outcome.kind === 'completed' || !exhausted
                  ? null
                  : reasons.attemptsExhausted;
        }
        const version = plan.version + 1;
        const lifecycleChanges: unknown[] = [];
        if (nonRetryable && plan.lifecycle === 'active') {
          await pausePlanWork(tx, plan.id, after);
          lifecycleChanges.push({
            op: 'lifecycle',
            to: 'paused',
            reason:
              outcome.kind === 'failed' && ['credits-exhausted', 'step-not-admitted'].includes(outcome.code)
                ? 'budget'
                : 'progress',
          });
        }
        const changes = [...(await persist(tx, row.planId, version, before, after)), ...lifecycleChanges];
        await tx.client.query(
          `UPDATE ${relation(tx, 'tf_agent_plans')} SET version=$2,lifecycle=$3,updated_at=clock_timestamp() WHERE id=$1`,
          [row.planId, version, nonRetryable && plan.lifecycle === 'active' ? 'paused' : plan.lifecycle],
        );
        if (nonRetryable) await wakePlanWait(tx, plan);
        await tx.client.query(
          `INSERT INTO ${relation(tx, 'tf_agent_plan_events')} (plan_id,version,actor,kind,changes) VALUES ($1,$2,'runtime','advanced',$3)`,
          [row.planId, version, JSON.stringify(changes)],
        );
        await notifyPlanChange(tx, workspaceId, plan);
        return true;
      });
    },
  };
}

export type PlanRuntime = ReturnType<typeof createPlanRuntime>;
export type { PlanNode };
