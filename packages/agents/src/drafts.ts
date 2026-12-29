import { createHash } from 'node:crypto';
import { z } from 'zod';
import {
  AccessDenied,
  canAccessTable,
  currentMember,
  deferRemoteSourceChecks,
  flushDeferredRemoteSourceChecks,
  type HumanActor,
  lockAndResolvePrincipal,
  requireNoMcpDerived,
  requireTablePermission,
  SourceAuthorizationUnavailable,
  sourceDependenciesSchema,
  uuidSchema,
} from '@tulipfarm/access';
import { activeGeneration, readableGeneration, GenerationError, identity } from '@tulipfarm/tables/store';
import { TableError } from '@tulipfarm/tables/service-contracts';
import { TaskTableError } from '@tulipfarm/tables/tasks-table';
import { canonicalJson } from '@tulipfarm/tables/canonical';
import { currentActivation, relation, type AgentStorage, type AgentTransaction } from './store.ts';
import { planCompatibility, wakePlanWait } from './plans.ts';
import { createAgentAuthoring } from './authoring.ts';
import { resolveProcedures } from './workspace-skills.ts';
import { requireAgentCreation, requireAgentPermission } from './saved-policy.ts';
import { requireTableEnrollment } from './data-scope.ts';
import { AgentError } from './saved-contracts.ts';
import type { ModelFamilyEligibility } from './model-policy-contracts.ts';
import { agentDefinitionSchema } from './contracts.ts';
import {
  authoringProposalSchema,
  draftDecisionSchema,
  draftOutcomeSchema,
  draftViewSchema,
  isDefinitionLifecycle,
  isWorkflowLifecycle,
  isWorkflowRun,
  type AgentDraftChange,
  type AuthoringProposal,
  type DecisionReceipt,
  type DraftOutcome,
  type KnowledgeProposal,
  type MemoryProposal,
  type RowProposal,
  type WorkflowProposal,
} from './draft-contracts.ts';
import { batchRecordIds, createAgentRecordTools } from './record-tools.ts';
import { archivedEvidenceTargets, archivedRestoreTargets, requireDraftSources } from './draft-sources.ts';
import { bindFileSources } from '@tulipfarm/conversations/file-references';
import { createWorkflowDrafts, previewWorkflowRuns } from './workflow-drafts.ts';
import { createDefinitionLifecycleDrafts } from './definition-lifecycle-drafts.ts';
import { createProjectDrafts } from './project-drafts.ts';
import { createFileDrafts } from './file-drafts.ts';
import { createFileShareDrafts } from './file-share-drafts.ts';
import { createKnowledgeDrafts } from './knowledge-drafts.ts';
import { applyMemory, memoryError, memoryStale, requireMemoryChat } from './memory-drafts.ts';
import {
  forgetOwnMemoryText,
  keepForgetScrubVersion,
  listOwnMemoryFiles,
  readOwnMemoryFile,
  readOwnMemoryForModel,
  writeOwnMemoryFile,
  type SaveMemoryFile,
} from '@tulipfarm/conversations/personal-memory';
import type { FileBytes } from '@tulipfarm/files';
import type { GitHubSubscriptions } from '@tulipfarm/workflows/github-triggers';
import type { Work } from '@tulipfarm/workflows/contracts';
import { requireSharedMcpSlots } from '@tulipfarm/access';
import { requireSkillGrant } from '@tulipfarm/access';
import { commonCompatibility } from '@tulipfarm/workspace-storage/runtime';
import { createAgentSetup, type AgentSetupOptions } from './setup.ts';
import { agentSetupSchema } from './setup-contracts.ts';
import { agentLinkedWorkflow } from './agent-trigger-workflows.ts';
import { agentWorkflowCommonVersion } from '@tulipfarm/workflows';
import { closeUnavailableDraft } from '@tulipfarm/conversations/activity';
import { chatAccess } from '@tulipfarm/conversations/chat-access';
import { attachChatFiles, borrowChatAttachments } from './row-attachments.ts';
import { rowExists } from './row-assignments.ts';
import { postComment } from './row-work.ts';

const sourcesSchema = sourceDependenciesSchema;
const rowSchema = z.object({
  id: z.uuid(),
  digest: z.string(),
  proposal: authoringProposalSchema,
  sources: sourcesSchema,
});
type Origin = { conversationId: string; turnId: string; sources: z.infer<typeof sourcesSchema> };
const isWorkflow = (proposal: AuthoringProposal): proposal is WorkflowProposal =>
  proposal.kind === 'workflow' || proposal.kind === 'workflow-activation';
const rowOperation = ({ input }: RowProposal) =>
  input.tool === 'rows.create' || input.tool === 'rows.create.batch'
    ? ('create' as const)
    : input.tool === 'rows.update' || input.tool === 'rows.update.batch'
      ? ('update' as const)
      : ('delete' as const);
function proposalChange(proposal: AuthoringProposal): DecisionReceipt['input']['change'] {
  switch (proposal.kind) {
    case 'agent':
      return proposal.input.expectedSavedRevision === null ? 'create' : 'update';
    case 'skill':
      return proposal.input.expectedVersion === 0 ? 'create' : 'update';
    case 'workflow':
      return proposal.input.expectedRevision === null ? 'create' : 'update';
    case 'workflow-activation':
      return proposal.input.enabled ? 'activate' : 'disable';
    case 'workflow-archive':
    case 'agent-archive':
    case 'skill-archive':
      return 'archive';
    case 'workflow-restore':
    case 'agent-restore':
    case 'skill-restore':
      return 'restore';
    case 'workflow-run-retry':
      return 'retry';
    case 'workflow-run-start':
      return 'start';
    case 'workflow-run-cancel':
      return 'cancel';
    case 'project': {
      const { current, settings } = proposal.input;
      if (!current) return 'create';
      if (settings.archived === current.archived) return 'update';
      return settings.archived ? 'archive' : 'restore';
    }
    case 'files':
      return proposal.input.change.kind;
    case 'file-share':
      return 'share';
    case 'knowledge':
    case 'memory':
      return proposal.input.operation;
    case 'task-comment':
      return 'add';
    case 'row':
      return rowOperation(proposal);
  }
}
function decidedStatus(outcome: DraftOutcome): z.infer<typeof draftViewSchema>['status'] {
  const setupStatus = outcome.kind === 'agent' || outcome.kind === 'builder' ? outcome.setupReceipt?.status : undefined;
  if (setupStatus) return setupStatus === 'conflict' ? 'stale' : setupStatus === 'blocked' ? 'failed' : setupStatus;
  switch (outcome.kind) {
    case 'unavailable':
      return 'failed';
    case 'dismissed':
      return 'dismissed';
    case 'builder':
      return 'continued';
    case 'agent':
      return outcome.receipt.status === 'accepted'
        ? 'saved'
        : outcome.receipt.status === 'conflict'
          ? 'stale'
          : outcome.receipt.status;
    default:
      return 'saved';
  }
}
const rowRecordIds = (id: string, { input }: RowProposal) =>
  input.tool === 'rows.create'
    ? [id]
    : input.tool === 'rows.create.batch'
      ? batchRecordIds(id, input.rows.length)
      : input.tool === 'rows.update.batch'
        ? input.rows.map(row => row.recordId)
        : [input.recordId];
const staleRowError = (error: unknown) =>
  (error instanceof GenerationError &&
    ['not-active', 'not-found', 'stale-record', 'stale-generation', 'linked-record', 'duplicate-key'].includes(
      error.code,
    )) ||
  (error instanceof TableError &&
    ['applied-revision-conflict', 'table-maintenance', 'table-not-found'].includes(error.code));

async function applyRow(
  bound: AgentStorage,
  tx: AgentTransaction,
  workspaceId: string,
  actor: HumanActor,
  chatId: string,
  id: string,
  proposal: RowProposal,
) {
  await writeRow(bound, workspaceId, actor, id, proposal);
  if (proposal.attachments)
    await attachChatFiles(
      tx,
      actor,
      chatId,
      { tableId: proposal.input.tableId, rowId: rowRecordIds(id, proposal)[0]! },
      proposal.attachments,
    );
}
async function writeRow(
  bound: AgentStorage,
  workspaceId: string,
  actor: HumanActor,
  id: string,
  { input }: RowProposal,
) {
  const records = createAgentRecordTools(bound);
  if (input.tool === 'rows.create.batch') return records.createRecords(workspaceId, actor, input, id);
  if (input.tool === 'rows.update.batch') return records.updateRecords(workspaceId, actor, input);
  if (input.tool === 'rows.create')
    return records.createRecord(workspaceId, actor, input.tableId, input.expectedAppliedRevision, input.values, id);
  if (input.tool === 'rows.update')
    return records.updateRecord(
      workspaceId,
      actor,
      input.tableId,
      input.expectedAppliedRevision,
      input.recordId,
      input.values,
      input.expectedToken,
    );
  return records.deleteRecord(
    workspaceId,
    actor,
    input.tableId,
    input.expectedAppliedRevision,
    input.recordId,
    input.expectedToken,
  );
}
function rowOutcome(id: string, proposal: RowProposal): DraftOutcome {
  const recordIds = rowRecordIds(id, proposal);
  return {
    kind: 'row',
    operation: rowOperation(proposal),
    recordId: recordIds[0]!,
    ...((proposal.input.tool === 'rows.create.batch' || proposal.input.tool === 'rows.update.batch') && { recordIds }),
  };
}
async function savepoint<T>(tx: AgentTransaction, operation: () => Promise<T>, keep: boolean) {
  await tx.client.query('SAVEPOINT tf_row_draft');
  try {
    const result = await operation();
    await tx.client.query(keep ? 'RELEASE SAVEPOINT tf_row_draft' : 'ROLLBACK TO SAVEPOINT tf_row_draft');
    return result;
  } catch (error) {
    await tx.client.query('ROLLBACK TO SAVEPOINT tf_row_draft');
    throw error;
  }
}

export type SlackTurnAudience = (
  tx: AgentTransaction,
  workspaceId: string,
  actor: HumanActor,
  eventId: string,
) => Promise<void>;

export function createAuthoringDrafts(
  runtime: AgentStorage,
  eligible?: ModelFamilyEligibility,
  wake?: (work: Work) => Promise<void>,
  setupOptions?: AgentSetupOptions,
  slackTurnAudience?: SlackTurnAudience,
  githubSubscriptions?: GitHubSubscriptions,
  fileBytes?: FileBytes,
) {
  async function transaction<T>(
    workspaceId: string,
    user: string | HumanActor,
    write: boolean | string,
    operation: (tx: AgentTransaction, actor: HumanActor, bound: AgentStorage) => Promise<T>,
  ) {
    const run = () =>
      runtime.transaction(uuidSchema.parse(workspaceId), commonCompatibility, async tx => {
        const exclusive =
          typeof write === 'boolean'
            ? write
            : (
                await tx.client.query(
                  `SELECT proposal->>'kind' AS kind FROM ${relation(tx, 'tf_chat_authoring_drafts')} WHERE id=$1`,
                  [write],
                )
              ).rows[0]?.kind?.startsWith('workflow') === true;
        const actor = await lockAndResolvePrincipal(tx, user, exclusive ? 'write' : 'read');
        await currentMember(tx, actor);
        const bound: AgentStorage = {
          transactionBound: true,
          transaction: async (workspace, range, action) => {
            if (workspace !== workspaceId || tx.commonVersion < range.minimum || tx.commonVersion > range.maximum)
              throw new AccessDenied();
            return action(tx);
          },
        };
        const result = await operation(tx, actor, bound);
        flushDeferredRemoteSourceChecks();
        return result;
      });
    return runtime.transactionBound ? run() : deferRemoteSourceChecks(run);
  }
  async function owned(tx: AgentTransaction, actor: HumanActor, chatId: string, lock = true) {
    if (!(await chatAccess(tx, actor, chatId, 'read', lock)).owner) throw new AccessDenied();
  }
  async function writable(
    tx: AgentTransaction,
    actor: HumanActor,
    proposal: AuthoringProposal,
    bound: AgentStorage,
    workspaceId: string,
  ) {
    if (isWorkflow(proposal)) return createWorkflowDrafts(bound, workspaceId).writable(actor, proposal);
    if (isWorkflowLifecycle(proposal))
      return createWorkflowDrafts(bound, workspaceId).lifecycleWritable(actor, proposal);
    if (isWorkflowRun(proposal)) return createWorkflowDrafts(bound, workspaceId).runActionWritable(actor, proposal);
    if (isDefinitionLifecycle(proposal))
      return createDefinitionLifecycleDrafts(bound, workspaceId).writable(tx, actor, proposal);
    if (proposal.kind === 'project') return createProjectDrafts(bound, workspaceId).writable(tx, actor, proposal);
    if (proposal.kind === 'files') return createFileDrafts(bound, workspaceId).writable(tx, actor, proposal);
    if (proposal.kind === 'file-share') return createFileShareDrafts(bound, workspaceId).writable(tx, actor, proposal);
    if (proposal.kind === 'knowledge') return createKnowledgeDrafts(bound, workspaceId).writable(actor, proposal);
    if (proposal.kind === 'memory') return;
    if (proposal.kind === 'task-comment')
      return requireTablePermission(tx, actor, proposal.input.tableId, 'table.row.read');
    if (proposal.kind === 'row') {
      await requireTablePermission(tx, actor, proposal.input.tableId, 'table.row.read');
      return requireTablePermission(tx, actor, proposal.input.tableId, `table.row.${rowOperation(proposal)}`);
    }
    if (proposal.kind === 'agent') {
      if (proposal.input.setup) {
        if (proposal.input.expectedPolicyVersion === undefined || proposal.input.expectedActivationIds === undefined)
          throw new AgentError('setup-review-versions-required', 400);
        if (
          proposal.input.expectedWorkflowRevision === undefined ||
          proposal.input.expectedWorkflowGeneration === undefined
        )
          throw new AgentError('setup-draft-outdated', 400);
        agentSetupSchema.parse({
          ...proposal.input.setup,
          definition: proposal.input.definition,
          owningTeamId: proposal.input.owningTeamId,
        });
      }
      await requireSharedMcpSlots(tx, proposal.input.definition);
      if (proposal.input.expectedSavedRevision === null)
        await requireAgentCreation(tx, actor, proposal.input.owningTeamId);
      else await requireAgentPermission(tx, actor, proposal.targetId, 'edit');
      if (proposal.input.setup)
        await requireTableEnrollment(
          tx,
          actor,
          proposal.input.setup.enrollment,
          proposal.input.setup.scope,
          proposal.targetId,
        );
    } else {
      const current = (
        await tx.client.query(`SELECT creator_id FROM ${relation(tx, 'tf_workspace_skills')} WHERE id=$1`, [
          proposal.targetId,
        ])
      ).rows[0];
      if (current) await requireSkillGrant(tx, actor, proposal.targetId, 'manage');
    }
  }
  async function superseded(tx: AgentTransaction, id: string, targetId: string) {
    return (
      (
        await tx.client.query(
          `SELECT 1 FROM ${relation(tx, 'tf_chat_authoring_drafts')} older JOIN ${relation(tx, 'tf_chat_authoring_drafts')} newer ON newer.conversation_id=older.conversation_id AND newer.created_at>older.created_at AND newer.proposal->>'kind'=older.proposal->>'kind' WHERE older.id=$1 AND newer.proposal->>'targetId'=$2 LIMIT 1`,
          [id, targetId],
        )
      ).rowCount !== 0
    );
  }
  async function chatWorkflow(
    tx: AgentTransaction,
    conversationId: string,
    proposal: Extract<WorkflowProposal, { kind: 'workflow' }>,
  ): Promise<AuthoringProposal> {
    if (proposal.input.expectedRevision !== null) return proposal;
    const earlier = z
      .object({ target: z.uuid(), decided: z.boolean() })
      .optional()
      .parse(
        (
          await tx.client.query(
            `SELECT draft.proposal->>'targetId' AS target, decision.draft_id IS NOT NULL AS decided FROM ${relation(tx, 'tf_chat_authoring_drafts')} draft LEFT JOIN ${relation(tx, 'tf_chat_authoring_decisions')} decision ON decision.draft_id=draft.id WHERE draft.conversation_id=$1 AND draft.proposal->>'kind'='workflow' AND draft.proposal->'input'->'expectedRevision'='null'::jsonb ORDER BY draft.created_at DESC LIMIT 1`,
            [conversationId],
          )
        ).rows[0],
      );
    if (!earlier || earlier.decided) return proposal;
    return { ...proposal, targetId: earlier.target };
  }
  async function stale(
    tx: AgentTransaction,
    proposal: AuthoringProposal,
    actor: HumanActor,
    bound: AgentStorage,
    workspaceId: string,
    id: string,
  ) {
    if (isWorkflow(proposal))
      return (
        (await superseded(tx, id, proposal.targetId)) || createWorkflowDrafts(bound, workspaceId).stale(actor, proposal)
      );
    if (isWorkflowLifecycle(proposal)) return createWorkflowDrafts(bound, workspaceId).lifecycleStale(actor, proposal);
    if (isWorkflowRun(proposal)) return createWorkflowDrafts(bound, workspaceId).runActionStale(actor, proposal);
    if (isDefinitionLifecycle(proposal)) return createDefinitionLifecycleDrafts(bound, workspaceId).stale(tx, proposal);
    if (proposal.kind === 'project') return createProjectDrafts(bound, workspaceId).stale(tx, proposal);
    if (proposal.kind === 'files') return createFileDrafts(bound, workspaceId).stale(tx, proposal);
    if (proposal.kind === 'file-share') return createFileShareDrafts(bound, workspaceId).stale(tx, actor, proposal);
    if (proposal.kind === 'knowledge') return createKnowledgeDrafts(bound, workspaceId).stale(actor, proposal);
    if (proposal.kind === 'memory') return memoryStale(tx, actor, proposal);
    if (proposal.kind === 'task-comment') return !(await rowExists(tx, proposal.input.tableId, proposal.input.rowId));
    if (proposal.kind === 'row') {
      const { tableId, expectedAppliedRevision } = proposal.input;
      if (
        (await tx.client.query(`SELECT maintenance FROM ${relation(tx, 'tf_table_catalog')} WHERE id=$1`, [tableId]))
          .rows[0]?.maintenance !== false
      )
        return true;
      try {
        if ((await activeGeneration(tx, tableId)).revision !== expectedAppliedRevision) return true;
      } catch (error) {
        if (error instanceof GenerationError) return true;
        throw error;
      }
      if (proposal.input.tool === 'rows.create.batch') {
        for (const recordId of rowRecordIds(id, proposal))
          if ((await identity(tx, tableId, recordId)) !== null) return true;
        return false;
      }
      if (proposal.input.tool === 'rows.update.batch') {
        for (const row of proposal.input.rows) {
          const current = await identity(tx, tableId, row.recordId);
          if (!current?.live || current.token !== row.expectedToken) return true;
        }
        return false;
      }
      const current = await identity(tx, tableId, rowRecordIds(id, proposal)[0]!);
      return proposal.input.tool === 'rows.create'
        ? current !== null
        : !current?.live || current.token !== proposal.input.expectedToken;
    }
    if (proposal.kind === 'skill') {
      const current = (
        await tx.client.query(`SELECT version FROM ${relation(tx, 'tf_workspace_skills')} WHERE id=$1`, [
          proposal.targetId,
        ])
      ).rows[0];
      return (current?.version ?? 0) !== proposal.input.expectedVersion;
    }
    const head = (await tx.client.query(`SELECT revision FROM ${relation(tx, 'tf_soul_head')} WHERE id=1`)).rows[0];
    const item = (
      await tx.client.query(
        `SELECT saved_revision,owning_team_id,deleted_at FROM ${relation(tx, 'tf_agents')} WHERE id=$1`,
        [proposal.targetId],
      )
    ).rows[0];
    if (proposal.input.setup) {
      const policy = (
        await tx.client.query(`SELECT policy_version FROM ${relation(tx, 'tf_agents')} WHERE id=$1`, [
          proposal.targetId,
        ])
      ).rows[0];
      if ((policy?.policy_version ?? 0) !== proposal.input.expectedPolicyVersion) return true;
      const active = (
        await tx.client.query(
          `SELECT a.id FROM ${relation(tx, 'tf_agent_activations')} a WHERE a.agent_id=$1 AND a.revoked_at IS NULL AND ${currentActivation(tx)} ORDER BY a.id`,
          [proposal.targetId],
        )
      ).rows.map(row => z.uuid().parse(row.id));
      if (canonicalJson(active) !== canonicalJson([...(proposal.input.expectedActivationIds ?? [])].sort()))
        return true;
      if ((tx as AgentTransaction & { commonVersion: number }).commonVersion >= agentWorkflowCommonVersion) {
        const linked = await agentLinkedWorkflow(tx, proposal.targetId);
        if (
          (linked?.revision ?? null) !== (proposal.input.expectedWorkflowRevision ?? null) ||
          (linked?.generation ?? null) !== (proposal.input.expectedWorkflowGeneration ?? null) ||
          linked?.archived
        )
          return true;
      }
    }
    return (
      head?.revision !== proposal.input.expectedSoulRevision ||
      (proposal.input.expectedSavedRevision === null
        ? Boolean(item)
        : !item ||
          item.saved_revision !== proposal.input.expectedSavedRevision ||
          (!proposal.input.setup && item.owning_team_id !== proposal.input.owningTeamId) ||
          Boolean(item.deleted_at))
    );
  }
  async function agentChange(
    tx: AgentTransaction,
    actor: HumanActor,
    proposal: AuthoringProposal,
  ): Promise<AgentDraftChange | null> {
    if (proposal.kind !== 'agent') return null;
    if (proposal.input.expectedSavedRevision === null) return { kind: 'create' };
    const update = { kind: 'update' as const, agentId: proposal.targetId, current: null };
    try {
      await requireAgentPermission(tx, actor, proposal.targetId, 'read');
    } catch (error) {
      if (error instanceof AccessDenied) return update;
      throw error;
    }
    const base = z
      .object({ definition: agentDefinitionSchema })
      .optional()
      .parse(
        (
          await tx.client.query(
            `SELECT d.definition FROM ${relation(tx, 'tf_agent_saved_revisions')} s JOIN ${relation(tx, 'tf_agent_definitions')} d ON d.agent_id=s.agent_id AND d.revision=s.definition_revision WHERE s.agent_id=$1 AND s.soul_revision=$2`,
            [proposal.targetId, proposal.input.expectedSavedRevision],
          )
        ).rows[0],
      )?.definition;
    if (!base) return update;
    const next = proposal.input.definition;
    const effective = (definition: typeof next, field: keyof typeof next) => {
      const value = field === 'responseRule' ? (definition.responseRule ?? 'tag') : definition[field];
      return canonicalJson(value === undefined || (Array.isArray(value) && value.length === 0) ? null : value);
    };
    const changedFields = agentDefinitionSchema
      .keyof()
      .options.filter(field => effective(base, field) !== effective(next, field));
    return { ...update, current: { name: base.name, changedFields } };
  }
  async function rowView(
    tx: AgentTransaction,
    actor: HumanActor,
    bound: AgentStorage,
    workspaceId: string,
    id: string,
    proposal: AuthoringProposal,
  ) {
    if (proposal.kind !== 'row' || !(await canAccessTable(tx, actor, proposal.input.tableId, 'table.row.read')))
      return { rowTable: null, rowCurrent: null };
    const { input } = proposal;
    let definition;
    try {
      definition = (await readableGeneration(tx, input.tableId)).definition;
    } catch (error) {
      if (error instanceof GenerationError) return { rowTable: null, rowCurrent: null };
      throw error;
    }
    const rowTable = {
      name: definition.label,
      archived: Boolean(
        (
          await tx.client.query(`SELECT archived_at FROM ${relation(tx, 'tf_table_catalog')} WHERE id=$1`, [
            input.tableId,
          ])
        ).rows[0]?.archived_at,
      ),
      labelFieldIds:
        definition.uniqueKeys[0]?.fieldIds ??
        [(definition.fields.find(field => field.kind === 'text') ?? definition.fields[0])?.id].filter(
          id => id !== undefined,
        ),
      fields: definition.fields.map(field => ({
        id: field.id,
        label: field.label,
        kind: field.kind,
        ...('options' in field
          ? { options: field.options.map(option => ({ id: option.id, label: option.label })) }
          : {}),
      })),
    };
    if (input.tool === 'rows.create' || input.tool === 'rows.create.batch') return { rowTable, rowCurrent: null };
    if (input.tool === 'rows.update.batch') {
      if (proposal.before) return { rowTable, rowCurrent: null, rowCurrents: proposal.before };
      const rowCurrents: NonNullable<z.infer<typeof draftViewSchema>['rowCurrents']> = {};
      try {
        for (const row of input.rows) {
          const record = await savepoint(
            tx,
            () =>
              createAgentRecordTools(bound).getRecord(
                workspaceId,
                actor,
                input.tableId,
                input.expectedAppliedRevision,
                row.recordId,
              ),
            false,
          );
          if (record) rowCurrents[row.recordId] = record.values;
        }
      } catch (error) {
        if (staleRowError(error) || error instanceof AccessDenied) return { rowTable, rowCurrent: null };
        throw error;
      }
      return { rowTable, rowCurrent: null, rowCurrents };
    }
    try {
      const record = await savepoint(
        tx,
        () =>
          createAgentRecordTools(bound).getRecord(
            workspaceId,
            actor,
            input.tableId,
            input.expectedAppliedRevision,
            input.recordId,
          ),
        false,
      );
      return { rowTable, rowCurrent: record?.values ?? null };
    } catch (error) {
      if (staleRowError(error) || error instanceof AccessDenied) return { rowTable, rowCurrent: null };
      throw error;
    }
  }
  async function requireSources(
    tx: AgentTransaction,
    workspaceId: string,
    actor: HumanActor,
    chatId: string,
    proposal:
      | { kind: Exclude<AuthoringProposal['kind'], 'agent-restore'> }
      | Extract<AuthoringProposal, { kind: 'agent-restore' }>,
    sources: z.infer<typeof sourcesSchema>,
  ) {
    const archivedTargets = new Set([
      ...((await archivedEvidenceTargets(tx, actor, chatId, sources)) ?? []),
      ...(proposal.kind === 'agent-restore'
        ? await archivedRestoreTargets(
            tx,
            actor,
            proposal.input.agents.map(agent => agent.id),
          )
        : []),
    ]);
    const audience = proposal.kind === 'row' ? slackTurnAudience : undefined;
    await requireDraftSources(bindFileSources(tx), actor, sources, new Set(), undefined, {
      ownMemory: true,
      slackTurn: audience && (eventId => audience(tx, workspaceId, actor, eventId)),
      chatReview: true,
      archivedTargets,
    });
    flushDeferredRemoteSourceChecks();
  }
  async function find(tx: AgentTransaction, actor: HumanActor, chatId: string, id: string, lock: boolean) {
    await owned(tx, actor, chatId, lock);
    const row = rowSchema
      .optional()
      .parse(
        (
          await tx.client.query(
            `SELECT * FROM ${relation(tx, 'tf_chat_authoring_drafts')} WHERE id=$1 AND conversation_id=$2 AND membership_id=$3 AND user_id=$4`,
            [id, chatId, actor.membershipId, actor.userId],
          )
        ).rows[0],
      );
    if (!row) throw new AccessDenied();
    return row;
  }
  async function load(
    tx: AgentTransaction,
    workspaceId: string,
    actor: HumanActor,
    chatId: string,
    id: string,
    lock = true,
  ) {
    const row = await find(tx, actor, chatId, id, lock);
    try {
      await requireSources(tx, workspaceId, actor, chatId, row.proposal, row.sources);
    } catch (error) {
      if (error instanceof SourceAuthorizationUnavailable) throw error;
      if (!(error instanceof AccessDenied)) throw error;
      if (row.proposal.kind === 'row' && row.sources.some(source => source.kind === 'shared-slack-turn')) throw error;
      if (!lock) await owned(tx, actor, chatId);
      const origin = (
        await tx.client.query(`SELECT turn_id FROM ${relation(tx, 'tf_chat_authoring_drafts')} WHERE id=$1`, [id])
      ).rows[0];
      await closeUnavailableDraft(
        tx,
        { workspaceId, conversationId: chatId, turnId: uuidSchema.parse(origin.turn_id) },
        actor,
        id,
      );
      return null;
    }
    return row;
  }
  async function propose(workspaceId: string, actor: HumanActor, id: string, origin: Origin, value: unknown) {
    id = uuidSchema.parse(id);
    const parsed = authoringProposalSchema.parse(value);
    const sources = sourcesSchema.parse([
      ...origin.sources,
      ...(parsed.kind === 'agent'
        ? (parsed.input.definition.skills ?? [])
            .filter(skill => z.uuid().safeParse(skill.id).success)
            .map(skill => ({ kind: 'workspace-skill', skillId: skill.id, revision: skill.revision }))
        : []),
    ]);
    return transaction(workspaceId, actor, parsed.kind.startsWith('workflow'), async (tx, _actor, bound) => {
      await owned(tx, actor, origin.conversationId);
      if (parsed.kind === 'memory') await requireMemoryChat(tx, actor, origin.conversationId);
      const proposal = parsed.kind === 'workflow' ? await chatWorkflow(tx, origin.conversationId, parsed) : parsed;
      if (proposal.kind !== 'workflow')
        await requireNoMcpDerived(tx, [
          { kind: 'private-conversation', conversationId: origin.conversationId },
          ...sources,
        ]);
      await requireSources(tx, workspaceId, actor, origin.conversationId, proposal, sources);
      await writable(tx, actor, proposal, bound, workspaceId);
      if (proposal.kind === 'row' && proposal.input.tool === 'rows.update.batch') {
        const view = await rowView(tx, actor, bound, workspaceId, id, { ...proposal, before: undefined });
        proposal.before = view.rowCurrents ?? {};
      }
      if (proposal.kind === 'agent')
        await resolveProcedures(tx, proposal.input.definition.skills, actor, { ownMemory: true });
      if (proposal.kind === 'task-comment')
        await savepoint(
          tx,
          () =>
            borrowChatAttachments(tx, actor, origin.conversationId, proposal.input.tableId, proposal.input.attachments),
          false,
        );
      if (proposal.kind === 'row')
        await savepoint(tx, () => applyRow(bound, tx, workspaceId, actor, origin.conversationId, id, proposal), false);
      else if (await stale(tx, proposal, actor, bound, workspaceId, id)) throw new AgentError('draft-stale');
      const digest = createHash('sha256').update(canonicalJson(proposal)).digest('hex');
      await tx.client.query(
        `INSERT INTO ${relation(tx, 'tf_chat_authoring_drafts')} (id,conversation_id,turn_id,membership_id,user_id,proposal,digest,sources) VALUES ($1,$2,$3,$4,$5,$6,$7,$8)`,
        [
          id,
          origin.conversationId,
          origin.turnId,
          actor.membershipId,
          actor.userId,
          proposal,
          digest,
          JSON.stringify(sources),
        ],
      );
      const instruction =
        'No definition has been saved. The human must review the exact draft and choose Save in the chat card. The creator manages the private definition. Activation or skill review requires a separate manager action.';
      if (proposal.kind === 'skill') return { draftId: id, digest, status: 'review-required', instruction };
      if (proposal.kind === 'row')
        return {
          draftId: id,
          digest,
          status: 'review-required',
          operation: rowOperation(proposal),
          tableId: proposal.input.tableId,
          ...(proposal.input.tool === 'rows.create.batch' && { rows: proposal.input.rows.length }),
          instruction: `No row has been ${rowOperation(proposal) === 'create' ? 'created' : rowOperation(proposal) === 'update' ? 'updated' : 'deleted'} yet. The member can review and approve the card, or confirm in a later chat message (call drafts.decide only on a later turn).`,
        };
      if (proposal.kind === 'workflow')
        return {
          draftId: id,
          digest,
          status: 'review-required',
          workflowId: proposal.targetId,
          change: proposal.input.expectedRevision === null ? 'create' : 'update',
          activateOnSave: proposal.input.activate,
          nextRunAt: previewWorkflowRuns(proposal.input.definition.triggers),
          instruction: `Nothing has been saved${proposal.input.activate ? ' or activated' : ''} yet. The human can review the trigger, next run and steps on the card and choose ${proposal.input.activate ? 'Save and activate' : 'Save'}, or confirm in a later chat message (call drafts.decide only on a later turn).`,
        };
      if (proposal.kind === 'workflow-activation')
        return {
          draftId: id,
          digest,
          status: 'review-required',
          workflowId: proposal.targetId,
          enabled: proposal.input.enabled,
          instruction: `The workflow has not been ${proposal.input.enabled ? 'activated' : 'disabled'} yet. The human can approve on the card or confirm in a later chat message (call drafts.decide only on a later turn).`,
        };
      if (isWorkflowLifecycle(proposal))
        return {
          draftId: id,
          digest,
          status: 'review-required',
          workflowIds: proposal.input.workflows.map(item => item.id),
          instruction:
            proposal.kind === 'workflow-archive'
              ? 'No workflow has been archived yet. The human can approve on the card or confirm in a later chat message (call drafts.decide only on a later turn).'
              : 'No workflow has been restored yet. The human can approve on the card or confirm in a later chat message (call drafts.decide only on a later turn). Restored workflows stay disabled until activated.',
        };
      if (proposal.kind === 'project') {
        const { current, settings } = proposal.input;
        const change = !current
          ? 'create'
          : settings.archived !== current.archived
            ? settings.archived
              ? 'archive'
              : 'restore'
            : 'edit';
        return {
          draftId: id,
          digest,
          status: 'review-required',
          change,
          projectId: proposal.targetId,
          instruction: `Nothing has been ${change === 'create' ? 'created' : change === 'edit' ? 'changed' : `${change}d`} yet. The human can approve on the card or confirm in a later chat message (call drafts.decide only on a later turn).`,
        };
      }
      if (proposal.kind === 'files') {
        const { change, items } = proposal.input;
        const done = { rename: 'renamed', move: 'moved', trash: 'moved to Trash', restore: 'restored' }[change.kind];
        return {
          draftId: id,
          digest,
          status: 'review-required',
          change: change.kind,
          fileIds: items.map(item => item.id),
          instruction: `Nothing has been ${done} yet. The human can approve on the card or confirm in a later chat message (call drafts.decide only on a later turn).`,
        };
      }
      if (proposal.kind === 'file-share') {
        const { file, subjects, role } = proposal.input;
        return {
          draftId: id,
          digest,
          status: 'review-required',
          fileId: file.id,
          role,
          subjects: subjects.map(({ kind, id, name }) => ({ kind, id, name })),
          excluded: proposal.input.excluded.map(({ kind, id, name }) => ({ kind, id, name })),
          instruction: `Nothing has been shared yet. The human can review who can open “${file.name}” on the card and approve, or confirm in a later chat message (call drafts.decide only on a later turn).`,
        };
      }
      if (proposal.kind === 'task-comment')
        return {
          draftId: id,
          digest,
          status: 'review-required',
          key: proposal.input.key,
          instruction: `Nothing has been posted on ${proposal.input.key} yet. The human can approve the comment on the card or confirm in a later chat message (call drafts.decide only on a later turn).`,
        };
      if (proposal.kind === 'memory')
        return {
          draftId: id,
          digest,
          status: 'review-required',
          instruction:
            'Your memory has not changed yet. The human can approve on the card or confirm in a later chat message (call drafts.decide only on a later turn).',
        };
      if (proposal.kind === 'knowledge') {
        const { operation } = proposal.input;
        return {
          draftId: id,
          digest,
          status: 'review-required',
          operation,
          documentId: proposal.targetId,
          instruction: `Nothing has been ${operation === 'add' ? 'added to' : operation === 'update' ? 'changed in' : 'removed from'} Knowledge yet. The human can approve on the card or confirm in a later chat message (call drafts.decide only on a later turn).`,
        };
      }
      if (isDefinitionLifecycle(proposal)) {
        const agent = proposal.kind === 'agent-archive' || proposal.kind === 'agent-restore';
        const restoring = proposal.kind === 'agent-restore' || proposal.kind === 'skill-restore';
        const noun = agent ? 'agent' : 'skill';
        return {
          draftId: id,
          digest,
          status: 'review-required',
          ...(agent
            ? { agentIds: proposal.input.agents.map(item => item.id) }
            : { skillIds: proposal.input.skills.map(item => item.id) }),
          instruction: `No ${noun} has been ${restoring ? 'restored' : 'archived'} yet. The human can approve ${agent ? 'only on the card. Never call drafts.decide for it' : 'on the card or confirm in a later chat message (call drafts.decide only on a later turn)'}.${agent ? (restoring ? ' Restored agents, and the trigger Workflows their archive took down, stay turned off until a manager turns them on and activates them again.' : ' Archiving an agent also archives the Workflows created for its triggers.') : ''}`,
        };
      }
      if (isWorkflowRun(proposal)) {
        if (proposal.kind === 'workflow-run-start')
          return {
            draftId: id,
            digest,
            status: 'review-required',
            workflowId: proposal.targetId,
            instruction:
              'No workflow run has been started yet. The human can approve on the card or confirm in a later chat message (call drafts.decide only on a later turn).',
          };
        const retrying = proposal.kind === 'workflow-run-retry';
        return {
          draftId: id,
          digest,
          status: 'review-required',
          workflowId: proposal.targetId,
          runIds: proposal.input.runs.map(item => item.id),
          ...(retrying ? { willEnableWorkflow: proposal.input.willEnableWorkflow } : {}),
          instruction: retrying
            ? `No workflow run has been retried yet. The human can approve on the card or confirm in a later chat message (call drafts.decide only on a later turn).${proposal.input.willEnableWorkflow ? ' Tell the human that approving this retry will also re-enable the disabled workflow.' : ''}`
            : 'No workflow run has been cancelled yet. The human can approve on the card or confirm in a later chat message (call drafts.decide only on a later turn).',
        };
      }
      const change = proposal.input.expectedSavedRevision === null ? 'create' : 'update';
      if (proposal.input.setup)
        return {
          draftId: id,
          digest,
          status: 'review-required',
          change,
          agentId: proposal.targetId,
          instruction:
            'Nothing has been saved or activated yet. The human can review Basics, Skills, Access and Triggers on this card and choose Save draft or Create and activate, or reply in a later chat message to confirm (call drafts.decide with decision "activate" for Create and activate or "save" for Save draft, only on a later turn). Create and activate runs unattended triggers with the reviewer’s access. Activating saves every trigger and the one prompt to the linked Workflow of this agent.',
        };
      return {
        draftId: id,
        digest,
        status: 'review-required',
        change,
        agentId: proposal.targetId,
        instruction: `${change === 'create' ? 'This draft creates a new agent. Saving it changes no existing agent.' : `This draft updates the existing agent ${proposal.targetId}. Tell the human it changes that agent, not a new one.`} ${instruction}`,
      };
    });
  }
  async function builderReceipt(
    tx: AgentTransaction,
    actor: HumanActor,
    bound: AgentStorage,
    workspaceId: string,
    id: string,
    agentId: string,
  ) {
    const command = (
      await tx.client.query(
        `SELECT c.id FROM ${relation(tx, 'tf_agent_setup_commands')} c JOIN ${relation(tx, 'tf_chat_authoring_drafts')} d ON d.id=$3 WHERE c.agent_id=$1 AND c.membership_id=$2 AND c.created_at>=d.created_at ORDER BY c.created_at DESC,c.id DESC LIMIT 1`,
        [agentId, actor.membershipId, id],
      )
    ).rows[0];
    return command
      ? createAgentSetup(bound, eligible, setupOptions).readCommand(workspaceId, actor, uuidSchema.parse(command.id))
      : undefined;
  }
  async function knowledgeReceipt(tx: AgentTransaction, actor: HumanActor, chatId: string, id: string, lock = true) {
    await owned(tx, actor, chatId, lock);
    return z
      .object({
        digest: draftDecisionSchema.shape.digest,
        input: draftDecisionSchema,
        outcome: draftOutcomeSchema,
        entry: z.enum(['note', 'file']),
      })
      .optional()
      .parse(
        (
          await tx.client.query(
            `SELECT d.digest,c.input,c.outcome,
          CASE WHEN d.proposal->'input'->>'operation'='remove' THEN d.proposal->'input'->>'entry'
               ELSE d.proposal->'input'->'content'->>'kind' END AS entry
         FROM ${relation(tx, 'tf_chat_authoring_drafts')} d
         JOIN ${relation(tx, 'tf_chat_authoring_decisions')} c ON c.draft_id=d.id
         WHERE d.id=$1 AND d.conversation_id=$2 AND d.membership_id=$3 AND d.user_id=$4
           AND d.proposal->>'kind'='knowledge' AND c.outcome->>'kind'='knowledge'`,
            [id, chatId, actor.membershipId, actor.userId],
          )
        ).rows[0],
      );
  }
  async function currentOutcome(
    tx: AgentTransaction,
    actor: HumanActor,
    bound: AgentStorage,
    workspaceId: string,
    id: string,
    outcome: DraftOutcome,
  ): Promise<DraftOutcome> {
    if (outcome.kind === 'agent')
      return {
        ...outcome,
        receipt: await createAgentAuthoring(bound, eligible).commandStatus(
          workspaceId,
          actor,
          outcome.receipt.commandId,
        ),
        ...(outcome.setupReceipt
          ? {
              setupReceipt: await createAgentSetup(bound, eligible, setupOptions).readCommand(
                workspaceId,
                actor,
                outcome.setupReceipt.commandId,
              ),
            }
          : {}),
      };
    if (outcome.kind === 'builder') {
      const setupReceipt = await builderReceipt(tx, actor, bound, workspaceId, id, outcome.agentId);
      return { kind: 'builder', agentId: outcome.agentId, ...(setupReceipt ? { setupReceipt } : {}) };
    }
    return outcome;
  }
  async function view(
    tx: AgentTransaction,
    actor: HumanActor,
    bound: AgentStorage,
    workspaceId: string,
    row: z.infer<typeof rowSchema>,
    outcome: DraftOutcome | null,
  ) {
    const { id } = row;
    const status = outcome
      ? decidedStatus(outcome)
      : row.proposal.kind === 'skill' || (await stale(tx, row.proposal, actor, bound, workspaceId, id))
        ? 'stale'
        : 'pending';
    const replaced =
      status === 'stale' && !outcome && isWorkflow(row.proposal)
        ? await superseded(tx, id, row.proposal.targetId)
        : false;
    const workflowNextRunAt =
      row.proposal.kind === 'workflow' || (row.proposal.kind === 'workflow-activation' && row.proposal.input.enabled)
        ? previewWorkflowRuns(row.proposal.input.definition.triggers)
        : null;
    const triggers = isWorkflow(row.proposal) ? row.proposal.input.definition.triggers : [];
    const recordTrigger = triggers.find(trigger => trigger.kind === 'record'),
      rowTrigger = triggers.find(trigger => trigger.kind === 'row');
    const workflowDrafts = createWorkflowDrafts(bound, workspaceId);
    const recordSource = recordTrigger ? await workflowDrafts.recordSource(actor, recordTrigger) : null;
    const rowSource = rowTrigger ? await workflowDrafts.rowSource(actor, rowTrigger) : null;
    const tableStepSources = isWorkflow(row.proposal)
      ? await workflowDrafts.tableStepSources(actor, row.proposal.input.definition)
      : null;
    return draftViewSchema.parse({
      id,
      digest: row.digest,
      proposal: row.proposal,
      status,
      outcome,
      replaced,
      agentChange: await agentChange(tx, actor, row.proposal),
      workflowNextRunAt,
      workflowRecordSource: recordSource && !('error' in recordSource) ? recordSource : null,
      workflowRowSource: rowSource && !('error' in rowSource) ? rowSource : null,
      workflowTableStepSources: tableStepSources && !('error' in tableStepSources) ? tableStepSources : [],
      ...(await rowView(tx, actor, bound, workspaceId, id, row.proposal)),
    });
  }
  async function read(workspaceId: string, user: string, chatId: string, id: string) {
    chatId = uuidSchema.parse(chatId);
    id = uuidSchema.parse(id);
    const result = await transaction(workspaceId, user, id, async (tx, actor, bound) => {
      const receipt = await knowledgeReceipt(tx, actor, chatId, id, false);
      if (receipt) {
        const outcome = draftOutcomeSchema.parse(receipt.outcome);
        if (outcome.kind !== 'knowledge') throw new AccessDenied();
        return draftViewSchema.parse({
          id,
          digest: receipt.digest,
          status: 'saved',
          outcome,
          proposal: {
            kind: 'knowledge-receipt',
            targetId: outcome.documentId,
            input: { operation: outcome.operation, entry: receipt.entry },
          },
        });
      }
      const saved = (
        await tx.client.query(`SELECT outcome FROM ${relation(tx, 'tf_chat_authoring_decisions')} WHERE draft_id=$1`, [
          id,
        ])
      ).rows[0];
      const decided = saved ? draftOutcomeSchema.parse(saved.outcome) : null;
      if (!decided || decided.kind === 'unavailable') {
        const row = await load(tx, workspaceId, actor, chatId, id, false);
        return row && view(tx, actor, bound, workspaceId, row, decided);
      }
      const row = await find(tx, actor, chatId, id, false);
      let outcome: DraftOutcome = decided;
      try {
        outcome = await currentOutcome(tx, actor, bound, workspaceId, id, decided);
        await requireSources(tx, workspaceId, actor, chatId, row.proposal, row.sources);
        return await view(tx, actor, bound, workspaceId, row, outcome);
      } catch (error) {
        if (error instanceof SourceAuthorizationUnavailable || !(error instanceof AccessDenied)) throw error;
        return draftViewSchema.parse({
          id,
          digest: row.digest,
          status: decidedStatus(outcome),
          outcome,
          proposal: {
            kind: 'decision-receipt',
            input: { of: row.proposal.kind, change: proposalChange(row.proposal) },
          },
        });
      }
    });
    if (!result) throw new AccessDenied();
    return result;
  }
  async function decide(workspaceId: string, user: string, chatId: string, id: string, value: unknown) {
    chatId = uuidSchema.parse(chatId);
    id = uuidSchema.parse(id);
    const input = draftDecisionSchema.parse(value);
    const woken: Work[] = [];
    const decided = await transaction(workspaceId, user, true, async (tx, actor, bound) => {
      woken.length = 0;
      const receipt = await knowledgeReceipt(tx, actor, chatId, id);
      if (receipt) {
        if (receipt.digest !== input.digest) throw new AgentError('draft-conflict');
        if (canonicalJson(receipt.input) !== canonicalJson(input)) throw new AgentError('idempotency-conflict');
        return draftOutcomeSchema.parse(receipt.outcome);
      }
      const row = await load(tx, workspaceId, actor, chatId, id);
      if (!row) return null;
      if (row.digest !== input.digest) throw new AgentError('draft-conflict');
      if (
        (input.decision === 'activate' || input.decision === 'continue') &&
        (row.proposal.kind !== 'agent' || !row.proposal.input.setup)
      )
        throw new AgentError('setup-review-required', 400);
      if (input.decision !== 'dismiss') await writable(tx, actor, row.proposal, bound, workspaceId);
      const previous = (
        await tx.client.query(
          `SELECT draft_id,input,outcome FROM ${relation(tx, 'tf_chat_authoring_decisions')} WHERE draft_id=$1 OR (membership_id=$2 AND command_id=$3)`,
          [id, actor.membershipId, input.commandId],
        )
      ).rows[0];
      if (previous) {
        const earlier = draftOutcomeSchema.parse(previous.outcome);
        if (input.decision === 'continue' && previous.draft_id === id && earlier.kind === 'builder') return earlier;
        if (previous.draft_id !== id || canonicalJson(previous.input) !== canonicalJson(input))
          throw new AgentError('idempotency-conflict');
        const outcome = draftOutcomeSchema.parse(previous.outcome);
        return outcome.kind === 'agent'
          ? {
              ...outcome,
              receipt: await createAgentAuthoring(bound, eligible).commandStatus(
                workspaceId,
                actor,
                outcome.receipt.commandId,
              ),
              ...(outcome.setupReceipt
                ? {
                    setupReceipt: await createAgentSetup(bound, eligible, setupOptions).advance(
                      workspaceId,
                      actor,
                      outcome.setupReceipt.commandId,
                    ),
                  }
                : {}),
            }
          : outcome;
      }
      let outcome: z.infer<typeof draftOutcomeSchema> = { kind: 'dismissed' };
      if (input.decision === 'continue' && row.proposal.kind === 'agent') {
        const continued = await tx.client.query(
          `SELECT 1 FROM ${relation(tx, 'tf_agent_setup_drafts')} s JOIN ${relation(tx, 'tf_chat_authoring_drafts')} d ON d.id=$3 WHERE s.agent_id=$1 AND s.membership_id=$2 AND s.created_at>=d.created_at LIMIT 1`,
          [row.proposal.targetId, actor.membershipId, id],
        );
        if (!continued.rowCount) throw new AgentError('setup-draft-not-found', 404);
        outcome = { kind: 'builder', agentId: row.proposal.targetId };
      } else if (input.decision !== 'dismiss') {
        if (row.proposal.kind === 'skill') throw new AgentError('draft-stale');
        if (row.proposal.kind !== 'workflow') await requireNoMcpDerived(tx, row.sources);
        if (await stale(tx, row.proposal, actor, bound, workspaceId, id)) throw new AgentError('draft-stale');
        const proposal = row.proposal;
        if (proposal.kind === 'agent')
          await resolveProcedures(tx, proposal.input.definition.skills, actor, { ownMemory: true });
        if (proposal.kind === 'row') {
          try {
            await applyRow(bound, tx, workspaceId, actor, chatId, id, proposal);
          } catch (error) {
            if (error instanceof TaskTableError && error.code === 'task-not-shared') throw new AgentError(error.code);
            throw staleRowError(error) ? new AgentError('draft-stale') : error;
          }
        }
        if (proposal.kind === 'agent' && proposal.input.setup) {
          const coordinator = createAgentSetup(bound, eligible, setupOptions);
          const version = Number(
            (
              await tx.client.query(
                `SELECT COALESCE(max(version),0) AS version FROM ${relation(tx, 'tf_agent_setup_drafts')} WHERE agent_id=$1 AND membership_id=$2`,
                [proposal.targetId, actor.membershipId],
              )
            ).rows[0]?.version,
          );
          const saved = await coordinator.saveDraft(workspaceId, actor, proposal.targetId, {
            requestId: input.commandId,
            expectedVersion: version,
            expectedSoulRevision: proposal.input.expectedSoulRevision,
            expectedSavedRevision: proposal.input.expectedSavedRevision,
            expectedPolicyVersion: proposal.input.expectedPolicyVersion,
            expectedActivationIds: proposal.input.expectedActivationIds,
            expectedWorkflowRevision: proposal.input.expectedWorkflowRevision ?? null,
            expectedWorkflowGeneration: proposal.input.expectedWorkflowGeneration ?? null,
            setup: {
              ...proposal.input.setup,
              definition: proposal.input.definition,
              owningTeamId: proposal.input.owningTeamId,
            },
          });
          const setupReceipt = await coordinator.publish(workspaceId, actor, proposal.targetId, {
            requestId: input.commandId,
            version: saved.version,
            digest: saved.digest,
            decision: input.decision,
            consent: input.consent ?? { replaceChannels: [] },
          });
          outcome = {
            kind: 'agent',
            receipt: await coordinator.definitionCommand(workspaceId, actor, setupReceipt.commandId),
            setupReceipt,
          };
        } else if (isWorkflowLifecycle(proposal))
          outcome = await createWorkflowDrafts(bound, workspaceId, {
            wake: async work => {
              woken.push(work);
            },
            ...(githubSubscriptions ? { githubSubscriptions } : {}),
          }).applyLifecycle(actor, input.commandId, proposal);
        else if (isWorkflowRun(proposal))
          outcome = await createWorkflowDrafts(bound, workspaceId, {
            wake: async work => {
              woken.push(work);
            },
            ...(githubSubscriptions ? { githubSubscriptions } : {}),
          }).applyRunAction(actor, input.commandId, proposal);
        else if (isDefinitionLifecycle(proposal))
          outcome = await createDefinitionLifecycleDrafts(bound, workspaceId).apply(actor, input.commandId, proposal);
        else if (proposal.kind === 'project')
          outcome = await createProjectDrafts(bound, workspaceId).apply(actor, proposal);
        else if (proposal.kind === 'files') outcome = await createFileDrafts(bound, workspaceId).apply(actor, proposal);
        else if (proposal.kind === 'file-share')
          outcome = await createFileShareDrafts(bound, workspaceId).apply(actor, proposal);
        else if (proposal.kind === 'knowledge')
          outcome = await createKnowledgeDrafts(bound, workspaceId, fileBytes).apply(actor, id, proposal);
        else if (proposal.kind === 'task-comment') {
          const { tableId, rowId, body, mentions, attachments } = proposal.input;
          const attachmentIds = await borrowChatAttachments(tx, actor, chatId, tableId, attachments);
          await postComment(
            tx,
            actor,
            tableId,
            rowId,
            { body, mentions, attachmentIds },
            { agentId: null, typed: false },
            id,
          );
          outcome = { kind: 'task-comment', itemId: id };
        } else if (proposal.kind === 'memory') {
          await requireMemoryChat(tx, actor, chatId);
          outcome = await applyMemory(tx, actor, proposal);
        } else
          outcome =
            proposal.kind === 'row'
              ? rowOutcome(id, proposal)
              : isWorkflow(proposal)
                ? await createWorkflowDrafts(bound, workspaceId, {
                    wake: async work => {
                      woken.push(work);
                    },
                    ...(githubSubscriptions ? { githubSubscriptions } : {}),
                  }).apply(actor, id, input.commandId, proposal)
                : {
                    kind: 'agent',
                    receipt: await createAgentAuthoring(bound, eligible).save(workspaceId, actor, proposal.targetId, {
                      requestId: input.commandId,
                      expectedSoulRevision: proposal.input.expectedSoulRevision,
                      expectedSavedRevision: proposal.input.expectedSavedRevision,
                      owningTeamId: proposal.input.owningTeamId,
                      definition: proposal.input.definition,
                    }),
                  };
      }
      await tx.client.query(
        `INSERT INTO ${relation(tx, 'tf_chat_authoring_decisions')} (draft_id,membership_id,command_id,input,outcome) VALUES ($1,$2,$3,$4,$5)`,
        [id, actor.membershipId, input.commandId, input, outcome],
      );
      if (
        row.proposal.kind === 'agent-archive' &&
        ((tx as { commonVersion?: number }).commonVersion ?? 0) >= planCompatibility.minimum
      ) {
        const { rows } = await tx.client.query<{ id: string }>(
          `SELECT p.id FROM ${relation(tx, 'tf_agent_plans')} p
           JOIN ${relation(tx, 'tf_chat_authoring_drafts')} d ON d.conversation_id=p.conversation_id
           WHERE d.id=$1 AND p.conversation_id=$2 AND p.starter_membership_id=$3 AND p.starter_user_id=$4
             AND p.lifecycle='active' AND p.planning IS NOT NULL
             AND EXISTS (SELECT 1 FROM ${relation(tx, 'tf_agent_plan_attempts')} a
               WHERE a.plan_id=p.id AND a.turn_id=d.turn_id AND a.coordinator)
           FOR UPDATE OF p`,
          [id, chatId, actor.membershipId, actor.userId],
        );
        for (const plan of rows) await wakePlanWait(tx, { id: plan.id, chatId });
      }
      if (
        row.proposal.kind === 'memory' &&
        row.proposal.input.operation === 'forget' &&
        ((tx as { commonVersion?: number }).commonVersion ?? 0) >= keepForgetScrubVersion
      )
        await tx.client.query(`SELECT ${relation(tx, 'tf_clear_memory_forget')}($1)`, [id]);
      return outcome;
    });
    if (!decided) throw new AccessDenied();
    if (wake) await Promise.all(woken.map(wake));
    return decided;
  }
  async function readMemory(workspaceId: string, actor: HumanActor, chatId: string, path?: string) {
    return transaction(workspaceId, actor, false, async tx => {
      await owned(tx, actor, chatId);
      await requireMemoryChat(tx, actor, chatId);
      try {
        return path === undefined ? await readOwnMemoryForModel(tx, actor) : await readOwnMemoryFile(tx, actor, path);
      } catch (error) {
        throw memoryError(error);
      }
    });
  }
  async function memoryChat(tx: AgentTransaction, workspaceId: string, actor: HumanActor, origin: Origin) {
    const sources = sourcesSchema.parse(origin.sources);
    await owned(tx, actor, origin.conversationId);
    await requireMemoryChat(tx, actor, origin.conversationId);
    await requireNoMcpDerived(tx, [
      { kind: 'private-conversation', conversationId: origin.conversationId },
      ...sources,
    ]);
    await requireSources(tx, workspaceId, actor, origin.conversationId, { kind: 'memory' }, sources);
  }
  async function writeMemory(
    workspaceId: string,
    actor: HumanActor,
    id: string,
    origin: Origin,
    input: SaveMemoryFile,
  ) {
    id = uuidSchema.parse(id);
    return transaction(workspaceId, actor, true, async tx => {
      await memoryChat(tx, workspaceId, actor, origin);
      try {
        return await writeOwnMemoryFile(tx, actor, input, id);
      } catch (error) {
        throw memoryError(error);
      }
    });
  }
  async function forgetMemory(workspaceId: string, actor: HumanActor, origin: Origin, text: string, path?: string) {
    return transaction(workspaceId, actor, true, async tx => {
      await memoryChat(tx, workspaceId, actor, origin);
      try {
        const affected = await forgetOwnMemoryText(tx, actor, text, path);
        if (affected.length === 0) return [];
        const files = await listOwnMemoryFiles(tx, actor);
        return affected.map(at => files.find(file => file.path === at)?.name ?? at);
      } catch (error) {
        throw memoryError(error);
      }
    });
  }
  async function applyChange(
    tx: AgentTransaction,
    actor: HumanActor,
    bound: AgentStorage,
    workspaceId: string,
    id: string,
    origin: Origin,
    proposal: MemoryProposal | KnowledgeProposal,
  ): Promise<DraftOutcome> {
    const sources = sourcesSchema.parse(origin.sources);
    await owned(tx, actor, origin.conversationId);
    if (proposal.kind === 'memory') await requireMemoryChat(tx, actor, origin.conversationId);
    await requireNoMcpDerived(tx, [
      { kind: 'private-conversation', conversationId: origin.conversationId },
      ...sources,
    ]);
    await requireSources(tx, workspaceId, actor, origin.conversationId, proposal, sources);
    await writable(tx, actor, proposal, bound, workspaceId);
    if (await stale(tx, proposal, actor, bound, workspaceId, id)) throw new AgentError('draft-stale');
    return proposal.kind === 'memory'
      ? applyMemory(tx, actor, proposal)
      : createKnowledgeDrafts(bound, workspaceId, fileBytes).apply(actor, id, proposal);
  }
  async function change(workspaceId: string, actor: HumanActor, id: string, origin: Origin, value: unknown) {
    id = uuidSchema.parse(id);
    const proposal = authoringProposalSchema.parse(value);
    if (proposal.kind !== 'knowledge') throw new AgentError('invalid-request', 400);
    return transaction(workspaceId, actor, true, (tx, _actor, bound) =>
      applyChange(tx, actor, bound, workspaceId, id, origin, proposal),
    );
  }
  return { propose, read, decide, readMemory, writeMemory, change, forgetMemory };
}
