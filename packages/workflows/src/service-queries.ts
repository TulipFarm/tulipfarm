import { notHeld, recoveryInstalled } from './recovery.ts';
import { z } from 'zod';
import {
  AccessDenied,
  canAccessTable,
  requireWorkflowDefinitionSources,
  type AuthorizationTransaction,
  type HumanActor,
} from '@tulipfarm/access';
import {
  type WorkflowTransaction,
  workflowMember,
  hasGrant,
  readableWorkflow,
  requireGrant,
  requireSponsor,
  recordsDeclines,
} from './authorization.ts';
import { StorageUnavailableError } from '@tulipfarm/workspace-storage/runtime';
import {
  isTableStep,
  definitionSchema,
  idSchema,
  operationsOverviewSchema,
  type OperationOverviewItem,
  type OperationsAttentionItem,
  type OperationsOverview,
  receiptSchema,
  withheldOutput,
  workflowInboxItemSchema,
  type WorkflowInboxItem,
  runHistoryCursorSchema,
  runHistoryPageSize,
  runHistoryQuerySchema,
  runSchema,
  statusSchema,
  workflowActivitySchema,
  triggerSummary,
  unfinishedStatuses,
  type Trigger,
} from './contracts.ts';
import { calendarOccurrences } from './schedule.ts';
import { calendarRangeSchema, calendarFollowSchema, workflowCalendarSchema } from './calendar-contracts.ts';
import { definitionQuerySchema, definitionViewSchema, runDetailSchema, workflowPersonSchema } from './contracts.ts';
import {
  failureNotificationsInstalled,
  parseStored,
  table,
  unarchived,
  utcInstant,
  workflowInboxFailureSummary,
  workflowWaitingOutputSchema,
  type MemberTransactionRunner,
  type WorkflowOptions,
  type WorkflowProviders,
  type WorkflowReader,
} from './service-helpers.ts';

export function createWorkflowQueries(deps: {
  options: WorkflowOptions;
  providers: WorkflowProviders;
  memberTransaction: MemberTransactionRunner;
  read: WorkflowReader;
  authorizeSource: (tx: AuthorizationTransaction, trigger: Trigger, membershipId: string) => Promise<void>;
  authorizeSources: (
    tx: AuthorizationTransaction,
    definition: z.infer<typeof definitionSchema>,
    membershipId: string,
    mode?: 'execution' | 'definition',
  ) => Promise<void>;
}) {
  const { options, providers, memberTransaction, read, authorizeSource, authorizeSources } = deps;
  const visibleRun = (tx: AuthorizationTransaction) =>
    `((r.sponsorship_id IS NULL AND r.membership_id=$2 AND (r.request_key LIKE 'manual:%' OR r.request_key LIKE 'event:%')) OR EXISTS (SELECT 1 FROM ${table(tx, 'tf_workflow_run_audience')} a WHERE a.run_id=r.id AND a.membership_id=$2))`;
  async function list(workspaceId: string, user: string, options: { archived?: boolean } = {}) {
    return memberTransaction(
      workspaceId,
      user,
      async tx => {
        const actor = await workflowMember(tx, user);
        if (options.archived && tx.commonVersion < 1) return [];
        const rows = (
          await tx.client.query(
            options.archived
              ? `SELECT w.id FROM ${table(tx, 'tf_workflows')} w WHERE w.archived_at IS NOT NULL AND ${readableWorkflow(tx, 'w', '$1')} ORDER BY w.archived_at DESC,w.id LIMIT 100`
              : `SELECT w.id FROM ${table(tx, 'tf_workflows')} w WHERE ${unarchived(tx, 'w')} AND ${readableWorkflow(tx, 'w', '$1')} ORDER BY w.id LIMIT 500`,
            [actor.membershipId],
          )
        ).rows;
        const result = [];
        for (const row of rows)
          if (options.archived || (await hasGrant(tx, actor.membershipId, row.id, 'read')))
            result.push(await read(tx, row.id, actor.membershipId));
        if (!result.length) return result;
        const activity = await tx.client.query(
          `SELECT r.workflow_id, ${utcInstant('max(r.finished_at)')} AS "lastSuccessAt"
          FROM ${table(tx, 'tf_workflow_runs')} r
          WHERE r.workflow_id=ANY($1) AND r.status='completed' AND ${visibleRun(tx)}
          GROUP BY r.workflow_id`,
          [result.map(item => item.id), actor.membershipId],
        );
        const summaries = new Map(activity.rows.map(row => [row.workflow_id, workflowActivitySchema.parse(row)]));
        return result.map(item => ({
          ...item,
          activity: summaries.get(item.id) ?? { lastSuccessAt: null },
        }));
      },
      'read',
    );
  }
  async function calendar(workspaceId: string, user: string, value: unknown) {
    const range = calendarRangeSchema.parse(value);
    return memberTransaction(
      workspaceId,
      user,
      async tx => {
        const actor = await workflowMember(tx, user);
        if (tx.commonVersion < 1) throw new StorageUnavailableError('incompatible_version');
        const rows = (
          await tx.client.query(
            `SELECT w.id,
        (w.sponsor_membership_id=$1 OR (SELECT author_membership_id FROM ${table(tx, 'tf_workflow_revisions')} WHERE workflow_id=w.id ORDER BY created_at,id LIMIT 1)=$1) AS personal,
        EXISTS (SELECT 1 FROM ${table(tx, 'tf_calendar_workflow_follows')} f WHERE f.workflow_id=w.id AND f.membership_id=$1) AS following
        FROM ${table(tx, 'tf_workflows')} w WHERE ${unarchived(tx, 'w')} AND ${readableWorkflow(tx, 'w', '$1')} ORDER BY w.id LIMIT 101`,
            [actor.membershipId],
          )
        ).rows;
        const workflows: z.infer<typeof workflowCalendarSchema>['workflows'] = [];
        const actions: z.infer<typeof workflowCalendarSchema>['actions'] = [];
        let more = rows.length > 100;
        for (const row of rows.slice(0, 100)) {
          const current = await read(tx, row.id, actor.membershipId);
          const personal = row.personal === true,
            following = row.following === true;
          const projected = { times: [] as string[], more: false };
          if (current.enabled && (personal || following)) {
            const times = new Set<string>();
            for (const trigger of current.activeTriggers ?? []) {
              const state = current.triggers.find(item => item.id === trigger.id);
              if (!state?.enabled) continue;
              if (trigger.kind === 'record') {
                for (const item of current.upcomingRecords ?? [])
                  if (Date.parse(item.dueAt) >= Date.parse(range.from) && Date.parse(item.dueAt) < Date.parse(range.to))
                    times.add(item.dueAt);
                projected.more ||= (current.upcomingRecords?.length ?? 0) === 10;
              } else if (state.nextRunAt) {
                const occurrences = calendarOccurrences(trigger, state.nextRunAt, range.from, range.to);
                for (const at of occurrences.times) times.add(at);
                projected.more ||= occurrences.more;
              }
            }
            projected.times = [...times].sort().slice(0, 250);
            projected.more ||= times.size > 250;
          }
          const occurrences: z.infer<typeof workflowCalendarSchema>['workflows'][number]['occurrences'] =
            projected.times.map(at => ({ at, status: 'Scheduled' }));
          more ||= projected.more;
          const runs = (
            await tx.client.query(
              `SELECT r.id,r.status,${utcInstant('COALESCE(r.scheduled_for,r.started_at,r.created_at)')} AS at
          FROM ${table(tx, 'tf_workflow_runs')} r WHERE r.workflow_id=$1 AND
          ((r.membership_id=$2 AND r.sponsorship_id IS NULL) OR EXISTS (SELECT 1 FROM ${table(tx, 'tf_workflow_run_audience')} a WHERE a.run_id=r.id AND a.membership_id=$2))
          AND (r.status='waiting' OR (COALESCE(r.scheduled_for,r.started_at,r.created_at)>=$3 AND COALESCE(r.scheduled_for,r.started_at,r.created_at)<$4))
          ORDER BY r.created_at DESC,r.id DESC LIMIT 251`,
              [current.id, actor.membershipId, range.from, range.to],
            )
          ).rows;
          more ||= runs.length > 250;
          for (const run of runs.slice(0, 250)) {
            try {
              await requireRunAccess(tx, actor.membershipId, current.id, run.id, false);
            } catch (error) {
              if (error instanceof AccessDenied) continue;
              throw error;
            }
            if (
              (personal || following) &&
              Date.parse(run.at) >= Date.parse(range.from) &&
              Date.parse(run.at) < Date.parse(range.to)
            ) {
              const existing = occurrences.findIndex(item => item.at === run.at);
              if (existing >= 0) occurrences.splice(existing, 1);
              occurrences.push({ at: run.at, runId: run.id, status: run.status });
            }
            if (run.status === 'waiting' && current.capabilities.invoke) {
              const steps = (
                await tx.client.query(
                  `SELECT step_id,prompt FROM ${table(tx, 'tf_workflow_steps')} WHERE run_id=$1 AND status='waiting' AND prompt IS NOT NULL ORDER BY ordinal`,
                  [run.id],
                )
              ).rows;
              for (const step of steps)
                actions.push({
                  workflowId: current.id,
                  runId: run.id,
                  stepId: step.step_id,
                  title: `${current.definition.name}: ${step.step_id}`,
                });
            }
          }
          workflows.push({
            id: current.id,
            name: current.definition.name,
            personal,
            following,
            enabled: current.enabled,
            occurrences,
            more: projected.more,
          });
        }
        return workflowCalendarSchema.parse({ workflows, actions, more });
      },
      'read',
    );
  }
  async function inboxItems(workspaceId: string, user: string): Promise<WorkflowInboxItem[]> {
    return memberTransaction(
      workspaceId,
      user,
      async tx => {
        const actor = await workflowMember(tx, user);
        if (tx.commonVersion < 1) return [];
        const hasDismissals =
          (
            await tx.client.query('SELECT to_regclass($1) IS NOT NULL AS ok', [
              table(tx, 'tf_workflow_inbox_dismissals'),
            ])
          ).rows[0]?.ok === true;
        const ownedRunsSql = `((r.sponsorship_id IS NULL AND r.membership_id=$1) OR (r.sponsorship_id IS NOT NULL AND COALESCE(w.sponsor_membership_id,r.membership_id)=$1))`;
        const waitingRuns = (
          await tx.client.query(
            `SELECT r.id,w.id AS "workflowId",rev.definition->>'name' AS "workflowName",${utcInstant('COALESCE(r.started_at,r.created_at)')} AS at
            FROM ${table(tx, 'tf_workflow_runs')} r
            JOIN ${table(tx, 'tf_workflows')} w ON w.id=r.workflow_id
            JOIN ${table(tx, 'tf_workflow_revisions')} rev ON rev.workflow_id=w.id AND rev.id=w.revision
            WHERE r.status='waiting' AND ${unarchived(tx, 'w')} AND ${readableWorkflow(tx, 'w', '$1')} AND ${ownedRunsSql}
            ORDER BY r.created_at DESC,r.id DESC LIMIT 100`,
            [actor.membershipId],
          )
        ).rows;
        const items: WorkflowInboxItem[] = [];
        const seenWaitingRuns = new Set<string>();
        const invokeGrant = new Map<string, boolean>();
        for (const run of waitingRuns) {
          let canInvoke = invokeGrant.get(run.workflowId);
          if (canInvoke === undefined) {
            canInvoke = await hasGrant(tx, actor.membershipId, run.workflowId, 'invoke');
            invokeGrant.set(run.workflowId, canInvoke);
          }
          if (!canInvoke) continue;
          try {
            await requireRunAccess(tx, actor.membershipId, run.workflowId, run.id, false);
          } catch (error) {
            if (error instanceof AccessDenied) continue;
            throw error;
          }
          const steps = (
            await tx.client.query(
              `SELECT step_id,prompt,output FROM ${table(tx, 'tf_workflow_steps')} WHERE run_id=$1 AND status='waiting' ORDER BY ordinal`,
              [run.id],
            )
          ).rows;
          const workflowName = typeof run.workflowName === 'string' && run.workflowName ? run.workflowName : 'Workflow';
          for (const step of steps) {
            if (typeof step.prompt === 'string' && step.prompt.trim()) {
              seenWaitingRuns.add(run.id);
              items.push({
                id: run.id,
                kind: 'waiting',
                workflowId: run.workflowId,
                workflowName,
                runId: run.id,
                stepId: step.step_id,
                summary: (await promptHidden(tx, actor, run.id, step.step_id))
                  ? 'Waiting for your decision'
                  : step.prompt.trim(),
                createdAt: run.at,
              });
              break;
            }
            const parsed = workflowWaitingOutputSchema.safeParse(step.output);
            if (!parsed.success) continue;
            if (parsed.data.provider === 'slack' && parsed.data.status === 'pending') {
              seenWaitingRuns.add(run.id);
              items.push({
                id: run.id,
                kind: 'waiting',
                workflowId: run.workflowId,
                workflowName,
                runId: run.id,
                stepId: step.step_id,
                summary: 'Approval required before sending Slack message',
                createdAt: run.at,
              });
              break;
            }
            if (
              parsed.data.taskId &&
              (parsed.data.status === 'waiting-approval' || parsed.data.status === 'waiting-clarification')
            ) {
              seenWaitingRuns.add(run.id);
              const reason = parsed.data.pauseReason?.trim();
              items.push({
                id: run.id,
                kind: 'waiting',
                workflowId: run.workflowId,
                workflowName,
                runId: run.id,
                stepId: step.step_id,
                taskId: parsed.data.taskId,
                summary: reason
                  ? reason
                  : parsed.data.status === 'waiting-approval'
                    ? 'Agent step waiting for approval'
                    : 'Agent step waiting for clarification',
                createdAt: run.at,
              });
              break;
            }
          }
        }
        const hasFailureNotifications = await failureNotificationsInstalled(tx);
        const failedRuns = (
          await tx.client.query(
            `SELECT latest.id,latest."workflowId",latest."workflowName",latest.error,latest.at${
              hasFailureNotifications
                ? ',fn.failure_count AS "failureCount",fn.auto_paused AS "autoPaused",fn.step_id AS "failedStepId",fn.summary AS "notificationSummary"'
                : ''
            }
            FROM (
              SELECT DISTINCT ON (w.id)
                r.id,
                r.revision,
                w.revision AS "currentRevision",
                w.id AS "workflowId",
                rev.definition->>'name' AS "workflowName",
                r.status,
                r.error,
                ${utcInstant('COALESCE(r.finished_at,r.started_at,r.created_at)')} AS at,
                ${recoveryInstalled(tx) ? "CASE WHEN w.enabled AND v.workflow_id IS NOT NULL THEN v.notified_at IS NOT NULL AND v.first_run_id=r.id ELSE COALESCE(r.recovery_state,'unsafe')='unsafe' END" : 'true'} AS reported
              FROM ${table(tx, 'tf_workflows')} w
              JOIN ${table(tx, 'tf_workflow_revisions')} rev ON rev.workflow_id=w.id AND rev.id=w.revision
              JOIN ${table(tx, 'tf_workflow_runs')} r ON r.workflow_id=w.id AND ${ownedRunsSql} AND ${notHeld(tx, 'r')}
              ${recoveryInstalled(tx) ? `LEFT JOIN ${table(tx, 'tf_workflow_recoveries')} v ON v.workflow_id=w.id AND v.ended_at IS NULL` : ''}
              WHERE ${unarchived(tx, 'w')} AND ${readableWorkflow(tx, 'w', '$1')}
              ORDER BY w.id,${recoveryInstalled(tx) ? 'COALESCE(w.enabled AND v.notified_at IS NOT NULL AND v.first_run_id=r.id,false) DESC,' : ''}r.created_at DESC,r.id DESC
            ) latest
            ${hasFailureNotifications ? `LEFT JOIN ${table(tx, 'tf_workflow_failure_notifications')} fn ON fn.workflow_id=latest."workflowId" AND fn.resolved_at IS NULL` : ''}
            WHERE latest.reported AND latest.status='failed' AND latest.revision=latest."currentRevision"${
              hasFailureNotifications
                ? ` AND NOT EXISTS (SELECT 1 FROM ${table(tx, 'tf_workflow_failure_notifications')} fnr WHERE fnr.workflow_id=latest."workflowId" AND fnr.latest_run_id=latest.id AND fnr.resolved_at IS NOT NULL)`
                : ''
            }${hasDismissals ? ` AND NOT EXISTS (SELECT 1 FROM ${table(tx, 'tf_workflow_inbox_dismissals')} d WHERE d.membership_id=$1 AND d.run_id=latest.id)` : ''}
            ORDER BY latest.at DESC,latest.id DESC LIMIT 100`,
            [actor.membershipId],
          )
        ).rows;
        for (const latest of failedRuns) {
          if (seenWaitingRuns.has(latest.id)) continue;
          try {
            await requireRunAccess(tx, actor.membershipId, latest.workflowId, latest.id, false);
          } catch (error) {
            if (error instanceof AccessDenied) continue;
            throw error;
          }
          const failedStep = (
            await tx.client.query(
              `SELECT step_id,output->'result'->>'message' AS message FROM ${table(tx, 'tf_workflow_steps')} WHERE run_id=$1 AND status<>'completed' AND output->'result'->>'kind'='failed' AND output->'result'->>'message' IS NOT NULL ORDER BY ordinal DESC LIMIT 1`,
              [latest.id],
            )
          ).rows[0];
          const stepId =
            typeof failedStep?.step_id === 'string'
              ? failedStep.step_id
              : typeof latest.failedStepId === 'string'
                ? latest.failedStepId
                : undefined;
          const failureCount =
            typeof latest.failureCount === 'number' && latest.failureCount > 0 ? latest.failureCount : undefined;
          const autoPaused = typeof latest.autoPaused === 'boolean' && latest.autoPaused ? true : undefined;
          items.push({
            id: latest.id,
            kind: 'action_required',
            workflowId: latest.workflowId,
            workflowName:
              typeof latest.workflowName === 'string' && latest.workflowName ? latest.workflowName : 'Workflow',
            runId: latest.id,
            ...(stepId ? { stepId } : {}),
            ...(typeof latest.error === 'string' && latest.error ? { error: latest.error } : {}),
            summary:
              typeof latest.notificationSummary === 'string' && latest.notificationSummary.trim()
                ? latest.notificationSummary.trim()
                : workflowInboxFailureSummary(
                    typeof latest.error === 'string' ? latest.error : null,
                    typeof failedStep?.message === 'string' ? failedStep.message : null,
                  ),
            ...(failureCount ? { failureCount } : {}),
            ...(autoPaused ? { autoPaused } : {}),
            createdAt: latest.at,
          });
        }
        items.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
        return z.array(workflowInboxItemSchema).parse(items.slice(0, 100));
      },
      'read',
    );
  }
  async function dismissInboxItem(workspaceId: string, user: string, runId: string): Promise<boolean> {
    const id = idSchema.parse(runId);
    return memberTransaction(
      workspaceId,
      user,
      async tx => {
        const actor = await workflowMember(tx, user);
        if (tx.commonVersion < 1) return false;
        const hasDismissals =
          (
            await tx.client.query('SELECT to_regclass($1) IS NOT NULL AS ok', [
              table(tx, 'tf_workflow_inbox_dismissals'),
            ])
          ).rows[0]?.ok === true;
        if (!hasDismissals) return false;
        const run = (
          await tx.client.query(`SELECT id,workflow_id,status FROM ${table(tx, 'tf_workflow_runs')} WHERE id=$1`, [id])
        ).rows[0];
        if (!run || run.status !== 'failed') return false;
        try {
          await requireRunAccess(tx, actor.membershipId, run.workflow_id, run.id, false);
        } catch (error) {
          if (error instanceof AccessDenied) return false;
          throw error;
        }
        await tx.client.query(
          `INSERT INTO ${table(tx, 'tf_workflow_inbox_dismissals')} (membership_id,run_id) VALUES ($1,$2) ON CONFLICT DO NOTHING`,
          [actor.membershipId, run.id],
        );
        return true;
      },
      'write',
    );
  }
  async function followCalendar(workspaceId: string, user: string, id: string, value: unknown) {
    const input = calendarFollowSchema.parse(value);
    return memberTransaction(
      workspaceId,
      user,
      async tx => {
        const actor = await workflowMember(tx, user);
        if (tx.commonVersion < 1) throw new StorageUnavailableError('incompatible_version');
        await requireGrant(tx, actor.membershipId, id, 'read');
        if (input.following)
          await tx.client.query(
            `INSERT INTO ${table(tx, 'tf_calendar_workflow_follows')} (membership_id,workflow_id) VALUES ($1,$2) ON CONFLICT DO NOTHING`,
            [actor.membershipId, id],
          );
        else
          await tx.client.query(
            `DELETE FROM ${table(tx, 'tf_calendar_workflow_follows')} WHERE membership_id=$1 AND workflow_id=$2`,
            [actor.membershipId, id],
          );
        return input;
      },
      'write',
    );
  }
  async function recent(workspaceId: string, user: string) {
    return memberTransaction(
      workspaceId,
      user,
      async tx => {
        const actor = await workflowMember(tx, user);
        return z.array(z.object({ id: idSchema, name: z.string() })).parse(
          (
            await tx.client.query(
              `SELECT w.id,r.definition->>'name' AS name FROM ${table(tx, 'tf_workflows')} w
         JOIN ${table(tx, 'tf_workflow_revisions')} r ON r.workflow_id=w.id AND r.id=w.revision
         WHERE ${unarchived(tx, 'w')} AND ${readableWorkflow(tx, 'w', '$1')}
         ORDER BY r.created_at DESC,w.id DESC LIMIT 3`,
              [actor.membershipId],
            )
          ).rows,
        );
      },
      'read',
    );
  }
  async function usingTables(workspaceId: string, user: string, tableIds: string[]) {
    const usage = z.object({
      tableId: idSchema,
      id: idSchema,
      name: z.string(),
      status: z.enum(['Active', 'Paused', 'Draft']),
    });
    const byTable = new Map<string, Omit<z.infer<typeof usage>, 'tableId'>[]>();
    if (!tableIds.length) return byTable;
    return memberTransaction(
      workspaceId,
      user,
      async tx => {
        const actor = await workflowMember(tx, user);
        const { rows } = await tx.client.query(
          `SELECT item->>'tableId' AS "tableId", w.id, current_rev.definition->>'name' AS name,
             CASE WHEN bool_or(r.id=w.active_revision AND w.enabled) THEN 'Active'
                  WHEN bool_or(r.id=w.active_revision) THEN 'Paused' ELSE 'Draft' END AS status
           FROM ${table(tx, 'tf_workflows')} w
           JOIN ${table(tx, 'tf_workflow_revisions')} current_rev ON current_rev.workflow_id=w.id AND current_rev.id=w.revision
           JOIN ${table(tx, 'tf_workflow_revisions')} r ON r.workflow_id=w.id AND r.id IN (w.revision,w.active_revision)
           CROSS JOIN LATERAL jsonb_array_elements((r.definition->'steps') || (r.definition->'triggers')) AS refs(item)
           WHERE ${unarchived(tx, 'w')} AND ${readableWorkflow(tx, 'w', '$1')}
             AND item->>'tableId' = ANY($2::text[])
           GROUP BY item->>'tableId',w.id,current_rev.definition->>'name'
           ORDER BY name,w.id`,
          [actor.membershipId, tableIds],
        );
        for (const { tableId, ...workflow } of usage.array().parse(rows)) {
          const workflows = byTable.get(tableId) ?? [];
          workflows.push(workflow);
          byTable.set(tableId, workflows);
        }
        return byTable;
      },
      'read',
    );
  }
  async function usingTable(workspaceId: string, user: string, tableId: string) {
    tableId = idSchema.parse(tableId);
    return memberTransaction(
      workspaceId,
      user,
      async tx => {
        const actor = await workflowMember(tx, user);
        return z.array(z.object({ id: idSchema, name: z.string() })).parse(
          (
            await tx.client.query(
              `SELECT w.id,c.definition->>'name' AS name FROM ${table(tx, 'tf_workflows')} w
           JOIN ${table(tx, 'tf_workflow_revisions')} a ON a.workflow_id=w.id AND a.id=w.active_revision
           JOIN ${table(tx, 'tf_workflow_revisions')} c ON c.workflow_id=w.id AND c.id=w.revision
           WHERE w.enabled AND strpos(a.definition::text, $2) > 0 AND ${readableWorkflow(tx, 'w', '$1')}
           ORDER BY c.definition->>'name',w.id LIMIT 5`,
              [actor.membershipId, tableId],
            )
          ).rows,
        );
      },
      'read',
    );
  }

  async function person(tx: AuthorizationTransaction, membershipId: string | null) {
    if (!membershipId) return null;
    const row = (
      await tx.client.query(
        `SELECT id,user_id AS "userId",'Workspace member' AS name FROM ${table(tx, 'tf_memberships')} WHERE id=$1`,
        [membershipId],
      )
    ).rows[0];
    return row ? workflowPersonSchema.parse(row) : null;
  }
  async function requireDefinitionProvenance(
    tx: AuthorizationTransaction,
    actor: HumanActor,
    workflowId: string,
    revision: string,
  ) {
    const row = (
      await tx.client.query(
        `SELECT definition FROM ${table(tx, 'tf_workflow_revisions')} WHERE workflow_id=$1 AND id=$2`,
        [workflowId, revision],
      )
    ).rows[0];
    if (!row) throw new AccessDenied();
    const parsed = definitionSchema.parse(row.definition);
    if (!parsed.triggers.some(trigger => trigger.kind === 'gmail')) {
      await requireWorkflowDefinitionSources(tx, actor, [{ kind: 'workflow-definition', workflowId, revision }]);
      return;
    }
    await requireGrant(tx, actor.membershipId, workflowId, 'read');
    for (const trigger of parsed.triggers) {
      await authorizeSource(tx, trigger, actor.membershipId);
    }
    for (const step of parsed.steps) {
      if (isTableStep(step) && !(await canAccessTable(tx, actor, step.tableId, 'table.row.read')))
        throw new AccessDenied();
      if (step.kind === 'http' && step.credential)
        await providers.authorize(
          tx,
          { kind: 'provider', integrationId: step.credential.integrationId, event: 'created', minutes: 5 },
          actor.membershipId,
        );
    }
  }
  async function definition(workspaceId: string, user: string, id: string, value: unknown = {}) {
    const query = definitionQuerySchema.parse(value);
    return memberTransaction(
      workspaceId,
      user,
      async tx => {
        const actor = await workflowMember(tx, user);
        await requireGrant(tx, actor.membershipId, id, 'read');
        const current = await read(tx, id, actor.membershipId);
        const revision =
          query.revision === 'saved'
            ? current.revision
            : query.revision === 'active'
              ? current.activeRevision
              : query.revision;
        if (!revision) throw new AccessDenied();
        if (revision !== current.revision && revision !== current.activeRevision) {
          const run = (
            await tx.client.query(
              `SELECT r.id FROM ${table(tx, 'tf_workflow_runs')} r WHERE workflow_id=$1 AND revision=$2 AND ((sponsorship_id IS NULL AND membership_id=$3 AND (request_key LIKE 'manual:%' OR request_key LIKE 'event:%')) OR EXISTS (SELECT 1 FROM ${table(tx, 'tf_workflow_run_audience')} a WHERE a.run_id=r.id AND a.membership_id=$3)) ORDER BY created_at DESC LIMIT 1`,
              [id, revision, actor.membershipId],
            )
          ).rows[0];
          if (!run) throw new AccessDenied();
          await requireRunAccess(tx, actor.membershipId, id, run.id, false);
        }
        const row = (
          await tx.client.query(
            `SELECT definition FROM ${table(tx, 'tf_workflow_revisions')} WHERE workflow_id=$1 AND id=$2`,
            [id, revision],
          )
        ).rows[0];
        if (!row) throw new AccessDenied();
        const selected = definitionSchema.parse(row.definition);
        await authorizeSources(tx, selected, actor.membershipId, 'definition');
        await requireDefinitionProvenance(tx, actor, id, revision);
        return definitionViewSchema.parse({
          workflowId: id,
          revision,
          savedRevision: current.revision,
          activeRevision: current.activeRevision,
          definition: selected,
          actor:
            revision === current.revision || revision === current.activeRevision
              ? await person(tx, current.sponsorMembershipId)
              : null,
          canManage: current.capabilities.manage,
          archived: current.archivedAt !== null,
        });
      },
      'read',
    );
  }
  async function runReceipts(tx: WorkflowTransaction, actor: HumanActor, runId: string) {
    const rows = (
      await tx.client.query(
        `SELECT s.step_id AS "stepId",s.ordinal,s.status,s.output,s.prompt,${recordsDeclines(tx) ? `(SELECT jsonb_build_object('id',p.id,'userId',p.user_id,'name','Workspace member') FROM ${table(tx, 'tf_memberships')} p WHERE p.id=s.responded_by)` : 'NULL'} AS "respondedBy",(SELECT e->>'kind' FROM jsonb_array_elements(d.definition->'steps') e WHERE e->>'id'=s.step_id LIMIT 1) AS kind,CASE WHEN EXISTS (SELECT 1 FROM jsonb_array_elements(d.definition->'steps') e WHERE e->>'id'=s.step_id AND e->>'kind' IN ('delay','wait-until')) THEN ${utcInstant('s.due_at')} END AS "dueAt" FROM ${table(tx, 'tf_workflow_steps')} s JOIN ${table(tx, 'tf_workflow_runs')} r ON r.id=s.run_id JOIN ${table(tx, 'tf_workflow_revisions')} d ON d.workflow_id=r.workflow_id AND d.id=r.revision WHERE s.run_id=$1 ORDER BY s.ordinal`,
        [runId],
      )
    ).rows;
    const withheldFrom = await unreadableAgentResult(tx, actor, runId, rows);
    return parseStored(receiptSchema.array(), rows).map(step =>
      withheldFrom === null || step.ordinal < withheldFrom
        ? step
        : {
            ...step,
            output: step.status === 'completed' ? withheldOutput : step.output,
            prompt: null,
            respondedBy: null,
          },
    );
  }
  async function runDetail(workspaceId: string, user: string, id: string, runId: string) {
    return memberTransaction(
      workspaceId,
      user,
      async tx => {
        const actor = await workflowMember(tx, user);
        await requireRunAccess(tx, actor.membershipId, id, runId, false);
        const row = (
          await tx.client.query(
            `SELECT r.id,r.workflow_id AS "workflowId",r.revision,r.status,split_part(r.request_key,':',1) AS source,r.input,r.created_at::text AS "createdAt",${utcInstant('r.scheduled_for')} AS "scheduledFor",${utcInstant('r.started_at')} AS "startedAt",${utcInstant('r.finished_at')} AS "finishedAt",r.error,r.trigger_id AS "triggerId",r.fired_trigger_ids AS "firedTriggerIds",r.membership_id,d.definition FROM ${table(tx, 'tf_workflow_runs')} r JOIN ${table(tx, 'tf_workflow_revisions')} d ON d.workflow_id=r.workflow_id AND d.id=r.revision WHERE r.id=$1 AND r.workflow_id=$2`,
            [runId, id],
          )
        ).rows[0];
        await requireDefinitionProvenance(tx, actor, id, row.revision);
        return parseStored(runDetailSchema, {
          run: { ...parseStored(runSchema, row), steps: await runReceipts(tx, actor, runId) },
          definition: row.definition,
          actor: await person(tx, row.membership_id),
          canManage: await hasGrant(tx, actor.membershipId, id, 'manage'),
        });
      },
      'read',
    );
  }
  const actionableSkips = ['github-repository-not-connected'];
  async function history(workspaceId: string, user: string, id: string, value: unknown = {}) {
    const query = runHistoryQuerySchema.parse(value);
    const [beforeAt, beforeId] = query.before?.split('~') ?? [];
    return memberTransaction(
      workspaceId,
      user,
      async tx => {
        const actor = await workflowMember(tx, user);
        await requireGrant(tx, actor.membershipId, id, 'read');
        const visibleSql = `WITH visible AS (SELECT r.* FROM ${table(tx, 'tf_workflow_runs')} r WHERE workflow_id=$1 AND ${visibleRun(tx)})`;
        const runs = async (statuses: readonly string[], limit: number | null, skips: readonly string[] = []) =>
          (
            await tx.client.query(
              `${visibleSql} SELECT id,workflow_id AS "workflowId",revision,status,split_part(request_key,':',1) AS source,input,created_at::text AS "createdAt",${utcInstant('scheduled_for')} AS "scheduledFor",${utcInstant('started_at')} AS "startedAt",${utcInstant('finished_at')} AS "finishedAt",error,trigger_id AS "triggerId",fired_trigger_ids AS "firedTriggerIds",to_char(created_at AT TIME ZONE 'UTC','YYYY-MM-DD"T"HH24:MI:SS.US"Z"') || '~' || id AS cursor FROM visible WHERE (status=ANY($3::text[]) OR (status='skipped' AND error=ANY($8::text[]))) AND ($4::timestamptz IS NULL OR (created_at,id)<($4::timestamptz,$5::uuid)) AND ($7::text IS NULL OR $7=ANY(fired_trigger_ids)) ORDER BY created_at DESC,id DESC LIMIT $6`,
              [
                id,
                actor.membershipId,
                statuses,
                beforeAt ?? null,
                beforeId ?? null,
                limit,
                query.triggerId ?? null,
                skips,
              ],
            )
          ).rows;
        const finished = statusSchema.options.filter(
          status => !unfinishedStatuses.some(live => live === status) && status !== 'skipped',
        );
        let totalCount: number | undefined;
        if (!query.before) {
          const totalStatuses = query.status ? [query.status] : [...unfinishedStatuses, ...finished];
          const totalSkips = query.status ? [] : actionableSkips;
          const totalRow = (
            await tx.client.query(
              `${visibleSql} SELECT COUNT(*)::int AS total FROM visible WHERE (status=ANY($3::text[]) OR (status='skipped' AND error=ANY($5::text[]))) AND ($4::text IS NULL OR $4=ANY(fired_trigger_ids))`,
              [id, actor.membershipId, totalStatuses, query.triggerId ?? null, totalSkips],
            )
          ).rows[0];
          totalCount = Number(totalRow?.total ?? 0);
        }
        const pinned = query.status || query.before ? [] : await runs(unfinishedStatuses, null);
        const page = query.status
          ? await runs([query.status], runHistoryPageSize + 1)
          : await runs(finished, runHistoryPageSize + 1, actionableSkips);
        const nextCursor =
          page.length > runHistoryPageSize
            ? parseStored(runHistoryCursorSchema, page[runHistoryPageSize - 1].cursor)
            : null;
        const result = [];
        for (const run of parseStored(runSchema.array(), [...pinned, ...page.slice(0, runHistoryPageSize)])) {
          try {
            await requireRunAccess(tx, actor.membershipId, id, run.id, false);
          } catch (error) {
            if (error instanceof AccessDenied) continue;
            throw error;
          }
          result.push({ ...run, steps: await runReceipts(tx, actor, run.id) });
        }
        return totalCount === undefined ? { runs: result, nextCursor } : { runs: result, nextCursor, totalCount };
      },
      'read',
    );
  }
  async function unreadableAgentResult(
    tx: AuthorizationTransaction,
    actor: HumanActor,
    runId: string,
    rows: readonly Record<string, unknown>[],
  ) {
    for (const row of rows) {
      if (row.kind !== 'agent' || row.status !== 'completed') continue;
      const output = z.object({ taskId: idSchema }).safeParse(row.output);
      if (
        !output.success &&
        typeof row.stepId === 'string' &&
        (await options.installedResultReadable?.(tx, actor, runId, row.stepId, row.output))
      )
        continue;
      if (
        !output.success ||
        !options.agentResultReadable ||
        !(await options.agentResultReadable(tx, actor, output.data.taskId))
      )
        return z.number().int().parse(row.ordinal);
    }
    return null;
  }
  async function promptHidden(tx: AuthorizationTransaction, actor: HumanActor, runId: string, stepId: string) {
    const rows = (
      await tx.client.query(
        `SELECT s.step_id AS "stepId",s.ordinal,s.status,s.output,e->>'kind' AS kind,jsonb_typeof(e->'prompt') AS prompt FROM ${table(tx, 'tf_workflow_steps')} s JOIN ${table(tx, 'tf_workflow_runs')} r ON r.id=s.run_id JOIN ${table(tx, 'tf_workflow_revisions')} d ON d.workflow_id=r.workflow_id AND d.id=r.revision CROSS JOIN jsonb_array_elements(d.definition->'steps') e WHERE s.run_id=$1 AND e->>'id'=s.step_id ORDER BY s.ordinal`,
        [runId],
      )
    ).rows;
    const asked = rows.find(row => row.stepId === stepId);
    return asked?.prompt === 'object' && (await unreadableAgentResult(tx, actor, runId, rows)) !== null;
  }
  async function requireRunAccess(
    tx: WorkflowTransaction,
    membershipId: string,
    workflowId: string,
    runId: string,
    mutate: boolean,
  ) {
    await requireGrant(tx, membershipId, workflowId, mutate ? 'invoke' : 'read');
    const row = (
      await tx.client.query(
        `SELECT r.membership_id,r.sponsorship_id,r.request_key,d.definition FROM ${table(tx, 'tf_workflow_runs')} r JOIN ${table(tx, 'tf_workflow_revisions')} d ON d.workflow_id=r.workflow_id AND d.id=r.revision WHERE r.id=$1 AND r.workflow_id=$2 AND ((r.sponsorship_id IS NULL AND r.membership_id=$3 AND (r.request_key LIKE 'manual:%' OR r.request_key LIKE 'event:%')) OR EXISTS (SELECT 1 FROM ${table(tx, 'tf_workflow_run_audience')} a WHERE a.run_id=r.id AND a.membership_id=$3))`,
        [idSchema.parse(runId), idSchema.parse(workflowId), membershipId],
      )
    ).rows[0];
    if (!row) throw new AccessDenied();
    if (mutate) {
      await requireGrant(tx, idSchema.parse(row.membership_id), workflowId, 'invoke');
      if (row.sponsorship_id) {
        const sponsor = await requireSponsor(tx, workflowId);
        if (sponsor.sponsorship_id !== row.sponsorship_id || sponsor.sponsor_membership_id !== row.membership_id)
          throw new AccessDenied();
      }
    }
    const definition = definitionSchema.parse(row.definition);
    await authorizeSources(tx, definition, membershipId);
    if (mutate) await authorizeSources(tx, definition, idSchema.parse(row.membership_id));
  }

  function isBlockedStatus(status: z.infer<typeof statusSchema>) {
    return status === 'failed' || status === 'blocked';
  }
  function emptyOperationsOverview(): OperationsOverview {
    return operationsOverviewSchema.parse({
      windowHours: 24,
      hasOperations: false,
      summary: {
        totalRuns: 0,
        withinPolicy: 0,
        needsDecision: 0,
        blocked: 0,
        running: 0,
        activeOperations: 0,
      },
      attention: [],
      operations: [],
    });
  }
  async function operationsOverview(workspaceId: string, user: string): Promise<OperationsOverview> {
    return memberTransaction(
      workspaceId,
      user,
      async tx => {
        const actor = await workflowMember(tx, user);
        if (tx.commonVersion < 1) return emptyOperationsOverview();
        const workflowRows = (
          await tx.client.query(
            `SELECT w.id,w.enabled,rev.definition
            FROM ${table(tx, 'tf_workflows')} w
            JOIN ${table(tx, 'tf_workflow_revisions')} rev ON rev.workflow_id=w.id AND rev.id=COALESCE(w.active_revision,w.revision)
            WHERE ${unarchived(tx, 'w')} AND ${readableWorkflow(tx, 'w', '$1')}
            ORDER BY w.enabled DESC,rev.created_at DESC,w.id LIMIT 50`,
            [actor.membershipId],
          )
        ).rows;
        const operations: OperationOverviewItem[] = [];
        const attention: OperationsAttentionItem[] = [];
        const seenAttention = new Set<string>();
        const cutoffMs = Date.now() - 24 * 60 * 60 * 1000;
        for (const row of workflowRows) {
          if (!(await hasGrant(tx, actor.membershipId, row.id, 'read'))) continue;
          const definition = definitionSchema.safeParse(row.definition);
          const name = definition.success ? definition.data.name : 'Workflow';
          const triggers = definition.success ? definition.data.triggers : [];
          const summaryText =
            triggers.length === 0
              ? 'Started by hand'
              : triggers.length === 1
                ? triggerSummary(triggers[0]!)
                : `${triggers.length} triggers`;
          const runs = (
            await tx.client.query(
              `SELECT r.id,r.status,r.error,${utcInstant('COALESCE(r.started_at,r.created_at)')} AS at
              FROM ${table(tx, 'tf_workflow_runs')} r
              WHERE r.workflow_id=$1
                AND ((r.membership_id=$2 AND r.sponsorship_id IS NULL)
                  OR (r.sponsorship_id IS NOT NULL AND EXISTS (SELECT 1 FROM ${table(tx, 'tf_workflow_run_audience')} a WHERE a.run_id=r.id AND a.membership_id=$2))
                  OR (r.sponsorship_id IS NOT NULL AND COALESCE((SELECT w2.sponsor_membership_id FROM ${table(tx, 'tf_workflows')} w2 WHERE w2.id=r.workflow_id),r.membership_id)=$2))
              ORDER BY r.created_at DESC,r.id DESC LIMIT 100`,
              [row.id, actor.membershipId],
            )
          ).rows;
          let runs24h = 0;
          let withinPolicy24h = 0;
          let waiting24h = 0;
          let blocked24h = 0;
          let runningNow = 0;
          let lastRunAt: string | null = null;
          let lastRunStatus: z.infer<typeof statusSchema> | null = null;
          let lastRunId: string | null = null;
          for (const run of runs) {
            try {
              await requireRunAccess(tx, actor.membershipId, row.id, run.id, false);
            } catch (error) {
              if (error instanceof AccessDenied) continue;
              throw error;
            }
            const parsedStatus = statusSchema.parse(run.status);
            if (!lastRunId) {
              lastRunId = run.id;
              lastRunAt = run.at;
              lastRunStatus = parsedStatus;
            }
            const inWindow = Date.parse(run.at) >= cutoffMs;
            if (parsedStatus === 'queued' || parsedStatus === 'running') runningNow += 1;
            if (inWindow || parsedStatus === 'waiting') {
              runs24h += 1;
              if (parsedStatus === 'completed') withinPolicy24h += 1;
              else if (parsedStatus === 'waiting') waiting24h += 1;
              else if (isBlockedStatus(parsedStatus)) blocked24h += 1;
            }
            if (
              !seenAttention.has(run.id) &&
              attention.length < 8 &&
              (parsedStatus === 'waiting' || (inWindow && isBlockedStatus(parsedStatus)))
            ) {
              seenAttention.add(run.id);
              if (parsedStatus === 'waiting') {
                const waitingStep = (
                  await tx.client.query(
                    `SELECT step_id,prompt,output FROM ${table(tx, 'tf_workflow_steps')} WHERE run_id=$1 AND status='waiting' ORDER BY ordinal LIMIT 1`,
                    [run.id],
                  )
                ).rows[0];
                const prompt =
                  typeof waitingStep?.prompt === 'string' &&
                  waitingStep.prompt.trim() &&
                  !(await promptHidden(tx, actor, run.id, waitingStep.step_id))
                    ? waitingStep.prompt.trim()
                    : 'Waiting for your decision';
                attention.push({
                  id: run.id,
                  kind: 'waiting',
                  workflowId: row.id,
                  workflowName: name,
                  runId: run.id,
                  ...(typeof waitingStep?.step_id === 'string' ? { stepId: waitingStep.step_id } : {}),
                  summary: prompt,
                  createdAt: run.at,
                });
              } else {
                const failedStep = (
                  await tx.client.query(
                    `SELECT step_id,output->'result'->>'message' AS message FROM ${table(tx, 'tf_workflow_steps')} WHERE run_id=$1 AND status<>'completed' ORDER BY ordinal DESC LIMIT 1`,
                    [run.id],
                  )
                ).rows[0];
                attention.push({
                  id: run.id,
                  kind: 'blocked',
                  workflowId: row.id,
                  workflowName: name,
                  runId: run.id,
                  ...(typeof failedStep?.step_id === 'string' ? { stepId: failedStep.step_id } : {}),
                  summary: workflowInboxFailureSummary(
                    typeof run.error === 'string' ? run.error : null,
                    typeof failedStep?.message === 'string' ? failedStep.message : null,
                  ),
                  createdAt: run.at,
                });
              }
            }
          }
          const enabled = row.enabled === true;
          operations.push({
            id: row.id,
            name,
            enabled,
            triggerSummary: summaryText,
            runs24h,
            withinPolicy24h,
            waiting24h,
            blocked24h,
            runningNow,
            lastRunAt,
            lastRunStatus,
            lastRunId,
          });
        }
        attention.sort((a, b) => Date.parse(b.createdAt) - Date.parse(a.createdAt));
        operations.sort((a, b) => {
          const aUrgent = a.blocked24h + a.waiting24h;
          const bUrgent = b.blocked24h + b.waiting24h;
          if (aUrgent !== bUrgent) return bUrgent - aUrgent;
          if (a.runs24h !== b.runs24h) return b.runs24h - a.runs24h;
          if (a.enabled !== b.enabled) return a.enabled ? -1 : 1;
          return a.name.localeCompare(b.name);
        });
        const summary = operations.reduce(
          (acc, op) => ({
            totalRuns: acc.totalRuns + op.runs24h,
            withinPolicy: acc.withinPolicy + op.withinPolicy24h,
            needsDecision: acc.needsDecision + op.waiting24h,
            blocked: acc.blocked + op.blocked24h,
            running: acc.running + op.runningNow,
            activeOperations: acc.activeOperations + (op.enabled ? 1 : 0),
          }),
          { totalRuns: 0, withinPolicy: 0, needsDecision: 0, blocked: 0, running: 0, activeOperations: 0 },
        );
        const hasOperations = operations.some(op => op.enabled || op.runs24h > 0 || op.lastRunId !== null);
        return operationsOverviewSchema.parse({
          windowHours: 24,
          hasOperations,
          summary,
          attention: attention.slice(0, 8),
          operations: operations.slice(0, 12),
        });
      },
      'read',
    );
  }

  return {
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
  };
}
