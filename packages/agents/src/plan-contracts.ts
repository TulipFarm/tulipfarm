import { z } from 'zod';
import { uuidSchema } from '@tulipfarm/access/contracts';
import {
  planDocumentSectionsSchema,
  planDocumentSectionsUpdateSchema,
  type PlanDocumentSections,
  type PlanDocumentSectionsUpdate,
} from '@tulipfarm/plan-documents';
import { configurableMaximumTaskLimits, taskCreditCeilingSchema } from '@tulipfarm/workflows/contracts';

export const planLimits = {
  tasks: 100,
  depth: 4,
  dependencies: 16,
  mutations: 40,
  specialists: 12,
  workers: 3,
  title: 120,
  brief: 4000,
  criteria: 8,
  criterion: 400,
  reason: 600,
  specialistName: 80,
  specialistRole: 400,
  specialistInstructions: 8000,
  specialistTools: 12,
} as const;

export const planTaskStates = [
  'pending',
  'ready',
  'running',
  'verifying',
  'waiting-input',
  'waiting-approval',
  'blocked',
  'completed',
  'failed',
  'cancelled',
] as const;
export const planTaskStateSchema = z.enum(planTaskStates);
export type PlanTaskState = z.infer<typeof planTaskStateSchema>;
export const planLifecycleSchema = z.enum(['draft', 'active', 'paused', 'stopped', 'completed', 'failed']);
export type PlanLifecycle = z.infer<typeof planLifecycleSchema>;

export const planKeySchema = z
  .string()
  .regex(/^[a-z0-9][a-z0-9-]{0,47}$/, 'Use 1-48 lowercase letters, digits or hyphens.');
const title = z.string().trim().min(1).max(planLimits.title);
const brief = z.string().trim();
const criteria = z.array(z.string().trim().min(1).max(planLimits.criterion)).max(planLimits.criteria);
const reason = z.string().trim().min(1);
const uniqueKeys = z
  .array(planKeySchema)
  .min(1)
  .max(planLimits.tasks)
  .refine(keys => new Set(keys).size === keys.length, 'Keys must be unique.');
export const planEvidenceSchema = z.strictObject({ callId: uuidSchema, summary: reason });
const evidence = z.array(planEvidenceSchema).max(16);
export const planSpecificationSchema = z.strictObject({
  requirements: z
    .array(
      z.strictObject({
        key: planKeySchema,
        description: reason,
        tasks: uniqueKeys.describe(
          'Deliverable work task keys from tasks[].key, not titles or stored IDs. Exclude the final verification task.',
        ),
      }),
    )
    .min(1)
    .max(planLimits.tasks),
  prerequisites: z
    .array(
      z.strictObject({
        key: planKeySchema,
        title,
        tasks: uniqueKeys,
        status: z.enum(['verified', 'blocked', 'unknown']),
        evidence,
        reason: reason.optional(),
        optional: z
          .boolean()
          .optional()
          .describe(
            'True only when the affected tasks can still be done without this check. An unresolved optional check is shown as a warning and does not block them. Omit for checks the tasks need.',
          ),
        userInput: z
          .boolean()
          .optional()
          .describe(
            'True only for information the person must type in this chat, such as a missing name or number. Set it when adding the check. Once a later message from them answers it, mark the check verified with no evidence. Never use it for access, permissions, approvals, or anything a tool can check.',
          ),
        askedIn: uuidSchema.optional().describe('Set by the server. Ignored when sent.'),
        answeredIn: uuidSchema.optional().describe('Set by the server. Ignored when sent.'),
      }),
    )
    .max(planLimits.tasks),
  verificationTask: planKeySchema.describe(
    'Key of a coordinator-owned final check that depends on every other work task. Do not include this key in requirement task lists.',
  ),
});
export type PlanSpecification = z.infer<typeof planSpecificationSchema>;
const reportOutcome = z.enum(['passed', 'blocked', 'failed', 'unknown']);
const coordinatorReportOutcome = z.enum([
  'passed',
  'waiting-approval',
  'waiting-input',
  'blocked',
  'failed',
  'unknown',
]);
export const planWorkerReportSchema = z.strictObject({
  outcome: reportOutcome,
  summary: brief.min(1),
  checks: z
    .array(
      z.strictObject({
        criterion: z
          .number()
          .int()
          .min(0)
          .max(planLimits.criteria - 1),
        outcome: reportOutcome,
        summary: reason,
      }),
    )
    .max(planLimits.criteria),
});
export type PlanWorkerReport = z.infer<typeof planWorkerReportSchema>;
export function parsePlanWorkerReport(text: string, criterionCount: number): PlanWorkerReport {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    if (!(error instanceof SyntaxError)) throw error;
    throw new Error('model-invalid-decision');
  }
  const parsed = planWorkerReportSchema.safeParse(value);
  if (!parsed.success) throw new Error('model-invalid-decision');
  const report = parsed.data;
  if (
    new Set(report.checks.map(check => check.criterion)).size !== report.checks.length ||
    report.checks.some(check => check.criterion >= criterionCount) ||
    (report.outcome === 'passed' &&
      (criterionCount === 0 ||
        report.checks.length !== criterionCount ||
        report.checks.some(check => check.outcome !== 'passed')))
  ) {
    throw new Error('model-invalid-decision');
  }
  return report;
}
export const planReportSchema = z.strictObject({
  outcome: coordinatorReportOutcome,
  summary: brief.min(1),
  checks: z
    .array(
      z.strictObject({
        criterion: z
          .number()
          .int()
          .min(0)
          .max(planLimits.criteria - 1),
        outcome: coordinatorReportOutcome,
        evidence,
      }),
    )
    .max(planLimits.criteria),
  requirements: z
    .array(z.strictObject({ key: planKeySchema, outcome: coordinatorReportOutcome, evidence }))
    .max(planLimits.tasks)
    .default([]),
});
export type PlanReport = z.infer<typeof planReportSchema>;
export const planClaimSchema = z.strictObject({
  planId: uuidSchema,
  task: planKeySchema,
  expectedVersion: z.number().int().nonnegative(),
});
export const planSubmitReportSchema = z.strictObject({
  planId: uuidSchema,
  attemptId: uuidSchema,
  report: planReportSchema,
});
export const coordinatorOriginSchema = z.strictObject({
  conversationId: uuidSchema,
  turnId: uuidSchema,
  generation: z.number().int().nonnegative(),
  epoch: z.number().int().positive(),
  callId: uuidSchema,
});
export type CoordinatorOrigin = z.infer<typeof coordinatorOriginSchema>;

export const specialistToolSchema = z.enum([
  'schema.inspect',
  'schema.status',
  'rows.list',
  'rows.get',
  'rows.reverse',
  'skills.list',
  'skills.read',
  'web.fetch',
  'web.search',
  'knowledge.search',
  'knowledge.read',
  'knowledge.retrieve',
  'images.generate',
]);
export const specialistInputSchema = z.strictObject({
  key: planKeySchema,
  name: z.string().trim().min(1).max(planLimits.specialistName),
  role: z.string().trim().min(1).max(planLimits.specialistRole),
  instructions: z.string().trim().min(1),
  modelFamilyId: z
    .string()
    .regex(/^[a-z][a-z0-9-]{0,99}$/)
    .optional(),
  tools: z
    .array(specialistToolSchema)
    .min(1)
    .max(planLimits.specialistTools)
    .refine(tools => new Set(tools).size === tools.length, 'Tools must be unique.'),
});
export type SpecialistInput = z.infer<typeof specialistInputSchema>;

export const planAssigneeSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('coordinator') }),
  z.strictObject({ kind: z.literal('agent'), agentId: uuidSchema }),
  z.strictObject({ kind: z.literal('specialist'), specialist: planKeySchema }),
]);
export type PlanAssignee = z.infer<typeof planAssigneeSchema>;

export const planTaskSpecColumnSchema = z.strictObject({
  name: z.string().trim().min(1).max(80),
  type: z.string().trim().min(1).max(40),
  required: z.boolean().optional(),
  description: z.string().trim().max(200).optional(),
  references: z.string().trim().min(1).max(120).optional(),
});

export const planTaskSpecStepSchema = z.strictObject({
  name: z.string().trim().min(1).max(120),
  description: z.string().trim().max(240).optional(),
});

export const planTaskSpecSchema = z.discriminatedUnion('kind', [
  z.strictObject({
    kind: z.literal('table'),
    name: z.string().trim().min(1).max(120),
    description: z.string().trim().max(400).optional(),
    columns: z.array(planTaskSpecColumnSchema).min(1).max(40),
  }),
  z.strictObject({
    kind: z.literal('workflow'),
    name: z.string().trim().min(1).max(120),
    trigger: z.string().trim().min(1).max(200),
    description: z.string().trim().max(400).optional(),
    steps: z.array(planTaskSpecStepSchema).min(1).max(24),
  }),
  z.strictObject({
    kind: z.literal('agent'),
    name: z.string().trim().min(1).max(120),
    role: z.string().trim().min(1).max(400),
    tools: z.array(z.string().trim().min(1).max(80)).max(24).optional(),
    sources: z.array(z.string().trim().min(1).max(120)).max(16).optional(),
  }),
  z.strictObject({
    kind: z.literal('skill'),
    name: z.string().trim().min(1).max(120),
    summary: z.string().trim().min(1).max(400),
    triggers: z.array(z.string().trim().min(1).max(120)).max(12).optional(),
  }),
]);
export type PlanTaskSpec = z.infer<typeof planTaskSpecSchema>;
const taskSpecs = z.array(planTaskSpecSchema).max(8);

export const planTaskInputSchema = z.strictObject({
  key: planKeySchema,
  parent: planKeySchema.nullable().default(null),
  kind: z.enum(['group', 'work']).default('work'),
  order: z.enum(['parallel', 'serial']).default('parallel'),
  title,
  brief: brief.default(''),
  criteria: criteria.default([]),
  specs: taskSpecs.default([]),
  dependsOn: z.array(planKeySchema).max(planLimits.dependencies).default([]),
  assignee: planAssigneeSchema.nullable().default(null),
});
export type PlanTaskInput = z.infer<typeof planTaskInputSchema>;

export const planMutationSchema = z.discriminatedUnion('op', [
  z.strictObject({ op: z.literal('add'), task: planTaskInputSchema }),
  z.strictObject({
    op: z.literal('revise'),
    key: planKeySchema,
    title: title.optional(),
    brief: brief.optional(),
    criteria: criteria.optional(),
    specs: taskSpecs.optional(),
  }),
  z.strictObject({ op: z.literal('depend'), key: planKeySchema, on: planKeySchema }),
  z.strictObject({ op: z.literal('undepend'), key: planKeySchema, on: planKeySchema }),
  z.strictObject({ op: z.literal('assign'), key: planKeySchema, assignee: planAssigneeSchema }),
  z.strictObject({ op: z.literal('cancel'), key: planKeySchema, reason }),
  z.strictObject({ op: z.literal('retry'), key: planKeySchema }),
]);
export type PlanMutation = z.infer<typeof planMutationSchema>;

export const planBudgetSchema = z.strictObject({
  toolCalls: z.number().int().min(1).max(configurableMaximumTaskLimits.toolCalls).default(600),
  activeMilliseconds: z.number().int().min(1000).max(configurableMaximumTaskLimits.activeMilliseconds).default(3600000),
  credits: taskCreditCeilingSchema,
});
export type PlanBudget = z.infer<typeof planBudgetSchema>;

export const planDocumentSchema = planDocumentSectionsSchema;
export type PlanDocument = PlanDocumentSections;
export const planDocumentPatchSchema = planDocumentSectionsUpdateSchema;
export type PlanDocumentPatch = PlanDocumentSectionsUpdate;

export const createPlanSchema = z.strictObject({
  title,
  brief: brief.default(''),
  execution: z.enum(['plan-only', 'execute']).default('execute'),
  planning: z
    .strictObject({
      ...planSpecificationSchema.shape,
      prerequisites: planSpecificationSchema.shape.prerequisites.default([]),
      verificationTask: planSpecificationSchema.shape.verificationTask.optional(),
    })
    .optional(),
  tasks: z.array(planTaskInputSchema).min(1).max(planLimits.tasks),
  specialists: z.array(specialistInputSchema).max(planLimits.specialists).default([]),
  budget: planBudgetSchema.default({ toolCalls: 600, activeMilliseconds: 3600000 }),
  document: planDocumentSchema.optional(),
});
export const updatePlanSchema = z
  .strictObject({
    expectedVersion: z.number().int().nonnegative(),
    planning: planSpecificationSchema.optional(),
    specialists: z.array(specialistInputSchema).max(planLimits.specialists).default([]),
    mutations: z.array(planMutationSchema).max(planLimits.mutations).default([]),
    document: planDocumentPatchSchema.optional(),
  })
  .refine(
    input => input.mutations.length > 0 || input.planning !== undefined || input.document !== undefined,
    'Provide mutations, updated planning checks or document sections.',
  );
export const planControlSchema = z.discriminatedUnion('action', [
  z.strictObject({
    requestId: uuidSchema,
    action: z.literal('start'),
    expectedVersion: z.number().int().nonnegative(),
  }),
  z.strictObject({
    requestId: uuidSchema,
    action: z.literal('pause'),
    expectedVersion: z.number().int().nonnegative(),
  }),
  z.strictObject({
    requestId: uuidSchema,
    action: z.literal('resume'),
    expectedVersion: z.number().int().nonnegative(),
    budget: planBudgetSchema.optional(),
  }),
  z.strictObject({ requestId: uuidSchema, action: z.literal('stop'), expectedVersion: z.number().int().nonnegative() }),
  z.strictObject({
    requestId: uuidSchema,
    action: z.literal('approve'),
    expectedVersion: z.number().int().nonnegative(),
    contentRevision: z.number().int().positive(),
    timeZone: z.string().min(1).max(64).refine(isTimeZone, 'Use an IANA time zone such as Europe/London.'),
    budget: planBudgetSchema.optional(),
  }),
]);
export type PlanControl = z.infer<typeof planControlSchema>;
function isTimeZone(value: string) {
  try {
    new Intl.DateTimeFormat('en', { timeZone: value });
    return true;
  } catch {
    return false;
  }
}
export const planPauseSchema = z.enum([
  'starter',
  'budget',
  'starter-access',
  'progress',
  'sources-unavailable',
  'awaiting-approval',
]);

export type PlanGraphErrorCode =
  | 'duplicate-key'
  | 'missing-task'
  | 'missing-specialist'
  | 'self-dependency'
  | 'hierarchy-cycle'
  | 'hierarchy-dependency'
  | 'dependency-cycle'
  | 'too-deep'
  | 'too-many-tasks'
  | 'too-many-dependencies'
  | 'too-many-specialists'
  | 'model-unavailable'
  | 'group-assignee'
  | 'settled-task'
  | 'settled-prerequisite'
  | 'outside-scope'
  | 'invalid-transition'
  | 'claim-required'
  | 'attempt-mismatch'
  | 'answer-required'
  | 'planning-required'
  | 'planning-coverage'
  | 'planning-verification'
  | 'planning-prerequisite'
  | 'planning-evidence'
  | 'planning-budget'
  | 'plan-only'
  | 'document-summary';
const instructions: Record<PlanGraphErrorCode, string> = {
  'duplicate-key': 'Choose a key no other task or specialist in this plan uses.',
  'missing-task': 'Read the plan and refer only to existing task keys.',
  'missing-specialist': 'Create the specialist in the same update before assigning it.',
  'self-dependency': 'Remove the dependency of the task on itself.',
  'hierarchy-cycle': 'Choose a parent that is not the task or one of its subtasks.',
  'hierarchy-dependency':
    'A task already relates to its parent and subtasks through the outline. Remove this dependency.',
  'dependency-cycle': 'Remove one dependency so that work can start in some order.',
  'too-deep': `Keep the outline at most ${planLimits.depth} levels deep.`,
  'too-many-tasks': `Keep the plan at most ${planLimits.tasks} tasks. Combine small steps.`,
  'too-many-dependencies': `Give a task at most ${planLimits.dependencies} direct dependencies. Depend on a group instead.`,
  'too-many-specialists': `Use at most ${planLimits.specialists} specialists in one plan.`,
  'model-unavailable':
    'This specialist names a model family that is turned off or not available in this workspace. Leave modelFamilyId out, or name an enabled family.',
  'group-assignee': 'Assign work tasks, not groups.',
  'settled-task': 'This task has started or finished. Create a follow-up task instead.',
  'settled-prerequisite':
    'This change would add a prerequisite to work that has started or finished. Create a follow-up task instead.',
  'outside-scope': 'Change only tasks under your assigned task. Ask the coordinator for other changes.',
  'invalid-transition': 'Read the plan again; this task is not in a state that allows the change.',
  'claim-required':
    'You hold no open claim, because the earlier claim on this task has closed. Read the plan with plans.read. If the task is already finished, do not claim or report it again; continue with the next task that is ready. Otherwise claim it with plans.claim using the current plan version, verify it with a fresh read, then call plans.report with the new attempt ID and the new receipts. Do not repeat the change itself.',
  'attempt-mismatch':
    'This attempt ID is not your open claim. Read the plan with plans.read, then report with the attempt ID that plans.claim returned for the open task.',
  'answer-required':
    'This task is waiting for something only the person can give, and they have not replied since. Do not claim it again in this reply. Ask them for it, or continue with another task that is ready.',
  'planning-required':
    'Read the Planning skill and provide the original requirements, prerequisite checks, and final verification task.',
  'planning-coverage': 'Keep each original requirement and map every deliverable to the requirement it satisfies.',
  'planning-verification':
    'Assign final verification to the main agent after every deliverable. Verify all required work before completing it. If the person chose to skip a step, cancel it and anything that depends on it, then revise this task so its criteria cover the remaining work.',
  'planning-prerequisite':
    'Name real affected tasks and provide evidence for a verified prerequisite or a reason it remains unresolved.',
  'planning-evidence':
    'Use authorized receipts from after the current plans.claim for every criterion and original requirement. If a receipt predates the claim, run a fresh read now and cite its new call ID. For archived agents use agents.list with archived:true. Never repeat a write or resubmit stale evidence.',
  'planning-budget': 'The plan has no available allowance. Pause work; only the starter can raise its budget.',
  'plan-only':
    'Plan mode permits research and a plan-only draft. It cannot start work or change a plan that is executing.',
  'document-summary': 'This plan has no document yet. Include document.summary with the other sections.',
};
export const planEvidenceFailures = [
  'criterion-unknown',
  'criterion-unproven',
  'requirement-unproven',
  'own-receipt',
  'receipt-unusable',
] as const;
export type PlanEvidenceFailure = (typeof planEvidenceFailures)[number];

export class PlanGraphError extends Error {
  readonly code: PlanGraphErrorCode;
  readonly key: string | undefined;
  readonly instruction: string;
  readonly path: readonly (string | number)[] | undefined;
  readonly reason: PlanEvidenceFailure | undefined;
  constructor(
    code: PlanGraphErrorCode,
    key?: string,
    path?: readonly (string | number)[],
    instruction?: string,
    reason?: PlanEvidenceFailure,
  ) {
    super(key ? `${code}: ${key}` : code);
    this.code = code;
    this.key = key;
    this.instruction = instruction ?? instructions[code];
    this.path = path;
    this.reason = reason;
  }
}

export type PlanNode = {
  key: string;
  parent: string | null;
  position: number;
  kind: 'group' | 'work';
  order: 'parallel' | 'serial';
  dependsOn: readonly string[];
  state: PlanTaskState;
  assignee: PlanAssignee | null;
  title?: string;
  brief?: string;
  criteria?: readonly string[];
  specs?: readonly PlanTaskSpec[];
  reason?: string | null;
  prerequisiteBlock?: string | null;
};

const settledStates = new Set<PlanTaskState>(['completed', 'cancelled']);
const editableStates = new Set<PlanTaskState>(['pending', 'ready', 'blocked']);
const failingStates = new Set<PlanTaskState>(['failed', 'cancelled', 'blocked']);
const transitions: Record<PlanTaskState, readonly PlanTaskState[]> = {
  pending: ['ready', 'blocked', 'cancelled'],
  ready: ['pending', 'running', 'blocked', 'cancelled'],
  running: ['pending', 'verifying', 'waiting-input', 'waiting-approval', 'completed', 'failed', 'cancelled'],
  verifying: ['completed', 'blocked', 'failed', 'cancelled'],
  'waiting-input': ['running', 'pending', 'failed', 'cancelled'],
  'waiting-approval': ['running', 'pending', 'failed', 'cancelled'],
  blocked: ['pending', 'ready', 'cancelled'],
  completed: [],
  failed: ['pending', 'cancelled'],
  cancelled: ['pending'],
};
export function canTransition(from: PlanTaskState, to: PlanTaskState) {
  return transitions[from].includes(to);
}
export function assertTransition(key: string, from: PlanTaskState, to: PlanTaskState) {
  if (!canTransition(from, to)) throw new PlanGraphError('invalid-transition', key);
}

type Index = { nodes: Map<string, PlanNode>; children: Map<string, PlanNode[]> };
function index(nodes: readonly PlanNode[]): Index {
  const map = new Map<string, PlanNode>();
  for (const node of nodes) {
    if (map.has(node.key)) throw new PlanGraphError('duplicate-key', node.key);
    map.set(node.key, node);
  }
  const children = new Map<string, PlanNode[]>();
  for (const node of nodes) {
    if (node.parent === null) continue;
    if (!map.has(node.parent)) throw new PlanGraphError('missing-task', node.parent);
    children.set(node.parent, [...(children.get(node.parent) ?? []), node]);
  }
  for (const list of children.values()) list.sort((a, b) => a.position - b.position || a.key.localeCompare(b.key));
  return { nodes: map, children };
}
function ancestors(index: Index, key: string) {
  const chain: string[] = [];
  const seen = new Set([key]);
  for (
    let parent = index.nodes.get(key)?.parent ?? null;
    parent !== null;
    parent = index.nodes.get(parent)?.parent ?? null
  ) {
    if (seen.has(parent)) throw new PlanGraphError('hierarchy-cycle', key);
    seen.add(parent);
    chain.push(parent);
  }
  return chain;
}
function expand(index: Index, key: string): string[] {
  const node = index.nodes.get(key);
  if (!node) throw new PlanGraphError('missing-task', key);
  if (node.kind === 'work') return [key];
  return (index.children.get(key) ?? []).flatMap(child => expand(index, child.key));
}
function workUnder(index: Index, key: string): string[] {
  const node = index.nodes.get(key)!;
  const below = (index.children.get(key) ?? []).flatMap(child => workUnder(index, child.key));
  return node.kind === 'work' ? [key, ...below] : below;
}

export function compilePlan(nodes: readonly PlanNode[]) {
  if (nodes.length > planLimits.tasks) throw new PlanGraphError('too-many-tasks');
  const idx = index(nodes);
  const lineage = new Map<string, string[]>();
  for (const node of nodes) {
    const chain = ancestors(idx, node.key);
    if (chain.length + 1 > planLimits.depth) throw new PlanGraphError('too-deep', node.key);
    if (node.kind === 'group' && node.assignee) throw new PlanGraphError('group-assignee', node.key);
    if (node.dependsOn.length > planLimits.dependencies) throw new PlanGraphError('too-many-dependencies', node.key);
    lineage.set(node.key, chain);
  }
  for (const node of nodes) {
    for (const target of node.dependsOn) {
      if (target === node.key) throw new PlanGraphError('self-dependency', node.key);
      if (!idx.nodes.has(target)) throw new PlanGraphError('missing-task', target);
      if (lineage.get(node.key)!.includes(target) || lineage.get(target)!.includes(node.key))
        throw new PlanGraphError('hierarchy-dependency', node.key);
    }
  }
  const prerequisites = new Map<string, Set<string>>();
  for (const node of nodes) {
    if (node.kind !== 'work') continue;
    const needs = new Set<string>();
    for (const member of [node.key, ...lineage.get(node.key)!]) {
      const current = idx.nodes.get(member)!;
      for (const target of current.dependsOn) for (const work of expand(idx, target)) needs.add(work);
      const parent = current.parent === null ? null : idx.nodes.get(current.parent)!;
      if (parent?.order === 'serial') {
        const siblings = idx.children.get(parent.key)!;
        const previous = siblings[siblings.findIndex(sibling => sibling.key === member) - 1];
        if (previous) for (const work of expand(idx, previous.key)) needs.add(work);
      }
    }
    for (const child of idx.children.get(node.key) ?? []) for (const work of expand(idx, child.key)) needs.add(work);
    needs.delete(node.key);
    prerequisites.set(node.key, needs);
  }
  const visiting = new Set<string>(),
    done = new Set<string>();
  const visit = (key: string) => {
    if (done.has(key)) return;
    if (visiting.has(key)) throw new PlanGraphError('dependency-cycle', key);
    visiting.add(key);
    for (const need of prerequisites.get(key)!) visit(need);
    visiting.delete(key);
    done.add(key);
  };
  for (const key of prerequisites.keys()) visit(key);
  return { prerequisites, children: idx.children, lineage };
}

export type PlanTransition = { key: string; from: PlanTaskState; to: PlanTaskState; reason: string | null };
function dependencyBlock(
  nodes: ReadonlyMap<string, PlanNode>,
  needs: Iterable<string>,
  state: ReadonlyMap<string, PlanTaskState>,
  reasons: ReadonlyMap<string, string | null>,
) {
  for (const need of needs) {
    const current = state.get(need)!;
    if (!failingStates.has(current)) continue;
    const why = reasons.get(need);
    const outcome = current === 'failed' ? 'failed' : current === 'cancelled' ? 'was cancelled' : 'is blocked';
    return `Waiting on "${nodes.get(need)?.title ?? need}", which ${outcome}${why ? `: ${why}` : '.'}`;
  }
  return null;
}
function effectivePrerequisites(
  key: string,
  needs: Iterable<string>,
  prerequisites: ReadonlyMap<string, unknown>,
  state: ReadonlyMap<string, PlanTaskState>,
  specification: PlanSpecification | undefined,
) {
  const direct = [...needs];
  if (key !== specification?.verificationTask || !direct.some(need => state.get(need) === 'cancelled')) return direct;
  const remaining = [...prerequisites.keys()].filter(other => other !== key && state.get(other) !== 'cancelled');
  return remaining.length ? remaining : direct;
}
export function advancePlan(nodes: readonly PlanNode[], specification?: PlanSpecification): PlanTransition[] {
  const { prerequisites } = compilePlan(nodes);
  const byKey = new Map(nodes.map(node => [node.key, node]));
  const state = new Map(nodes.map(node => [node.key, node.state]));
  const reasons = new Map(nodes.map(node => [node.key, node.reason || null]));
  const changes = new Map<string, PlanTransition>();
  for (let changed = true; changed;) {
    changed = false;
    for (const [key, all] of prerequisites) {
      const from = state.get(key)!;
      if (from !== 'pending' && from !== 'ready' && from !== 'blocked') continue;
      const needs = effectivePrerequisites(key, all, prerequisites, state, specification);
      const block = byKey.get(key)?.prerequisiteBlock || dependencyBlock(byKey, needs, state, reasons);
      const to: PlanTaskState = block
        ? 'blocked'
        : needs.every(need => state.get(need) === 'completed')
          ? 'ready'
          : 'pending';
      const reason = to === 'blocked' ? block : null;
      if (to === from && (to !== 'blocked' || reason === reasons.get(key))) continue;
      state.set(key, to);
      reasons.set(key, reason);
      changes.set(key, { key, from: changes.get(key)?.from ?? from, to, reason });
      changed = true;
    }
  }
  return [...changes.values()].filter(
    change => change.from !== change.to || change.reason !== (byKey.get(change.key)?.reason || null),
  );
}
export function missingBlockReasons(nodes: readonly PlanNode[], specification?: PlanSpecification) {
  const { prerequisites } = compilePlan(nodes);
  const byKey = new Map(nodes.map(node => [node.key, node]));
  const state = new Map(nodes.map(node => [node.key, node.state]));
  const reasons = new Map(nodes.map(node => [node.key, node.reason || null]));
  const derived = new Map<string, string>();
  const explain = (key: string, seen: Set<string>): string | null => {
    if (reasons.get(key) || state.get(key) !== 'blocked' || seen.has(key)) return reasons.get(key) ?? null;
    seen.add(key);
    const needs = effectivePrerequisites(key, prerequisites.get(key) ?? [], prerequisites, state, specification);
    for (const need of needs) explain(need, seen);
    const reason = byKey.get(key)?.prerequisiteBlock || dependencyBlock(byKey, needs, state, reasons);
    if (reason) {
      reasons.set(key, reason);
      derived.set(key, reason);
    }
    return reason;
  };
  for (const key of prerequisites.keys()) explain(key, new Set());
  return derived;
}

export function tasksAwaiting(nodes: readonly PlanNode[], keys: Iterable<string>) {
  const { prerequisites } = compilePlan(nodes);
  const reached = new Set(keys);
  const affected = new Set<string>();
  for (let grew = true; grew;) {
    grew = false;
    for (const [key, needs] of prerequisites) {
      if (affected.has(key) || ![...needs].some(need => reached.has(need))) continue;
      affected.add(key);
      reached.add(key);
      grew = true;
    }
  }
  return affected;
}

export type PlanCounts = Record<PlanTaskState, number> & { total: number };
export type PlanOutcome = 'empty' | 'active' | 'waiting' | 'completed' | 'failed';
function count(states: readonly PlanTaskState[]): PlanCounts {
  const counts = Object.fromEntries(planTaskStates.map(state => [state, 0])) as PlanCounts;
  for (const state of states) counts[state] += 1;
  counts.total = states.length - counts.cancelled;
  return counts;
}
function outcomeOf(counts: PlanCounts): PlanOutcome {
  if (counts.total === 0) return 'empty';
  if (counts.running + counts.ready > 0) return 'active';
  if (counts.verifying + counts['waiting-input'] + counts['waiting-approval'] > 0) return 'waiting';
  if (counts.pending > 0) return 'active';
  return counts.failed + counts.blocked > 0 ? 'failed' : 'completed';
}
function verifiedWithoutSkipped(nodes: readonly PlanNode[], specification: PlanSpecification) {
  const completed = nodes.filter(node => node.kind === 'work' && node.state === 'completed');
  return completed.length > 1 && completed.some(node => node.key === specification.verificationTask);
}
export function awaitsSkippedRepair(nodes: readonly PlanNode[]) {
  const work = nodes.filter(node => node.kind === 'work');
  return (
    work.some(node => node.state === 'completed') &&
    work.some(node => node.state === 'cancelled') &&
    work.some(node => node.state === 'blocked') &&
    work.every(node => ['completed', 'cancelled', 'blocked'].includes(node.state))
  );
}
export function summarizePlan(nodes: readonly PlanNode[], specification?: PlanSpecification) {
  const idx = index(nodes);
  const all = count(nodes.filter(node => node.kind === 'work').map(node => node.state));
  const groups = new Map<string, { counts: PlanCounts; outcome: PlanOutcome }>();
  for (const node of nodes) {
    if (node.kind !== 'group') continue;
    const counts = count(workUnder(idx, node.key).map(key => idx.nodes.get(key)!.state));
    groups.set(node.key, { counts, outcome: outcomeOf(counts) });
  }
  const counted = outcomeOf(all);
  const outcome =
    (counted === 'completed' || counted === 'empty') &&
    specification &&
    nodes.some(node => node.kind === 'work' && node.state !== 'completed') &&
    !verifiedWithoutSkipped(nodes, specification)
      ? 'failed'
      : counted;
  return {
    counts: all,
    outcome:
      outcome === 'failed' && all.failed === 0 && nodes.some(node => node.state === 'blocked' && node.prerequisiteBlock)
        ? ('waiting' as const)
        : outcome,
    groups,
  };
}

export type PlanActor = { kind: 'coordinator' } | { kind: 'worker'; task: string };
export type MutationContext = { actor: PlanActor; specialists: ReadonlySet<string> };

export function applyPlanMutations(
  nodes: readonly PlanNode[],
  mutations: readonly PlanMutation[],
  context: MutationContext,
) {
  const before = compilePlan(nodes).prerequisites;
  const next = new Map(nodes.map(node => [node.key, { ...node, dependsOn: [...node.dependsOn] }]));
  const added: string[] = [];
  const owner = context.actor.kind === 'worker' ? context.actor.task : null;
  if (owner !== null && !next.has(owner)) throw new PlanGraphError('missing-task', owner);
  const within = (key: string | null, inclusive: boolean) => {
    if (owner === null) return true;
    if (key === null) return false;
    if (key === owner) return inclusive;
    for (
      let parent = next.get(key)?.parent ?? null, depth = 0;
      parent !== null && depth <= planLimits.tasks;
      parent = next.get(parent)?.parent ?? null, depth += 1
    )
      if (parent === owner) return true;
    return false;
  };
  const existing = (key: string) => {
    const node = next.get(key);
    if (!node) throw new PlanGraphError('missing-task', key);
    if (!within(key, false)) throw new PlanGraphError('outside-scope', key);
    return node;
  };
  const checkAssignee = (assignee: PlanAssignee | null) => {
    if (assignee?.kind === 'specialist' && !context.specialists.has(assignee.specialist))
      throw new PlanGraphError('missing-specialist', assignee.specialist);
  };
  for (const mutation of mutations) {
    if (mutation.op === 'add') {
      const task = mutation.task;
      if (next.has(task.key) || context.specialists.has(task.key)) throw new PlanGraphError('duplicate-key', task.key);
      if (!within(task.parent, true)) throw new PlanGraphError('outside-scope', task.key);
      for (const target of task.dependsOn)
        if (!within(target, false)) throw new PlanGraphError('outside-scope', target);
      checkAssignee(task.assignee);
      const position =
        Math.max(-1, ...[...next.values()].filter(node => node.parent === task.parent).map(node => node.position)) + 1;
      next.set(task.key, {
        key: task.key,
        parent: task.parent,
        position,
        kind: task.kind,
        order: task.order,
        dependsOn: [...task.dependsOn],
        state: 'pending',
        assignee: task.assignee,
        title: task.title,
        brief: task.brief,
        criteria: task.criteria,
        specs: task.specs,
        reason: null,
      });
      added.push(task.key);
      continue;
    }
    const node = existing(mutation.key);
    const work = node.kind === 'work';
    switch (mutation.op) {
      case 'revise':
        if (work && !editableStates.has(node.state)) throw new PlanGraphError('settled-task', node.key);
        if (mutation.title !== undefined) node.title = mutation.title;
        if (mutation.brief !== undefined) node.brief = mutation.brief;
        if (mutation.criteria !== undefined) node.criteria = mutation.criteria;
        if (mutation.specs !== undefined) node.specs = mutation.specs;
        break;
      case 'depend':
        if (!within(mutation.on, false)) throw new PlanGraphError('outside-scope', mutation.on);
        if (!next.has(mutation.on)) throw new PlanGraphError('missing-task', mutation.on);
        if (!node.dependsOn.includes(mutation.on)) node.dependsOn.push(mutation.on);
        break;
      case 'undepend':
        node.dependsOn = node.dependsOn.filter(target => target !== mutation.on);
        break;
      case 'assign':
        if (!work) throw new PlanGraphError('group-assignee', node.key);
        if (!editableStates.has(node.state) && node.state !== 'failed' && node.state !== 'cancelled')
          throw new PlanGraphError('settled-task', node.key);
        checkAssignee(mutation.assignee);
        node.assignee = mutation.assignee;
        break;
      case 'cancel':
        for (const key of [node.key, ...[...next.keys()].filter(key => isBelow(next, key, node.key))]) {
          const target = next.get(key)!;
          if (target.kind === 'work' && !settledStates.has(target.state)) {
            target.state = 'cancelled';
            target.reason = mutation.reason;
          }
        }
        break;
      case 'retry':
        if (!work || (node.state !== 'failed' && node.state !== 'cancelled'))
          throw new PlanGraphError('invalid-transition', node.key);
        node.state = 'pending';
        node.reason = null;
        break;
    }
  }
  let yielded = false;
  const result = [...next.values()];
  const after = compilePlan(result).prerequisites;
  for (const [key, needs] of after) {
    const node = next.get(key)!;
    if (editableStates.has(node.state)) continue;
    const previous = before.get(key) ?? new Set<string>();
    if ([...needs].every(need => previous.has(need))) continue;
    if (key === owner && node.state === 'running') {
      node.state = 'pending';
      yielded = true;
      continue;
    }
    throw new PlanGraphError('settled-prerequisite', key);
  }
  const transitions = advancePlan(result);
  for (const change of transitions) next.get(change.key)!.state = change.to;
  return { nodes: [...next.values()], added, yielded };
}
function isBelow(nodes: ReadonlyMap<string, PlanNode>, key: string, ancestor: string) {
  for (
    let parent = nodes.get(key)?.parent ?? null, depth = 0;
    parent !== null && depth <= planLimits.tasks;
    parent = nodes.get(parent)?.parent ?? null, depth += 1
  )
    if (parent === ancestor) return true;
  return false;
}

export function buildInitialPlan(input: z.infer<typeof createPlanSchema>) {
  const specialists = new Set<string>();
  for (const specialist of input.specialists) {
    if (specialists.has(specialist.key)) throw new PlanGraphError('duplicate-key', specialist.key);
    specialists.add(specialist.key);
  }
  const tasks = input.tasks.map(task =>
    input.planning && task.kind === 'work'
      ? {
          ...task,
          assignee: task.assignee ?? { kind: 'coordinator' as const },
          criteria: task.criteria.length ? task.criteria : [task.title],
        }
      : task,
  );
  let planning: PlanSpecification | undefined;
  if (input.planning) {
    let verificationTask = input.planning.verificationTask;
    if (verificationTask === undefined) {
      const work = tasks.filter(task => task.kind === 'work');
      const covered = new Set(input.planning.requirements.flatMap(requirement => requirement.tasks));
      const prerequisites = compilePlan(
        tasks.map((task, position) => ({ ...task, position, state: 'pending' as const })),
      ).prerequisites;
      const candidates = work.filter(task => {
        if (work.length < 2 || task.assignee?.kind !== 'coordinator' || covered.has(task.key)) return false;
        const ancestors = new Set<string>();
        const remaining = [...(prerequisites.get(task.key) ?? [])];
        while (remaining.length) {
          const key = remaining.pop()!;
          if (ancestors.has(key)) continue;
          ancestors.add(key);
          remaining.push(...(prerequisites.get(key) ?? []));
        }
        return work.every(other => other.key === task.key || ancestors.has(other.key));
      });
      if (candidates.length === 1) verificationTask = candidates[0]!.key;
      else {
        const reserved = new Set([...tasks.map(task => task.key), ...specialists]);
        verificationTask = 'verify-request';
        for (let suffix = 1; reserved.has(verificationTask); suffix++) verificationTask = `verify-request-${suffix}`;
      }
    }
    planning = { ...input.planning, verificationTask };
    if (!planning.requirements.length)
      throw new PlanGraphError('planning-coverage', undefined, ['planning', 'requirements']);
    if (!tasks.some(task => task.key === verificationTask)) {
      const dependencies = tasks.filter(task => task.kind === 'work').map(task => task.key);
      if (dependencies.length > planLimits.dependencies)
        throw new PlanGraphError('too-many-dependencies', planning.verificationTask);
      tasks.push(
        planTaskInputSchema.parse({
          key: planning.verificationTask,
          title: 'Check the work is done',
          criteria: ['Every other task in this plan is confirmed done.'],
          assignee: { kind: 'coordinator' },
          dependsOn: dependencies,
        }),
      );
    }
    const covered = new Set(planning.requirements.flatMap(requirement => requirement.tasks));
    const keys = new Set(planning.requirements.map(requirement => requirement.key));
    const requirements = [...planning.requirements];
    for (const task of tasks) {
      if (task.kind !== 'work' || task.key === planning.verificationTask || covered.has(task.key)) continue;
      let key = task.key;
      for (let suffix = 1; keys.has(key); suffix++) key = `${task.key.slice(0, 43)}-${suffix}`;
      keys.add(key);
      requirements.push({ key, description: task.title, tasks: [task.key] });
    }
    const normalized = planSpecificationSchema.safeParse({ ...planning, requirements });
    if (!normalized.success) {
      const issue = normalized.error.issues[0]!;
      throw new PlanGraphError(
        'planning-coverage',
        undefined,
        [
          'planning',
          ...issue.path.filter((part): part is string | number => typeof part === 'string' || typeof part === 'number'),
        ],
        issue.message,
      );
    }
    planning = normalized.data;
  }
  const built = applyPlanMutations(
    [],
    tasks.map(task => ({ op: 'add' as const, task })),
    { actor: { kind: 'coordinator' }, specialists },
  );
  validatePlanning(built.nodes, planning);
  const nodes = applyPlanningPrerequisites(built.nodes, planning);
  for (const change of advancePlan(nodes, planning))
    Object.assign(
      nodes.find(node => node.key === change.key)!,
      { state: change.to, reason: change.reason },
    );
  return { ...built, nodes, planning };
}

export function recordUserAnswers<Specification extends Pick<PlanSpecification, 'prerequisites'>>(
  specification: Specification | undefined,
  previous: PlanSpecification | undefined,
  turnId: string | null,
): Specification | undefined {
  if (!specification) return undefined;
  const prior = new Map(previous?.prerequisites.map(check => [check.key, check]));
  return {
    ...specification,
    prerequisites: specification.prerequisites.map(
      ({ userInput, askedIn: _askedIn, answeredIn: _answeredIn, ...check }) => {
        const original = prior.get(check.key);
        if (!(original ? original.userInput : userInput)) return check;
        const askedIn = original ? original.askedIn : (turnId ?? undefined);
        const answeredIn =
          check.status !== 'verified'
            ? undefined
            : (original?.answeredIn ?? (askedIn && turnId && turnId !== askedIn ? turnId : undefined));
        return {
          ...check,
          userInput: true,
          ...(askedIn ? { askedIn } : {}),
          ...(answeredIn ? { answeredIn } : {}),
        };
      },
    ),
  };
}

export function validatePlanning(
  nodes: readonly PlanNode[],
  specification: PlanSpecification | undefined,
  previous?: PlanSpecification,
) {
  if (!specification) {
    if (previous || nodes.some(node => node.assignee?.kind === 'coordinator'))
      throw new PlanGraphError('planning-required');
    return;
  }
  const requirements = new Map(specification.requirements.map(item => [item.key, item]));
  if (!requirements.size || requirements.size !== specification.requirements.length)
    throw new PlanGraphError('planning-coverage');
  for (const original of previous?.requirements ?? []) {
    if (requirements.get(original.key)?.description !== original.description)
      throw new PlanGraphError('planning-coverage', original.key);
  }
  for (const original of previous?.prerequisites ?? []) {
    const current = specification.prerequisites.find(check => check.key === original.key);
    if (
      !current ||
      current.title !== original.title ||
      original.tasks.some(key => !current.tasks.includes(key)) ||
      (current.optional && !original.optional)
    )
      throw new PlanGraphError('planning-prerequisite', original.key);
  }
  const work = new Map(nodes.filter(node => node.kind === 'work').map(node => [node.key, node]));
  const verification = work.get(specification.verificationTask);
  if (!verification || verification.assignee?.kind !== 'coordinator')
    throw new PlanGraphError(
      'planning-verification',
      specification.verificationTask,
      ['planning', 'verificationTask'],
      `Set planning.verificationTask to an existing work task assigned to {"kind":"coordinator"}.`,
    );
  for (const [position, node] of nodes.entries()) {
    if (node.kind !== 'work') continue;
    if (!node.assignee || !node.criteria?.length) {
      const field = !node.assignee ? 'assignee' : 'criteria';
      throw new PlanGraphError(
        'planning-coverage',
        node.key,
        ['tasks', position, field],
        field === 'assignee'
          ? `Set tasks[${position}].assignee to {"kind":"coordinator"} or a valid delegate.`
          : `Add at least one acceptance criterion to tasks[${position}].criteria.`,
      );
    }
  }
  for (const [position, requirement] of specification.requirements.entries()) {
    const invalid = requirement.tasks.find(key => !work.has(key) || key === verification.key);
    if (invalid)
      throw new PlanGraphError(
        'planning-coverage',
        invalid,
        ['planning', 'requirements', position, 'tasks'],
        `Map planning.requirements[${position}].tasks only to deliverable work keys: ${[...work.keys()].filter(key => key !== verification.key).join(', ')}. Exclude the final verification task ${verification.key}.`,
      );
  }
  const covered = new Set(specification.requirements.flatMap(item => item.tasks));
  const uncovered = [...work.keys()].find(key => key !== verification.key && !covered.has(key));
  if (uncovered)
    throw new PlanGraphError(
      'planning-coverage',
      uncovered,
      ['planning', 'requirements'],
      `Include the deliverable task ${uncovered} in planning.requirements[].tasks.`,
    );
  const prerequisites = compilePlan(nodes).prerequisites;
  const ancestors = new Set<string>();
  const collect = (key: string) => {
    for (const dependency of prerequisites.get(key) ?? []) {
      if (ancestors.has(dependency)) continue;
      ancestors.add(dependency);
      collect(dependency);
    }
  };
  collect(verification.key);
  const unchecked = [...work.keys()].filter(key => key !== verification.key && !ancestors.has(key));
  if (unchecked.length)
    throw new PlanGraphError(
      'planning-verification',
      verification.key,
      ['tasks', nodes.indexOf(verification), 'dependsOn'],
      `Make the final verification task ${verification.key} depend on every deliverable, including: ${unchecked.join(', ')}.`,
    );
  const keys = new Set<string>();
  for (const check of specification.prerequisites) {
    if (
      keys.has(check.key) ||
      check.tasks.some(key => !work.has(key)) ||
      (check.status === 'verified' ? !check.evidence.length && !check.answeredIn : !check.reason)
    )
      throw new PlanGraphError('planning-prerequisite', check.key);
    keys.add(check.key);
  }
}

export function neededPrerequisites(
  nodes: readonly Pick<PlanNode, 'key' | 'state'>[],
  specification: PlanSpecification,
) {
  const skipped = new Set(nodes.filter(node => node.state === 'cancelled').map(node => node.key));
  return specification.prerequisites.filter(check => {
    const work = check.tasks.filter(key => key !== specification.verificationTask);
    return !work.length || work.some(key => !skipped.has(key));
  });
}
export function applyPlanningPrerequisites(nodes: readonly PlanNode[], specification?: PlanSpecification): PlanNode[] {
  const needed = specification ? neededPrerequisites(nodes, specification) : [];
  return nodes.map(node => {
    const unresolved = needed.filter(
      check => check.status !== 'verified' && !check.optional && check.tasks.includes(node.key),
    );
    const prerequisiteBlock = unresolved.length
      ? unresolved.map(check => (check.reason ? `${check.title}: ${check.reason}` : check.title)).join('; ')
      : null;
    return {
      ...node,
      prerequisiteBlock,
      ...(editableStates.has(node.state)
        ? prerequisiteBlock
          ? { state: 'blocked' as const, reason: prerequisiteBlock }
          : node.prerequisiteBlock
            ? { reason: null }
            : {}
        : {}),
    };
  });
}

export function validatePlanReport(
  node: PlanNode,
  specification: PlanSpecification,
  report: PlanReport,
  nodes: readonly PlanNode[],
) {
  const checks = new Map(report.checks.map(check => [check.criterion, check]));
  if (
    checks.size !== report.checks.length ||
    report.checks.some(check => check.criterion >= (node.criteria?.length ?? 0))
  )
    throw new PlanGraphError('planning-evidence', node.key, undefined, undefined, 'criterion-unknown');
  if (report.outcome !== 'passed') return;
  if (
    !node.criteria?.length ||
    checks.size !== node.criteria.length ||
    report.checks.some(check => check.outcome !== 'passed' || !check.evidence.length)
  )
    throw new PlanGraphError('planning-evidence', node.key, undefined, undefined, 'criterion-unproven');
  if (node.key !== specification.verificationTask) return;
  const others = nodes.filter(task => task.kind === 'work' && task.key !== node.key);
  if (
    others.some(task => !settledStates.has(task.state)) ||
    !others.some(task => task.state === 'completed') ||
    neededPrerequisites(nodes, specification).some(check => check.status !== 'verified' && !check.optional)
  )
    throw new PlanGraphError('planning-verification', node.key);
  const verified = new Map(report.requirements.map(requirement => [requirement.key, requirement]));
  if (
    verified.size !== report.requirements.length ||
    verified.size !== specification.requirements.length ||
    specification.requirements.some(requirement => {
      const check = verified.get(requirement.key);
      if (!check) return true;
      const states = requirement.tasks.map(key => others.find(task => task.key === key)?.state);
      if (states.every(state => state === 'cancelled')) return check.outcome === 'passed';
      if (check.outcome !== 'passed') return !states.includes('cancelled');
      return !check.evidence.length;
    })
  )
    throw new PlanGraphError('planning-evidence', node.key, undefined, undefined, 'requirement-unproven');
}

const countsSchema = z.object({
  ...(Object.fromEntries(
    [...planTaskStates, 'total'].filter(key => key !== 'verifying').map(key => [key, z.number().int().nonnegative()]),
  ) as Record<Exclude<PlanTaskState, 'verifying'> | 'total', z.ZodNumber>),
  verifying: z.number().int().nonnegative().default(0),
});
const outcomeSchema = z.enum(['empty', 'active', 'waiting', 'completed', 'failed']);
export const planDocumentStatusSchema = z.enum(['pending', 'rendering', 'ready', 'failed']);
export const planDocumentErrorSchema = z.enum(['render', 'too-large', 'quota', 'files']);
export const planDocumentRenderSchema = z.object({
  revision: z.number().int().positive(),
  status: planDocumentStatusSchema,
  error: planDocumentErrorSchema.nullable(),
  pageRevision: z.number().int().positive().nullable(),
  fileId: uuidSchema.nullable(),
  fileVersion: z.number().int().positive().nullable(),
  fileDetached: z.boolean(),
  fileCurrent: z.boolean().default(true),
  pdfStatus: z.enum(['idle', 'saving', 'failed']).default('idle'),
  pdfError: planDocumentErrorSchema.nullable().default(null),
});
export type PlanDocumentRender = z.infer<typeof planDocumentRenderSchema>;

export const planViewSchema = z.object({
  id: uuidSchema,
  chatId: uuidSchema,
  title: z.string(),
  brief: z.string(),
  lifecycle: planLifecycleSchema,
  version: z.number().int().nonnegative(),
  canControl: z.boolean(),
  createdAt: z.string(),
  updatedAt: z.string(),
  counts: countsSchema,
  outcome: outcomeSchema,
  pause: planPauseSchema.nullable(),
  budget: planBudgetSchema,
  planning: planSpecificationSchema.nullable().default(null),
  hiddenChecks: z.array(planKeySchema).default([]),
  contentRevision: z.number().int().positive().default(1),
  document: z
    .object({
      summary: z.string(),
      approach: z.string().optional(),
      risks: z.array(z.object({ risk: z.string(), mitigation: z.string() })),
      diagrams: z.array(
        z.object({ key: z.string(), title: z.string(), caption: z.string().optional(), mermaid: z.string() }),
      ),
    })
    .nullable()
    .default(null),
  approval: z
    .object({
      revision: z.number().int().positive(),
      approvedByMembershipId: uuidSchema,
      approvedBy: z.string().nullable(),
      approvedAt: z.string(),
      timeZone: z.string(),
    })
    .nullable()
    .default(null),
  awaitingApproval: z.boolean().default(false),
  autoReview: z.boolean().default(false),
  changesSinceApproval: z
    .array(
      z.object({
        revision: z.number().int().positive(),
        changeKind: z.enum(['starter', 'runtime']),
        createdAt: z.string(),
      }),
    )
    .default([]),
  documentRender: planDocumentRenderSchema.nullable().default(null),
  specialists: z.array(z.object({ key: planKeySchema, name: z.string(), role: z.string() })),
  tasks: z.array(
    z.object({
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
      dependsOn: z.array(planKeySchema),
      state: planTaskStateSchema,
      reason: z.string().nullable(),
      report: planReportSchema.nullable().default(null),
      reportHidden: z.boolean().default(false),
      reportOutcome: planReportSchema.shape.outcome.nullable().default(null),
      assignee: z
        .discriminatedUnion('kind', [
          z.object({ kind: z.literal('coordinator') }),
          z.object({ kind: z.literal('agent'), agentId: uuidSchema, name: z.string().nullable() }),
          z.object({ kind: z.literal('specialist'), specialist: planKeySchema, name: z.string() }),
        ])
        .nullable(),
      summary: z.object({ counts: countsSchema, outcome: outcomeSchema }).nullable(),
      waitingTaskId: uuidSchema.nullable(),
    }),
  ),
});
export type PlanView = z.infer<typeof planViewSchema>;
export const planListItemSchema = planViewSchema.pick({
  id: true,
  title: true,
  lifecycle: true,
  version: true,
  createdAt: true,
  updatedAt: true,
  counts: true,
  outcome: true,
  canControl: true,
  contentRevision: true,
});
export const planReceiptSchema = z.object({
  id: uuidSchema,
  version: z.number().int().nonnegative(),
  added: z.array(planKeySchema),
  yielded: z.boolean(),
});
export class AgentPlanError extends Error {
  readonly code:
    | 'idempotency-conflict'
    | 'version-conflict'
    | 'plan-open'
    | 'plan-closed'
    | 'not-starter'
    | 'budget-lowered'
    | 'approval-required'
    | 'revision-conflict'
    | 'document-unavailable';
  constructor(code: AgentPlanError['code']) {
    super(code);
    this.code = code;
  }
}
