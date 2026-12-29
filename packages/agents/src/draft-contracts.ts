import { z } from 'zod';
import { savePersonalMemorySchema } from '@tulipfarm/conversations/personal-memory-contracts';
import { uuidSchema } from '@tulipfarm/access/contracts';
import { saveAgentSchema, agentCommandStatusSchema } from './saved-contracts.ts';
import { saveWorkspaceSkillSchema, workspaceSkillReceiptSchema } from './workspace-skill-contracts.ts';
import {
  agentDefinitionSchema,
  createRecordBatchSchema,
  updateRecordBatchSchema,
  taskMutationSchema,
} from './contracts.ts';
import { agentRecordValueSchema } from './record-contracts.ts';
import { fileNameSchema, moveFingerprintSchema, shareFingerprintSchema } from '@tulipfarm/files/contracts';
import { authoredDefinitionSchema, definitionSchema } from '@tulipfarm/workflows/contracts';
import { agentSetupConsentSchema, agentSetupDetailsSchema, agentSetupReceiptSchema } from './setup-contracts.ts';
import { draftEvalCaseSchema, evalLimits } from './eval-case-contracts.ts';

export const agentDraftInputSchema = saveAgentSchema.omit({ requestId: true }).extend({
  setup: agentSetupDetailsSchema.optional(),
  expectedPolicyVersion: z.number().int().nonnegative().optional(),
  expectedActivationIds: z.array(uuidSchema).optional(),
  expectedWorkflowRevision: uuidSchema
    .nullable()
    .optional()
    .describe('Required with setup. Copy expectedWorkflowRevision from agents.context for this agent, including null.'),
  expectedWorkflowGeneration: z
    .number()
    .int()
    .positive()
    .nullable()
    .optional()
    .describe(
      'Required with setup. Copy expectedWorkflowGeneration from agents.context for this agent, including null.',
    ),
  evalCases: z
    .array(draftEvalCaseSchema)
    .max(evalLimits.draftCases)
    .optional()
    .describe(
      "Optional starter test cases for the agent's Evals: realistic messages the agent should handle, each with checks that grade its reply.",
    ),
});
const workflowNameSchema = z.string().trim().min(1).max(160);
const workflowRunBaseFields = { id: uuidSchema, createdAt: z.string() };

const workflowLifecycleInput = z.strictObject({
  workflows: z
    .array(z.strictObject({ id: uuidSchema, revision: uuidSchema, name: z.string() }))
    .min(1)
    .max(20)
    .refine(items => new Set(items.map(item => item.id)).size === items.length, 'Workflows must be distinct'),
});
const distinct = (items: { id: string }[]) => new Set(items.map(item => item.id)).size === items.length;
const agentLifecycleInput = z.strictObject({
  agents: z
    .array(z.strictObject({ id: uuidSchema, name: z.string() }))
    .min(1)
    .max(20)
    .refine(distinct, 'Agents must be distinct'),
});
const skillLifecycleInput = z.strictObject({
  skills: z
    .array(z.strictObject({ id: uuidSchema, version: z.number().int().positive(), name: z.string() }))
    .min(1)
    .max(20)
    .refine(distinct, 'Skills must be distinct'),
});
const projectSettings = z.strictObject({
  name: z.string().trim().min(1).max(160),
  instructions: z
    .string()
    .refine(value => new TextEncoder().encode(value).byteLength <= 65536, 'Instructions exceed 64 KiB'),
  archived: z.boolean(),
});
const projectDraftInput = z.strictObject({
  expectedRevision: z.number().int().nonnegative().nullable(),
  settings: projectSettings,
  current: projectSettings.nullable(),
});
const fileDraftItem = z.strictObject({
  id: uuidSchema,
  kind: z.enum(['file', 'folder']),
  name: z.string(),
  parentId: uuidSchema.nullable(),
  parentName: z.string().nullable(),
  trashed: z.boolean(),
  fingerprint: moveFingerprintSchema.optional(),
  accessChanges: z.boolean().optional(),
});
const fileDraftInput = z
  .strictObject({
    change: z.discriminatedUnion('kind', [
      z.strictObject({ kind: z.literal('rename'), name: fileNameSchema }),
      z.strictObject({ kind: z.literal('move'), parentId: uuidSchema.nullable(), parentName: z.string().nullable() }),
      z.strictObject({ kind: z.literal('trash') }),
      z.strictObject({ kind: z.literal('restore') }),
    ]),
    items: z.array(fileDraftItem).min(1).max(20).refine(distinct, 'Files must be distinct'),
  })
  .refine(input => input.change.kind !== 'rename' || input.items.length === 1, 'Rename one item at a time')
  .refine(
    input => input.change.kind !== 'move' || input.items.every(item => item.fingerprint),
    'A move needs the access check for each item',
  );
const knowledgeTitle = z.string().trim().min(1).max(512);
const knowledgeContent = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('note'), text: z.string().min(1).max(100_000) }),
  z.strictObject({ kind: z.literal('file'), fileId: uuidSchema, fileName: z.string() }),
]);
const knowledgeDraftInput = z.discriminatedUnion('operation', [
  z.strictObject({ operation: z.literal('add'), title: knowledgeTitle, content: knowledgeContent }),
  z.strictObject({
    operation: z.literal('update'),
    expectedRevisionId: uuidSchema,
    previousTitle: z.string(),
    title: knowledgeTitle,
    content: knowledgeContent,
  }),
  z.strictObject({
    operation: z.literal('remove'),
    expectedRevisionId: uuidSchema,
    title: z.string(),
    entry: z.enum(['note', 'file']),
  }),
]);
const memoryContent = savePersonalMemorySchema.shape.content;
const memoryRevision = savePersonalMemorySchema.shape.expectedRevision;
const memoryDraftInput = z.discriminatedUnion('operation', [
  z.strictObject({
    operation: z.literal('edit'),
    expectedRevision: memoryRevision,
    previousContent: z.string(),
    content: memoryContent,
  }),
  z.strictObject({
    operation: z.literal('restore'),
    expectedRevision: memoryRevision,
    previousContent: z.string(),
    content: memoryContent,
    forgotten: z.string(),
  }),
  z.strictObject({
    operation: z.literal('forget'),
    expectedRevision: memoryRevision,
    forgotten: z.string(),
  }),
]);
const shareSubject = { kind: z.enum(['individual', 'team']), id: uuidSchema, name: z.string() };
const shareAudience = z.strictObject({ names: z.array(z.string()).max(100), count: z.number().int().nonnegative() });
const fileShareDraftInput = z.strictObject({
  file: z.strictObject({ id: uuidSchema, name: z.string(), kind: z.enum(['file', 'folder']) }),
  planId: uuidSchema.nullable(),
  role: z.enum(['viewer', 'editor']),
  subjects: z
    .array(z.strictObject({ ...shareSubject, current: z.enum(['viewer', 'editor', 'manager']).nullable() }))
    .min(1)
    .max(20)
    .refine(distinct, 'People and teams must be distinct'),
  excluded: z.array(z.strictObject(shareSubject)).max(20),
  before: shareAudience,
  added: shareAudience,
  fingerprint: shareFingerprintSchema,
});
export const directChatRowLimit = 5;
export const rowReviewReasonSchema = z.enum([
  'table-change-pending',
  'table-not-named',
  'too-many-rows',
  'review-requested',
]);
export const rowsAlreadyWrittenSchema = z.strictObject({
  count: z.int().min(1).max(directChatRowLimit),
  rows: z
    .array(z.strictObject({ recordId: uuidSchema, values: createRecordBatchSchema.shape.rows.element.shape.values }))
    .max(directChatRowLimit),
});
export const retryableRunStatuses = ['failed', 'blocked'] as const;
export type RetryableRunStatus = (typeof retryableRunStatuses)[number];
export const isRetryableRunStatus = (status: string): status is RetryableRunStatus =>
  (retryableRunStatuses as readonly string[]).includes(status);

export const cancellableRunStatuses = ['queued', 'running', 'waiting'] as const;
export type CancellableRunStatus = (typeof cancellableRunStatuses)[number];
export const isCancellableRunStatus = (status: string): status is CancellableRunStatus =>
  (cancellableRunStatuses as readonly string[]).includes(status);

export const authoringProposalSchema = z.discriminatedUnion('kind', [
  z.strictObject({ kind: z.literal('agent'), targetId: uuidSchema, input: agentDraftInputSchema }),
  z.strictObject({
    kind: z.literal('skill'),
    targetId: uuidSchema,
    input: saveWorkspaceSkillSchema.omit({ requestId: true }),
  }),
  z.strictObject({
    kind: z.literal('workflow'),
    targetId: uuidSchema,
    input: z.strictObject({
      expectedRevision: uuidSchema.nullable(),
      definition: authoredDefinitionSchema,
      activate: z.boolean(),
    }),
  }),
  z.strictObject({
    kind: z.literal('workflow-activation'),
    targetId: uuidSchema,
    input: z.strictObject({ revision: uuidSchema, enabled: z.boolean(), definition: definitionSchema }),
  }),
  z.strictObject({ kind: z.literal('workflow-archive'), targetId: uuidSchema, input: workflowLifecycleInput }),
  z.strictObject({ kind: z.literal('workflow-restore'), targetId: uuidSchema, input: workflowLifecycleInput }),
  z.strictObject({
    kind: z.literal('workflow-run-retry'),
    targetId: uuidSchema,
    input: z.strictObject({
      workflowName: workflowNameSchema,
      willEnableWorkflow: z.boolean(),
      runs: z
        .array(
          z.strictObject({
            ...workflowRunBaseFields,
            status: z.enum(retryableRunStatuses),
            error: z.string().nullable(),
          }),
        )
        .min(1)
        .max(20),
    }),
  }),
  z.strictObject({
    kind: z.literal('workflow-run-start'),
    targetId: uuidSchema,
    input: z.strictObject({
      workflowName: workflowNameSchema,
      input: z.record(z.string(), z.unknown()).default({}),
    }),
  }),
  z.strictObject({
    kind: z.literal('workflow-run-cancel'),
    targetId: uuidSchema,
    input: z.strictObject({
      workflowName: workflowNameSchema,
      runs: z
        .array(
          z.strictObject({
            ...workflowRunBaseFields,
            status: z.enum(cancellableRunStatuses),
          }),
        )
        .min(1)
        .max(20),
    }),
  }),
  z.strictObject({ kind: z.literal('agent-archive'), targetId: uuidSchema, input: agentLifecycleInput }),
  z.strictObject({ kind: z.literal('agent-restore'), targetId: uuidSchema, input: agentLifecycleInput }),
  z.strictObject({ kind: z.literal('skill-archive'), targetId: uuidSchema, input: skillLifecycleInput }),
  z.strictObject({ kind: z.literal('skill-restore'), targetId: uuidSchema, input: skillLifecycleInput }),
  z.strictObject({ kind: z.literal('project'), targetId: uuidSchema, input: projectDraftInput }),
  z.strictObject({ kind: z.literal('files'), targetId: uuidSchema, input: fileDraftInput }),
  z.strictObject({ kind: z.literal('file-share'), targetId: uuidSchema, input: fileShareDraftInput }),
  z.strictObject({ kind: z.literal('knowledge'), targetId: uuidSchema, input: knowledgeDraftInput }),
  z.strictObject({ kind: z.literal('memory'), input: memoryDraftInput }),
  z.strictObject({
    kind: z.literal('task-comment'),
    input: z.strictObject({
      tableId: uuidSchema,
      rowId: uuidSchema,
      key: z.string().regex(/^TUL-\d{1,10}$/),
      body: z.string().trim().min(1),
      mentions: z.array(uuidSchema).max(50),
      attachments: z.array(uuidSchema).max(5),
    }),
  }),
  z.strictObject({
    kind: z.literal('row'),
    input: z.discriminatedUnion('tool', [
      ...taskMutationSchema.options,
      createRecordBatchSchema,
      updateRecordBatchSchema,
    ]),
    reason: rowReviewReasonSchema.optional(),
    written: rowsAlreadyWrittenSchema.optional(),
    before: z.record(uuidSchema, z.record(z.string(), agentRecordValueSchema)).optional(),
    attachments: z.array(uuidSchema).min(1).max(10).optional(),
  }),
]);
export const draftDecisionSchema = z.strictObject({
  commandId: uuidSchema,
  digest: z.string().regex(/^[a-f0-9]{64}$/),
  decision: z.enum(['save', 'activate', 'dismiss', 'continue']),
  consent: agentSetupConsentSchema.optional(),
});
export const workflowActivationOutcomeSchema = z.enum([
  'not-requested',
  'activated',
  'disabled',
  'sponsor-required',
  'audience-required',
]);
const inactiveReasons = {
  'not-requested': 'activation wasn’t requested',
  'kept-off': 'you asked to keep it off',
  'not-allowed': 'you don’t have permission to activate it',
  'setup-missing': 'its access and triggers weren’t set up',
};
const inactiveReasonSchema = z.enum(['not-requested', 'kept-off', 'not-allowed', 'setup-missing']);
export const inactiveAgentReply = (reason: z.infer<typeof inactiveReasonSchema>) =>
  `still inactive because ${inactiveReasons[reason]}.`;
export const automaticAgentSaveSchema = z
  .object({
    decision: z.enum(['workspace-policy', 'plan-approval', 'chat-pre-approval']),
    status: z.literal('saving'),
    agentId: z.uuid(),
    receipt: agentCommandStatusSchema,
    setupReceipt: agentSetupReceiptSchema.optional(),
    inactiveReason: inactiveReasonSchema.optional(),
    url: z.string().optional(),
    instruction: z.string().optional(),
    error: z.never().optional(),
    executed: z.literal(true).optional(),
  })
  .refine(
    save => save.agentId === save.receipt.agentId && (!save.setupReceipt || save.agentId === save.setupReceipt.agentId),
  );

export const draftOutcomeSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('dismissed') }),
  z.object({ kind: z.literal('unavailable') }),
  z.object({
    kind: z.literal('agent'),
    receipt: agentCommandStatusSchema,
    setupReceipt: agentSetupReceiptSchema.optional(),
  }),
  z.object({ kind: z.literal('builder'), agentId: z.uuid(), setupReceipt: agentSetupReceiptSchema.optional() }),
  z.object({ kind: z.literal('skill'), receipt: workspaceSkillReceiptSchema }),
  z.object({
    kind: z.literal('workflow'),
    workflowId: z.uuid(),
    revision: z.uuid(),
    enabled: z.boolean(),
    nextRunAt: z.string().nullable(),
    activation: workflowActivationOutcomeSchema,
    recoveredRunId: z.uuid().nullable().optional(),
  }),
  z.object({
    kind: z.literal('row'),
    operation: z.enum(['create', 'update', 'delete']),
    recordId: z.uuid(),
    recordIds: z.array(z.uuid()).optional(),
  }),
  z.object({ kind: z.literal('workflow-archive'), workflowIds: z.array(z.uuid()) }),
  z.object({ kind: z.literal('workflow-restore'), workflowIds: z.array(z.uuid()) }),
  z.object({
    kind: z.literal('workflow-run-retry'),
    workflowId: z.uuid(),
    runs: z.array(z.object({ sourceRunId: z.uuid(), runId: z.uuid() })),
  }),
  z.object({
    kind: z.literal('workflow-run-start'),
    workflowId: z.uuid(),
    runId: z.uuid(),
  }),
  z.object({
    kind: z.literal('workflow-run-cancel'),
    workflowId: z.uuid(),
    runIds: z.array(z.uuid()),
  }),
  z.object({ kind: z.literal('agent-archive'), agentIds: z.array(z.uuid()) }),
  z.object({ kind: z.literal('agent-restore'), agentIds: z.array(z.uuid()) }),
  z.object({ kind: z.literal('skill-archive'), skillIds: z.array(z.uuid()) }),
  z.object({ kind: z.literal('skill-restore'), skillIds: z.array(z.uuid()) }),
  z.object({ kind: z.literal('project'), projectId: z.uuid(), revision: z.number().int() }),
  z.object({
    kind: z.literal('files'),
    change: z.enum(['rename', 'move', 'trash', 'restore']),
    fileIds: z.array(z.uuid()),
  }),
  z.object({
    kind: z.literal('file-share'),
    fileId: z.uuid(),
    role: z.enum(['viewer', 'editor']),
    subjects: z.array(z.object({ kind: z.enum(['individual', 'team']), id: z.uuid() })),
  }),
  z.object({
    kind: z.literal('knowledge'),
    operation: z.enum(['add', 'update', 'remove']),
    documentId: z.uuid(),
  }),
  z.object({ kind: z.literal('memory'), operation: z.enum(['edit', 'restore', 'forget']), revision: z.number().int() }),
  z.object({ kind: z.literal('task-comment'), itemId: z.uuid() }),
]);
export const agentDraftChangeSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('create') }),
  z.object({
    kind: z.literal('update'),
    agentId: z.uuid(),
    current: z.object({ name: z.string(), changedFields: z.array(agentDefinitionSchema.keyof()) }).nullable(),
  }),
]);
export const rowDraftTableSchema = z.object({
  name: z.string(),
  archived: z.boolean().default(false),
  labelFieldIds: z.array(z.string()).default([]),
  fields: z.array(
    z.object({
      id: z.string(),
      label: z.string(),
      kind: z.string(),
      options: z.array(z.object({ id: z.string(), label: z.string() })).optional(),
    }),
  ),
});
const filterLabelsSchema = z.object({
  field: z.string(),
  match: z.enum(['is', 'is-not', 'lt', 'lte', 'gt', 'gte', 'is-empty', 'is-not-empty']),
  value: z.string().nullable(),
});
export const decisionReceiptSchema = z.strictObject({
  kind: z.literal('decision-receipt'),
  input: z.strictObject({
    of: z.enum(authoringProposalSchema.options.map(option => option.shape.kind.value)),
    change: z.enum([
      'create',
      'update',
      'delete',
      'activate',
      'disable',
      'archive',
      'restore',
      'retry',
      'start',
      'cancel',
      'rename',
      'move',
      'trash',
      'share',
      'add',
      'remove',
      'edit',
      'forget',
    ]),
  }),
});
export type DecisionReceipt = z.infer<typeof decisionReceiptSchema>;
export const draftViewSchema = z.object({
  id: z.uuid(),
  digest: draftDecisionSchema.shape.digest,
  proposal: z.discriminatedUnion('kind', [
    ...authoringProposalSchema.options,
    z.strictObject({
      kind: z.literal('knowledge-receipt'),
      targetId: uuidSchema,
      input: z.strictObject({
        operation: z.enum(['add', 'update', 'remove']),
        entry: z.enum(['note', 'file']),
      }),
    }),
    decisionReceiptSchema,
  ]),
  status: z.enum(['pending', 'stale', 'preparing', 'saved', 'active', 'failed', 'dismissed', 'continued']),
  outcome: draftOutcomeSchema.nullable(),
  replaced: z.boolean().default(false),
  agentChange: agentDraftChangeSchema.nullable().default(null),
  workflowNextRunAt: z.string().nullable().default(null),
  workflowRecordSource: z
    .object({ table: z.string(), field: z.string(), filter: filterLabelsSchema.nullable() })
    .nullable()
    .default(null),
  workflowRowSource: z
    .object({ table: z.string(), fields: z.array(z.string()), filter: filterLabelsSchema.nullable() })
    .nullable()
    .default(null),
  workflowTableStepSources: z
    .array(z.object({ id: z.string(), table: z.string(), fields: z.record(z.string(), z.string()) }))
    .default([]),
  rowTable: rowDraftTableSchema.nullable().default(null),
  rowCurrent: z.record(z.string(), agentRecordValueSchema).nullable().default(null),
  rowCurrents: z.record(z.string(), z.record(z.string(), agentRecordValueSchema)).nullable().default(null),
});
export type AuthoringProposal = z.infer<typeof authoringProposalSchema>;
export type RowProposal = Extract<AuthoringProposal, { kind: 'row' }>;
export type WorkflowProposal = Extract<AuthoringProposal, { kind: 'workflow' | 'workflow-activation' }>;
export type WorkflowLifecycleProposal = Extract<AuthoringProposal, { kind: 'workflow-archive' | 'workflow-restore' }>;
export const isWorkflowLifecycle = (proposal: AuthoringProposal): proposal is WorkflowLifecycleProposal =>
  proposal.kind === 'workflow-archive' || proposal.kind === 'workflow-restore';
export type WorkflowRunProposal = Extract<
  AuthoringProposal,
  { kind: 'workflow-run-retry' | 'workflow-run-start' | 'workflow-run-cancel' }
>;
export const isWorkflowRun = (proposal: AuthoringProposal): proposal is WorkflowRunProposal =>
  proposal.kind === 'workflow-run-retry' ||
  proposal.kind === 'workflow-run-start' ||
  proposal.kind === 'workflow-run-cancel';
export type DefinitionLifecycleProposal = Extract<
  AuthoringProposal,
  { kind: 'agent-archive' | 'agent-restore' | 'skill-archive' | 'skill-restore' }
>;
export const isDefinitionLifecycle = (proposal: AuthoringProposal): proposal is DefinitionLifecycleProposal =>
  ['agent-archive', 'agent-restore', 'skill-archive', 'skill-restore'].includes(proposal.kind);
export type ProjectProposal = Extract<AuthoringProposal, { kind: 'project' }>;
export type FilesProposal = Extract<AuthoringProposal, { kind: 'files' }>;
export type FileShareProposal = Extract<AuthoringProposal, { kind: 'file-share' }>;
export type KnowledgeProposal = Extract<AuthoringProposal, { kind: 'knowledge' }>;
export type MemoryProposal = Extract<AuthoringProposal, { kind: 'memory' }>;
export type TaskCommentProposal = Extract<AuthoringProposal, { kind: 'task-comment' }>;
export type DraftOutcome = z.infer<typeof draftOutcomeSchema>;
export type DraftView = z.infer<typeof draftViewSchema>;
export type AgentDraftChange = z.infer<typeof agentDraftChangeSchema>;
export type AgentDefinitionField = keyof z.infer<typeof agentDefinitionSchema>;
