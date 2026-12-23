import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { AccessDenied, parseToolInput, type AuthorizationTransaction } from '@tulipfarm/access';
import {
  workflowTransaction,
  type WorkflowTransaction,
  workflowMember,
  hasGrant,
  requireGrant,
  requireSponsor,
  workflowSponsor,
  initializeManager,
  auditWorkflow,
  disabledReasonColumn,
  workflowActiveSponsorshipCommonVersion,
  workflowDeclinedRunsCommonVersion,
} from './authorization.ts';
import { changeGrant, listGrants, sharingCandidates } from './sharing.ts';
import { afterCommit } from '@tulipfarm/workspace-storage/runtime';
import { trackEvent } from '@tulipfarm/observability';
import {
  activationSchema,
  commandSchema,
  webhookToleranceSeconds,
  definitionSchema,
  idSchema,
  payloadSchema,
  resolveSlackText,
  slackTextOrigin,
  nextStep,
  saveSchema,
  sponsorshipSchema,
  startSchema,
  triggerSchema,
  triggerSwitchSchema,
  triggerSummary,
  isScheduleTrigger,
  isUnattendedTrigger,
  runTriggerKey,
  manualRunTrigger,
  webhookModeSchema,
  workflowSchema,
  type GitHubTrigger,
  type GmailTrigger,
  type Progress,
  type Trigger,
} from './contracts.ts';
import { type GmailPollCursor } from './gmail-trigger.ts';
import { nextOccurrence } from './schedule.ts';
import { createWorkflowProviders } from './providers.ts';
import { providerCursorSchema } from './provider-contracts.ts';
import { administrativeCommand, WorkflowConflict, WorkflowLimitReached, workflowLimits } from './commands.ts';
import {
  endRecovery,
  isSettling,
  notHeld,
  recoveryInstalled,
  skipBeyondRecoveryLimit,
  stopRecovery,
} from './recovery.ts';
import { canonical } from '@tulipfarm/workflow-snippets/canonical';
import { credentialCipher } from '@tulipfarm/integrations/credentials';
import {
  recordSource,
  recordTriggerCommonVersion,
  requireRecordAudience,
  requireRecordReader,
  requireRecordZone,
  canReadRecords,
  upcomingRecordOccurrences,
  recordFilterLabels,
  type RecordTrigger,
} from './record-triggers.ts';
import { rowSource, rowTriggerCommonVersion, type RowTrigger } from './row-triggers.ts';
import { requireTableStepAuthority, requireTableStepFields, requireTableStepReader } from './table-steps.ts';
import { requireAgentStepAuthority, requireAgentStepReader } from './agent-steps.ts';
export { ProviderFailure } from './provider-adapters.ts';
export { readableWorkflow } from './authorization.ts';
export { WebhookKeyUnavailable, WebhookRejected } from './webhook-keys.ts';
export { WorkflowConflict } from './commands.ts';
export {
  CONSECUTIVE_FAILURE_PAUSE_THRESHOLD,
  StoredWorkflowDataError,
  agentWorkflowCommonVersion,
  workflowCodeStepsEnabled,
  workflowInboxFailureSummary,
  type CodingStepRunner,
  type GmailTriggerAccess,
  type GmailTriggerActor,
  type WorkflowRuntime,
} from './service-helpers.ts';
import {
  agentLinked,
  databaseNow,
  firedBy,
  manualFired,
  onceKey,
  parked,
  resolveWorkflowFailureNotification,
  scheduledInstant,
  storageTriggerKind,
  table,
  unarchived,
  utcInstant,
  webhookCleared,
  webhookColumns,
  webhookRotation,
  type Fired,
  type GmailTriggerActor,
  type WorkflowOptions,
  type WorkflowRuntime,
} from './service-helpers.ts';
import { createWorkflowQueries } from './service-queries.ts';
import { createWorkflowWebhooks } from './service-webhooks.ts';
import { createWorkflowRecovery, readRecovery } from './service-recovery.ts';
import { createWorkflowTriggers } from './service-triggers.ts';
import { createWorkflowExecution, httpWriteReceiptSchema, retryableWrite } from './service-execution.ts';

export function createWorkflows(runtime: WorkflowRuntime, options: WorkflowOptions = {}) {
  const providers = createWorkflowProviders(runtime, options);
  const cipher = credentialCipher(options.keyring);
  const tolerance = options.webhookToleranceSeconds ?? webhookToleranceSeconds;
  const gmailFetcher = options.gmailFetch ?? options.providerFetch ?? fetch;
  const gmailPollState = new Map<string, { cursor: GmailPollCursor; nextPollAt: number }>();
  const clearGmailPollState = (workspaceId: string, workflowId: string, triggerId?: string) => {
    const prefix = triggerId ? `${workspaceId}:${workflowId}:${triggerId}:` : `${workspaceId}:${workflowId}:`;
    for (const key of gmailPollState.keys()) if (key.startsWith(prefix)) gmailPollState.delete(key);
  };
  const codeStepsAvailable = options.codeSteps ?? options.snippets !== undefined;
  const agentStepsAvailable = options.agentSteps ?? options.agentTasks !== undefined;
  const codingStepsAvailable = options.codingSteps ?? options.codingRuns !== undefined;
  function requireCodeRunner(definition: z.infer<typeof definitionSchema>) {
    if (!codeStepsAvailable && definition.steps.some(step => step.kind === 'code'))
      throw new WorkflowConflict('code-steps-unavailable');
    if (!codingStepsAvailable && definition.steps.some(step => step.kind === 'coding'))
      throw new WorkflowConflict('coding-steps-unavailable');
  }
  function requireAgentRunner(definition: z.infer<typeof definitionSchema>) {
    if (!agentStepsAvailable && definition.steps.some(step => step.kind === 'agent'))
      throw new WorkflowConflict('agent-steps-unavailable');
  }
  function transaction<T>(
    workspaceId: string,
    operation: (tx: WorkflowTransaction) => Promise<T>,
    mode: 'read' | 'write',
  ) {
    return workflowTransaction(runtime, workspaceId, operation, mode);
  }
  function memberTransaction<T>(
    workspaceId: string,
    user: string,
    operation: (tx: WorkflowTransaction) => Promise<T>,
    mode: 'read' | 'write',
  ) {
    return workflowTransaction(runtime, workspaceId, operation, mode, user);
  }
  async function gmailActor(tx: AuthorizationTransaction, membershipId: string): Promise<GmailTriggerActor> {
    const member = (
      await tx.client.query(
        `SELECT id, user_id FROM ${table(tx, 'tf_memberships')} WHERE id=$1 AND removed_at IS NULL`,
        [membershipId],
      )
    ).rows[0];
    if (!member) throw new AccessDenied();
    return { membershipId: idSchema.parse(member.id), userId: z.string().parse(member.user_id) };
  }
  async function requireGmailAccess(tx: AuthorizationTransaction, trigger: GmailTrigger, membershipId: string) {
    if (!options.gmailAccess) return;
    const actor = await gmailActor(tx, membershipId);
    await options.gmailAccess.verifyAccess(tx, actor, trigger.integrationId);
  }
  async function authorizeSource(tx: AuthorizationTransaction, trigger: Trigger, membershipId: string) {
    if (trigger.kind === 'provider') await providers.authorize(tx, trigger, membershipId);
    if (trigger.kind === 'record' || trigger.kind === 'row') await requireRecordReader(tx, membershipId, trigger);
    if (trigger.kind === 'gmail') await requireGmailAccess(tx, trigger, membershipId);
  }
  async function authorizeSources(
    tx: AuthorizationTransaction,
    definition: z.infer<typeof definitionSchema>,
    membershipId: string,
    mode: 'execution' | 'definition' = 'execution',
  ) {
    for (const trigger of definition.triggers) await authorizeSource(tx, trigger, membershipId);
    await requireTableStepReader(tx, membershipId, definition);
    if (mode === 'execution') await requireAgentStepReader(tx, membershipId, definition);
    for (const step of definition.steps)
      if (step.kind === 'http' && step.credential)
        await providers.authorizeIntegration(tx, step.credential.integrationId, membershipId);
  }
  async function slackOrigin(tx: WorkflowTransaction, runId: string, stepId: string) {
    if (tx.commonVersion < 1) throw new AccessDenied();
    const run = (
      await tx.client.query(
        `SELECT r.*,m.user_id,d.definition,w.enabled,w.sponsor_membership_id,w.sponsorship_id AS current_sponsorship_id FROM ${table(tx, 'tf_workflow_runs')} r JOIN ${table(tx, 'tf_memberships')} m ON m.id=r.membership_id AND m.removed_at IS NULL JOIN ${table(tx, 'tf_workflow_revisions')} d ON d.workflow_id=r.workflow_id AND d.id=r.revision JOIN ${table(tx, 'tf_workflows')} w ON w.id=r.workflow_id WHERE r.id=$1`,
        [idSchema.parse(runId)],
      )
    ).rows[0];
    if (
      !run ||
      !run.enabled ||
      !['running', 'waiting'].includes(run.status) ||
      !(await hasGrant(tx, run.membership_id, run.workflow_id, 'invoke')) ||
      (run.sponsorship_id
        ? run.sponsorship_id !== run.current_sponsorship_id || run.membership_id !== run.sponsor_membership_id
        : !/^(manual|event):/.test(run.request_key))
    )
      throw new AccessDenied();
    const definition = definitionSchema.parse(run.definition);
    await authorizeSources(tx, definition, run.membership_id);
    const rows = (
      await tx.client.query(`SELECT step_id,status,output FROM ${table(tx, 'tf_workflow_steps')} WHERE run_id=$1`, [
        runId,
      ])
    ).rows;
    const outputs = new Map<string, z.infer<typeof payloadSchema>>();
    for (const row of rows) if (row.status === 'completed') outputs.set(row.step_id, payloadSchema.parse(row.output));
    const startedBy = definition.triggers.find(trigger => trigger.id === run.trigger_id);
    outputs.set(runTriggerKey, startedBy ? { id: startedBy.id, kind: startedBy.kind } : manualRunTrigger);
    const next = nextStep(definition.steps, outputs);
    if (
      next?.step.id !== stepId ||
      next.step.kind !== 'slack-message' ||
      !rows.some(row => row.step_id === stepId && row.status === 'waiting')
    )
      throw new AccessDenied();
    const text = z
      .string()
      .min(1)
      .parse(resolveSlackText(next.step.text, payloadSchema.parse(run.input), outputs));
    return {
      actor: {
        kind: 'human' as const,
        userId: z.string().parse(run.user_id),
        membershipId: idSchema.parse(run.membership_id),
      },
      workflowId: idSchema.parse(run.workflow_id),
      revision: idSchema.parse(run.revision),
      action: { tool: 'slack.message.send' as const, destinationId: next.step.destinationId, text },
    };
  }
  async function slackSender(tx: WorkflowTransaction, runId: string, stepId: string) {
    const run = (
      await tx.client.query(
        `SELECT d.definition FROM ${table(tx, 'tf_workflow_runs')} r JOIN ${table(tx, 'tf_workflow_revisions')} d ON d.workflow_id=r.workflow_id AND d.id=r.revision WHERE r.id=$1`,
        [idSchema.parse(runId)],
      )
    ).rows[0];
    if (!run) throw new AccessDenied();
    const step = definitionSchema.parse(run.definition).steps.find(step => step.id === stepId);
    if (step?.kind !== 'slack-message') throw new AccessDenied();
    return step.sender ?? 'user';
  }
  async function slackSources(tx: WorkflowTransaction, runId: string, stepId: string, membershipId: string) {
    if (tx.commonVersion < 1) throw new AccessDenied();
    const run = (
      await tx.client.query(
        `SELECT r.workflow_id,r.membership_id,d.definition FROM ${table(tx, 'tf_workflow_runs')} r JOIN ${table(tx, 'tf_workflow_revisions')} d ON d.workflow_id=r.workflow_id AND d.id=r.revision WHERE r.id=$1`,
        [idSchema.parse(runId)],
      )
    ).rows[0];
    if (!run || run.membership_id !== membershipId || !(await hasGrant(tx, membershipId, run.workflow_id, 'read')))
      throw new AccessDenied();
    const definition = definitionSchema.parse(run.definition);
    await authorizeSources(tx, definition, membershipId);
    const step = definition.steps.find(step => step.id === stepId);
    if (step?.kind !== 'slack-message') throw new AccessDenied();
    const text = slackTextOrigin(definition, step.text);
    if (!text) throw new AccessDenied();
    return { text };
  }
  async function wakeAfter<T>(
    workspaceId: string,
    operation: (tx: WorkflowTransaction, woken: Set<string>) => Promise<T>,
    user?: string,
  ) {
    const woken = new Set<string>();
    const result = await workflowTransaction(runtime, workspaceId, tx => operation(tx, woken), 'write', user);
    const wake = options.wake;
    if (wake) await Promise.all([...woken].map(runId => wake({ workspaceId, runId })));
    return result;
  }
  function memberWakeAfter<T>(
    workspaceId: string,
    user: string,
    operation: (tx: WorkflowTransaction, woken: Set<string>) => Promise<T>,
  ) {
    return wakeAfter(workspaceId, operation, user);
  }
  async function liveRuns(tx: AuthorizationTransaction, workflowId: string, woken: Set<string>) {
    for (const row of (
      await tx.client.query(
        `SELECT id FROM ${table(tx, 'tf_workflow_runs')} WHERE workflow_id=$1 AND status IN ('queued','running','waiting')`,
        [idSchema.parse(workflowId)],
      )
    ).rows)
      woken.add(idSchema.parse(row.id));
  }
  async function triggerStates(tx: WorkflowTransaction, workflowId: string) {
    const rows = (
      await tx.client.query(
        `SELECT t.trigger_id AS id,t.kind,t.enabled,${utcInstant('t.next_run_at')} AS "nextRunAt",${utcInstant('t.once_fired_at')} AS "onceFiredAt",${webhookColumns(tx, 't')} FROM ${table(tx, 'tf_workflow_triggers')} t WHERE t.workflow_id=$1`,
        [idSchema.parse(workflowId)],
      )
    ).rows;
    return new Map(
      z
        .object({
          id: z.string(),
          kind: z.string(),
          enabled: z.boolean(),
          nextRunAt: z.string().nullable(),
          onceFiredAt: z.string().nullable(),
          webhookMode: webhookModeSchema.nullable(),
          previousMode: webhookModeSchema.nullable(),
          previousExpiresAt: z.string().nullable(),
        })
        .array()
        .parse(rows)
        .map(row => [row.id, row]),
    );
  }
  async function read(tx: WorkflowTransaction, id: string, membershipId?: string) {
    const row = (
      await tx.client.query(
        `SELECT w.id,w.revision,w.active_revision AS "activeRevision",w.enabled,w.generation,w.sponsor_membership_id AS "sponsorMembershipId",(w.sponsorship_id IS NOT NULL AND w.sponsorship_revision=w.revision) AS "sponsorshipAccepted",r.definition,a.definition->'triggers' AS "activeTriggers",${disabledReasonColumn(tx, 'w')},${tx.commonVersion >= 1 ? utcInstant('w.archived_at') : 'NULL'} AS "archivedAt",${agentLinked(tx) ? 'w.agent_id' : 'NULL'} AS "agentId" FROM ${table(tx, 'tf_workflows')} w JOIN ${table(tx, 'tf_workflow_revisions')} r ON r.workflow_id=w.id AND r.id=w.revision LEFT JOIN ${table(tx, 'tf_workflow_revisions')} a ON a.workflow_id=w.id AND a.id=w.active_revision WHERE w.id=$1`,
        [idSchema.parse(id)],
      )
    ).rows[0];
    if (!row) throw new AccessDenied();
    const sponsor = row.sponsorMembershipId
      ? (
          await tx.client.query(
            `SELECT id,user_id AS "userId",user_id AS name FROM ${table(tx, 'tf_memberships')} WHERE id=$1`,
            [row.sponsorMembershipId],
          )
        ).rows[0]
      : null;
    const capabilities = {
      read: !!membershipId && (await hasGrant(tx, membershipId, id, 'read')),
      invoke: !!membershipId && (await hasGrant(tx, membershipId, id, 'invoke')),
      manage: !!membershipId && (await hasGrant(tx, membershipId, id, 'manage')),
    };
    const historyAudience =
      capabilities.manage || row.sponsorMembershipId === membershipId
        ? (
            await tx.client.query(
              `SELECT membership_id FROM ${table(tx, 'tf_workflow_history_audience')} WHERE workflow_id=$1 ORDER BY membership_id`,
              [id],
            )
          ).rows.map(item => idSchema.parse(item.membership_id))
        : [];
    const activeTriggers = row.activeTriggers === null ? null : triggerSchema.array().parse(row.activeTriggers);
    const states = await triggerStates(tx, id);
    const triggers = (activeTriggers ?? []).map(trigger => {
      const state = states.get(trigger.id);
      const enabled = state?.enabled ?? true;
      return {
        id: trigger.id,
        kind: trigger.kind,
        enabled,
        summary: trigger.label ?? triggerSummary(trigger),
        nextRunAt: row.enabled && enabled && isScheduleTrigger(trigger) ? (state?.nextRunAt ?? null) : null,
        webhook:
          trigger.kind === 'webhook'
            ? {
                configured: !!state?.webhookMode,
                mode: state?.webhookMode ?? null,
                rotation: webhookRotation(tx),
                previous:
                  state?.previousMode && state.previousExpiresAt
                    ? { mode: state.previousMode, expiresAt: state.previousExpiresAt }
                    : null,
              }
            : null,
      };
    });
    const scheduled = triggers.flatMap(trigger => (trigger.nextRunAt ? [trigger.nextRunAt] : [])).sort();
    const rowQueue =
      membershipId && capabilities.read ? await readRowQueue(tx, id, membershipId, activeTriggers) : null;
    const recordTriggers = (activeTriggers ?? []).filter(
      (trigger): trigger is RecordTrigger => trigger.kind === 'record' && states.get(trigger.id)?.enabled !== false,
    );
    let upcomingRecords = null;
    if (recordTriggers.length && membershipId && capabilities.read) {
      let readable = true;
      for (const trigger of recordTriggers)
        if (!(await canReadRecords(tx, membershipId, trigger.tableId))) readable = false;
      if (readable)
        upcomingRecords = row.enabled ? await upcomingRecordOccurrences(tx, id, row.activeRevision, 10) : [];
    }
    const nextRunAt = [...scheduled, ...(upcomingRecords?.[0] ? [upcomingRecords[0].dueAt] : [])].sort()[0] ?? null;
    return workflowSchema.parse({
      ...row,
      nextRunAt,
      recovery: row.enabled && capabilities.read ? await readRecovery(tx, id) : null,
      activeTriggers,
      triggers,
      rowQueue,
      upcomingRecords,
      sponsor,
      capabilities,
      historyAudience,
      codeStepsAvailable,
    });
  }
  async function readRowQueue(
    tx: WorkflowTransaction,
    id: string,
    membershipId: string,
    activeTriggers: readonly Trigger[] | null,
  ) {
    const rowTriggers = (activeTriggers ?? []).filter(trigger => trigger.kind === 'row');
    for (const trigger of rowTriggers) if (!(await canReadRecords(tx, membershipId, trigger.tableId))) return null;
    if (tx.commonVersion < rowTriggerCommonVersion)
      return rowTriggers.length
        ? { available: false, pending: 0, blocked: 0, cancelled: 0, oldestAt: null, blockers: [] }
        : null;
    const sources = (
      await tx.client.query(
        `SELECT DISTINCT table_id FROM ${table(tx, 'tf_workflow_row_events')} WHERE workflow_id=$1`,
        [id],
      )
    ).rows;
    if (!sources.length && !rowTriggers.length) return null;
    for (const source of sources) if (!(await canReadRecords(tx, membershipId, source.table_id))) return null;
    const counts = (
      await tx.client.query(
        `SELECT count(*) FILTER (WHERE state='pending')::integer AS pending,count(*) FILTER (WHERE state='blocked')::integer AS blocked,count(*) FILTER (WHERE state='cancelled')::integer AS cancelled,${utcInstant('min(changed_at) FILTER (WHERE settled_at IS NULL)')} AS "oldestAt" FROM ${table(tx, 'tf_workflow_row_events')} WHERE workflow_id=$1`,
        [id],
      )
    ).rows[0];
    const blockers = (
      await tx.client.query(
        `SELECT reason,count(*)::integer AS count FROM ${table(tx, 'tf_workflow_row_events')} WHERE workflow_id=$1 AND state='blocked' GROUP BY reason ORDER BY reason`,
        [id],
      )
    ).rows;
    return { available: true, ...counts, blockers };
  }
  async function requireUnarchived(tx: WorkflowTransaction, id: string) {
    if (
      (
        await tx.client.query(
          `SELECT 1 FROM ${table(tx, 'tf_workflows')} w WHERE w.id=$1 AND NOT (${unarchived(tx, 'w')})`,
          [idSchema.parse(id)],
        )
      ).rowCount
    )
      throw new WorkflowConflict('workflow-archived');
  }
  async function savableRecordSource(tx: WorkflowTransaction, trigger: RecordTrigger, membershipId: string) {
    if (tx.commonVersion < recordTriggerCommonVersion) throw new WorkflowConflict('record-trigger-unavailable');
    const generation = await recordSource(tx, trigger, membershipId);
    await requireRecordZone(tx, trigger);
    return generation;
  }
  const connectedRepositories = (tx: WorkflowTransaction) =>
    `FROM ${table(tx, 'tf_knowledge_github_repositories')} r
    JOIN ${table(tx, 'tf_knowledge_github_members')} m ON m.source_id=r.source_id
    JOIN ${table(tx, 'tf_knowledge_sources')} s ON s.id=r.source_id
    WHERE r.state='active' AND m.membership_id=$1 AND s.state IN ('active','paused')`;
  async function githubRepositoryConnected(tx: WorkflowTransaction, repositoryId: string, membershipId: string) {
    return (
      (
        await tx.client.query(`SELECT 1 ${connectedRepositories(tx)} AND r.repository_id=$2 LIMIT 1`, [
          membershipId,
          repositoryId,
        ])
      ).rowCount === 1
    );
  }
  async function githubTriggerConnected(tx: WorkflowTransaction, trigger: GitHubTrigger, membershipId: string) {
    const { repositories } = trigger;
    if (!Array.isArray(repositories))
      return (
        (
          await tx.client.query(`SELECT 1 ${connectedRepositories(tx)} AND r.owner_id=$2 LIMIT 1`, [
            membershipId,
            repositories.organizationId,
          ])
        ).rowCount === 1
      );
    const connected = z
      .number()
      .parse(
        (
          await tx.client.query(
            `SELECT count(DISTINCT r.repository_id)::int AS count ${connectedRepositories(tx)} AND r.repository_id=ANY($2::text[])`,
            [membershipId, repositories],
          )
        ).rows[0]?.count,
      );
    return connected === repositories.length;
  }
  async function requireGitHubRepository(tx: WorkflowTransaction, trigger: GitHubTrigger, membershipId: string) {
    if (!(await githubTriggerConnected(tx, trigger, membershipId)))
      throw new WorkflowConflict('github-repository-not-connected');
  }
  async function githubRepositories(workspaceId: string, user: string) {
    return memberTransaction(
      workspaceId,
      user,
      async tx => {
        const { membershipId } = await workflowMember(tx, user);
        const { rows } = await tx.client.query(
          `SELECT DISTINCT r.repository_id AS "repositoryId", r.full_name AS "fullName", r.owner_id AS "ownerId"
        ${connectedRepositories(tx)}
        ORDER BY "fullName" LIMIT 200`,
          [membershipId],
        );
        return z
          .array(z.object({ repositoryId: z.string(), fullName: z.string(), ownerId: z.string().nullable() }))
          .parse(rows);
      },
      'read',
    );
  }
  async function checkGitHubRepository(workspaceId: string, user: string, trigger: GitHubTrigger) {
    return memberTransaction(
      workspaceId,
      user,
      async tx => requireGitHubRepository(tx, trigger, (await workflowMember(tx, user)).membershipId),
      'read',
    );
  }
  async function revisionHasGitHub(tx: WorkflowTransaction, id: string, revision: string | null) {
    if (revision === null) return false;
    return (
      (
        await tx.client.query(
          `SELECT 1 FROM ${table(tx, 'tf_workflow_revisions')} d CROSS JOIN jsonb_array_elements(d.definition->'triggers') t WHERE d.workflow_id=$1 AND d.id=$2 AND t->>'kind'='github' LIMIT 1`,
          [id, revision],
        )
      ).rowCount === 1
    );
  }
  function removeGitHubSubscriptionAfterCommit(
    tx: WorkflowTransaction,
    workspaceId: string,
    id: string,
    generation: number,
  ) {
    const subscriptions = options.githubSubscriptions;
    if (!subscriptions) return;
    afterCommit(tx.client, () => void subscriptions.remove(workspaceId, id, generation).catch(() => undefined));
  }
  async function savableRowSource(tx: WorkflowTransaction, trigger: RowTrigger, membershipId: string) {
    if (tx.commonVersion < rowTriggerCommonVersion) throw new WorkflowConflict('record-trigger-unavailable');
    return rowSource(tx, trigger, membershipId);
  }
  async function recordSourceLabels(workspaceId: string, user: string, trigger: RecordTrigger) {
    return memberTransaction(
      workspaceId,
      user,
      async tx => {
        const { definition } = await savableRecordSource(tx, trigger, (await workflowMember(tx, user)).membershipId);
        const field = definition.fields.find(item => item.id === trigger.field.fieldId);
        if (!field) throw new WorkflowConflict('record-field-unavailable');
        return {
          table: definition.label,
          field: field.label,
          filter: trigger.filter ? recordFilterLabels(definition.fields, trigger.filter) : null,
        };
      },
      'read',
    );
  }
  async function rowSourceLabels(workspaceId: string, user: string, trigger: RowTrigger) {
    return memberTransaction(
      workspaceId,
      user,
      async tx => {
        const { definition } = await savableRowSource(tx, trigger, (await workflowMember(tx, user)).membershipId);
        const label = (id: string) => definition.fields.find(item => item.id === id)?.label ?? '';
        return {
          table: definition.label,
          fields: trigger.fieldIds?.map(label) ?? [],
          filter: trigger.filter ? recordFilterLabels(definition.fields, trigger.filter) : null,
        };
      },
      'read',
    );
  }
  async function checkTableSteps(workspaceId: string, user: string, definition: z.infer<typeof definitionSchema>) {
    return memberTransaction(
      workspaceId,
      user,
      async tx => {
        const { membershipId } = await workflowMember(tx, user);
        const labels = await requireTableStepFields(tx, membershipId, definition);
        if (definition.triggers.some(isUnattendedTrigger))
          await requireTableStepAuthority(tx, definition, membershipId, []);
        return labels;
      },
      'read',
    );
  }
  async function save(
    workspaceId: string,
    user: string,
    id: string,
    value: unknown,
    link: { forAgentId?: string } = {},
  ) {
    id = idSchema.parse(id);
    const input = parseToolInput(saveSchema, value);
    const forAgentId = link.forAgentId === undefined ? null : idSchema.parse(link.forAgentId);
    try {
      for (const trigger of input.definition.triggers) nextOccurrence(trigger, new Date());
    } catch {
      throw new WorkflowConflict('invalid-schedule');
    }
    return memberTransaction(
      workspaceId,
      user,
      async tx => {
        const actor = await workflowMember(tx, user);
        const previous = (await tx.client.query(`SELECT revision FROM ${table(tx, 'tf_workflows')} WHERE id=$1`, [id]))
          .rows[0];
        if (input.definition.steps.some(step => step.kind === 'slack-message') && tx.commonVersion < 1)
          throw new WorkflowConflict('slack-action-unavailable');
        if (
          input.definition.steps.some(step => step.kind === 'slack-message' && step.sender === 'app') &&
          tx.commonVersion < 1
        )
          throw new WorkflowConflict('slack-action-unavailable');
        if (previous) await requireGrant(tx, actor.membershipId, id, 'manage');
        const existing = (
          await tx.client.query(
            `SELECT definition FROM ${table(tx, 'tf_workflow_revisions')} WHERE workflow_id=$1 AND id=$2`,
            [id, input.revision],
          )
        ).rows[0];
        if (existing) {
          if (canonical(definitionSchema.parse(existing.definition)) !== canonical(input.definition))
            throw new WorkflowConflict('revision-conflict');
          return read(tx, id, actor.membershipId);
        }
        const previousTriggerKinds = new Map<string, Trigger['kind']>();
        if (previous) {
          await requireUnarchived(tx, id);
          const latest = (
            await tx.client.query(
              `SELECT definition FROM ${table(tx, 'tf_workflow_revisions')} WHERE workflow_id=$1 AND id=$2`,
              [id, previous.revision],
            )
          ).rows[0];
          if (latest) {
            const parsedLatest = definitionSchema.parse(latest.definition);
            if (canonical(parsedLatest) === canonical(input.definition)) return read(tx, id, actor.membershipId);
            for (const trigger of parsedLatest.triggers) previousTriggerKinds.set(trigger.id, trigger.kind);
          }
        }
        requireCodeRunner(input.definition);
        requireAgentRunner(input.definition);
        const states = await triggerStates(tx, id);
        const kept = await keptOnceTimes(tx, id);
        for (const trigger of input.definition.triggers) {
          const state = states.get(trigger.id);
          const previousKind = previousTriggerKinds.get(trigger.id);
          if (
            (state && state.kind !== storageTriggerKind(trigger.kind)) ||
            (previousKind !== undefined && previousKind !== trigger.kind)
          )
            throw new WorkflowConflict('trigger-kind-changed');
          if (trigger.kind === 'provider') await providers.authorize(tx, trigger, actor.membershipId);
          if (
            trigger.kind === 'once' &&
            !kept.has(onceKey(trigger.id, trigger.at)) &&
            !(state?.onceFiredAt && Date.parse(state.onceFiredAt) === Date.parse(trigger.at)) &&
            Date.parse(trigger.at) <= (await databaseNow(tx)).getTime()
          )
            throw new WorkflowConflict('schedule-in-past');
          if (trigger.kind === 'record') await savableRecordSource(tx, trigger, actor.membershipId);
          if (trigger.kind === 'row') await savableRowSource(tx, trigger, actor.membershipId);
          if (trigger.kind === 'github') await requireGitHubRepository(tx, trigger, actor.membershipId);
          if (trigger.kind === 'gmail') await requireGmailAccess(tx, trigger, actor.membershipId);
        }
        await requireTableStepFields(tx, actor.membershipId, input.definition);
        await requireAgentStepReader(tx, actor.membershipId, input.definition);
        if ((previous?.revision ?? null) !== input.expectedRevision) throw new WorkflowConflict('stale-revision');
        if (!previous) {
          if (forAgentId !== null && !agentLinked(tx)) throw new WorkflowConflict('agent-workflows-unavailable');
          await tx.client.query(
            forAgentId === null
              ? `INSERT INTO ${table(tx, 'tf_workflows')} (id,revision) VALUES ($1,$2)`
              : `INSERT INTO ${table(tx, 'tf_workflows')} (id,revision,agent_id) VALUES ($1,$2,$3)`,
            forAgentId === null ? [id, input.revision] : [id, input.revision, forAgentId],
          );
          await initializeManager(tx, id, actor.membershipId);
        }
        await tx.client.query(
          `INSERT INTO ${table(tx, 'tf_workflow_revisions')} (workflow_id,id,definition,author_membership_id) VALUES ($1,$2,$3,$4)`,
          [id, input.revision, JSON.stringify(input.definition), actor.membershipId],
        );
        for (const trigger of input.definition.triggers)
          await tx.client.query(
            `INSERT INTO ${table(tx, 'tf_workflow_triggers')} (workflow_id,trigger_id,kind) VALUES ($1,$2,$3) ON CONFLICT DO NOTHING`,
            [id, trigger.id, storageTriggerKind(trigger.kind)],
          );
        if (previous)
          await tx.client.query(
            `UPDATE ${table(tx, 'tf_workflows')} SET revision=$2,generation=generation+1 WHERE id=$1`,
            [id, input.revision],
          );
        if (previous) {
          const current = await read(tx, id, actor.membershipId);
          if (
            current.sponsorMembershipId === actor.membershipId &&
            current.historyAudience.length &&
            (tx.commonVersion >= workflowActiveSponsorshipCommonVersion || !current.enabled)
          ) {
            try {
              await requireSponsorshipAuthority(tx, current, actor.membershipId);
              await tx.client.query(
                `UPDATE ${table(tx, 'tf_workflows')} SET sponsorship_revision=revision WHERE id=$1 AND sponsorship_id IS NOT NULL`,
                [id],
              );
            } catch (error) {
              if (
                !(error instanceof AccessDenied) &&
                !(
                  error instanceof WorkflowConflict &&
                  ['record-source-denied', 'table-step-access-denied'].includes(error.message)
                )
              )
                throw error;
            }
          }
        }
        await resolveWorkflowFailureNotification(tx, id);
        await auditWorkflow(tx, actor.membershipId, 'workflow.save', id);
        afterCommit(tx.client, () =>
          trackEvent('workflow_saved', { userId: user, workspaceId }, { workflow_id: id, created: !previous }),
        );
        return read(tx, id, actor.membershipId);
      },
      'write',
    );
  }
  async function setTriggerTimes(
    tx: WorkflowTransaction,
    id: string,
    triggers: readonly Trigger[],
    clearOthers = true,
  ) {
    const now = await databaseNow(tx);
    const states = await triggerStates(tx, id);
    const times = triggers.map(trigger => {
      const fired =
        trigger.kind === 'once' &&
        (Date.parse(trigger.at) <= now.getTime() ||
          (states.get(trigger.id)?.onceFiredAt != null &&
            Date.parse(states.get(trigger.id)!.onceFiredAt!) === Date.parse(trigger.at)));
      return fired ? null : nextOccurrence(trigger, now);
    });
    await tx.client.query(
      `UPDATE ${table(tx, 'tf_workflow_triggers')} t SET next_run_at=d.next FROM (SELECT * FROM unnest($2::text[],$3::timestamptz[]) AS d(trigger_id,next)) d WHERE t.workflow_id=$1 AND t.trigger_id=d.trigger_id`,
      [id, triggers.map(trigger => trigger.id), times],
    );
    if (clearOthers)
      await tx.client.query(
        `UPDATE ${table(tx, 'tf_workflow_triggers')} SET next_run_at=NULL WHERE workflow_id=$1 AND next_run_at IS NOT NULL AND trigger_id<>ALL($2::text[])`,
        [id, triggers.map(trigger => trigger.id)],
      );
  }
  async function keptOnceTimes(tx: WorkflowTransaction, id: string) {
    const rows = (
      await tx.client.query(
        `SELECT t->>'id' AS id,t->>'at' AS at FROM ${table(tx, 'tf_workflows')} w JOIN ${table(tx, 'tf_workflow_revisions')} d ON d.workflow_id=w.id AND d.id IN (w.revision,w.active_revision) CROSS JOIN jsonb_array_elements(d.definition->'triggers') t WHERE w.id=$1 AND t->>'kind'='once'`,
        [id],
      )
    ).rows;
    return new Set(rows.map(row => onceKey(z.string().parse(row.id), z.string().parse(row.at))));
  }
  async function activate(workspaceId: string, user: string, id: string, value: unknown) {
    const input = parseToolInput(activationSchema, value);
    const { revision, enabled } = input;
    return memberWakeAfter(workspaceId, user, async (tx, woken) => {
      const actor = await workflowMember(tx, user);
      await requireGrant(tx, actor.membershipId, id, 'manage');
      const current = await read(tx, id);
      let recoveredRunId: string | null = null;
      await administrativeCommand(
        tx,
        {
          ...input,
          generation: current.generation,
          membershipId: actor.membershipId,
          operation: 'activate',
          target: current.id,
          request: input,
        },
        async () => {
          await requireUnarchived(tx, id);
          if (current.revision !== revision) throw new WorkflowConflict('stale-revision');
          if (current.activeRevision === revision && current.enabled === enabled) return;
          if (enabled) {
            requireCodeRunner(current.definition);
            requireAgentRunner(current.definition);
          }
          const triggers = current.definition.triggers;
          if (enabled && triggers.some(isUnattendedTrigger)) {
            const audience = (
              await tx.client.query(
                `SELECT membership_id FROM ${table(tx, 'tf_workflow_history_audience')} WHERE workflow_id=$1`,
                [id],
              )
            ).rows.map(row => idSchema.parse(row.membership_id));
            await assignSponsor(
              tx,
              { ...current, historyAudience: audience },
              actor.membershipId,
              audience.length ? audience : [actor.membershipId],
              woken,
            ).catch((error: unknown) => {
              throw error instanceof AccessDenied ? new WorkflowConflict('sponsor-access-lost') : error;
            });
            const sponsor = await workflowSponsor(tx, id, revision);
            await requireTableStepAuthority(tx, current.definition, sponsor.sponsor_membership_id, audience);
            await requireAgentStepAuthority(tx, current.definition, sponsor.sponsor_membership_id, audience);
          }
          const githubTriggers = triggers.filter(
            (trigger): trigger is Extract<Trigger, { kind: 'github' }> => trigger.kind === 'github',
          );
          if (enabled) {
            const now = (await databaseNow(tx)).getTime();
            for (const trigger of triggers)
              if (
                trigger.kind === 'once' &&
                Date.parse(trigger.at) <= now &&
                !current.activeTriggers?.some(
                  item =>
                    item.id === trigger.id && item.kind === 'once' && Date.parse(item.at) === Date.parse(trigger.at),
                )
              )
                throw new WorkflowConflict('schedule-in-past');
            for (const trigger of triggers) {
              if (trigger.kind === 'provider') await providers.activate(tx, id, revision, trigger);
              if (trigger.kind === 'record' || trigger.kind === 'row') {
                const sponsor = (await requireSponsor(tx, id, revision)).sponsor_membership_id;
                await requireRecordAudience(tx, trigger, [sponsor]);
                if (trigger.kind === 'record') await recordSource(tx, trigger, sponsor);
                else await savableRowSource(tx, trigger, sponsor);
              }
              if (trigger.kind === 'github') {
                if (!options.githubSubscriptions) throw new WorkflowConflict('github-trigger-unavailable');
                await requireGitHubRepository(
                  tx,
                  trigger,
                  (await requireSponsor(tx, id, revision)).sponsor_membership_id,
                );
              }
              if (trigger.kind === 'gmail') {
                const sponsor = (await requireSponsor(tx, id, revision)).sponsor_membership_id;
                await requireGmailAccess(tx, trigger, sponsor);
              }
            }
            clearGmailPollState(workspaceId, id);
            if (githubTriggers.length)
              await tx.client.query(
                `DELETE FROM ${table(tx, 'tf_provider_events')} WHERE workflow_id=$1 AND NOT admitted`,
                [id],
              );
          }
          const wasGitHub = await revisionHasGitHub(tx, id, current.activeRevision);
          if (tx.commonVersion >= recordTriggerCommonVersion) {
            await tx.client.query(
              `DELETE FROM ${table(tx, 'tf_workflow_record_occurrences')} WHERE workflow_id=$1 AND fired_at IS NULL`,
              [id],
            );
            if (enabled)
              await tx.client.query(
                `UPDATE ${table(tx, 'tf_workflows')} SET activated_at=clock_timestamp() WHERE id=$1`,
                [id],
              );
          }
          if (!enabled)
            await tx.client.query(`UPDATE ${table(tx, 'tf_provider_polls')} SET fence=$2 WHERE workflow_id=$1`, [
              id,
              randomUUID(),
            ]);
          const generation = z
            .number()
            .parse(
              (
                await tx.client.query(
                  `UPDATE ${table(tx, 'tf_workflows')} SET active_revision=$2,enabled=$3,${tx.commonVersion >= workflowActiveSponsorshipCommonVersion ? 'sponsorship_active_revision=CASE WHEN $3 AND sponsorship_id IS NOT NULL AND sponsorship_revision=$2 THEN $2::uuid ELSE NULL END,' : ''}generation=generation+1 WHERE id=$1 RETURNING generation`,
                  [id, revision, enabled],
                )
              ).rows[0]?.generation,
            );
          await setTriggerTimes(tx, id, enabled ? triggers : []);
          if (enabled && githubTriggers.length)
            await options.githubSubscriptions?.replace({
              workspaceId,
              workflowId: id,
              revision,
              generation,
              triggers: githubTriggers,
            });
          else if (wasGitHub) removeGitHubSubscriptionAfterCommit(tx, workspaceId, id, generation);
          await tx.client.query(
            `UPDATE ${table(tx, 'tf_workflow_triggers')} SET ${webhookCleared(tx)} WHERE workflow_id=$1 AND trigger_id<>ALL($2::text[]) AND (webhook_digest IS NOT NULL OR webhook_secret IS NOT NULL OR webhook_previous IS NOT NULL)`,
            [id, triggers.filter(trigger => trigger.kind === 'webhook').map(trigger => trigger.id)],
          );
          if (!enabled)
            for (const row of (
              await tx.client.query(
                `UPDATE ${table(tx, 'tf_workflow_runs')} SET status='blocked',error='workflow-disabled' WHERE workflow_id=$1 AND status IN ('queued','running','waiting') RETURNING id`,
                [id],
              )
            ).rows)
              woken.add(idSchema.parse(row.id));
          if (!enabled) await stopRecovery(tx, id);
          if (enabled) {
            await endRecovery(tx, id, 'stopped');
            await resolveWorkflowFailureNotification(tx, id);
            if (current.activeRevision !== null && (current.activeRevision !== revision || !current.enabled)) {
              const latestRun = (
                await tx.client.query(
                  `SELECT id,status FROM ${table(tx, 'tf_workflow_runs')} WHERE workflow_id=$1 ORDER BY created_at DESC,id DESC LIMIT 1 FOR UPDATE`,
                  [id],
                )
              ).rows[0] as { id: string; status: string } | undefined;
              if (latestRun?.status === 'failed' && !(await writeRetryBlock(tx, idSchema.parse(latestRun.id)))) {
                recoveredRunId = await resumeFailedRun(
                  tx,
                  id,
                  idSchema.parse(latestRun.id),
                  revision,
                  actor.membershipId,
                  woken,
                );
              }
            }
          }
          await auditWorkflow(
            tx,
            actor.membershipId,
            enabled ? 'workflow.activate' : 'workflow.disable',
            id,
            current.activeRevision !== null,
          );
        },
      );
      const updated = await read(tx, id, actor.membershipId);
      return recoveredRunId ? { ...updated, recoveredRunId } : updated;
    });
  }
  async function archive(workspaceId: string, user: string, id: string, value: unknown) {
    const input = parseToolInput(commandSchema, value);
    return memberWakeAfter(workspaceId, user, async (tx, woken) => {
      const actor = await workflowMember(tx, user);
      await requireGrant(tx, actor.membershipId, id, 'manage');
      if (tx.commonVersion < 1) throw new WorkflowConflict('workflow-archive-unavailable');
      const current = await read(tx, id);
      await administrativeCommand(
        tx,
        {
          ...input,
          generation: current.generation,
          membershipId: actor.membershipId,
          operation: 'archive',
          target: current.id,
          request: input,
        },
        async () => {
          await requireUnarchived(tx, id);
          await archiveRow(tx, workspaceId, id, current.activeRevision, actor.membershipId, woken, false);
        },
      );
      return { archived: true };
    });
  }
  async function archiveRow(
    tx: WorkflowTransaction,
    workspaceId: string,
    id: string,
    activeRevision: string | null,
    actorMembershipId: string,
    woken: Set<string>,
    withAgent: boolean,
  ) {
    const wasGitHub = await revisionHasGitHub(tx, id, activeRevision);
    const generation = z
      .number()
      .parse(
        (
          await tx.client.query(
            `UPDATE ${table(tx, 'tf_workflows')} SET archived_at=clock_timestamp(),enabled=false,${agentLinked(tx) ? `archived_with_agent=${withAgent},` : ''}generation=generation+1 WHERE id=$1 RETURNING generation`,
            [id],
          )
        ).rows[0]?.generation,
      );
    await tx.client.query(
      `UPDATE ${table(tx, 'tf_workflow_triggers')} SET next_run_at=NULL,${webhookCleared(tx)} WHERE workflow_id=$1`,
      [id],
    );
    if (wasGitHub) removeGitHubSubscriptionAfterCommit(tx, workspaceId, id, generation);
    await tx.client.query(`UPDATE ${table(tx, 'tf_provider_polls')} SET fence=$2 WHERE workflow_id=$1`, [
      id,
      randomUUID(),
    ]);
    await tx.client.query(`DELETE FROM ${table(tx, 'tf_provider_events')} WHERE workflow_id=$1 AND NOT admitted`, [id]);
    for (const row of (
      await tx.client.query(
        `UPDATE ${table(tx, 'tf_workflow_runs')} SET status='blocked',error='workflow-archived' WHERE workflow_id=$1 AND status IN ('queued','running','waiting') RETURNING id`,
        [id],
      )
    ).rows)
      woken.add(idSchema.parse(row.id));
    await stopRecovery(tx, id);
    await auditWorkflow(tx, actorMembershipId, 'workflow.archive', id);
  }
  async function restoreRow(tx: WorkflowTransaction, id: string, actorMembershipId: string) {
    await tx.client.query(
      `UPDATE ${table(tx, 'tf_workflows')} SET archived_at=NULL,${agentLinked(tx) ? 'archived_with_agent=false,' : ''}generation=generation+1 WHERE id=$1`,
      [id],
    );
    await auditWorkflow(tx, actorMembershipId, 'workflow.restore', id);
  }
  async function archiveForAgent(workspaceId: string, actorMembershipId: string, agentId: string) {
    agentId = idSchema.parse(agentId);
    return wakeAfter(workspaceId, async (tx, woken) => {
      if (!agentLinked(tx)) return [];
      const rows = (
        await tx.client.query(
          `SELECT id,active_revision FROM ${table(tx, 'tf_workflows')} WHERE agent_id=$1 AND archived_at IS NULL ORDER BY id FOR UPDATE`,
          [agentId],
        )
      ).rows;
      for (const row of rows)
        await archiveRow(tx, workspaceId, row.id, row.active_revision, actorMembershipId, woken, true);
      return rows.map(row => idSchema.parse(row.id));
    });
  }
  async function restoreForAgent(workspaceId: string, actorMembershipId: string, agentId: string) {
    agentId = idSchema.parse(agentId);
    return transaction(
      workspaceId,
      async tx => {
        if (!agentLinked(tx)) return [];
        const rows = (
          await tx.client.query(
            `SELECT id FROM ${table(tx, 'tf_workflows')} WHERE agent_id=$1 AND archived_at IS NOT NULL AND archived_with_agent ORDER BY id FOR UPDATE`,
            [agentId],
          )
        ).rows;
        for (const row of rows) await restoreRow(tx, row.id, actorMembershipId);
        return rows.map(row => idSchema.parse(row.id));
      },
      'write',
    );
  }
  async function restore(workspaceId: string, user: string, id: string, value: unknown) {
    const input = parseToolInput(commandSchema, value);
    return memberTransaction(
      workspaceId,
      user,
      async tx => {
        const actor = await workflowMember(tx, user);
        await requireGrant(tx, actor.membershipId, id, 'manage');
        if (tx.commonVersion < 1) throw new WorkflowConflict('workflow-archive-unavailable');
        const current = await read(tx, id);
        await administrativeCommand(
          tx,
          {
            ...input,
            generation: current.generation,
            membershipId: actor.membershipId,
            operation: 'restore',
            target: current.id,
            request: input,
          },
          async () => {
            if (current.archivedAt === null) throw new WorkflowConflict('workflow-not-archived');
            await tx.client.query(`DELETE FROM ${table(tx, 'tf_workflow_webhook_aliases')} WHERE old_workflow_id=$1`, [
              id,
            ]);
            await restoreRow(tx, id, actor.membershipId);
          },
        );
        return read(tx, id, actor.membershipId);
      },
      'write',
    );
  }
  async function switchTrigger(workspaceId: string, user: string, id: string, value: unknown) {
    const input = parseToolInput(triggerSwitchSchema, value);
    return memberWakeAfter(workspaceId, user, async tx => {
      const actor = await workflowMember(tx, user);
      await requireGrant(tx, actor.membershipId, id, 'manage');
      await tx.client.query(`SELECT 1 FROM ${table(tx, 'tf_workflows')} WHERE id=$1 FOR UPDATE`, [idSchema.parse(id)]);
      const current = await read(tx, id);
      await administrativeCommand(
        tx,
        {
          ...input,
          generation: current.generation,
          membershipId: actor.membershipId,
          operation: 'trigger-switch',
          target: current.id,
          request: input,
        },
        async () => {
          await requireUnarchived(tx, id);
          const state = (await triggerStates(tx, id)).get(input.triggerId);
          if (!state) throw new WorkflowConflict('trigger-not-found');
          if (state.enabled === input.enabled) return;
          const trigger = current.activeTriggers?.find(item => item.id === input.triggerId) ?? null;
          if (input.enabled && trigger && isUnattendedTrigger(trigger)) {
            if (!current.enabled || current.activeRevision === null) throw new WorkflowConflict('sponsor-required');
            try {
              await requireSponsor(tx, id);
            } catch (error) {
              if (error instanceof AccessDenied) throw new WorkflowConflict('sponsor-required');
              throw error;
            }
          }
          const triggers = table(tx, 'tf_workflow_triggers');
          await tx.client.query(
            `UPDATE ${triggers} SET enabled=$3,switched_on_at=CASE WHEN $3 THEN clock_timestamp() ELSE switched_on_at END WHERE workflow_id=$1 AND trigger_id=$2`,
            [id, input.triggerId, input.enabled],
          );
          if (input.enabled) {
            if (current.enabled && trigger) await setTriggerTimes(tx, id, [trigger], false);
            await tx.client.query(
              `UPDATE ${table(tx, 'tf_workflow_record_occurrences')} SET fired_at=clock_timestamp() WHERE workflow_id=$1 AND trigger_id=$2 AND fired_at IS NULL AND due_at<=clock_timestamp()`,
              [id, input.triggerId],
            );
            await tx.client.query(
              `UPDATE ${table(tx, 'tf_provider_polls')} SET cursor=$3,fence=$4,next_poll=clock_timestamp(),error=NULL WHERE workflow_id=$1 AND trigger_id=$2`,
              [
                id,
                input.triggerId,
                JSON.stringify(
                  providerCursorSchema.parse({ since: (await databaseNow(tx)).toISOString(), until: null, page: null }),
                ),
                randomUUID(),
              ],
            );
          } else await settleSwitchedOff(tx, id, input.triggerId);
          await tx.client.query(`UPDATE ${table(tx, 'tf_workflows')} SET generation=generation+1 WHERE id=$1`, [id]);
          await auditWorkflow(
            tx,
            actor.membershipId,
            input.enabled ? 'workflow.trigger.enable' : 'workflow.trigger.disable',
            id,
          );
        },
      );
      return read(tx, id, actor.membershipId);
    });
  }
  async function settleSwitchedOff(tx: WorkflowTransaction, id: string, triggerId: string) {
    const live = `ARRAY(SELECT t.trigger_id FROM ${table(tx, 'tf_workflow_triggers')} t WHERE t.workflow_id=$1 AND t.enabled)`;
    await tx.client.query(
      `UPDATE ${table(tx, 'tf_workflow_row_events')} SET state='ignored',reason='trigger-disabled',settled_at=clock_timestamp(),attempted_at=clock_timestamp(),snapshot=NULL WHERE workflow_id=$1 AND settled_at IS NULL AND $2=ANY(trigger_ids) AND NOT trigger_ids && ${live}`,
      [id, triggerId],
    );
    await tx.client.query(
      `UPDATE ${table(tx, 'tf_workflow_record_occurrences')} SET fired_at=clock_timestamp() WHERE workflow_id=$1 AND trigger_id=$2 AND fired_at IS NULL AND due_at<=clock_timestamp()`,
      [id, triggerId],
    );
    await tx.client.query(
      `UPDATE ${table(tx, 'tf_provider_polls')} SET fence=$3 WHERE workflow_id=$1 AND trigger_id=$2`,
      [id, triggerId, randomUUID()],
    );
    const events = (
      await tx.client.query(
        `SELECT e.revision,e.trigger_id,e.fired_trigger_ids,e.event_key,e.payload FROM ${table(tx, 'tf_provider_events')} e WHERE e.workflow_id=$1 AND NOT e.admitted AND $2=ANY(e.fired_trigger_ids) AND NOT e.fired_trigger_ids && ${live} ORDER BY e.created_at,e.event_key`,
        [id, triggerId],
      )
    ).rows;
    for (const event of events) {
      const revision = idSchema.parse(event.revision),
        first = z.string().parse(event.trigger_id),
        fired = z.array(z.string()).parse(event.fired_trigger_ids),
        definition = (
          await tx.client.query(
            `SELECT definition FROM ${table(tx, 'tf_workflow_revisions')} WHERE workflow_id=$1 AND id=$2`,
            [id, revision],
          )
        ).rows[0]?.definition;
      const kind = definition
        ? (definitionSchema.parse(definition).triggers.find(item => item.id === first)?.kind ?? 'provider')
        : 'provider';
      await skip(
        tx,
        id,
        revision,
        `${kind}:${revision}:${first}:${z.string().parse(event.event_key)}`,
        payloadSchema.parse(event.payload),
        'trigger-disabled',
        firedBy(fired),
      );
      await tx.client.query(
        `UPDATE ${table(tx, 'tf_provider_events')} SET admitted=true WHERE workflow_id=$1 AND revision=$2 AND trigger_id=$3 AND event_key=$4`,
        [id, revision, first, event.event_key],
      );
    }
  }
  async function cancelRowEvents(workspaceId: string, user: string, id: string, value: unknown) {
    const input = parseToolInput(commandSchema, value);
    return memberTransaction(
      workspaceId,
      user,
      async tx => {
        const actor = await workflowMember(tx, user);
        await requireGrant(tx, actor.membershipId, id, 'manage');
        if (tx.commonVersion < rowTriggerCommonVersion) throw new WorkflowConflict('record-trigger-unavailable');
        const current = await read(tx, id);
        if (!(await readRowQueue(tx, id, actor.membershipId, current.activeTriggers))) throw new AccessDenied();
        await administrativeCommand(
          tx,
          {
            ...input,
            generation: current.generation,
            membershipId: actor.membershipId,
            operation: 'row-events-cancel',
            target: current.id,
            request: input,
          },
          async () => {
            await tx.client.query(
              `UPDATE ${table(tx, 'tf_workflow_row_events')} SET state='cancelled',reason='user-cancelled',settled_at=clock_timestamp(),snapshot=NULL WHERE workflow_id=$1 AND settled_at IS NULL`,
              [id],
            );
            await tx.client.query(`UPDATE ${table(tx, 'tf_workflows')} SET generation=generation+1 WHERE id=$1`, [id]);
            await auditWorkflow(tx, actor.membershipId, 'workflow.row-events.cancel', id);
          },
        );
        return read(tx, id, actor.membershipId);
      },
      'write',
    );
  }
  async function runCounts(tx: WorkflowTransaction, membershipId: string, workflowId: string) {
    return z
      .object({ workspace: z.number(), member: z.number(), workflow: z.number(), parked: z.number() })
      .parse(
        (
          await tx.client.query(
            `WITH live AS (SELECT r.membership_id,r.workflow_id,r.sponsorship_id,${parked(tx, 'r')} AS parked FROM ${table(tx, 'tf_workflow_runs')} r WHERE r.status IN ('queued','running','waiting') AND ${notHeld(tx, 'r')}) SELECT count(*) FILTER (WHERE NOT parked)::integer AS workspace,count(*) FILTER (WHERE NOT parked AND membership_id=$1)::integer AS member,count(*) FILTER (WHERE NOT parked AND workflow_id=$2 AND sponsorship_id IS NOT NULL)::integer AS workflow,count(*) FILTER (WHERE parked AND workflow_id=$2)::integer AS parked FROM live`,
            [membershipId, workflowId],
          )
        ).rows[0],
      );
  }
  async function admit(
    tx: WorkflowTransaction,
    workflowId: string,
    key: string,
    input: z.infer<typeof payloadSchema>,
    membershipId: string | null,
    fired: Fired = manualFired,
    replayed: (input: z.infer<typeof payloadSchema>, trigger: Trigger | null) => unknown = value => value,
  ) {
    const sponsor = membershipId === null ? await workflowSponsor(tx, workflowId) : null;
    membershipId = membershipId ?? sponsor?.sponsor_membership_id ?? null;
    if (!membershipId) throw new AccessDenied();
    const current = await read(tx, workflowId, membershipId);
    if (!sponsor) await requireGrant(tx, membershipId, workflowId, 'invoke');
    const active = (
      await tx.client.query(
        `SELECT definition FROM ${table(tx, 'tf_workflow_revisions')} WHERE workflow_id=$1 AND id=$2`,
        [workflowId, current.activeRevision],
      )
    ).rows[0];
    const activeDefinition = active ? definitionSchema.parse(active.definition) : null,
      trigger = activeDefinition?.triggers.find(item => item.id === fired.triggerId) ?? null;
    if (activeDefinition) {
      if (sponsor) {
        try {
          await requireSponsorshipAuthority(tx, { ...current, definition: activeDefinition }, membershipId);
        } catch (error) {
          if (
            error instanceof WorkflowConflict &&
            ['record-source-denied', 'table-step-access-denied'].includes(error.message)
          )
            throw new AccessDenied();
          throw error;
        }
      } else await authorizeSources(tx, activeDefinition, membershipId);
    }
    const existing = (
      await tx.client.query(
        `SELECT r.id,r.input,r.membership_id,r.trigger_id,d.definition FROM ${table(tx, 'tf_workflow_runs')} r JOIN ${table(tx, 'tf_workflow_revisions')} d ON d.workflow_id=r.workflow_id AND d.id=r.revision WHERE r.workflow_id=$1 AND r.request_key=$2`,
        [workflowId, key],
      )
    ).rows[0];
    if (existing) {
      if (
        canonical(
          replayed(
            payloadSchema.parse(existing.input),
            definitionSchema.parse(existing.definition).triggers.find(item => item.id === existing.trigger_id) ?? null,
          ),
        ) !== canonical(replayed(input, trigger)) ||
        existing.membership_id !== membershipId
      )
        throw new WorkflowConflict('request-conflict');
      return { runId: idSchema.parse(existing.id), replayed: true };
    }
    if (!current.enabled || !current.activeRevision) throw new WorkflowConflict('workflow-disabled');
    if (sponsor && activeDefinition && (trigger?.kind === 'github' || trigger?.kind === 'provider')) {
      for (const step of activeDefinition.steps) {
        if (step.kind !== 'delay' || step.resumeOn?.trigger !== trigger.id) continue;
        const { fromStep, match } = step.resumeOn;
        const coding =
          trigger.kind === 'github' &&
          activeDefinition.steps.some(source => source.id === fromStep && source.kind === 'coding');
        const paths = coding
          ? [...match, ['pullRequest', 'repositoryId'], ['pullRequest', 'pullRequestId'], ['pullRequest', 'number']]
          : match;
        const source = fromStep ? 'prior.output' : 'r.input';
        const comparisons = paths.map((_, index) => {
          const path = `$${index + 10}::text[]`;
          return `jsonb_typeof(${source} #> ${path}) IN ('string','number') AND ${source} #> ${path} = $8::jsonb #> ${path} AND ${source} #> ${path} <> '""'::jsonb`;
        });
        const resumed = await tx.client.query(
          `WITH candidate AS (
            SELECT r.id FROM ${table(tx, 'tf_workflow_runs')} r
            JOIN ${table(tx, 'tf_workflow_steps')} s ON s.run_id=r.id AND s.step_id=$6
            LEFT JOIN ${table(tx, 'tf_workflow_steps')} prior ON prior.run_id=r.id AND prior.step_id=$9 AND prior.status='completed'
            WHERE r.workflow_id=$1 AND r.revision=$2 AND r.sponsorship_id=$3 AND r.membership_id=$4 AND r.trigger_id=$5
              AND r.status='waiting' AND s.status='waiting' AND s.due_at>clock_timestamp()
              AND ($7::boolean=false OR ${coding ? 'prior.output' : 'r.input'}->>'repository'=$8::jsonb->>'repository')
              AND ${comparisons.join(' AND ')}
            ORDER BY r.created_at,r.id LIMIT 1 FOR UPDATE OF r,s
          )
          UPDATE ${table(tx, 'tf_workflow_steps')} SET status='completed',output=$8::jsonb,due_at=clock_timestamp()
          WHERE run_id IN (SELECT id FROM candidate) AND step_id=$6 AND status='waiting' RETURNING run_id`,
          [
            workflowId,
            current.activeRevision,
            sponsor.sponsorship_id,
            membershipId,
            trigger.id,
            step.id,
            trigger.kind === 'github',
            JSON.stringify(input),
            fromStep ?? null,
            ...paths,
          ],
        );
        if (resumed.rowCount) {
          const runId = idSchema.parse(resumed.rows[0].run_id);
          await tx.client.query(
            `UPDATE ${table(tx, 'tf_workflow_runs')} SET status='running',dispatched_at=NULL WHERE id=$1`,
            [runId],
          );
          return { runId, replayed: false, resumed: true };
        }
      }
    }
    const held = !key.startsWith('manual:') && (await isSettling(tx, workflowId));
    const beyondLimit = held && (await skipBeyondRecoveryLimit(tx, workflowId));
    if (!held) {
      const counts = await runCounts(tx, membershipId, workflowId);
      if (sponsor && counts.workflow >= workflowLimits.workflow) throw new WorkflowLimitReached('workflow');
      if (sponsor && counts.parked >= workflowLimits.parked) throw new WorkflowLimitReached('parked');
      if (counts.member >= workflowLimits.member) throw new WorkflowLimitReached('member');
      if (counts.workspace >= workflowLimits.workspace) throw new WorkflowLimitReached('workspace');
    }
    const runId = randomUUID(),
      scheduledFor = /^(schedule|record):/.test(key) ? scheduledInstant(input) : null;
    await tx.client.query(
      `INSERT INTO ${table(tx, 'tf_workflow_runs')} (id,workflow_id,revision,request_key,membership_id,input,sponsorship_id,scheduled_for,trigger_id,fired_trigger_ids,status,error${held ? ',recovery_state' : ''}) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12${held ? ',$13' : ''})`,
      [
        runId,
        workflowId,
        current.activeRevision,
        key,
        membershipId,
        JSON.stringify(input),
        sponsor?.sponsorship_id ?? null,
        scheduledFor,
        fired.triggerId,
        fired.firedTriggerIds,
        beyondLimit ? 'skipped' : 'queued',
        beyondLimit ? 'recovery-limit' : null,
        ...(held ? [beyondLimit ? null : 'held'] : []),
      ],
    );
    if (sponsor)
      await tx.client.query(
        `INSERT INTO ${table(tx, 'tf_workflow_run_audience')} (run_id,membership_id) SELECT $1,membership_id FROM ${table(tx, 'tf_workflow_history_audience')} WHERE workflow_id=$2`,
        [runId, workflowId],
      );
    return { runId, replayed: false };
  }
  async function skip(
    tx: WorkflowTransaction,
    workflowId: string,
    revision: string,
    key: string,
    input: z.infer<typeof payloadSchema>,
    reason:
      | 'previous-run-unfinished'
      | 'missed-occurrences-coalesced'
      | 'record-values-too-large'
      | 'github-repository-not-connected'
      | 'trigger-disabled',
    fired: Fired,
  ) {
    if (tx.commonVersion < 1) return;
    const sponsor = await workflowSponsor(tx, workflowId);
    const scheduledFor = scheduledInstant(input);
    const inserted = await tx.client.query(
      `INSERT INTO ${table(tx, 'tf_workflow_runs')} (id,workflow_id,revision,request_key,membership_id,input,sponsorship_id,status,error,scheduled_for,trigger_id,fired_trigger_ids) VALUES ($1,$2,$3,$4,$5,$6,$7,'skipped',$8,$9,$10,$11) ON CONFLICT (workflow_id,request_key) DO NOTHING RETURNING id`,
      [
        randomUUID(),
        workflowId,
        revision,
        key,
        sponsor.sponsor_membership_id,
        JSON.stringify(input),
        sponsor.sponsorship_id,
        reason,
        scheduledFor,
        fired.triggerId,
        fired.firedTriggerIds,
      ],
    );
    if (inserted.rowCount === 1)
      await tx.client.query(
        `INSERT INTO ${table(tx, 'tf_workflow_run_audience')} (run_id,membership_id) SELECT $1,membership_id FROM ${table(tx, 'tf_workflow_history_audience')} WHERE workflow_id=$2`,
        [inserted.rows[0].id, workflowId],
      );
  }
  async function start(workspaceId: string, user: string, id: string, value: unknown) {
    const input = parseToolInput(startSchema, value);
    return memberWakeAfter(workspaceId, user, async (tx, woken) => {
      const actor = await workflowMember(tx, user);
      const { runId } = await admit(
        tx,
        idSchema.parse(id),
        `manual:${actor.membershipId}:${input.requestId}`,
        input.input,
        actor.membershipId,
      );
      woken.add(runId);
      return { runId };
    });
  }
  async function sponsorship(workspaceId: string, user: string, id: string, value: unknown) {
    const input = parseToolInput(sponsorshipSchema, value);
    return memberWakeAfter(workspaceId, user, async (tx, woken) => {
      const actor = await workflowMember(tx, user);
      await requireGrant(tx, actor.membershipId, id, 'manage');
      if (input.sponsorMembershipId !== undefined && input.sponsorMembershipId !== actor.membershipId)
        throw new WorkflowConflict('sponsor-must-be-self');
      await requireUnarchived(tx, id);
      const current = await read(tx, id, actor.membershipId);
      await assignSponsor(tx, current, actor.membershipId, input.historyAudience, woken);
      return read(tx, id, actor.membershipId);
    });
  }
  async function assignSponsor(
    tx: WorkflowTransaction,
    current: z.infer<typeof workflowSchema>,
    membershipId: string,
    historyAudience: string[],
    woken: Set<string>,
  ) {
    const id = current.id;
    await requireSponsorshipAuthority(tx, { ...current, historyAudience }, membershipId);
    if (
      current.sponsorMembershipId === membershipId &&
      current.sponsorshipAccepted &&
      canonical([...current.historyAudience].sort()) === canonical([...new Set(historyAudience)].sort())
    )
      return;
    await tx.client.query(`DELETE FROM ${table(tx, 'tf_workflow_history_audience')} WHERE workflow_id=$1`, [id]);
    for (const recipient of new Set(historyAudience))
      await tx.client.query(`INSERT INTO ${table(tx, 'tf_workflow_history_audience')} VALUES ($1,$2)`, [id, recipient]);
    await tx.client.query(
      `UPDATE ${table(tx, 'tf_workflows')} SET sponsor_membership_id=$2,sponsorship_id=$3,sponsorship_revision=revision,enabled=false,generation=generation+1 WHERE id=$1`,
      [id, membershipId, randomUUID()],
    );
    if (current.sponsorMembershipId !== membershipId) await stopRecovery(tx, id);
    await setTriggerTimes(tx, id, []);
    await liveRuns(tx, id, woken);
    await tx.client.query(`UPDATE ${table(tx, 'tf_provider_polls')} SET fence=$2 WHERE workflow_id=$1`, [
      id,
      randomUUID(),
    ]);
    await tx.client.query(`DELETE FROM ${table(tx, 'tf_provider_events')} WHERE workflow_id=$1 AND NOT admitted`, [id]);
    await auditWorkflow(tx, membershipId, 'workflow.sponsor', id);
  }
  async function requireSponsorshipAuthority(
    tx: WorkflowTransaction,
    current: z.infer<typeof workflowSchema>,
    membershipId: string,
  ) {
    await requireGrant(tx, membershipId, current.id, 'invoke');
    for (const trigger of current.definition.triggers)
      if (trigger.kind === 'record' || trigger.kind === 'row')
        await requireRecordAudience(tx, trigger, [membershipId, ...current.historyAudience]);
    await requireTableStepAuthority(tx, current.definition, membershipId, current.historyAudience);
    await authorizeSources(tx, current.definition, membershipId);
    for (const recipient of current.historyAudience) {
      await requireGrant(tx, recipient, current.id, 'read');
      await authorizeSources(tx, current.definition, recipient);
    }
  }
  const recordsResponder = (tx: WorkflowTransaction) => tx.commonVersion >= workflowDeclinedRunsCommonVersion;
  async function respond(workspaceId: string, user: string, workflowId: string, runId: string, value: unknown) {
    const input = parseToolInput(
      z.strictObject({ stepId: z.string().max(48), responseId: idSchema, output: payloadSchema }),
      value,
    );
    return memberWakeAfter(workspaceId, user, async (tx, woken) => {
      const actor = await workflowMember(tx, user);
      await requireRunAccess(tx, actor.membershipId, workflowId, runId, true);
      const row = (
        await tx.client.query(
          `SELECT s.*,r.status AS run_status,r.workflow_id,(s.due_at>clock_timestamp()) AS live FROM ${table(tx, 'tf_workflow_steps')} s JOIN ${table(tx, 'tf_workflow_runs')} r ON r.id=s.run_id WHERE s.run_id=$1 AND s.step_id=$2 AND r.workflow_id=$3`,
          [idSchema.parse(runId), input.stepId, idSchema.parse(workflowId)],
        )
      ).rows[0];
      if (!row || !row.prompt) throw new AccessDenied();
      if (row.response_id === input.responseId && canonical(row.output) === canonical(input.output))
        return { saved: true };
      if (row.status !== 'waiting' || !row.live || !['waiting', 'running'].includes(row.run_status))
        throw new WorkflowConflict('wait-closed');
      const current = await read(tx, workflowId);
      if (!current.enabled) throw new WorkflowConflict('workflow-disabled');
      await tx.client.query(
        `UPDATE ${table(tx, 'tf_workflow_steps')} SET status='completed',output=$3,response_id=$4${recordsResponder(tx) ? ',responded_by=$5' : ''} WHERE run_id=$1 AND step_id=$2`,
        [
          runId,
          input.stepId,
          JSON.stringify(input.output),
          input.responseId,
          ...(recordsResponder(tx) ? [actor.membershipId] : []),
        ],
      );
      await tx.client.query(`UPDATE ${table(tx, 'tf_workflow_runs')} SET status='running' WHERE id=$1`, [runId]);
      await auditWorkflow(tx, actor.membershipId, 'workflow.respond', runId);
      woken.add(idSchema.parse(runId));
      return { saved: true };
    });
  }
  async function cancel(workspaceId: string, user: string, workflowId: string, runId: string) {
    return memberWakeAfter(workspaceId, user, async (tx, woken) => {
      const actor = await workflowMember(tx, user);
      await requireRunAccess(tx, actor.membershipId, workflowId, runId, true);
      const result = await tx.client.query(
        `UPDATE ${table(tx, 'tf_workflow_runs')} SET status='cancelled' WHERE id=$1 AND workflow_id=$2 AND status IN ('queued','running','waiting') RETURNING id`,
        [idSchema.parse(runId), idSchema.parse(workflowId)],
      );
      if (
        !result.rowCount &&
        !(
          await tx.client.query(`SELECT 1 FROM ${table(tx, 'tf_workflow_runs')} WHERE id=$1 AND workflow_id=$2`, [
            runId,
            workflowId,
          ])
        ).rowCount
      )
        throw new AccessDenied();
      if (result.rowCount) woken.add(idSchema.parse(runId));
      await auditWorkflow(tx, actor.membershipId, 'workflow.cancel', runId);
      return { saved: true };
    });
  }
  async function writeRetryBlock(tx: WorkflowTransaction, runId: string) {
    const { rows } = await tx.client.query(
      `SELECT output FROM ${table(tx, 'tf_workflow_steps')} WHERE run_id=$1 AND status='waiting' AND (output ? 'operationId' OR output->>'state'='unsent')`,
      [runId],
    );
    if (!rows.length) return null;
    if (rows.some(row => row.output?.state !== 'unsent')) return 'run-outcome-unresolved';
    if (rows.some(row => !retryableWrite(row.output))) return 'run-not-retryable';
    const child = await tx.client.query(
      `SELECT 1 FROM ${table(tx, 'tf_workflow_runs')} WHERE request_key LIKE $1 OR request_key LIKE $2 LIMIT 1`,
      [`retry:${runId}:%`, `manual:retry:${runId}:%`],
    );
    return child.rowCount ? 'run-not-retryable' : null;
  }
  async function resumeFailedRun(
    tx: WorkflowTransaction,
    workflowId: string,
    sourceRunId: string,
    targetRevision: string,
    actorMembershipId: string,
    woken: Set<string>,
    auditActor = actorMembershipId,
  ) {
    const sourceRun = (
      await tx.client.query(
        `SELECT membership_id,input,sponsorship_id,scheduled_for,trigger_id,fired_trigger_ids${recoveryInstalled(tx) ? ',COALESCE(resumed_from_at,created_at)::text AS resumed_from_at' : ''} FROM ${table(tx, 'tf_workflow_runs')} WHERE id=$1 AND workflow_id=$2`,
        [sourceRunId, workflowId],
      )
    ).rows[0];
    if (!sourceRun) throw new AccessDenied();
    const revRow = (
      await tx.client.query(
        `SELECT definition FROM ${table(tx, 'tf_workflow_revisions')} WHERE workflow_id=$1 AND id=$2`,
        [workflowId, targetRevision],
      )
    ).rows[0];
    if (!revRow) throw new AccessDenied();
    const targetDefinition = definitionSchema.parse(revRow.definition);
    const wfRow = (
      await tx.client.query(`SELECT sponsorship_id FROM ${table(tx, 'tf_workflows')} WHERE id=$1`, [workflowId])
    ).rows[0];
    const sponsorshipId = sourceRun.sponsorship_id ? (wfRow?.sponsorship_id ?? sourceRun.sponsorship_id) : null;
    const newRunId = randomUUID();
    const requestKey = sponsorshipId ? `retry:${sourceRunId}:${newRunId}` : `manual:retry:${sourceRunId}:${newRunId}`;
    await tx.client.query(
      `INSERT INTO ${table(tx, 'tf_workflow_runs')} (id,workflow_id,revision,request_key,membership_id,input,sponsorship_id,scheduled_for,trigger_id,fired_trigger_ids${recoveryInstalled(tx) ? ',resumed_from_at' : ''}) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10${recoveryInstalled(tx) ? ',$11' : ''})`,
      [
        newRunId,
        workflowId,
        targetRevision,
        requestKey,
        sourceRun.membership_id ?? actorMembershipId,
        JSON.stringify(sourceRun.input ?? {}),
        sponsorshipId,
        sourceRun.scheduled_for ?? null,
        sourceRun.trigger_id ?? null,
        sourceRun.fired_trigger_ids ?? [],
        ...(recoveryInstalled(tx) ? [sourceRun.resumed_from_at] : []),
      ],
    );
    if (recoveryInstalled(tx))
      await tx.client.query(
        `UPDATE ${table(tx, 'tf_workflow_runs')} SET recovery_state='resumed' WHERE id=$1 AND recovery_state IS NOT NULL`,
        [sourceRunId],
      );
    await tx.client.query(
      `INSERT INTO ${table(tx, 'tf_workflow_run_audience')} (run_id,membership_id) SELECT $1,membership_id FROM ${table(tx, 'tf_workflow_run_audience')} WHERE run_id=$2 ON CONFLICT DO NOTHING`,
      [newRunId, sourceRunId],
    );
    await tx.client.query(
      `INSERT INTO ${table(tx, 'tf_workflow_run_audience')} (run_id,membership_id) VALUES ($1,$2) ON CONFLICT DO NOTHING`,
      [newRunId, actorMembershipId],
    );
    const completedSteps = (
      await tx.client.query(
        `SELECT step_id,output${recordsResponder(tx) ? ',responded_by' : ''} FROM ${table(tx, 'tf_workflow_steps')} WHERE run_id=$1 AND status='completed' ORDER BY ordinal`,
        [sourceRunId],
      )
    ).rows;
    const targetOrdinal = new Map(targetDefinition.steps.map((step, index) => [step.id, index]));
    for (const row of completedSteps) {
      const stepId = z.string().parse(row.step_id);
      const ordinal = targetOrdinal.get(stepId);
      if (ordinal === undefined) continue;
      await tx.client.query(
        `INSERT INTO ${table(tx, 'tf_workflow_steps')} (run_id,step_id,ordinal,status,output${recordsResponder(tx) ? ',responded_by' : ''}) VALUES ($1,$2,$3,'completed',$4${recordsResponder(tx) ? ',$5' : ''})`,
        [newRunId, stepId, ordinal, JSON.stringify(row.output), ...(recordsResponder(tx) ? [row.responded_by] : [])],
      );
    }
    const httpSteps = new Set(targetDefinition.steps.filter(step => step.kind === 'http').map(step => step.id));
    for (const row of (
      await tx.client.query(
        `SELECT step_id,output FROM ${table(tx, 'tf_workflow_steps')} WHERE run_id=$1 AND status='waiting' AND output->>'state'='unsent'`,
        [sourceRunId],
      )
    ).rows) {
      const stepId = z.string().parse(row.step_id);
      const ordinal = targetOrdinal.get(stepId);
      const receipt = httpWriteReceiptSchema.safeParse(row.output);
      if (ordinal === undefined || !httpSteps.has(stepId) || !receipt.success) continue;
      await tx.client.query(
        `INSERT INTO ${table(tx, 'tf_workflow_steps')} (run_id,step_id,ordinal,status,output) VALUES ($1,$2,$3,'waiting',$4)`,
        [newRunId, stepId, ordinal, JSON.stringify(receipt.data)],
      );
    }
    woken.add(newRunId);
    await auditWorkflow(tx, auditActor, 'workflow.retry', newRunId);
    return newRunId;
  }
  async function retry(workspaceId: string, user: string, workflowId: string, runId: string) {
    return memberWakeAfter(workspaceId, user, async (tx, woken) => {
      const actor = await workflowMember(tx, user);
      const wfId = idSchema.parse(workflowId);
      const rId = idSchema.parse(runId);
      await requireRunAccess(tx, actor.membershipId, wfId, rId, true);
      await requireUnarchived(tx, wfId);
      const workflowRow = (
        await tx.client.query(
          `SELECT revision,active_revision,enabled FROM ${table(tx, 'tf_workflows')} WHERE id=$1 FOR UPDATE`,
          [wfId],
        )
      ).rows[0];
      if (!workflowRow) throw new AccessDenied();
      const runRow = (
        await tx.client.query(
          `SELECT status FROM ${table(tx, 'tf_workflow_runs')} WHERE id=$1 AND workflow_id=$2 FOR UPDATE`,
          [rId, wfId],
        )
      ).rows[0];
      if (!runRow) throw new AccessDenied();
      if (runRow.status !== 'failed' && runRow.status !== 'blocked') throw new WorkflowConflict('run-not-retryable');
      const blocked = await writeRetryBlock(tx, rId);
      if (blocked) throw new WorkflowConflict(blocked);
      if (!workflowRow.enabled) {
        if (!(await hasGrant(tx, actor.membershipId, wfId, 'manage'))) throw new WorkflowConflict('workflow-disabled');
        await tx.client.query(
          `UPDATE ${table(tx, 'tf_workflows')} SET enabled=true,active_revision=COALESCE(active_revision,revision) WHERE id=$1`,
          [wfId],
        );
        await endRecovery(tx, wfId, 'stopped');
      }
      const targetRevision = idSchema.parse(workflowRow.active_revision ?? workflowRow.revision);
      const newRunId = await resumeFailedRun(tx, wfId, rId, targetRevision, actor.membershipId, woken);
      await resolveWorkflowFailureNotification(tx, wfId);
      return { runId: newRunId, saved: true };
    });
  }

  const {
    list,
    calendar,
    operationsOverview,
    inboxItems,
    dismissInboxItem,
    followCalendar,
    recent,
    usingTable,
    usingTables,
    definition,
    runDetail,
    history,
    requireRunAccess,
  } = createWorkflowQueries({
    options,
    providers,
    memberTransaction,
    read,
    authorizeSource,
    authorizeSources,
  });

  const {
    webhookKey,
    revokePreviousWebhookKey,
    moveWebhookTrigger,
    webhook,
    testWebhook,
    recordWebhookDelivery,
    webhookDeliveries,
  } = createWorkflowWebhooks({
    runtime,
    cipher,
    tolerance,
    transaction,
    memberTransaction,
    read,
    requireUnarchived,
    admit,
  });

  const { event, due, resumable, pollGmailTrigger, pollGmailTriggers } = createWorkflowTriggers({
    options,
    gmailFetcher,
    gmailPollState,
    transaction,
    memberTransaction,
    wakeAfter,
    gmailActor,
    githubRepositoryConnected,
    githubTriggerConnected,
    admit,
    skip,
    recovery: createWorkflowRecovery({ resumeFailedRun, writeRetryBlock, runCounts }),
  });

  const { advance, codingJob, recordCodingResult, settleCodingStep } = createWorkflowExecution({
    options,
    providers,
    codingStepsAvailable,
    transaction,
    wakeAfter,
    authorizeSource,
  });

  async function activity(value: unknown): Promise<Progress> {
    try {
      return await advance(value);
    } catch {
      throw new Error('workflow-storage-unavailable');
    }
  }
  const candidates = (workspaceId: string, user: string) =>
    memberTransaction(workspaceId, user, tx => sharingCandidates(tx, user), 'read');
  const grants = (workspaceId: string, user: string, id: string) =>
    memberTransaction(workspaceId, user, tx => listGrants(tx, user, id, 'workflow'), 'read');
  const share = (workspaceId: string, user: string, id: string, value: unknown) =>
    memberWakeAfter(workspaceId, user, async (tx, woken) => {
      const result = await changeGrant(tx, user, id, value, 'workflow');
      await liveRuns(tx, id, woken);
      return result;
    });
  return {
    list,
    definition,
    runDetail,
    calendar,
    operationsOverview,
    inboxItems,
    dismissInboxItem,
    followCalendar,
    recent,
    usingTable,
    usingTables,
    recordSourceLabels,
    rowSourceLabels,
    checkTableSteps,
    checkGitHubRepository,
    githubRepositories,
    save,
    archiveForAgent,
    restoreForAgent,
    activate,
    archive,
    restore,
    switchTrigger,
    moveWebhookTrigger,
    cancelRowEvents,
    start,
    history,
    respond,
    cancel,
    retry,
    webhookKey,
    revokePreviousWebhookKey,
    webhook,
    testWebhook,
    recordWebhookDelivery,
    webhookDeliveries,
    event,
    due,
    resumable,
    advance,
    activity,
    codingJob,
    recordCodingResult,
    settleCodingStep,
    pollGmailTrigger,
    pollGmailTriggers,
    providers,
    candidates,
    grants,
    share,
    sponsorship,
    slackOrigin,
    slackSender,
    slackSources,
  };
}
