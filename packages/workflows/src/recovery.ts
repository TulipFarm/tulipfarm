import { z } from 'zod';
import { recordWorkflowRecovery } from '@tulipfarm/observability';
import { afterCommit, qualified } from '@tulipfarm/workspace-storage/runtime';
import type { WorkflowTransaction } from './authorization.ts';

export type FailureCause = 'service' | 'person' | 'definition' | 'unknown';

const causes = {
  'activation-unavailable': 'person',
  'agent-handoff-required': 'person',
  'agent-prompt-invalid': 'definition',
  'agent-task-failed': 'definition',
  'agent-task-runner-unavailable': 'service',
  'agent-task-unavailable': 'service',
  'campaign-spending-limit': 'person',
  'coding-agent-failed': 'definition',
  'coding-clone-failed': 'service',
  'coding-deadline': 'definition',
  'coding-github-account-required': 'person',
  'coding-human-intervention-required': 'person',
  'coding-input-invalid': 'definition',
  'coding-interrupted': 'service',
  'coding-plan-required': 'person',
  'coding-pull-request-failed': 'person',
  'coding-push-failed': 'person',
  'coding-runner-unavailable': 'service',
  'coding-timed-out': 'definition',
  'coding-unavailable': 'service',
  'condition-values-incomparable': 'definition',
  'decide-failed': 'service',
  'decide-input-invalid': 'definition',
  'decide-uncertain': 'definition',
  'http-egress-denied': 'definition',
  'http-outcome-unresolved': 'person',
  'http-request-failed': 'service',
  'http-request-invalid': 'definition',
  'http-request-timeout': 'service',
  'http-response-too-large': 'definition',
  'human-input-expired': 'person',
  'refund-spending-limit': 'person',
  'run-not-retryable': 'person',
  'slack-account-not-linked': 'person',
  'slack-action-expired': 'person',
  'slack-action-reauthorization-required': 'person',
  'slack-action-rejected': 'person',
  'slack-action-revoked': 'person',
  'slack-action-stale': 'person',
  'slack-action-unavailable': 'service',
  'slack-action-unknown': 'service',
  'slack-app-not-in-channel': 'person',
  'slack-destination-unavailable': 'person',
  'slack-message-text-invalid': 'definition',
  'slack-requester-not-in-channel': 'person',
  'snippet-broker-rejected': 'service',
  'snippet-cleanup-failed': 'service',
  'snippet-deadline': 'definition',
  'snippet-execution-failed': 'definition',
  'snippet-input-invalid': 'definition',
  'snippet-interrupted': 'service',
  'snippet-invalid-input': 'definition',
  'snippet-invalid-output': 'definition',
  'snippet-output-limit': 'definition',
  'snippet-runner-deadline': 'definition',
  'snippet-runner-unavailable': 'service',
  'snippet-unavailable': 'service',
  'table-field-unavailable': 'definition',
  'table-input-invalid': 'definition',
  'table-output-too-large': 'definition',
  'table-row-duplicate': 'definition',
  'table-row-linked': 'definition',
  'table-row-stale': 'definition',
  'table-task-not-shared': 'person',
  'table-unavailable': 'definition',
  'transform-input-invalid': 'definition',
  'wait-until-invalid': 'definition',
  'wait-until-too-far': 'definition',
} as const satisfies Record<string, Exclude<FailureCause, 'unknown'>>;

export type WorkflowFailureCode = keyof typeof causes;
export const failureCode = (value: string) => value as WorkflowFailureCode;
export const failureCause = (error: string): FailureCause =>
  Object.hasOwn(causes, error) ? causes[error as WorkflowFailureCode] : 'unknown';
export const serviceFailureCodes = Object.keys(causes).filter(code => failureCause(code) === 'service');

export const recoveryCommonVersion = 176;
export const recoveryLimits = { events: 1000, days: 7 } as const;
const recoveryDelayMinutes = [1, 5, 15, 30, 60] as const;
export const recoveryDelay = (attempts: number) =>
  `${recoveryDelayMinutes[Math.min(attempts, recoveryDelayMinutes.length - 1)]} minutes`;

const table = (tx: WorkflowTransaction, name: string) => qualified(tx.schema, name);
export const recoveryInstalled = (tx: { commonVersion: number }) => tx.commonVersion >= recoveryCommonVersion;
export const recovering = (tx: WorkflowTransaction, workflow: string) =>
  recoveryInstalled(tx)
    ? `EXISTS (SELECT 1 FROM ${table(tx, 'tf_workflow_recoveries')} v WHERE v.workflow_id=${workflow} AND v.ended_at IS NULL)`
    : 'false';
export const awaitingRecovery = (run: string) =>
  `(${run}.recovery_state IN ('held','failed') AND ${run}.status=CASE ${run}.recovery_state WHEN 'held' THEN 'queued' ELSE 'failed' END)`;
export const settling = (tx: WorkflowTransaction, workflow: string) =>
  recoveryInstalled(tx)
    ? `(${recovering(tx, workflow)} OR EXISTS (SELECT 1 FROM ${table(tx, 'tf_workflow_runs')} a WHERE a.workflow_id=${workflow} AND ${awaitingRecovery('a')}))`
    : 'false';
export const notHeld = (tx: WorkflowTransaction, run: string) =>
  recoveryInstalled(tx) ? `${run}.recovery_state IS DISTINCT FROM 'held'` : 'true';

export async function isSettling(tx: WorkflowTransaction, workflowId: string) {
  if (!recoveryInstalled(tx)) return false;
  return (
    (await tx.client.query(`SELECT ${settling(tx, '$1::uuid')} AS settling`, [workflowId])).rows[0].settling === true
  );
}

export async function endRecovery(
  tx: WorkflowTransaction,
  workflowId: string,
  outcome: 'succeeded' | 'released' | 'stopped',
) {
  if (!recoveryInstalled(tx)) return;
  const ended = await tx.client.query(
    `UPDATE ${table(tx, 'tf_workflow_recoveries')} SET ended_at=clock_timestamp(),outcome=$2,probe_run_id=NULL WHERE workflow_id=$1 AND ended_at IS NULL`,
    [workflowId, outcome],
  );
  if (ended.rowCount) afterCommit(tx.client, () => recordWorkflowRecovery(outcome));
}

export async function stopRecovery(tx: WorkflowTransaction, workflowId: string) {
  if (!recoveryInstalled(tx)) return;
  await tx.client.query(
    `UPDATE ${table(tx, 'tf_workflow_runs')} r SET recovery_state=NULL,status=CASE r.recovery_state WHEN 'held' THEN 'blocked' ELSE r.status END,error=CASE r.recovery_state WHEN 'held' THEN 'workflow-disabled' ELSE r.error END WHERE r.workflow_id=$1 AND ${awaitingRecovery('r')}`,
    [workflowId],
  );
  await tx.client.query(
    `UPDATE ${table(tx, 'tf_workflow_runs')} SET recovery_state=NULL WHERE workflow_id=$1 AND recovery_state='held'`,
    [workflowId],
  );
  await endRecovery(tx, workflowId, 'stopped');
}

const openRecoverySchema = z.object({
  open: z.boolean(),
  trial: z.boolean(),
  probing: z.boolean(),
  attempts: z.number(),
  resumable: z.boolean(),
});

export async function openRecovery(
  tx: WorkflowTransaction,
  input: { workflowId: string; runId: string; error: string; stepId: string | null },
): Promise<'opened' | 'continued' | 'trial-failed'> {
  const current = openRecoverySchema
    .optional()
    .parse(
      (
        await tx.client.query(
          `SELECT ended_at IS NULL AS open,trial,COALESCE(probe_run_id=$2,false) AS probing,attempts,COALESCE(outcome='released' AND ended_at>clock_timestamp()-interval '2 hours',false) AS resumable FROM ${table(tx, 'tf_workflow_recoveries')} WHERE workflow_id=$1 FOR UPDATE`,
          [input.workflowId, input.runId],
        )
      ).rows[0],
    );
  if (current?.open && current.trial && current.probing) return 'trial-failed';
  await tx.client.query(
    `UPDATE ${table(tx, 'tf_workflow_runs')} r SET recovery_state=CASE WHEN EXISTS (
       SELECT 1 FROM ${table(tx, 'tf_workflow_steps')} s
       JOIN ${table(tx, 'tf_workflow_revisions')} d ON d.workflow_id=r.workflow_id AND d.id=r.revision
       CROSS JOIN jsonb_array_elements(d.definition->'steps') e
       WHERE s.run_id=r.id AND s.status='waiting' AND e->>'id'=s.step_id
         AND (e->>'kind' IN ('slack-message','agent','coding') OR (e->>'kind'='code' AND s.output ? 'accepted') OR (s.output ? 'operationId' AND s.output->>'state' IS DISTINCT FROM 'unsent'))
     ) THEN 'unsafe' ELSE 'failed' END WHERE r.id=$1`,
    [input.runId],
  );
  if (current?.open) {
    if (current.probing)
      await tx.client.query(
        `UPDATE ${table(tx, 'tf_workflow_recoveries')} SET probe_run_id=NULL,error_code=$2,step_id=$3,next_attempt_at=clock_timestamp()+$4::interval WHERE workflow_id=$1`,
        [input.workflowId, input.error, input.stepId, recoveryDelay(current.attempts)],
      );
    return 'continued';
  }
  if (current?.resumable)
    await tx.client.query(
      `UPDATE ${table(tx, 'tf_workflow_recoveries')} SET ended_at=NULL,outcome=NULL,trial=false,error_code=$2,step_id=$3,next_attempt_at=clock_timestamp()+$4::interval WHERE workflow_id=$1`,
      [input.workflowId, input.error, input.stepId, recoveryDelay(current.attempts)],
    );
  else
    await tx.client.query(
      `INSERT INTO ${table(tx, 'tf_workflow_recoveries')} (workflow_id,error_code,step_id,first_run_id,next_attempt_at) VALUES ($1,$2,$3,$4,clock_timestamp()+$5::interval)
       ON CONFLICT (workflow_id) DO UPDATE SET error_code=EXCLUDED.error_code,step_id=EXCLUDED.step_id,first_run_id=EXCLUDED.first_run_id,probe_run_id=NULL,attempts=0,trial=false,started_at=clock_timestamp(),next_attempt_at=EXCLUDED.next_attempt_at,notified_at=NULL,ended_at=NULL,outcome=NULL`,
      [input.workflowId, input.error, input.stepId, input.runId, recoveryDelay(0)],
    );
  afterCommit(tx.client, () => recordWorkflowRecovery('opened'));
  return 'opened';
}

export async function probeFailedOtherwise(tx: WorkflowTransaction, workflowId: string, runId: string) {
  if (!recoveryInstalled(tx)) return null;
  const row = (
    await tx.client.query(
      `SELECT trial FROM ${table(tx, 'tf_workflow_recoveries')} WHERE workflow_id=$1 AND ended_at IS NULL AND probe_run_id=$2 FOR UPDATE`,
      [workflowId, runId],
    )
  ).rows[0];
  if (!row) return null;
  if (row.trial === true) return 'trial-failed';
  await endRecovery(tx, workflowId, 'released');
  return 'released';
}

export async function skipBeyondRecoveryLimit(tx: WorkflowTransaction, workflowId: string) {
  const held = z
    .number()
    .parse(
      (
        await tx.client.query(
          `SELECT count(*)::integer AS count FROM ${table(tx, 'tf_workflow_runs')} WHERE workflow_id=$1 AND recovery_state='held' AND status='queued'`,
          [workflowId],
        )
      ).rows[0].count,
    );
  return held >= recoveryLimits.events;
}

export const recoveryAuditActor = 'system:workflow-recovery';

export async function releaseHeldRun(tx: WorkflowTransaction, runId: string) {
  await tx.client.query(
    `UPDATE ${table(tx, 'tf_workflow_runs')} r SET recovery_state=NULL,revision=w.active_revision,dispatched_at=NULL,sponsorship_id=CASE WHEN r.sponsorship_id IS NOT NULL AND r.membership_id=w.sponsor_membership_id THEN w.sponsorship_id ELSE r.sponsorship_id END FROM ${table(tx, 'tf_workflows')} w WHERE w.id=r.workflow_id AND w.active_revision IS NOT NULL AND r.id=$1 AND r.recovery_state='held'`,
    [runId],
  );
}

export const recoverySummary = (error: string) =>
  error.startsWith('http-')
    ? 'A service this workflow uses has not responded for over an hour. TulipFarm keeps trying and will continue the waiting work when it responds. You do not need to do anything.'
    : 'TulipFarm has had a problem running this workflow for over an hour. TulipFarm keeps trying and will continue the waiting work when it is fixed. You do not need to do anything.';
