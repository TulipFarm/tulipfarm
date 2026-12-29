import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { applySectionsUpdate } from '@tulipfarm/plan-documents';
import {
  AccessDenied,
  deferRemoteSourceChecks,
  type HumanActor,
  lockAndResolveHuman,
  requireTaskInvocation,
  SourceAuthorizationUnavailable,
  uuidSchema,
} from '@tulipfarm/access';
import { sourceDependencySchema } from '@tulipfarm/access/source-dependencies';
import { authorizeChat, type ChatAccessRule } from '@tulipfarm/conversations/chat-access';
import { notifyConversationChange } from '@tulipfarm/conversations/event-publisher';
import { createConversations } from '@tulipfarm/conversations';
import { boundRuntime } from './task-approval-gate.ts';
import { canonicalJson } from '@tulipfarm/tables/canonical';
import { isAutoMode } from '@tulipfarm/workspace-storage/action-review';
import { commonCompatibility } from '@tulipfarm/workspace-storage/runtime';
import { relation, type AgentStorage, type AgentTransaction } from './store.ts';
import { taskTransition } from './task-telemetry.ts';
import { requirePlanEvidence } from './plan-evidence.ts';
import { stepFamilyAvailable } from './model-availability.ts';
import {
  AgentPlanError,
  applyPlanMutations,
  buildInitialPlan,
  createPlanSchema,
  planBudgetSchema,
  planControlSchema,
  planKeySchema,
  planPauseSchema,
  planLimits,
  planListItemSchema,
  planDocumentSchema,
  planReceiptSchema,
  planTaskSpecSchema,
  planTaskStateSchema,
  planViewSchema,
  PlanGraphError,
  specialistInputSchema,
  summarizePlan,
  tasksAwaiting,
  updatePlanSchema,
  advancePlan,
  applyPlanningPrerequisites,
  missingBlockReasons,
  planSpecificationSchema,
  planReportSchema,
  planLifecycleSchema,
  recordUserAnswers,
  validatePlanning,
  type PlanActor,
  type PlanNode,
  type PlanSpecification,
  planDocumentRenderSchema,
  type PlanDocumentRender,
  type PlanView,
  type PlanMutation,
} from './plan-contracts.ts';

export const planCompatibility = Object.freeze({ minimum: 19, maximum: commonCompatibility.maximum });
export const planApprovalVersion = 33;
export const planDocumentsVersion = 34;
export const planTaskSpecsVersion = 149;
export const planPdfRequestsVersion = 204;
export type PlanTransaction = AgentTransaction & { commonVersion: number };

const planRowSchema = z.object({
  id: uuidSchema,
  chatId: uuidSchema,
  starterUserId: z.string(),
  starterMembershipId: uuidSchema,
  title: z.string(),
  brief: z.string(),
  lifecycle: planLifecycleSchema,
  execution: z.enum(['plan-only', 'execute']),
  planning: planSpecificationSchema.nullable(),
  version: z.number().int().nonnegative(),
  budget: planBudgetSchema,
  contentRevision: z.number().int().positive(),
  document: planDocumentSchema.nullable(),
  createdAt: z.string(),
  updatedAt: z.string(),
});
const planColumns = (tx: PlanTransaction) =>
  `id, conversation_id AS "chatId", starter_user_id AS "starterUserId", starter_membership_id AS "starterMembershipId", title, brief, lifecycle, execution, planning, version, budget, ${
    tx.commonVersion >= planApprovalVersion
      ? 'content_revision AS "contentRevision", content_sections AS document'
      : '1 AS "contentRevision", NULL::jsonb AS document'
  }, created_at::text AS "createdAt", updated_at::text AS "updatedAt"`;
const stoppedReason = 'Stopped by the person who started the plan.';
const taskRowSchema = z.object({
  id: uuidSchema,
  key: planKeySchema,
  parent: planKeySchema.nullable(),
  position: z.number().int().nonnegative(),
  kind: z.enum(['group', 'work']),
  order: z.enum(['parallel', 'serial']),
  title: z.string(),
  brief: z.string(),
  criteria: z.array(z.string()),
  specs: z.array(planTaskSpecSchema).default([]),
  agentId: uuidSchema.nullable(),
  agentName: z.string().nullable(),
  coordinator: z.boolean(),
  specialist: planKeySchema.nullable(),
  state: planTaskStateSchema,
  reason: z.string().nullable(),
  dependsOn: z.array(planKeySchema),
});
const specialistRowSchema = z.object({ key: planKeySchema, definition: specialistInputSchema });
type PlanRow = z.infer<typeof planRowSchema>;
type TaskRow = z.infer<typeof taskRowSchema>;
type Specialist = z.infer<typeof specialistInputSchema>;
const digest = (value: unknown) => createHash('sha256').update(canonicalJson(value)).digest('hex');
export const toNode = (task: TaskRow): PlanNode => ({
  key: task.key,
  parent: task.parent,
  position: task.position,
  kind: task.kind,
  order: task.order,
  dependsOn: task.dependsOn,
  state: task.state,
  assignee: task.coordinator
    ? { kind: 'coordinator' }
    : task.agentId
      ? { kind: 'agent', agentId: task.agentId }
      : task.specialist
        ? { kind: 'specialist', specialist: task.specialist }
        : null,
  title: task.title,
  brief: task.brief,
  criteria: task.criteria,
  specs: task.specs,
  reason: task.reason,
});

function evidenceUnreadable(error: unknown) {
  if (error instanceof SourceAuthorizationUnavailable) return false;
  return error instanceof AccessDenied || (error instanceof PlanGraphError && error.code === 'planning-evidence');
}

function withoutHiddenEvidence(
  plan: PlanRow,
  tasks: readonly TaskRow[],
  hiddenChecks: ReadonlySet<string>,
  hiddenReports: ReadonlySet<string>,
) {
  if (!hiddenChecks.size && !hiddenReports.size) return { plan, tasks };
  const checks = plan.planning?.prerequisites ?? [];
  const held = checks.filter(check => hiddenChecks.has(check.key)).flatMap(check => check.tasks);
  const derived = new Set([...held, ...tasksAwaiting(tasks.map(toNode), [...held, ...hiddenReports])]);
  return {
    plan: plan.planning
      ? {
          ...plan,
          planning: {
            ...plan.planning,
            prerequisites: checks.map(check => {
              if (!hiddenChecks.has(check.key)) return check;
              const { reason: _reason, ...rest } = check;
              return { ...rest, evidence: [] };
            }),
          },
        }
      : plan,
    tasks: tasks.map(task =>
      hiddenReports.has(task.key) || (task.state === 'blocked' && derived.has(task.key))
        ? { ...task, reason: null }
        : task,
    ),
  };
}

export async function loadTasks(tx: AgentTransaction & { commonVersion?: number }, planId: string) {
  const hasSpecs = (tx.commonVersion ?? 0) >= planTaskSpecsVersion;
  return z.array(taskRowSchema).parse(
    (
      await tx.client.query(
        `SELECT t.id, t.key, t.parent_key AS parent, t.position, t.kind, t.order_mode AS "order", t.title, t.brief, t.criteria,
      ${hasSpecs ? 't.specs' : `'[]'::jsonb AS specs`},
      t.agent_id AS "agentId", t.coordinator, t.specialist_key AS specialist, t.state, t.reason,
      COALESCE((SELECT array_agg(d.depends_on_key ORDER BY d.depends_on_key) FROM ${relation(tx, 'tf_agent_plan_dependencies')} d WHERE d.plan_id=t.plan_id AND d.task_key=t.key), '{}') AS "dependsOn",
      (SELECT f.definition->>'name' FROM ${relation(tx, 'tf_agent_activations')} a JOIN ${relation(tx, 'tf_agent_definitions')} f ON f.agent_id=a.agent_id AND f.revision=a.definition_revision
        WHERE a.agent_id=t.agent_id AND a.revoked_at IS NULL ORDER BY a.activated_at DESC NULLS LAST, a.id DESC LIMIT 1) AS "agentName"
    FROM ${relation(tx, 'tf_agent_plan_tasks')} t WHERE t.plan_id=$1 ORDER BY t.parent_key NULLS FIRST, t.position, t.key`,
        [planId],
      )
    ).rows,
  );
}
export async function notifyPlanChange(
  tx: AgentTransaction,
  workspaceId: string,
  plan: { id: string; chatId: string },
) {
  await notifyConversationChange(tx, { workspaceId, conversationId: plan.chatId, planId: plan.id });
}
export async function wakePlanWait(tx: AgentTransaction, plan: { id: string; chatId: string }) {
  await tx.client.query(
    `WITH resumed AS (
    UPDATE ${relation(tx, 'tf_conversation_turns')} t SET status='queued',generation=generation+1,error_code=NULL,retry_at=NULL
    WHERE t.conversation_id=$1 AND t.status='waiting' AND t.error_code='plan-worker-waiting'
      AND (t.plan_id=$2 OR t.id=(SELECT source_turn_id FROM ${relation(tx, 'tf_agent_plans')} WHERE id=$2)
        OR EXISTS (SELECT 1 FROM ${relation(tx, 'tf_agent_plan_attempts')} a WHERE a.plan_id=$2 AND a.turn_id=t.id))
    RETURNING id,conversation_id,generation)
    INSERT INTO ${relation(tx, 'tf_conversation_outbox')} (turn_id,conversation_id,generation)
    SELECT id,conversation_id,generation FROM resumed`,
    [plan.chatId, plan.id],
  );
}
export type PlanChat = { chatId: string } | { table: string } | { google: string } | { atlassian: string };
export async function activeChatPlans(
  runtime: AgentStorage,
  workspaceId: string,
  chat: PlanChat,
  { idle = false }: { idle?: boolean } = {},
) {
  const id = uuidSchema.parse(Object.values(chat)[0]);
  return runtime.transaction(uuidSchema.parse(workspaceId), commonCompatibility, async tx =>
    tx.commonVersion < planCompatibility.minimum
      ? []
      : z
          .array(z.object({ id: uuidSchema }))
          .parse(
            (
              await tx.client.query(
                `SELECT plan.id FROM ${relation(tx, 'tf_agent_plans')} plan WHERE plan.conversation_id=${
                  'chatId' in chat
                    ? '$1'
                    : 'table' in chat
                      ? `(SELECT conversation_id FROM ${relation(tx, 'tf_table_proposals')} WHERE id=$1)`
                      : `(SELECT c.conversation_id FROM ${relation(tx, 'google' in chat ? 'tf_google_proposals' : 'tf_atlassian_proposals')} p
                        JOIN ${relation(tx, 'tf_conversation_tool_calls')} c ON c.id=p.command_id WHERE p.id=$1)`
                } AND plan.lifecycle='active' AND NOT ($2 AND EXISTS (SELECT 1 FROM ${relation(tx, 'tf_conversation_turns')} t
                  WHERE t.conversation_id=plan.conversation_id AND t.status IN ('queued','processing','waiting','reconciling')))
                ORDER BY plan.id`,
                [id, idle],
              )
            ).rows,
          )
          .map(plan => plan.id),
  );
}
export const ownerEndedPause = { op: 'lifecycle', to: 'paused', reason: 'progress', cause: 'owner-ended' } as const;
export async function resumeOwnerEndedPlans(
  tx: AgentTransaction & { commonVersion: number },
  retry: { workspaceId: string; conversationId: string; turnId: string; actor: HumanActor },
) {
  if (tx.commonVersion < planCompatibility.minimum) return;
  const plans = z.array(z.object({ id: uuidSchema, version: z.number().int() })).parse(
    (
      await tx.client.query(
        `SELECT p.id,p.version FROM ${relation(tx, 'tf_agent_plans')} p
      WHERE p.conversation_id=$1 AND p.lifecycle='paused' AND p.planning IS NOT NULL
        AND p.starter_user_id=$3 AND p.starter_membership_id=$4
        AND (p.source_turn_id=$2 OR EXISTS (SELECT 1 FROM ${relation(tx, 'tf_conversation_turns')} t WHERE t.id=$2 AND t.plan_id=p.id)
          OR EXISTS (SELECT 1 FROM ${relation(tx, 'tf_agent_plan_attempts')} a WHERE a.plan_id=p.id AND a.turn_id=$2))
        AND (SELECT change->>'cause' FROM ${relation(tx, 'tf_agent_plan_events')} e, jsonb_array_elements(e.changes) change
          WHERE e.plan_id=p.id AND change->>'op'='lifecycle' ORDER BY e.version DESC LIMIT 1)=$5
      ORDER BY p.id FOR UPDATE OF p`,
        [retry.conversationId, retry.turnId, retry.actor.userId, retry.actor.membershipId, ownerEndedPause.cause],
      )
    ).rows,
  );
  for (const plan of plans) {
    const version = plan.version + 1;
    await tx.client.query(
      `UPDATE ${relation(tx, 'tf_agent_plans')} SET lifecycle='active',version=$2,updated_at=clock_timestamp() WHERE id=$1`,
      [plan.id, version],
    );
    await tx.client.query(
      `INSERT INTO ${relation(tx, 'tf_agent_plan_events')} (plan_id,version,actor,kind,changes) VALUES ($1,$2,'runtime','advanced',$3)`,
      [plan.id, version, JSON.stringify([{ op: 'lifecycle', to: 'active', cause: 'owner-retried' }])],
    );
    await notifyPlanChange(tx, retry.workspaceId, { id: plan.id, chatId: retry.conversationId });
  }
}
export async function pausePlanWork(tx: AgentTransaction, planId: string, nodes: PlanNode[]) {
  const cancelled = z.array(z.object({ key: planKeySchema, coordinator: z.boolean() })).parse(
    (
      await tx.client.query(
        `UPDATE ${relation(tx, 'tf_agent_plan_attempts')} SET status='cancelled',lease_until=NULL,settled_at=clock_timestamp()
    WHERE plan_id=$1 AND settled_at IS NULL AND (specialist_key IS NOT NULL OR coordinator) RETURNING task_key AS key,coordinator`,
        [planId],
      )
    ).rows,
  );
  for (const item of cancelled) {
    const node = nodes.find(node => node.key === item.key);
    if (node?.state !== 'running') continue;
    node.state = item.coordinator ? 'verifying' : 'pending';
    node.reason = item.coordinator
      ? 'Check the existing actions before resuming; the previous claim was stopped.'
      : null;
  }
}
async function stopAttempts(
  tx: AgentTransaction,
  plan: { id: string; starterMembershipId: string },
  skipped?: readonly string[],
) {
  const saved = z
    .array(z.object({ taskId: uuidSchema.nullable() }))
    .parse(
      (
        await tx.client.query(
          `WITH cancelled AS (
      UPDATE ${relation(tx, 'tf_agent_plan_attempts')} SET status=CASE WHEN coordinator AND $3::text[] IS NOT NULL THEN 'yielded' ELSE 'cancelled' END,
        lease_until=NULL, settled_at=clock_timestamp()
      WHERE plan_id=$1 AND settled_at IS NULL AND ($3::text[] IS NULL OR task_key=ANY($3)) RETURNING id, agent_task_id, specialist_key, coordinator)
    SELECT COALESCE(c.agent_task_id, (r.receipt->>'id')::uuid) AS "taskId" FROM cancelled c
    LEFT JOIN ${relation(tx, 'tf_agent_task_commands')} r ON c.agent_task_id IS NULL AND c.specialist_key IS NULL AND NOT c.coordinator AND r.membership_id=$2 AND r.request_id=c.id`,
          [plan.id, plan.starterMembershipId, skipped ?? null],
        )
      ).rows,
    )
    .flatMap(row => (row.taskId ? [row.taskId] : []));
  if (!saved.length) return;
  const paused = await tx.client.query(
    `UPDATE ${relation(tx, 'tf_agent_tasks')} SET status='paused',pause_reason='plan' WHERE id=ANY($1::uuid[]) AND status<>'completed' AND status IS DISTINCT FROM 'paused'`,
    [saved],
  );
  taskTransition(tx, 'paused', paused.rowCount);
}
export async function persist(
  tx: AgentTransaction & { commonVersion?: number },
  planId: string,
  version: number,
  before: ReadonlyMap<string, PlanNode>,
  after: readonly PlanNode[],
) {
  const hasSpecs = (tx.commonVersion ?? 0) >= planTaskSpecsVersion;
  const changes: unknown[] = [];
  for (const node of after) {
    const agentId = node.assignee?.kind === 'agent' ? node.assignee.agentId : null;
    const specialist = node.assignee?.kind === 'specialist' ? node.assignee.specialist : null;
    const coordinator = node.assignee?.kind === 'coordinator';
    const prior = before.get(node.key);
    if (!prior) {
      await tx.client.query(
        hasSpecs
          ? `INSERT INTO ${relation(tx, 'tf_agent_plan_tasks')} (id,plan_id,key,parent_key,position,kind,order_mode,title,brief,criteria,agent_id,specialist_key,state,reason,created_version,coordinator,specs)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17)`
          : `INSERT INTO ${relation(tx, 'tf_agent_plan_tasks')} (id,plan_id,key,parent_key,position,kind,order_mode,title,brief,criteria,agent_id,specialist_key,state,reason,created_version,coordinator)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`,
        [
          randomUUID(),
          planId,
          node.key,
          node.parent,
          node.position,
          node.kind,
          node.order,
          node.title,
          node.brief ?? '',
          JSON.stringify(node.criteria ?? []),
          agentId,
          specialist,
          node.kind === 'group' ? 'pending' : node.state,
          node.reason ?? null,
          version,
          coordinator,
          ...(hasSpecs ? [JSON.stringify(node.specs ?? [])] : []),
        ],
      );
      changes.push({ op: 'add', key: node.key, state: node.state });
    } else if (
      prior.title !== node.title ||
      prior.brief !== node.brief ||
      canonicalJson(prior.criteria) !== canonicalJson(node.criteria) ||
      canonicalJson(prior.specs ?? []) !== canonicalJson(node.specs ?? []) ||
      canonicalJson(prior.assignee) !== canonicalJson(node.assignee) ||
      (node.kind === 'work' && prior.state !== node.state) ||
      (prior.reason ?? null) !== (node.reason ?? null)
    ) {
      await tx.client.query(
        hasSpecs
          ? `UPDATE ${relation(tx, 'tf_agent_plan_tasks')} SET title=$3,brief=$4,criteria=$5,agent_id=$6,specialist_key=$7,state=$8,reason=$9,coordinator=$10,specs=$11,updated_at=clock_timestamp() WHERE plan_id=$1 AND key=$2`
          : `UPDATE ${relation(tx, 'tf_agent_plan_tasks')} SET title=$3,brief=$4,criteria=$5,agent_id=$6,specialist_key=$7,state=$8,reason=$9,coordinator=$10,updated_at=clock_timestamp() WHERE plan_id=$1 AND key=$2`,
        [
          planId,
          node.key,
          node.title,
          node.brief ?? '',
          JSON.stringify(node.criteria ?? []),
          agentId,
          specialist,
          node.kind === 'group' ? 'pending' : node.state,
          node.reason ?? null,
          coordinator,
          ...(hasSpecs ? [JSON.stringify(node.specs ?? [])] : []),
        ],
      );
      changes.push({
        op: 'change',
        key: node.key,
        ...(prior.state !== node.state && node.kind === 'work' ? { from: prior.state, to: node.state } : {}),
      });
    }
    const old = new Set(prior?.dependsOn ?? []),
      next = new Set(node.dependsOn);
    for (const target of next)
      if (!old.has(target))
        await tx.client.query(
          `INSERT INTO ${relation(tx, 'tf_agent_plan_dependencies')} (plan_id,task_key,depends_on_key) VALUES ($1,$2,$3)`,
          [planId, node.key, target],
        );
    for (const target of old)
      if (!next.has(target))
        await tx.client.query(
          `DELETE FROM ${relation(tx, 'tf_agent_plan_dependencies')} WHERE plan_id=$1 AND task_key=$2 AND depends_on_key=$3`,
          [planId, node.key, target],
        );
  }
  return changes;
}
function changeKind(
  actor: PlanActor,
  lifecycle: PlanRow['lifecycle'],
  before: readonly PlanNode[],
  command: { specialists: readonly unknown[]; document?: unknown; mutations: readonly PlanMutation[] },
  previous: PlanSpecification | undefined,
  next: PlanSpecification | undefined,
): 'starter' | 'runtime' {
  if (actor.kind === 'worker') return 'runtime';
  if (lifecycle === 'draft' || command.specialists.length || command.document !== undefined) return 'starter';
  const added = new Set(command.mutations.flatMap(mutation => (mutation.op === 'add' ? [mutation.task.key] : [])));
  const planning = planningChange(previous, next, added);
  if (planning === 'starter') return 'starter';
  if (!command.mutations.length) return 'runtime';
  const failed = new Set(before.filter(node => node.kind === 'work' && node.state === 'failed').map(node => node.key));
  if (!failed.size) return 'starter';
  return command.mutations.every(
    mutation =>
      mutation.op === 'add' ||
      (mutation.op === 'retry' && failed.has(mutation.key)) ||
      (mutation.op === 'depend' && (added.has(mutation.key) || added.has(mutation.on))),
  )
    ? 'runtime'
    : 'starter';
}

function planningChange(
  previous: PlanSpecification | undefined,
  next: PlanSpecification | undefined,
  added: ReadonlySet<string>,
): 'runtime' | 'starter' {
  if (!previous || !next) return previous === next ? 'runtime' : 'starter';
  const structure = (check: PlanSpecification['prerequisites'][number]) =>
    canonicalJson({ key: check.key, title: check.title, tasks: check.tasks, optional: check.optional ?? false });
  if (
    previous.verificationTask !== next.verificationTask ||
    previous.prerequisites.length !== next.prerequisites.length ||
    previous.requirements.length !== next.requirements.length ||
    previous.prerequisites.some((check, index) => structure(check) !== structure(next.prerequisites[index]!))
  )
    return 'starter';
  return previous.requirements.every((requirement, index) => {
    const updated = next.requirements[index]!;
    return (
      updated.key === requirement.key &&
      updated.description === requirement.description &&
      requirement.tasks.every(task => updated.tasks.includes(task)) &&
      updated.tasks.every(task => requirement.tasks.includes(task) || added.has(task))
    );
  })
    ? 'runtime'
    : 'starter';
}
export async function loadSpecialists(tx: AgentTransaction, planId: string) {
  return z
    .array(specialistRowSchema)
    .parse(
      (
        await tx.client.query(
          `SELECT key, definition FROM ${relation(tx, 'tf_agent_plan_specialists')} WHERE plan_id=$1 ORDER BY key`,
          [planId],
        )
      ).rows,
    )
    .map(row => row.definition);
}
export async function contentDigest(tx: PlanTransaction, planId: string) {
  const plan = planRowSchema.parse(
    (await tx.client.query(`SELECT ${planColumns(tx)} FROM ${relation(tx, 'tf_agent_plans')} WHERE id=$1`, [planId]))
      .rows[0],
  );
  const tasks = await loadTasks(tx, planId);
  const specialists = await loadSpecialists(tx, planId);
  const names = new Map(specialists.map(item => [item.key, item.name]));
  const snapshot = {
    title: plan.title,
    brief: plan.brief,
    requirements: plan.planning?.requirements ?? [],
    prerequisites: (plan.planning?.prerequisites ?? []).map(({ key, title, status, reason, optional, tasks }) => ({
      key,
      title,
      status,
      reason: reason ?? null,
      optional: optional ?? false,
      tasks,
    })),
    verificationTask: plan.planning?.verificationTask ?? null,
    tasks: tasks.map(task => ({
      key: task.key,
      parent: task.parent,
      position: task.position,
      kind: task.kind,
      order: task.order,
      title: task.title,
      brief: task.brief,
      criteria: task.criteria,
      ...(task.specs.length ? { specs: task.specs } : {}),
      dependsOn: task.dependsOn,
      assignee: task.coordinator
        ? 'Main agent'
        : task.agentId
          ? (task.agentName ?? 'Saved agent')
          : task.specialist
            ? (names.get(task.specialist) ?? task.specialist)
            : null,
    })),
    specialists: specialists.map(({ key, name, role }) => ({ key, name, role })),
    budget: plan.budget,
    document: plan.document,
  };
  return { snapshot, digest: digest(snapshot), revision: plan.contentRevision };
}
export async function currentRevision(tx: PlanTransaction, planId: string, membershipId: string | null = null) {
  const content = await contentDigest(tx, planId);
  const stored = (
    await tx.client.query(
      `SELECT digest FROM ${relation(tx, 'tf_agent_plan_revisions')} WHERE plan_id=$1 AND revision=$2`,
      [planId, content.revision],
    )
  ).rows[0]?.digest;
  if (typeof stored === 'string') return stored;
  await tx.client.query(
    `INSERT INTO ${relation(tx, 'tf_agent_plan_revisions')} (plan_id,revision,snapshot,digest,change_kind,created_by_membership_id) VALUES ($1,$2,$3,$4,'starter',$5)`,
    [planId, content.revision, content.snapshot, content.digest, membershipId],
  );
  return content.digest;
}
async function evidenceReadable(
  tx: PlanTransaction,
  actor: HumanActor,
  plan: PlanRow,
  evidence: z.infer<typeof planReportSchema>['checks'][number]['evidence'],
) {
  try {
    await requirePlanEvidence(tx, actor, plan, evidence, false);
    return true;
  } catch (error) {
    if (evidenceUnreadable(error)) return false;
    throw error;
  }
}
export async function requireDocumentSources(tx: PlanTransaction, actor: HumanActor, planId: string) {
  const plan = planRowSchema.parse(
    (await tx.client.query(`SELECT ${planColumns(tx)} FROM ${relation(tx, 'tf_agent_plans')} WHERE id=$1`, [planId]))
      .rows[0],
  );
  for (const check of plan.planning?.prerequisites ?? [])
    if (!(await evidenceReadable(tx, actor, plan, check.evidence))) throw new AccessDenied();
}
export async function documentRenderState(tx: PlanTransaction, planId: string): Promise<PlanDocumentRender | null> {
  if (tx.commonVersion < planDocumentsVersion) return null;
  const row = z
    .object({
      currentRevision: z.number().int().positive(),
      fileId: uuidSchema.nullable(),
      fileDetached: z.boolean(),
      revision: z.number().int().positive().nullable(),
      status: z.string().nullable(),
      error: z.string().nullable(),
      pageRevision: z.number().int().positive().nullable(),
      fileVersion: z.number().int().positive().nullable(),
      fileCurrent: z.boolean(),
      saving: z.boolean(),
      pdfError: z.string().nullable(),
    })
    .optional()
    .parse(
      (
        await tx.client.query(
          `SELECT p.content_revision AS "currentRevision", p.document_file_id AS "fileId",
            (p.document_file_detached OR (p.document_file_id IS NOT NULL AND f.id IS NULL)) AS "fileDetached",
            latest.revision, latest.status, latest.error,
            (SELECT max(h.revision) FROM ${relation(tx, 'tf_agent_plan_documents')} h WHERE h.plan_id=p.id AND h.html_object_key IS NOT NULL AND h.revision<=p.content_revision) AS "pageRevision",
            (SELECT v.pdf_file_version FROM ${relation(tx, 'tf_agent_plan_documents')} v WHERE v.plan_id=p.id AND v.pdf_file_id=p.document_file_id
              ORDER BY v.revision DESC, v.generation DESC LIMIT 1) AS "fileVersion",
            EXISTS (SELECT 1 FROM ${relation(tx, 'tf_agent_plan_documents')} c WHERE c.plan_id=p.id AND c.pdf_file_id=p.document_file_id
              AND c.revision=p.content_revision
              AND c.generation=(SELECT count(*) FROM ${relation(tx, 'tf_agent_plan_approvals')} a WHERE a.plan_id=p.id)) AS "fileCurrent",
            ${
              tx.commonVersion >= planPdfRequestsVersion
                ? 'p.document_pdf_request IS NOT NULL AS saving, p.document_pdf_error AS "pdfError"'
                : 'false AS saving, NULL::text AS "pdfError"'
            }
          FROM ${relation(tx, 'tf_agent_plans')} p
          LEFT JOIN ${relation(tx, 'tf_files')} f ON f.id=p.document_file_id AND f.ready AND f.trashed_at IS NULL AND f.deleting_at IS NULL
          LEFT JOIN LATERAL (SELECT d.revision, d.status, d.error FROM ${relation(tx, 'tf_agent_plan_documents')} d
            WHERE d.plan_id=p.id ORDER BY d.revision DESC, d.generation DESC LIMIT 1) latest ON true
          WHERE p.id=$1`,
          [planId],
        )
      ).rows[0],
    );
  if (!row || row.revision === null) return null;
  const current = row.revision === row.currentRevision;
  return planDocumentRenderSchema.parse({
    revision: row.currentRevision,
    status: current ? row.status : 'pending',
    error: current ? row.error : null,
    pageRevision: row.pageRevision,
    fileId: row.fileDetached ? null : row.fileId,
    fileVersion: row.fileDetached || !row.fileId ? null : row.fileVersion,
    fileDetached: row.fileDetached,
    fileCurrent: row.fileCurrent,
    pdfStatus: row.saving ? 'saving' : row.pdfError ? 'failed' : 'idle',
    pdfError: row.pdfError,
  });
}
export function createAgentPlans(
  runtime: AgentStorage,
  options: {
    names?: (userIds: string[]) => Promise<ReadonlyMap<string, string>>;
  } = {},
) {
  async function transaction<T>(
    workspaceId: string,
    user: string,
    operation: (tx: AgentTransaction & { commonVersion: number }, actor: HumanActor) => Promise<T>,
    compatibility: { minimum: number; maximum: number } = planCompatibility,
  ) {
    return runtime.transaction(uuidSchema.parse(workspaceId), compatibility, async tx => {
      return operation(tx, await lockAndResolveHuman(tx, user));
    });
  }
  async function requireChat(tx: AgentTransaction, actor: HumanActor, chatId: string, rule: ChatAccessRule) {
    const chat = z
      .object({ owner: z.boolean(), projectId: uuidSchema.nullable() })
      .optional()
      .parse(
        (
          await tx.client.query(
            `SELECT (owner_user_id=$2 AND owner_membership_id=$3) AS owner, project_id AS "projectId"
      FROM ${relation(tx, 'tf_conversations')} WHERE id=$1 AND kind='private' AND deleted_at IS NULL ${rule === 'turn' ? 'FOR UPDATE' : ''}`,
            [uuidSchema.parse(chatId), actor.userId, actor.membershipId],
          )
        ).rows[0],
      );
    if (!chat) throw new AccessDenied();
    await authorizeChat(tx, actor, chat, rule);
  }
  async function loadPlan(tx: PlanTransaction, actor: HumanActor, planId: string, lock: boolean) {
    const plan = planRowSchema
      .optional()
      .parse(
        (
          await tx.client.query(`SELECT ${planColumns(tx)} FROM ${relation(tx, 'tf_agent_plans')} WHERE id=$1`, [
            uuidSchema.parse(planId),
          ])
        ).rows[0],
      );
    if (!plan) throw new AccessDenied();
    await requireChat(tx, actor, plan.chatId, lock ? 'turn' : 'read');
    return lock
      ? planRowSchema.parse(
          (
            await tx.client.query(
              `SELECT ${planColumns(tx)} FROM ${relation(tx, 'tf_agent_plans')} WHERE id=$1 FOR UPDATE`,
              [planId],
            )
          ).rows[0],
        )
      : plan;
  }
  function requireStarter(plan: PlanRow, actor: HumanActor) {
    if (plan.starterUserId !== actor.userId || plan.starterMembershipId !== actor.membershipId)
      throw new AgentPlanError('not-starter');
  }
  async function requireAssignable(tx: AgentTransaction, actor: HumanActor, nodes: readonly PlanNode[]) {
    const agents = new Set(nodes.flatMap(node => (node.assignee?.kind === 'agent' ? [node.assignee.agentId] : [])));
    for (const agentId of agents) await requireTaskInvocation(tx, actor, agentId);
  }
  async function insertSpecialists(
    tx: AgentTransaction,
    planId: string,
    version: number,
    specialists: readonly Specialist[],
  ) {
    for (const specialist of specialists) {
      if (specialist.modelFamilyId && !(await stepFamilyAvailable(tx, specialist.modelFamilyId)))
        throw new PlanGraphError('model-unavailable', specialist.key);
      await tx.client.query(
        `INSERT INTO ${relation(tx, 'tf_agent_plan_specialists')} (plan_id,key,definition,created_version) VALUES ($1,$2,$3,$4)`,
        [planId, specialist.key, specialist, version],
      );
    }
  }
  async function event(
    tx: AgentTransaction,
    planId: string,
    version: number,
    actor: PlanActor,
    kind: 'created' | 'updated',
    changes: unknown[],
  ) {
    await tx.client.query(
      `INSERT INTO ${relation(tx, 'tf_agent_plan_events')} (plan_id,version,actor,kind,changes) VALUES ($1,$2,$3,$4,$5)`,
      [
        planId,
        version,
        actor.kind === 'coordinator' ? 'coordinator' : `worker:${actor.task}`,
        kind,
        JSON.stringify(changes),
      ],
    );
  }
  async function isStarterTurn(
    tx: AgentTransaction,
    plan: { chatId: string; starterMembershipId: string },
    turnId: string,
  ) {
    return Boolean(
      (
        await tx.client.query(
          `SELECT 1 FROM ${relation(tx, 'tf_conversation_turns')} t
          JOIN ${relation(tx, 'tf_conversation_messages')} m ON m.id=t.source_message_id AND m.conversation_id=t.conversation_id
          WHERE t.id=$1 AND t.conversation_id=$2 AND m.membership_id=$3 AND m.author_kind='human'`,
          [uuidSchema.parse(turnId), plan.chatId, plan.starterMembershipId],
        )
      ).rowCount,
    );
  }
  async function pauseReason(tx: AgentTransaction, plan: PlanRow) {
    if (plan.lifecycle !== 'paused') return null;
    const reason = (
      await tx.client.query(
        `SELECT change->>'reason' AS reason FROM ${relation(tx, 'tf_agent_plan_events')} e, jsonb_array_elements(e.changes) change
      WHERE e.plan_id=$1 AND change->>'op'='lifecycle' AND change->>'to'='paused' ORDER BY e.version DESC LIMIT 1`,
        [plan.id],
      )
    ).rows[0]?.reason;
    return planPauseSchema.catch('starter').parse(reason);
  }
  async function recordRevision(
    tx: PlanTransaction,
    planId: string,
    previous: string,
    changeKind: 'starter' | 'runtime',
    membershipId: string,
  ) {
    const content = await contentDigest(tx, planId);
    if (content.digest === previous) return null;
    const revision = content.revision + 1;
    await tx.client.query(
      `INSERT INTO ${relation(tx, 'tf_agent_plan_revisions')} (plan_id,revision,snapshot,digest,change_kind,created_by_membership_id) VALUES ($1,$2,$3,$4,$5,$6)`,
      [planId, revision, content.snapshot, content.digest, changeKind, membershipId],
    );
    await tx.client.query(`UPDATE ${relation(tx, 'tf_agent_plans')} SET content_revision=$2 WHERE id=$1`, [
      planId,
      revision,
    ]);
    return revision;
  }
  async function approvalState(tx: PlanTransaction, plan: PlanRow) {
    const autoReview = await isAutoMode(tx);
    if (tx.commonVersion < planApprovalVersion) return { approval: null, changesSinceApproval: [], autoReview };
    const approval = z
      .object({
        revision: z.number().int().positive(),
        approvedByMembershipId: uuidSchema,
        approvedAt: z.string(),
        timeZone: z.string(),
      })
      .optional()
      .parse(
        (
          await tx.client.query(
            `SELECT revision, approved_by_membership_id AS "approvedByMembershipId", to_json(approved_at)#>>'{}' AS "approvedAt", time_zone AS "timeZone"
        FROM ${relation(tx, 'tf_agent_plan_approvals')} WHERE plan_id=$1 ORDER BY approved_at DESC, revision DESC LIMIT 1`,
            [plan.id],
          )
        ).rows[0],
      );
    if (!approval) return { approval: null, changesSinceApproval: [], autoReview };
    const changesSinceApproval = z
      .array(
        z.object({
          revision: z.number().int().positive(),
          changeKind: z.enum(['starter', 'runtime']),
          createdAt: z.string(),
        }),
      )
      .parse(
        (
          await tx.client.query(
            `SELECT revision, change_kind AS "changeKind", to_json(created_at)#>>'{}' AS "createdAt" FROM ${relation(tx, 'tf_agent_plan_revisions')}
        WHERE plan_id=$1 AND revision>$2 ORDER BY revision LIMIT 20`,
            [plan.id, approval.revision],
          )
        ).rows,
      );
    return { approval: { ...approval, approvedBy: null }, changesSinceApproval, autoReview };
  }
  async function waitingTasks(tx: AgentTransaction, plan: PlanRow, actor: HumanActor) {
    if (plan.starterUserId !== actor.userId || plan.starterMembershipId !== actor.membershipId)
      return new Map<string, string>();
    const rows = z.array(z.object({ key: planKeySchema, taskId: uuidSchema })).parse(
      (
        await tx.client.query(
          `SELECT task_key AS key, agent_task_id AS "taskId" FROM ${relation(tx, 'tf_agent_plan_attempts')}
      WHERE plan_id=$1 AND settled_at IS NULL AND status IN ('waiting-input','waiting-approval') AND agent_task_id IS NOT NULL`,
          [plan.id],
        )
      ).rows,
    );
    return new Map(rows.map(row => [row.key, row.taskId]));
  }
  function view(
    plan: PlanRow,
    tasks: readonly TaskRow[],
    specialists: readonly Specialist[],
    actor: HumanActor,
    paused: z.infer<typeof planPauseSchema> | null = null,
    waiting: ReadonlyMap<string, string> = new Map(),
    approval: Awaited<ReturnType<typeof approvalState>> = {
      approval: null,
      changesSinceApproval: [],
      autoReview: false,
    },
    documentRender: PlanDocumentRender | null = null,
  ): PlanView {
    const pause = approval.autoReview && paused === 'awaiting-approval' ? 'starter' : paused;
    const nodes = applyPlanningPrerequisites(tasks.map(toNode), plan.planning ?? undefined);
    const summary = summarizePlan(nodes, plan.planning ?? undefined);
    const names = new Map(specialists.map(item => [item.key, item.name]));
    const blockReasons = new Map(nodes.map(node => [node.key, node.reason || null]));
    for (const [key, reason] of missingBlockReasons(nodes, plan.planning ?? undefined)) blockReasons.set(key, reason);
    return planViewSchema.parse({
      id: plan.id,
      chatId: plan.chatId,
      title: plan.title,
      brief: plan.brief,
      lifecycle: plan.lifecycle,
      version: plan.version,
      planning: plan.planning,
      canControl: plan.starterUserId === actor.userId && plan.starterMembershipId === actor.membershipId,
      createdAt: plan.createdAt,
      updatedAt: plan.updatedAt,
      counts: summary.counts,
      outcome: summary.outcome,
      pause,
      budget: plan.budget,
      contentRevision: plan.contentRevision,
      document: plan.document,
      approval: approval.approval,
      awaitingApproval: pause === 'awaiting-approval',
      autoReview: approval.autoReview,
      changesSinceApproval: approval.changesSinceApproval,
      documentRender,
      specialists: specialists.map(({ key, name, role }) => ({ key, name, role })),
      tasks: tasks.map(task => ({
        id: task.id,
        key: task.key,
        parent: task.parent,
        position: task.position,
        kind: task.kind,
        order: task.order,
        title: task.title,
        brief: task.brief,
        criteria: task.criteria,
        specs: task.specs,
        dependsOn: task.dependsOn,
        state: task.state,
        reason: task.state === 'blocked' && !task.reason ? (blockReasons.get(task.key) ?? null) : task.reason,
        assignee: task.coordinator
          ? { kind: 'coordinator' }
          : task.agentId
            ? { kind: 'agent', agentId: task.agentId, name: task.agentName }
            : task.specialist
              ? { kind: 'specialist', specialist: task.specialist, name: names.get(task.specialist) ?? task.specialist }
              : null,
        summary: summary.groups.get(task.key) ?? null,
        waitingTaskId:
          task.kind === 'work' && (task.state === 'waiting-input' || task.state === 'waiting-approval')
            ? (waiting.get(task.key) ?? null)
            : null,
      })),
    });
  }

  async function load(workspaceId: string, user: string, planId: string, hideUnreadable: boolean) {
    let approverUserId: string | undefined;
    const projection = await deferRemoteSourceChecks(() =>
      transaction(workspaceId, user, async (tx, actor) => {
        const plan = await loadPlan(tx, actor, planId, false);
        const readable = async (evidence: z.infer<typeof planReportSchema>['checks'][number]['evidence']) => {
          if (hideUnreadable) return evidenceReadable(tx, actor, plan, evidence);
          await requirePlanEvidence(tx, actor, plan, evidence, false);
          return true;
        };
        const hiddenChecks = new Set<string>();
        for (const check of plan.planning?.prerequisites ?? [])
          if (!(await readable(check.evidence))) hiddenChecks.add(check.key);
        const reports = z.array(z.object({ key: planKeySchema, report: planReportSchema })).parse(
          (
            await tx.client.query(
              `SELECT DISTINCT ON (task_key) task_key AS key,report FROM ${relation(tx, 'tf_agent_plan_attempts')}
          WHERE plan_id=$1 AND coordinator AND report IS NOT NULL ORDER BY task_key,generation DESC`,
              [plan.id],
            )
          ).rows,
        );
        const hiddenReports = new Set<string>();
        for (const { key, report } of reports)
          if (!(await readable([...report.checks, ...report.requirements].flatMap(check => check.evidence))))
            hiddenReports.add(key);
        const shown = withoutHiddenEvidence(plan, await loadTasks(tx, plan.id), hiddenChecks, hiddenReports);
        const projection = view(
          shown.plan,
          shown.tasks,
          await loadSpecialists(tx, plan.id),
          actor,
          await pauseReason(tx, plan),
          await waitingTasks(tx, plan, actor),
          await approvalState(tx, plan),
          hiddenChecks.size ? null : await documentRenderState(tx, plan.id),
        );
        projection.hiddenChecks = [...hiddenChecks];
        const byKey = new Map(reports.map(item => [item.key, item.report]));
        for (const task of projection.tasks) {
          task.reportHidden = hiddenReports.has(task.key);
          task.report = task.reportHidden ? null : (byKey.get(task.key) ?? null);
          task.reportOutcome = byKey.get(task.key)?.outcome ?? null;
        }
        if (projection.approval && options.names)
          approverUserId = z
            .object({ userId: z.string() })
            .optional()
            .parse(
              (
                await tx.client.query(`SELECT user_id AS "userId" FROM ${relation(tx, 'tf_memberships')} WHERE id=$1`, [
                  projection.approval.approvedByMembershipId,
                ])
              ).rows[0],
            )?.userId;
        return projection;
      }),
    );
    if (projection.approval && approverUserId && options.names)
      projection.approval.approvedBy =
        (await options.names([approverUserId]).catch(() => undefined))?.get(approverUserId) ?? null;
    return projection;
  }

  return {
    async create(
      workspaceId: string,
      user: string,
      chatId: string,
      requestId: string,
      input: unknown,
      sourceTurnId: string | null = null,
    ) {
      const command = createPlanSchema.parse(input);
      return transaction(workspaceId, user, async (tx, actor) => {
        await requireChat(tx, actor, chatId, 'turn');
        const revisions = tx.commonVersion >= planApprovalVersion;
        const inputDigest = digest({ chatId, command });
        const prior = z
          .object({ input_digest: z.string(), plan_id: uuidSchema })
          .optional()
          .parse(
            (
              await tx.client.query(
                `SELECT input_digest, plan_id FROM ${relation(tx, 'tf_agent_plan_creations')} WHERE membership_id=$1 AND request_id=$2`,
                [actor.membershipId, uuidSchema.parse(requestId)],
              )
            ).rows[0],
          );
        if (prior) {
          const { execution, planning, ...legacy } = command;
          if (
            prior.input_digest !== inputDigest &&
            !(
              execution === 'execute' &&
              planning === undefined &&
              prior.input_digest === digest({ chatId, command: legacy })
            )
          )
            throw new AgentPlanError('idempotency-conflict');
          return planReceiptSchema.parse({
            id: prior.plan_id,
            version: 0,
            added: buildInitialPlan(command).added,
            yielded: false,
          });
        }
        if (
          (
            await tx.client.query(
              `SELECT 1 FROM ${relation(tx, 'tf_agent_plans')} WHERE conversation_id=$1 AND starter_membership_id=$2 AND lifecycle IN ('draft','active','paused') FOR UPDATE`,
              [chatId, actor.membershipId],
            )
          ).rowCount
        )
          throw new AgentPlanError('plan-open');
        if (command.document && !revisions) throw new AgentPlanError('document-unavailable');
        const built = buildInitialPlan({
          ...command,
          planning: recordUserAnswers(command.planning, undefined, sourceTurnId),
        });
        if (
          sourceTurnId &&
          !(await isStarterTurn(tx, { chatId, starterMembershipId: actor.membershipId }, sourceTurnId))
        )
          throw new AccessDenied();
        for (const check of command.planning?.prerequisites ?? [])
          await requirePlanEvidence(
            tx,
            actor,
            { chatId, starterMembershipId: actor.membershipId },
            check.evidence,
            check.status === 'verified',
          );
        await requireAssignable(tx, actor, built.nodes);
        const id = randomUUID();
        await tx.client.query(
          `INSERT INTO ${relation(tx, 'tf_agent_plans')} (id,conversation_id,starter_user_id,starter_membership_id,source_turn_id,title,brief,budget,execution,planning,lifecycle) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)`,
          [
            id,
            chatId,
            actor.userId,
            actor.membershipId,
            sourceTurnId,
            command.title,
            command.brief,
            command.budget,
            command.execution,
            built.planning ?? null,
            command.execution === 'plan-only' ? 'draft' : 'active',
          ],
        );
        await insertSpecialists(tx, id, 0, command.specialists);
        const changes = await persist(tx, id, 0, new Map(), built.nodes);
        if (revisions) {
          if (command.document)
            await tx.client.query(`UPDATE ${relation(tx, 'tf_agent_plans')} SET content_sections=$2 WHERE id=$1`, [
              id,
              command.document,
            ]);
          await currentRevision(tx, id, actor.membershipId);
        }
        await event(tx, id, 0, { kind: 'coordinator' }, 'created', changes);
        await tx.client.query(
          `INSERT INTO ${relation(tx, 'tf_agent_plan_creations')} (membership_id,request_id,input_digest,plan_id) VALUES ($1,$2,$3,$4)`,
          [actor.membershipId, requestId, inputDigest, id],
        );
        await notifyPlanChange(tx, workspaceId, { id, chatId });
        return planReceiptSchema.parse({ id, version: 0, added: built.added, yielded: false });
      });
    },
    async update(
      workspaceId: string,
      user: string,
      planId: string,
      requestId: string,
      input: unknown,
      planActor: PlanActor = { kind: 'coordinator' },
      sourceTurnId: string | null = null,
    ) {
      const command = updatePlanSchema.parse(input);
      return transaction(workspaceId, user, async (tx, actor) => {
        const plan = await loadPlan(tx, actor, planId, true);
        requireStarter(plan, actor);
        const revisions = tx.commonVersion >= planApprovalVersion;
        const inputDigest = digest({ planActor, command });
        const prior = z
          .object({ input_digest: z.string(), receipt: planReceiptSchema })
          .optional()
          .parse(
            (
              await tx.client.query(
                `SELECT input_digest, receipt FROM ${relation(tx, 'tf_agent_plan_commands')} WHERE plan_id=$1 AND request_id=$2`,
                [plan.id, uuidSchema.parse(requestId)],
              )
            ).rows[0],
          );
        if (prior) {
          if (prior.input_digest !== inputDigest) throw new AgentPlanError('idempotency-conflict');
          return prior.receipt;
        }
        if (plan.lifecycle !== 'draft' && plan.lifecycle !== 'active' && plan.lifecycle !== 'paused')
          throw new AgentPlanError('plan-closed');
        if (plan.version !== command.expectedVersion) throw new AgentPlanError('version-conflict');
        if (planActor.kind === 'worker' && (command.specialists.length > 0 || command.planning || command.document))
          throw new PlanGraphError('outside-scope');
        if (command.document && !revisions) throw new AgentPlanError('document-unavailable');
        let document = plan.document;
        if (command.document) {
          const merged = plan.document
            ? planDocumentSchema.safeParse(applySectionsUpdate(plan.document, command.document))
            : planDocumentSchema.safeParse(command.document);
          if (!merged.success) throw new PlanGraphError('document-summary');
          document = merged.data;
        }
        const previous = revisions ? await currentRevision(tx, plan.id) : null;
        const tasks = await loadTasks(tx, plan.id);
        const existing = await loadSpecialists(tx, plan.id);
        const keys = new Set([...existing.map(item => item.key), ...tasks.map(task => task.key)]);
        for (const specialist of command.specialists) {
          if (keys.has(specialist.key)) throw new PlanGraphError('duplicate-key', specialist.key);
          keys.add(specialist.key);
        }
        if (existing.length + command.specialists.length > planLimits.specialists)
          throw new PlanGraphError('too-many-specialists');
        const before = applyPlanningPrerequisites(tasks.map(toNode), plan.planning ?? undefined);
        const result = applyPlanMutations(before, command.mutations, {
          actor: planActor,
          specialists: new Set([...existing, ...command.specialists].map(item => item.key)),
        });
        const answering =
          command.planning && sourceTurnId && (await isStarterTurn(tx, plan, sourceTurnId)) ? sourceTurnId : null;
        const planning = command.planning
          ? recordUserAnswers(command.planning, plan.planning ?? undefined, answering)
          : (plan.planning ?? undefined);
        validatePlanning(result.nodes, planning, plan.planning ?? undefined);
        for (const check of planning?.prerequisites ?? [])
          await requirePlanEvidence(tx, actor, plan, check.evidence, check.status === 'verified');
        const nodes = applyPlanningPrerequisites(result.nodes, planning);
        for (const change of advancePlan(nodes, planning))
          Object.assign(
            nodes.find(node => node.key === change.key)!,
            { state: change.to, reason: change.reason },
          );
        await requireAssignable(
          tx,
          actor,
          nodes.filter(node =>
            command.mutations.some(
              mutation =>
                (mutation.op === 'assign' && mutation.key === node.key) ||
                (mutation.op === 'add' && mutation.task.key === node.key),
            ),
          ),
        );
        const alreadySkipped = new Set(before.filter(node => node.state === 'cancelled').map(node => node.key));
        const skipped = nodes.filter(node => node.state === 'cancelled' && !alreadySkipped.has(node.key));
        if (skipped.length)
          await stopAttempts(
            tx,
            plan,
            skipped.map(node => node.key),
          );
        const version = plan.version + 1;
        await insertSpecialists(tx, plan.id, version, command.specialists);
        const changes = await persist(tx, plan.id, version, new Map(before.map(node => [node.key, node])), nodes);
        if (command.planning)
          changes.push({
            op: 'planning',
            prerequisites: planning?.prerequisites.map(({ key, status, optional }) => ({
              key,
              status,
              ...(optional ? { optional } : {}),
            })),
          });
        await tx.client.query(
          `UPDATE ${relation(tx, 'tf_agent_plans')} SET version=$2, planning=$3, updated_at=clock_timestamp() WHERE id=$1`,
          [plan.id, version, planning ?? null],
        );
        if (command.document)
          await tx.client.query(`UPDATE ${relation(tx, 'tf_agent_plans')} SET content_sections=$2 WHERE id=$1`, [
            plan.id,
            document,
          ]);
        if (previous !== null) {
          const kind = changeKind(planActor, plan.lifecycle, before, command, plan.planning ?? undefined, planning);
          const revision = await recordRevision(tx, plan.id, previous, kind, actor.membershipId);
          if (
            revision !== null &&
            kind === 'starter' &&
            (plan.lifecycle === 'active' || plan.lifecycle === 'paused') &&
            (
              await tx.client.query(
                `SELECT 1 FROM ${relation(tx, 'tf_agent_plan_approvals')} WHERE plan_id=$1 LIMIT 1`,
                [plan.id],
              )
            ).rowCount &&
            !(await isAutoMode(tx))
          ) {
            if (plan.lifecycle === 'active') {
              const paused = nodes.map(node => ({ ...node }));
              await pausePlanWork(tx, plan.id, paused);
              changes.push(
                ...(await persist(tx, plan.id, version, new Map(nodes.map(node => [node.key, node])), paused)),
              );
              await tx.client.query(`UPDATE ${relation(tx, 'tf_agent_plans')} SET lifecycle='paused' WHERE id=$1`, [
                plan.id,
              ]);
              await wakePlanWait(tx, plan);
            }
            changes.push({ op: 'lifecycle', to: 'paused', reason: 'awaiting-approval' });
          }
        }
        await event(tx, plan.id, version, planActor, 'updated', changes);
        const receipt = planReceiptSchema.parse({ id: plan.id, version, added: result.added, yielded: result.yielded });
        await tx.client.query(
          `INSERT INTO ${relation(tx, 'tf_agent_plan_commands')} (plan_id,request_id,input_digest,receipt) VALUES ($1,$2,$3,$4)`,
          [plan.id, requestId, inputDigest, receipt],
        );
        await notifyPlanChange(tx, workspaceId, plan);
        return receipt;
      });
    },
    async control(workspaceId: string, user: string, planId: string, input: unknown, sourceTurnId?: string) {
      const { requestId, ...command } = planControlSchema.parse(input);
      return transaction(workspaceId, user, async (tx, actor) => {
        const plan = await loadPlan(tx, actor, planId, true);
        requireStarter(plan, actor);
        const inputDigest = digest({ control: command });
        const prior = z
          .object({ input_digest: z.string(), receipt: planReceiptSchema })
          .optional()
          .parse(
            (
              await tx.client.query(
                `SELECT input_digest, receipt FROM ${relation(tx, 'tf_agent_plan_commands')} WHERE plan_id=$1 AND request_id=$2`,
                [plan.id, uuidSchema.parse(requestId)],
              )
            ).rows[0],
          );
        if (prior) {
          if (prior.input_digest !== inputDigest) throw new AgentPlanError('idempotency-conflict');
          return prior.receipt;
        }
        if (plan.lifecycle !== 'draft' && plan.lifecycle !== 'active' && plan.lifecycle !== 'paused')
          throw new AgentPlanError('plan-closed');
        if (plan.version !== command.expectedVersion) throw new AgentPlanError('version-conflict');
        const revisions = tx.commonVersion >= planApprovalVersion;
        const pause = await pauseReason(tx, plan);
        const auto = await isAutoMode(tx);
        const continues =
          command.action === 'start' &&
          Boolean(sourceTurnId) &&
          plan.lifecycle === 'paused' &&
          (pause === 'progress' || (auto && pause === 'awaiting-approval'));
        const action = continues
          ? 'resume'
          : command.action !== 'approve'
            ? command.action
            : plan.lifecycle === 'draft'
              ? 'start'
              : plan.lifecycle === 'paused'
                ? 'resume'
                : 'approve';
        if (command.action === 'approve') {
          if (!revisions) throw new PlanGraphError('invalid-transition');
          if (command.contentRevision !== plan.contentRevision) throw new AgentPlanError('revision-conflict');
          if (command.budget && plan.lifecycle !== 'paused') throw new PlanGraphError('invalid-transition');
        } else if (
          !auto &&
          ((command.action === 'start' && revisions && !continues) ||
            (command.action === 'resume' && pause === 'awaiting-approval'))
        )
          throw new AgentPlanError('approval-required');
        if ((action === 'start') !== (plan.lifecycle === 'draft') && action !== 'stop')
          throw new PlanGraphError('invalid-transition');
        const previous = revisions ? await currentRevision(tx, plan.id) : null;
        if (command.action === 'approve') {
          await tx.client.query(
            `INSERT INTO ${relation(tx, 'tf_agent_plan_approvals')} (plan_id,revision,approved_by_membership_id,time_zone,request_id) VALUES ($1,$2,$3,$4,$5)`,
            [plan.id, plan.contentRevision, actor.membershipId, command.timeZone, requestId],
          );
        }
        const rows = await loadTasks(tx, plan.id);
        const before = new Map(rows.map(row => [row.key, toNode(row)]));
        const after = rows.map(row => ({ ...toNode(row) }));
        const lifecycleChanges: unknown[] = [];
        let lifecycle: PlanRow['lifecycle'] = plan.lifecycle;
        if (command.action === 'approve')
          lifecycleChanges.push({ op: 'approval', revision: plan.contentRevision, timeZone: command.timeZone });
        if (action === 'approve') {
        } else if (action === 'pause') {
          lifecycle = 'paused';
          await pausePlanWork(tx, plan.id, after);
          lifecycleChanges.push({ op: 'lifecycle', to: 'paused', reason: 'starter' });
        } else if (action === 'resume' || action === 'start') {
          lifecycle = 'active';
          await tx.client.query(
            `UPDATE ${relation(tx, 'tf_agent_plan_attempts')} SET source_check_after=NULL, sources_unavailable_since=NULL WHERE plan_id=$1 AND settled_at IS NULL AND source_check_after IS NOT NULL`,
            [plan.id],
          );
          if (action === 'start')
            await tx.client.query(`UPDATE ${relation(tx, 'tf_agent_plans')} SET execution='execute' WHERE id=$1`, [
              plan.id,
            ]);
          if ((command.action === 'resume' || command.action === 'approve') && command.budget) {
            const budget = command.budget;
            if (budget.toolCalls < plan.budget.toolCalls || budget.activeMilliseconds < plan.budget.activeMilliseconds)
              throw new AgentPlanError('budget-lowered');
            if (canonicalJson(budget) !== canonicalJson(plan.budget)) {
              await tx.client.query(`UPDATE ${relation(tx, 'tf_agent_plans')} SET budget=$2 WHERE id=$1`, [
                plan.id,
                budget,
              ]);
              lifecycleChanges.push({ op: 'budget', from: plan.budget, to: budget });
              const revision =
                previous === null ? null : await recordRevision(tx, plan.id, previous, 'starter', actor.membershipId);
              if (revision !== null)
                await tx.client.query(
                  `INSERT INTO ${relation(tx, 'tf_agent_plan_approvals')} (plan_id,revision,approved_by_membership_id,time_zone,request_id)
                  SELECT plan_id,$2,$3,time_zone,$4 FROM ${relation(tx, 'tf_agent_plan_approvals')}
                  WHERE plan_id=$1 AND revision=$5 ORDER BY approved_at DESC LIMIT 1`,
                  [plan.id, revision, actor.membershipId, randomUUID(), plan.contentRevision],
                );
            }
          }
          lifecycleChanges.push({ op: 'lifecycle', to: 'active' });
          if (plan.planning) {
            let turnId = sourceTurnId;
            if (!turnId) {
              const conversations = createConversations(boundRuntime(tx, workspaceId));
              await tx.client.query(`SELECT id FROM ${relation(tx, 'tf_conversations')} WHERE id=$1 FOR UPDATE`, [
                plan.chatId,
              ]);
              const failed = z.array(z.object({ id: uuidSchema, generation: z.number().int() })).parse(
                (
                  await tx.client.query(
                    `SELECT t.id, t.generation FROM ${relation(tx, 'tf_conversation_turns')} t
                      WHERE t.conversation_id=$1 AND t.status='failed'
                        AND (t.plan_id=$2 OR t.id=(SELECT source_turn_id FROM ${relation(tx, 'tf_agent_plans')} WHERE id=$2)
                          OR EXISTS (SELECT 1 FROM ${relation(tx, 'tf_agent_plan_attempts')} a WHERE a.plan_id=$2 AND a.turn_id=t.id)
                          OR (t.error_code='plan-budget' AND EXISTS (SELECT 1 FROM ${relation(tx, 'tf_conversation_messages')} m WHERE m.id=t.source_message_id AND m.membership_id=$3)))
                      ORDER BY t.accepted_sequence FOR UPDATE OF t`,
                    [plan.chatId, plan.id, actor.membershipId],
                  )
                ).rows,
              );
              for (const turn of failed)
                await conversations.cancel(workspaceId, user, plan.chatId, turn.id, {
                  commandId: randomUUID(),
                  expectedGeneration: turn.generation,
                });
              turnId = (
                await conversations.send(workspaceId, user, plan.chatId, {
                  commandId: requestId,
                  messageId: requestId,
                  mode: 'normal',
                  parts: [
                    {
                      kind: 'text',
                      text:
                        action === 'start'
                          ? `Start the saved plan: ${plan.title}.`
                          : `Resume the saved plan: ${plan.title}.`,
                    },
                  ],
                })
              ).turnId;
            }
            const linked = await tx.client.query(
              `UPDATE ${relation(tx, 'tf_conversation_turns')} t SET plan_id=$2
              FROM ${relation(tx, 'tf_conversation_messages')} m WHERE t.id=$1 AND t.conversation_id=$3
                AND m.id=t.source_message_id AND m.conversation_id=t.conversation_id AND m.membership_id=$4 AND m.author_kind='human' AND NOT t.planning_mode`,
              [turnId, plan.id, plan.chatId, actor.membershipId],
            );
            if (!linked.rowCount) throw new AccessDenied();
          }
        } else {
          lifecycle = 'stopped';
          await stopAttempts(tx, plan);
          for (const node of after) {
            if (
              node.kind === 'work' &&
              node.state !== 'completed' &&
              node.state !== 'failed' &&
              node.state !== 'cancelled'
            ) {
              node.state = 'cancelled';
              node.reason = stoppedReason;
            }
          }
          lifecycleChanges.push({ op: 'lifecycle', to: 'stopped' });
        }
        const version = plan.version + 1;
        const changes = [...(await persist(tx, plan.id, version, before, after)), ...lifecycleChanges];
        await tx.client.query(
          `UPDATE ${relation(tx, 'tf_agent_plans')} SET lifecycle=$2, version=$3, updated_at=clock_timestamp() WHERE id=$1`,
          [plan.id, lifecycle, version],
        );
        const interrupt = command.action === 'pause' || command.action === 'stop';
        if (interrupt) await wakePlanWait(tx, plan);
        if (interrupt && plan.planning) {
          const replies = z.array(z.object({ id: uuidSchema, generation: z.number().int() })).parse(
            (
              await tx.client.query(
                `SELECT id,generation FROM ${relation(tx, 'tf_conversation_turns')}
                 WHERE conversation_id=$1 AND status IN ('queued','processing')
                   AND (plan_id=$2 OR (plan_id IS NULL AND NOT planning_mode AND id=(
                     SELECT source_turn_id FROM ${relation(tx, 'tf_agent_plans')} WHERE id=$2 AND execution='execute'
                   )))
                 ORDER BY accepted_sequence FOR UPDATE`,
                [plan.chatId, plan.id],
              )
            ).rows,
          );
          const conversations = createConversations(boundRuntime(tx, workspaceId));
          for (const reply of replies)
            await conversations.cancel(workspaceId, user, plan.chatId, reply.id, {
              commandId: randomUUID(),
              expectedGeneration: reply.generation,
            });
        }
        await tx.client.query(
          `INSERT INTO ${relation(tx, 'tf_agent_plan_events')} (plan_id,version,actor,kind,changes) VALUES ($1,$2,'starter','controlled',$3)`,
          [plan.id, version, JSON.stringify(changes)],
        );
        const receipt = planReceiptSchema.parse({ id: plan.id, version, added: [], yielded: false });
        await tx.client.query(
          `INSERT INTO ${relation(tx, 'tf_agent_plan_commands')} (plan_id,request_id,input_digest,receipt) VALUES ($1,$2,$3,$4)`,
          [plan.id, requestId, inputDigest, receipt],
        );
        await notifyPlanChange(tx, workspaceId, plan);
        return receipt;
      });
    },
    read: (workspaceId: string, user: string, planId: string) => load(workspaceId, user, planId, false),
    readRedacted: (workspaceId: string, user: string, planId: string) => load(workspaceId, user, planId, true),
    async results(workspaceId: string, user: string, planId: string) {
      return transaction(workspaceId, user, async (tx, actor) => {
        const plan = await loadPlan(tx, actor, planId, false);
        requireStarter(plan, actor);
        const rows = z
          .array(
            z.object({
              key: planKeySchema,
              result: z.string(),
              sources: z.array(sourceDependencySchema),
              agentTaskId: uuidSchema.nullable(),
            }),
          )
          .parse(
            (
              await tx.client.query(
                `
          SELECT DISTINCT ON (task_key) task_key AS key, result, sources, agent_task_id AS "agentTaskId" FROM ${relation(tx, 'tf_agent_plan_attempts')}
          WHERE plan_id=$1 AND status='completed' AND result IS NOT NULL ORDER BY task_key, generation DESC`,
                [plan.id],
              )
            ).rows,
          );
        return rows.map(row => ({
          key: row.key,
          result: row.result,
          sources: row.agentTaskId
            ? [...row.sources, { kind: 'private-task' as const, taskId: row.agentTaskId }]
            : row.sources,
        }));
      });
    },
    async list(workspaceId: string, user: string, chatId: string) {
      return transaction(
        workspaceId,
        user,
        async (tx, actor) => {
          await requireChat(tx, actor, chatId, 'read');
          if (tx.commonVersion < planCompatibility.minimum) return [];
          const plans = z
            .array(planRowSchema)
            .parse(
              (
                await tx.client.query(
                  `SELECT ${planColumns(tx)} FROM ${relation(tx, 'tf_agent_plans')} WHERE conversation_id=$1 ORDER BY created_at DESC, id DESC LIMIT 50`,
                  [chatId],
                )
              ).rows,
            );
          const items = [];
          for (const plan of plans)
            items.push(planListItemSchema.parse(view(plan, await loadTasks(tx, plan.id), [], actor)));
          return items;
        },
        commonCompatibility,
      );
    },
  };
}
