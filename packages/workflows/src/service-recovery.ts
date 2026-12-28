import { z } from 'zod';
import { AccessDenied } from '@tulipfarm/access';
import { observeWorkflowRecoveries, recordWorkflowRecovery } from '@tulipfarm/observability';
import { afterCommit } from '@tulipfarm/workspace-storage/runtime';
import { auditWorkflow, disableAutomatically, requireSponsor, type WorkflowTransaction } from './authorization.ts';
import { workflowLimits } from './commands.ts';
import { idSchema, type WorkflowRecoveryStatus } from './contracts.ts';
import {
  awaitingRecovery,
  endRecovery,
  recovering,
  recoveryAuditActor,
  recoveryDelay,
  recoveryInstalled,
  recoveryLimits,
  recoverySummary,
  releaseHeldRun,
} from './recovery.ts';
import {
  failedSweepRetry,
  notifyWorkflowFailure,
  table,
  utcInstant,
  type WorkflowResume,
  type WorkflowRunCounts,
} from './service-helpers.ts';

const sweepBatch = 10;
const drainBatch = 5;
const recoveredShownHours = 24;

type Isolated = <T>(tx: WorkflowTransaction, workflowId: string, work: () => Promise<T>) => Promise<T | 'failed'>;
export type WorkflowRecovery = ReturnType<typeof createWorkflowRecovery>;

export async function readRecovery(
  tx: WorkflowTransaction,
  workflowId: string,
): Promise<WorkflowRecoveryStatus | null> {
  if (!recoveryInstalled(tx)) return null;
  const runs = table(tx, 'tf_workflow_runs');
  const row = z
    .object({
      open: z.boolean().nullable(),
      recovered: z.boolean().nullable(),
      errorCode: z.string().nullable(),
      since: z.string().nullable(),
      nextAttemptAt: z.string().nullable(),
      waiting: z.number(),
      check: z.array(z.object({ runId: idSchema, error: z.string().nullable() })),
    })
    .parse(
      (
        await tx.client.query(
          `SELECT v.ended_at IS NULL AND v.workflow_id IS NOT NULL AS open,
             v.outcome='succeeded' AND v.ended_at>clock_timestamp()-interval '${recoveredShownHours} hours' AS recovered,
             v.error_code AS "errorCode",${utcInstant('v.started_at')} AS since,
             CASE WHEN v.ended_at IS NULL THEN ${utcInstant('v.next_attempt_at')} END AS "nextAttemptAt",
             (SELECT count(*)::integer FROM ${runs} r WHERE r.workflow_id=$1 AND ${awaitingRecovery('r')}) AS waiting,
             COALESCE((SELECT jsonb_agg(jsonb_build_object('runId',u.id,'error',u.error) ORDER BY u.created_at) FROM (
               SELECT r.id,r.error,r.created_at FROM ${runs} r WHERE r.workflow_id=$1 AND r.recovery_state='unsafe' AND r.status='failed' AND r.created_at>clock_timestamp()-interval '${recoveryLimits.days} days' ORDER BY r.created_at DESC LIMIT 20
             ) u),'[]'::jsonb) AS "check"
           FROM (SELECT 1) one LEFT JOIN ${table(tx, 'tf_workflow_recoveries')} v ON v.workflow_id=$1`,
          [workflowId],
        )
      ).rows[0],
    );
  if (!row.open && !row.waiting && !row.check.length && !row.recovered) return null;
  return {
    status: row.open ? 'recovering' : row.waiting ? 'catching-up' : 'recovered',
    errorCode: row.errorCode,
    since: row.since,
    nextAttemptAt: row.nextAttemptAt,
    waiting: row.waiting,
    check: row.check,
  };
}

export function createWorkflowRecovery(deps: {
  resumeFailedRun: WorkflowResume;
  writeRetryBlock: (tx: WorkflowTransaction, runId: string) => Promise<string | null>;
  runCounts: WorkflowRunCounts;
}) {
  const { resumeFailedRun, writeRetryBlock, runCounts } = deps;

  const pausedSweep = (tx: WorkflowTransaction, workflow: string) =>
    `EXISTS (SELECT 1 FROM ${table(tx, 'tf_audit_events')} e WHERE e.subject_id=${workflow} AND e.operation='workflow.sweep-failed' AND e.created_at>clock_timestamp()-interval '${failedSweepRetry}')`;

  async function markUnsafe(tx: WorkflowTransaction, runId: string) {
    await tx.client.query(`UPDATE ${table(tx, 'tf_workflow_runs')} SET recovery_state='unsafe' WHERE id=$1`, [runId]);
  }

  async function nextPending(tx: WorkflowTransaction, workflowId: string, failedFirst: boolean) {
    for (;;) {
      const row = (
        await tx.client.query(
          `SELECT r.id,r.recovery_state,r.membership_id FROM ${table(tx, 'tf_workflow_runs')} r WHERE r.workflow_id=$1 AND ${awaitingRecovery('r')} ORDER BY ${failedFirst ? "r.recovery_state='held'," : ''}COALESCE(r.resumed_from_at,r.created_at),r.id LIMIT 1 FOR UPDATE`,
          [workflowId],
        )
      ).rows[0];
      if (!row) return null;
      const run = {
        id: idSchema.parse(row.id),
        held: row.recovery_state === 'held',
        membershipId: idSchema.nullable().parse(row.membership_id),
      };
      if (!run.held && (await writeRetryBlock(tx, run.id))) {
        await markUnsafe(tx, run.id);
        continue;
      }
      return run;
    }
  }

  async function continueRun(
    tx: WorkflowTransaction,
    workflowId: string,
    revision: string,
    run: { id: string; held: boolean; membershipId: string | null },
    woken: Set<string>,
  ) {
    if (run.held) {
      await releaseHeldRun(tx, run.id);
      woken.add(run.id);
      return run.id;
    }
    if (!run.membershipId) {
      await markUnsafe(tx, run.id);
      return null;
    }
    return resumeFailedRun(tx, workflowId, run.id, revision, run.membershipId, woken, recoveryAuditActor);
  }

  async function lockWorkflow(tx: WorkflowTransaction, workflowId: string) {
    const row = (
      await tx.client.query(
        `SELECT enabled,active_revision,archived_at,sponsor_membership_id FROM ${table(tx, 'tf_workflows')} WHERE id=$1 FOR NO KEY UPDATE SKIP LOCKED`,
        [workflowId],
      )
    ).rows[0];
    return row
      ? {
          enabled: row.enabled === true,
          archived: row.archived_at !== null,
          revision: idSchema.nullable().parse(row.active_revision),
          sponsor: idSchema.nullable().parse(row.sponsor_membership_id),
        }
      : null;
  }

  async function attempt(tx: WorkflowTransaction, workflowId: string, woken: Set<string>) {
    const workflow = await lockWorkflow(tx, workflowId);
    if (!workflow) return;
    const recovery = (
      await tx.client.query(
        `SELECT attempts,trial,step_id FROM ${table(tx, 'tf_workflow_recoveries')} WHERE workflow_id=$1 AND ended_at IS NULL FOR UPDATE`,
        [workflowId],
      )
    ).rows[0];
    if (!recovery) return;
    const attempts = z.number().parse(recovery.attempts);
    if (workflow.archived || !workflow.revision || (!workflow.enabled && !(recovery.trial && attempts === 0)))
      return endRecovery(tx, workflowId, 'stopped');
    if (recovery.trial) {
      if (attempts > 0) return disableAutomatically(tx, workflowId, 'workflow.disable.consecutive-failures');
      try {
        await requireSponsor(tx, workflowId, workflow.revision);
      } catch (error) {
        if (!(error instanceof AccessDenied)) throw error;
        return endRecovery(tx, workflowId, 'stopped');
      }
      if (!workflow.enabled) {
        await tx.client.query(
          `UPDATE ${table(tx, 'tf_workflows')} SET enabled=true,generation=generation+1 WHERE id=$1`,
          [workflowId],
        );
        await auditWorkflow(tx, recoveryAuditActor, 'workflow.activate', workflowId);
      }
    }
    const pending = await nextPending(tx, workflowId, true);
    if (!pending) return endRecovery(tx, workflowId, 'released');
    const probe = await continueRun(tx, workflowId, workflow.revision, pending, woken);
    if (!probe) return;
    await tx.client.query(
      `UPDATE ${table(tx, 'tf_workflow_recoveries')} v SET probe_run_id=$2,attempts=attempts+1,next_attempt_at=clock_timestamp()+$3::interval,step_id=CASE WHEN EXISTS (SELECT 1 FROM ${table(tx, 'tf_workflow_steps')} s WHERE s.run_id=$2 AND s.step_id=v.step_id AND s.status='completed') THEN NULL ELSE v.step_id END WHERE workflow_id=$1`,
      [workflowId, probe, recoveryDelay(attempts + 1)],
    );
    afterCommit(tx.client, () => recordWorkflowRecovery('attempted'));
  }

  async function drain(tx: WorkflowTransaction, workflowId: string, woken: Set<string>) {
    const workflow = await lockWorkflow(tx, workflowId);
    if (!workflow?.enabled || !workflow.revision) return;
    for (let index = 0; index < drainBatch; index++) {
      const pending = await nextPending(tx, workflowId, false);
      if (!pending) return;
      const membershipId = pending.membershipId ?? workflow.sponsor;
      if (!membershipId) return;
      const counts = await runCounts(tx, membershipId, workflowId);
      if (
        counts.workflow >= workflowLimits.workflow ||
        counts.parked >= workflowLimits.parked ||
        counts.member >= workflowLimits.member ||
        counts.workspace >= workflowLimits.workspace
      )
        return;
      await continueRun(tx, workflowId, workflow.revision, pending, woken);
      afterCommit(tx.client, () => recordWorkflowRecovery('drained'));
    }
  }

  async function notify(tx: WorkflowTransaction, workflowId: string) {
    const row = (
      await tx.client.query(
        `UPDATE ${table(tx, 'tf_workflow_recoveries')} v SET notified_at=clock_timestamp() FROM ${table(tx, 'tf_workflows')} w WHERE v.workflow_id=$1 AND w.id=v.workflow_id AND v.ended_at IS NULL AND v.notified_at IS NULL RETURNING v.error_code,v.step_id,v.first_run_id,w.sponsor_membership_id,(SELECT membership_id FROM ${table(tx, 'tf_workflow_runs')} WHERE id=v.first_run_id) AS membership_id`,
        [workflowId],
      )
    ).rows[0];
    if (!row) return;
    const error = z.string().parse(row.error_code);
    await notifyWorkflowFailure(tx, {
      workflowId,
      runId: idSchema.parse(row.first_run_id),
      error,
      stepId: z.string().nullable().parse(row.step_id),
      signature: 'service-recovery',
      summary: recoverySummary(error),
      autoPaused: false,
      recipientMembershipId: idSchema.nullable().parse(row.sponsor_membership_id ?? row.membership_id),
    });
  }

  function sweepQueries(tx: WorkflowTransaction) {
    const runs = table(tx, 'tf_workflow_runs'),
      recoveries = table(tx, 'tf_workflow_recoveries');
    return {
      expired: `FROM ${runs} WHERE recovery_state='held' AND status='queued' AND created_at<clock_timestamp()-interval '${recoveryLimits.days} days'`,
      attempts: `FROM ${recoveries} v WHERE v.ended_at IS NULL AND v.next_attempt_at<=clock_timestamp() AND NOT ${pausedSweep(tx, 'v.workflow_id')} AND (v.next_attempt_at<clock_timestamp()-interval '1 hour' OR NOT EXISTS (SELECT 1 FROM ${runs} r WHERE r.id=v.probe_run_id AND r.status IN ('queued','running','waiting')))`,
      notices: `FROM ${recoveries} v WHERE v.ended_at IS NULL AND NOT v.trial AND v.notified_at IS NULL AND v.started_at<clock_timestamp()-interval '1 hour' AND NOT ${pausedSweep(tx, 'v.workflow_id')}`,
      drains: `FROM ${table(tx, 'tf_workflows')} w JOIN (SELECT r.workflow_id,min(COALESCE(r.resumed_from_at,r.created_at)) AS first FROM ${runs} r WHERE ${awaitingRecovery('r')} GROUP BY r.workflow_id) p ON p.workflow_id=w.id WHERE w.enabled AND NOT ${recovering(tx, 'w.id')} AND NOT ${pausedSweep(tx, 'w.id')} AND (SELECT count(*) FROM ${runs} l WHERE l.workflow_id=w.id AND l.status IN ('queued','running','waiting') AND l.recovery_state IS DISTINCT FROM 'held' AND l.sponsorship_id IS NOT NULL)<${workflowLimits.workflow + workflowLimits.parked}`,
    };
  }

  async function due(tx: WorkflowTransaction) {
    if (!recoveryInstalled(tx)) return false;
    const { expired, attempts, notices, drains } = sweepQueries(tx);
    const row = (
      await tx.client.query(
        `SELECT EXISTS (SELECT 1 ${expired}) OR EXISTS (SELECT 1 ${attempts}) OR EXISTS (SELECT 1 ${notices}) OR EXISTS (SELECT 1 ${drains}) AS due`,
      )
    ).rows[0];
    return row?.due === true;
  }

  async function observe(tx: WorkflowTransaction, workspaceId: string) {
    if (!recoveryInstalled(tx)) return;
    const open = z
      .array(z.object({ code: z.string(), workflows: z.number(), oldest: z.number() }))
      .parse(
        (
          await tx.client.query(
            `SELECT error_code AS code,count(*)::integer AS workflows,EXTRACT(EPOCH FROM clock_timestamp()-min(started_at))::float8 AS oldest FROM ${table(tx, 'tf_workflow_recoveries')} WHERE ended_at IS NULL AND NOT trial GROUP BY error_code`,
          )
        ).rows,
      );
    afterCommit(tx.client, () => observeWorkflowRecoveries(workspaceId, open));
  }

  async function sweep(tx: WorkflowTransaction, woken: Set<string>, isolated: Isolated) {
    if (!recoveryInstalled(tx)) return;
    const runs = table(tx, 'tf_workflow_runs'),
      recoveries = table(tx, 'tf_workflow_recoveries');
    const { attempts, notices, drains } = sweepQueries(tx);
    const ids = async (query: string) => (await tx.client.query(query)).rows.map(row => idSchema.parse(row.id));
    const work = (
      await tx.client.query(
        `SELECT EXISTS (SELECT 1 FROM ${recoveries} WHERE ended_at IS NULL) AS open,EXISTS (SELECT 1 FROM ${runs} WHERE recovery_state IN ('held','failed')) AS pending`,
      )
    ).rows[0];
    if (work?.pending === true)
      await tx.client.query(
        `UPDATE ${runs} SET status='skipped',error='recovery-limit',recovery_state=NULL WHERE recovery_state='held' AND status='queued' AND created_at<clock_timestamp()-interval '${recoveryLimits.days} days'`,
      );
    if (work?.open === true) {
      for (const id of await ids(
        `SELECT v.workflow_id AS id ${attempts} ORDER BY v.next_attempt_at,v.workflow_id LIMIT ${sweepBatch}`,
      ))
        await isolated(tx, id, () => attempt(tx, id, woken));
      for (const id of await ids(
        `SELECT v.workflow_id AS id ${notices} ORDER BY v.started_at,v.workflow_id LIMIT ${sweepBatch}`,
      ))
        await isolated(tx, id, () => notify(tx, id));
    }
    if (work?.pending === true)
      for (const id of await ids(`SELECT w.id ${drains} ORDER BY p.first,w.id LIMIT ${sweepBatch}`))
        await isolated(tx, id, () => drain(tx, id, woken));
  }
  return { due, observe, sweep };
}
