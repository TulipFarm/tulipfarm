import { createHash } from 'node:crypto';
import { z } from 'zod';
import { AccessDenied, type AuthorizationTransaction } from '@tulipfarm/access';
import { hasGrant, recordsDeclines } from './authorization.ts';
import { log } from '@tulipfarm/observability';
import {
  isTableStep,
  definitionSchema,
  idSchema,
  maxWaitSeconds,
  payloadSchema,
  resolveSlackText,
  resolveValue,
  runCondition,
  ConditionIncomparable,
  declinedStep,
  nextStep,
  transform,
  runTriggerKey,
  manualRunTrigger,
  waitUntilInstant,
  workSchema,
  codingBranchSchema,
  codingReceiptSchema,
  codingShippingSchema,
  codingStepJobSchema,
  codingStepResultSchema,
  workflowRepositorySchema,
  type CodingStepJob,
  type CodingStepResult,
  type Progress,
  type Trigger,
} from './contracts.ts';
import {
  jobSchema,
  resultSchema,
  SnippetBusy,
  SnippetRefused,
  type SnippetJob,
  type SnippetResult,
} from '@tulipfarm/workflow-snippets/protocol';
import { canonical } from '@tulipfarm/workflow-snippets/canonical';
import { requireTableStepReader, runTableStep } from './table-steps.ts';
import { requireAgentStepReader } from './agent-steps.ts';
import { HttpStepError, requestHttp } from './http.ts';
import { endRecovery, failureCode, recoveryInstalled, type WorkflowFailureCode } from './recovery.ts';
import {
  agentTextLimit,
  databaseNow,
  recordWorkflowFailure,
  resolvePrompt,
  resolveWorkflowFailureNotification,
  table,
  triggerContext,
  withAgentContext,
  type AgentTaskClient,
  type SlackClient,
  type WakeAfterRunner,
  type WorkflowOptions,
  type WorkflowProviders,
  type SpendingReason,
  type WorkflowTransactionRunner,
} from './service-helpers.ts';

const snippetStepSeconds = 300;
const snippetUnreachableSeconds = 240;
const busySnippetSchema = z.object({ waitingForSandbox: z.literal(true) });
const acceptedSnippetSchema = z.object({ accepted: z.literal(true) });
type CodeWork = { kind: 'code'; job: SnippetJob; started: boolean };
type AgentWork = {
  kind: 'agent';
  workflowId: string;
  runId: string;
  stepId: string;
  workspaceId: string;
  userId: string;
  taskId?: string | undefined;
  request?:
    | {
        requestId: string;
        agentId: string;
        activationId?: string;
        text: string;
        limits: { toolCalls: number; activeMilliseconds: number; credits?: number | undefined };
      }
    | undefined;
};
type DecideClient = (input: {
  workspaceId: string;
  input: unknown;
  questions: Record<
    string,
    | { type: 'choice'; question: string; criteria: Record<string, string> }
    | { type: 'noul'; question: string; criteria: string }
  >;
  minConfidence: number;
}) => Promise<{
  answers: Record<
    string,
    { choice?: string | undefined; noul?: boolean | undefined; confidence: number; uncertain: boolean }
  >;
  fallbackUsed: boolean;
}>;
type DecideWork = {
  kind: 'decide';
  workspaceId: string;
  stepId: string;
  input: unknown;
  questions: Record<
    string,
    | { type: 'choice'; question: string; criteria: Record<string, string> }
    | { type: 'noul'; question: string; criteria: string }
  >;
  minConfidence: number;
  onUncertain: 'continue' | 'fail';
};
type HttpWork = {
  kind: 'http';
  readback?: boolean;
  operationId: string;
  method: string;
  url: string;
  headers: Record<string, string>;
  body?: string | undefined;
};
const writeLimit = 3;
const writeWindowMs = 15 * 60_000;
export const httpWriteReceiptSchema = z.object({
  attempts: z.number().int().positive().max(writeLimit),
  limit: z.literal(writeLimit),
  deadline: z.number().int().positive(),
  operationId: z.string().min(1).max(200),
  fingerprint: z.string().regex(/^[0-9a-f]{64}$/),
  state: z.enum(['dispatching', 'unsent', 'reading', 'unresolved']),
});
const operationResult = z.strictObject({
  operationId: z.string(),
  target: z.string(),
  state: z.literal('completed'),
  result: z.strictObject({
    status: z
      .number()
      .int()
      .min(200)
      .max(299)
      .refine(status => status !== 202),
    headers: z.record(z.string(), z.string()),
    body: z.string(),
  }),
});

function confirmedResult(response: Awaited<ReturnType<typeof requestHttp>>, operationId: string, target: string) {
  if (response.status !== 200 || !/^application\/json(?:;|$)/i.test(response.headers['content-type'] ?? '')) return;
  try {
    const proof = operationResult.parse(JSON.parse(response.body));
    if (proof.operationId === operationId && proof.target === target && payloadSchema.safeParse(proof.result).success)
      return proof.result;
  } catch {
    return;
  }
}
export function retryableWrite(output: unknown) {
  const parsed = httpWriteReceiptSchema.safeParse(output);
  return (
    parsed.success &&
    parsed.data.state === 'unsent' &&
    parsed.data.attempts < parsed.data.limit &&
    parsed.data.deadline > Date.now()
  );
}
const outcomeRecordAttempts = 3;
type SlackWork = { kind: 'slack'; workspaceId: string; runId: string; stepId: string; actionId: string };
type CodingWork = { kind: 'coding'; workspaceId: string; runId: string; stepId: string; jobId: string };

export function createWorkflowExecution(deps: {
  options: WorkflowOptions;
  providers: WorkflowProviders;
  codingStepsAvailable: boolean;
  transaction: WorkflowTransactionRunner;
  wakeAfter: WakeAfterRunner;
  authorizeSource: (tx: AuthorizationTransaction, trigger: Trigger, membershipId: string) => Promise<void>;
}) {
  const { options, providers, codingStepsAvailable, transaction, wakeAfter, authorizeSource } = deps;
  const isProgress = (
    work: Progress | CodeWork | AgentWork | HttpWork | DecideWork | SlackWork | CodingWork,
  ): work is Progress => work.kind === 'continue' || work.kind === 'wait' || work.kind === 'done';
  const agentRequestId = (runId: string, stepId: string) => {
    const hash = createHash('sha256').update(`${runId}:${stepId}`).digest('hex');
    return `${hash.slice(0, 8)}-${hash.slice(8, 12)}-4${hash.slice(13, 16)}-8${hash.slice(17, 20)}-${hash.slice(20, 32)}`;
  };
  async function advanceTransaction(
    value: unknown,
    completed?: { job: SnippetJob; result: SnippetResult | { kind: 'busy' | 'refused' | 'unreachable' } },
    agent?: {
      work: AgentWork;
      handoff?: string;
      reason?: SpendingReason;
      taskId?: string | undefined;
      result?: Awaited<ReturnType<AgentTaskClient['result']>> | undefined;
      failed?: boolean;
    },
    http?: {
      work: HttpWork;
      result?: Awaited<ReturnType<typeof requestHttp>>;
      error?: HttpStepError['code'];
      unsent?: boolean;
    },
    slack?: { work: SlackWork; result: Awaited<ReturnType<SlackClient['workflow']>> },
    coding?: { work: CodingWork; started: boolean },
    decide?: {
      work: DecideWork;
      result?: Awaited<ReturnType<DecideClient>>;
      error?: 'failed';
    },
  ): Promise<Progress | CodeWork | AgentWork | HttpWork | DecideWork | SlackWork | CodingWork> {
    const work = workSchema.parse(value);
    return transaction(
      work.workspaceId,
      async tx => {
        const raw = (
          await tx.client.query(
            `SELECT r.*,m.user_id,d.definition,w.enabled,w.sponsor_membership_id,w.sponsorship_id AS current_sponsorship_id${recoveryInstalled(tx) ? ',v.step_id AS recovery_step,v.probe_run_id=r.id AS recovery_probe,v.probe_run_id=r.id OR r.created_at>=v.started_at AS recovery_proof,v.notified_at IS NOT NULL AS recovery_notified' : ''} FROM ${table(tx, 'tf_workflow_runs')} r JOIN ${table(tx, 'tf_memberships')} m ON m.id=r.membership_id JOIN ${table(tx, 'tf_workflow_revisions')} d ON d.workflow_id=r.workflow_id AND d.id=r.revision JOIN ${table(tx, 'tf_workflows')} w ON w.id=r.workflow_id${recoveryInstalled(tx) ? ` LEFT JOIN ${table(tx, 'tf_workflow_recoveries')} v ON v.workflow_id=r.workflow_id AND v.ended_at IS NULL` : ''} WHERE r.id=$1 FOR UPDATE OF r`,
            [work.runId],
          )
        ).rows[0];
        if (!raw || !['queued', 'running', 'waiting'].includes(raw.status) || raw.recovery_state === 'held')
          return { kind: 'done' };
        const allowed =
          raw.enabled &&
          raw.membership_id &&
          (await hasGrant(tx, raw.membership_id, raw.workflow_id, 'invoke')) &&
          (raw.sponsorship_id
            ? raw.sponsorship_id === raw.current_sponsorship_id && raw.membership_id === raw.sponsor_membership_id
            : /^(manual|event):/.test(raw.request_key));
        if (!allowed) {
          await tx.client.query(
            `UPDATE ${table(tx, 'tf_workflow_runs')} SET status='blocked',error='authority-revoked' WHERE id=$1`,
            [work.runId],
          );
          return { kind: 'done' };
        }
        const definition = definitionSchema.parse(raw.definition);
        for (const trigger of definition.triggers)
          try {
            await authorizeSource(tx, trigger, idSchema.parse(raw.membership_id));
          } catch {
            await tx.client.query(`UPDATE ${table(tx, 'tf_workflow_runs')} SET status='blocked',error=$2 WHERE id=$1`, [
              work.runId,
              `${trigger.kind}-authority-revoked`,
            ]);
            return { kind: 'done' };
          }
        const startedBy = definition.triggers.find(trigger => trigger.id === raw.trigger_id) ?? null;
        try {
          await requireTableStepReader(tx, idSchema.parse(raw.membership_id), definition);
        } catch {
          await tx.client.query(
            `UPDATE ${table(tx, 'tf_workflow_runs')} SET status='blocked',error='table-authority-revoked' WHERE id=$1`,
            [work.runId],
          );
          return { kind: 'done' };
        }
        try {
          await requireAgentStepReader(tx, idSchema.parse(raw.membership_id), definition);
        } catch {
          await tx.client.query(
            `UPDATE ${table(tx, 'tf_workflow_runs')} SET status='blocked',error='agent-authority-revoked' WHERE id=$1`,
            [work.runId],
          );
          return { kind: 'done' };
        }
        try {
          for (const step of definition.steps)
            if (step.kind === 'http' && step.credential)
              await providers.authorizeIntegration(
                tx,
                step.credential.integrationId,
                idSchema.parse(raw.membership_id),
              );
        } catch {
          await tx.client.query(
            `UPDATE ${table(tx, 'tf_workflow_runs')} SET status='blocked',error='http-credential-authority-revoked' WHERE id=$1`,
            [work.runId],
          );
          return { kind: 'done' };
        }
        const rows = (
          await tx.client.query(
            `SELECT step_id,status,output,EXTRACT(EPOCH FROM (due_at-clock_timestamp()))::float8 AS remaining FROM ${table(tx, 'tf_workflow_steps')} WHERE run_id=$1 ORDER BY ordinal`,
            [work.runId],
          )
        ).rows;
        const outputs = new Map<string, z.infer<typeof payloadSchema>>();
        for (const row of rows)
          if (row.status === 'completed') outputs.set(z.string().parse(row.step_id), payloadSchema.parse(row.output));
        outputs.set(runTriggerKey, startedBy ? { id: startedBy.id, kind: startedBy.kind } : manualRunTrigger);
        const declined = declinedStep(definition.steps, outputs) !== null;
        const next = declined ? null : nextStep(definition.steps, outputs);
        if (
          raw.recovery_proof &&
          ((raw.recovery_step && outputs.has(raw.recovery_step)) || (!next && raw.recovery_probe))
        ) {
          const workflowId = idSchema.parse(raw.workflow_id);
          await endRecovery(tx, workflowId, 'succeeded');
          if (raw.recovery_notified) await resolveWorkflowFailureNotification(tx, workflowId);
        }
        if (!next) {
          const [status, error] = !declined
            ? ['completed', null]
            : recordsDeclines(tx)
              ? ['declined', null]
              : ['cancelled', 'request-declined'];
          await tx.client.query(
            `UPDATE ${table(tx, 'tf_workflow_runs')} SET status=$2,error=COALESCE($3,error) WHERE id=$1`,
            [work.runId, status, error],
          );
          await resolveWorkflowFailureNotification(tx, idSchema.parse(raw.workflow_id));
          return { kind: 'done' };
        }
        const { step, index: ordinal } = next;
        const failStep = async (
          error: WorkflowFailureCode,
          stepMessage?: string | null,
          status?: 'failed' | 'blocked',
        ): Promise<Progress> => {
          await recordWorkflowFailure(tx, {
            status,
            runId: work.runId,
            workflowId: idSchema.parse(raw.workflow_id),
            error,
            stepId: step.id,
            stepMessage: stepMessage ?? null,
            recipientMembershipId:
              typeof raw.sponsor_membership_id === 'string'
                ? raw.sponsor_membership_id
                : typeof raw.membership_id === 'string'
                  ? raw.membership_id
                  : null,
            enabled: Boolean(raw.enabled),
          });
          return { kind: 'done' };
        };
        const receipt = rows.find(row => row.step_id === step.id);
        if (step.kind === 'slack-message') {
          const fail = (error: WorkflowFailureCode) => failStep(error);
          if (tx.commonVersion < 1 || !options.slackActions) return fail('slack-action-unavailable');
          try {
            z.string()
              .min(1)
              .parse(resolveSlackText(step.text, payloadSchema.parse(raw.input), outputs));
          } catch {
            return fail('slack-message-text-invalid');
          }
          const actionId = agentRequestId(work.runId, step.id);
          if (!receipt) {
            await tx.client.query(
              `INSERT INTO ${table(tx, 'tf_workflow_steps')} (run_id,step_id,ordinal,status,output,due_at) VALUES ($1,$2,$3,'waiting',$4,clock_timestamp()+interval '24 hours')`,
              [work.runId, step.id, ordinal, JSON.stringify({ provider: 'slack', actionId, status: 'preparing' })],
            );
            await tx.client.query(`UPDATE ${table(tx, 'tf_workflow_runs')} SET status='waiting' WHERE id=$1`, [
              work.runId,
            ]);
          }
          if (slack?.work.actionId === actionId) {
            const result = slack.result;
            await tx.client.query(
              `UPDATE ${table(tx, 'tf_workflow_steps')} SET output=$3,due_at=$4 WHERE run_id=$1 AND step_id=$2`,
              [
                work.runId,
                step.id,
                JSON.stringify({
                  provider: 'slack',
                  actionId,
                  status: result.status,
                  sentMessageTs: result.sentMessageTs ?? null,
                }),
                result.expiresAt,
              ],
            );
            if (result.status === 'sent') {
              await tx.client.query(
                `UPDATE ${table(tx, 'tf_workflow_steps')} SET status='completed' WHERE run_id=$1 AND step_id=$2`,
                [work.runId, step.id],
              );
              await tx.client.query(`UPDATE ${table(tx, 'tf_workflow_runs')} SET status='running' WHERE id=$1`, [
                work.runId,
              ]);
              return { kind: 'continue' };
            }
            if (result.status === 'revoked' && result.reason && result.reason !== 'access-denied')
              return fail(failureCode(`slack-${result.reason}`));
            if (
              ['rejected', 'expired', 'stale', 'revoked', 'unknown', 'reauthorization-required'].includes(result.status)
            )
              return fail(failureCode(`slack-action-${result.status}`));
            const due = result.status === 'pending' ? result.expiresAt : result.nextAttemptAt;
            return {
              kind: 'wait',
              seconds: Math.max(
                1,
                Math.ceil((Math.min(Date.parse(due), Date.parse(result.expiresAt)) - Date.now()) / 1000),
              ),
            };
          }
          return { kind: 'slack', workspaceId: work.workspaceId, runId: work.runId, stepId: step.id, actionId };
        }
        if (step.kind === 'condition') {
          let output;
          try {
            output = runCondition(step, payloadSchema.parse(raw.input), outputs);
          } catch (error) {
            if (!(error instanceof ConditionIncomparable)) throw error;
            return failStep('condition-values-incomparable');
          }
          await tx.client.query(
            `INSERT INTO ${table(tx, 'tf_workflow_steps')} (run_id,step_id,ordinal,status,output) VALUES ($1,$2,$3,'completed',$4)`,
            [work.runId, step.id, ordinal, JSON.stringify(output)],
          );
          await tx.client.query(`UPDATE ${table(tx, 'tf_workflow_runs')} SET status='running' WHERE id=$1`, [
            work.runId,
          ]);
          return { kind: 'continue' };
        }
        if (step.kind === 'code') {
          const fail = (error: WorkflowFailureCode) => failStep(error);
          if (!options.snippets) return fail('snippet-runner-unavailable');
          let input;
          try {
            input = resolveValue(step.input, payloadSchema.parse(raw.input), outputs);
          } catch {
            return fail('snippet-input-invalid');
          }
          const job: SnippetJob = {
            workspaceId: work.workspaceId,
            runId: work.runId,
            revision: idSchema.parse(raw.revision),
            stepId: step.id,
            language: step.language,
            source: step.source,
            input,
            ...(step.machine ? { machine: step.machine } : {}),
          };
          if (!jobSchema.safeParse(job).success) return fail('snippet-input-invalid');
          if (!receipt) {
            await tx.client.query(
              `INSERT INTO ${table(tx, 'tf_workflow_steps')} (run_id,step_id,ordinal,status,due_at) VALUES ($1,$2,$3,'waiting',clock_timestamp()+interval '5 minutes')`,
              [work.runId, step.id, ordinal],
            );
            await tx.client.query(`UPDATE ${table(tx, 'tf_workflow_runs')} SET status='waiting' WHERE id=$1`, [
              work.runId,
            ]);
          }
          const remaining = receipt ? z.number().parse(receipt.remaining) : snippetStepSeconds;
          const accepted = acceptedSnippetSchema.safeParse(receipt?.output).success;
          if (remaining <= 0) return fail(accepted ? 'snippet-runner-deadline' : 'snippet-runner-unavailable');
          if (completed && canonical(completed.job) === canonical(job)) {
            if (completed.result.kind === 'refused') return fail('snippet-runner-unavailable');
            const busy = busySnippetSchema.safeParse(receipt?.output).success;
            if (completed.result.kind === 'busy') {
              if (!busy && !accepted)
                await tx.client.query(
                  `UPDATE ${table(tx, 'tf_workflow_steps')} SET output='{"waitingForSandbox":true}'::jsonb,due_at=clock_timestamp()+interval '30 minutes' WHERE run_id=$1 AND step_id=$2 AND status='waiting'`,
                  [work.runId, step.id],
                );
              return { kind: 'wait', seconds: 5 };
            }
            if (completed.result.kind === 'unreachable') {
              if (!accepted && snippetStepSeconds - remaining >= snippetUnreachableSeconds)
                return fail('snippet-runner-unavailable');
              return { kind: 'wait', seconds: 5 };
            }
            if (completed.result.kind === 'failed') return fail(`snippet-${completed.result.error}`);
            if (completed.result.kind === 'completed') {
              await tx.client.query(
                `UPDATE ${table(tx, 'tf_workflow_steps')} SET status='completed',output=$3 WHERE run_id=$1 AND step_id=$2`,
                [work.runId, step.id, JSON.stringify(completed.result.output)],
              );
              await tx.client.query(`UPDATE ${table(tx, 'tf_workflow_runs')} SET status='running' WHERE id=$1`, [
                work.runId,
              ]);
              return { kind: 'continue' };
            }
            if (!accepted)
              await tx.client.query(
                `UPDATE ${table(tx, 'tf_workflow_steps')} SET output='{"accepted":true}'::jsonb${busy ? `,due_at=clock_timestamp()+interval '5 minutes'` : ''} WHERE run_id=$1 AND step_id=$2 AND status='waiting'`,
                [work.runId, step.id],
              );
            return { kind: 'wait', seconds: 2 };
          }
          return { kind: 'code', job, started: accepted };
        }
        if (step.kind === 'coding') {
          const fail = (error: WorkflowFailureCode, message?: string | null) => failStep(error, message);
          if (!codingStepsAvailable) return fail('coding-runner-unavailable');
          const jobId = agentRequestId(work.runId, step.id);
          const pending: CodingWork = {
            kind: 'coding',
            workspaceId: work.workspaceId,
            runId: work.runId,
            stepId: step.id,
            jobId,
          };
          if (!receipt) {
            let job: CodingStepJob;
            try {
              const input = payloadSchema.parse(raw.input);
              let prompt = z
                .string()
                .trim()
                .min(1)
                .max(agentTextLimit)
                .parse(resolveValue(step.prompt, input, outputs));
              const context = step.context ? resolveValue(step.context, input, outputs) : input;
              if (step.triggerContext) prompt = withAgentContext(prompt, triggerContext(startedBy, context));
              else if (step.context) prompt = withAgentContext(prompt, context);
              const branch = step.branch ? resolveValue(step.branch, input, outputs) : null;
              const title = step.title ? resolveValue(step.title, input, outputs) : null;
              job = codingStepJobSchema.parse({
                agent: step.agent,
                model: step.model ?? null,
                repository: workflowRepositorySchema.parse(resolveValue(step.repository, input, outputs)),
                branch: branch === null || branch === '' ? null : codingBranchSchema.parse(branch),
                prompt,
                pullRequest: step.pullRequest,
                completion: step.completion,
                title:
                  typeof title === 'string' && title.trim() ? Array.from(title.trim()).slice(0, 256).join('') : null,
                githubAccount: step.githubAccount ?? null,
                githubSecret: step.githubSecret ?? null,
                planConnectionId: step.planConnectionId ?? null,
                machine: step.machine,
              });
            } catch {
              return fail('coding-input-invalid');
            }
            await tx.client.query(
              `INSERT INTO ${table(tx, 'tf_workflow_steps')} (run_id,step_id,ordinal,status,output,due_at) VALUES ($1,$2,$3,'waiting',$4,clock_timestamp()+interval '45 minutes')`,
              [work.runId, step.id, ordinal, JSON.stringify({ jobId, state: 'starting', job })],
            );
            await tx.client.query(`UPDATE ${table(tx, 'tf_workflow_runs')} SET status='waiting' WHERE id=$1`, [
              work.runId,
            ]);
            return pending;
          }
          const stored = codingReceiptSchema.safeParse(receipt.output);
          if (!stored.success || stored.data.jobId !== jobId) return fail('coding-input-invalid');
          const result = stored.data.result;
          if (result?.kind === 'completed') {
            await tx.client.query(
              `UPDATE ${table(tx, 'tf_workflow_steps')} SET status='completed',output=$3 WHERE run_id=$1 AND step_id=$2`,
              [work.runId, step.id, JSON.stringify(result.output)],
            );
            await tx.client.query(`UPDATE ${table(tx, 'tf_workflow_runs')} SET status='running' WHERE id=$1`, [
              work.runId,
            ]);
            return { kind: 'continue' };
          }
          if (result?.kind === 'failed') return fail(`coding-${result.error}`, result.message ?? null);
          if (stored.data.checkpoint) {
            if (z.number().parse(receipt.remaining) <= 0)
              return fail(
                'coding-human-intervention-required',
                `Check ${stored.data.checkpoint.pullRequest?.url}. The pull request wait expired.`,
              );
            return { kind: 'wait', seconds: 900 };
          }
          if (z.number().parse(receipt.remaining) <= 0) return fail('coding-deadline');
          if (coding?.work.jobId === jobId && coding.started && stored.data.state === 'starting') {
            await tx.client.query(
              `UPDATE ${table(tx, 'tf_workflow_steps')} SET output=output||'{"state":"running"}'::jsonb WHERE run_id=$1 AND step_id=$2`,
              [work.runId, step.id],
            );
            return { kind: 'wait', seconds: 30 };
          }
          if (stored.data.state === 'starting' && !coding) return pending;
          return { kind: 'wait', seconds: stored.data.state === 'starting' ? 5 : 30 };
        }
        if (step.kind === 'agent') {
          const fail = (error: WorkflowFailureCode) => failStep(error);
          if (!options.agentTasks) return fail('agent-task-runner-unavailable');
          let text: string;
          try {
            const input = payloadSchema.parse(raw.input);
            text = z
              .string()
              .trim()
              .min(1)
              .parse(resolveValue(step.prompt, input, outputs));
            const context = step.context ? resolveValue(step.context, input, outputs) : input;
            if (step.triggerContext) text = withAgentContext(text, triggerContext(startedBy, context));
            else if (step.context) text = withAgentContext(text, context);
          } catch {
            return fail('agent-prompt-invalid');
          }
          const storedTask =
            receipt?.output === null || receipt?.output === undefined
              ? undefined
              : z.object({ taskId: idSchema }).safeParse(receipt.output);
          const taskId = storedTask?.success ? storedTask.data.taskId : undefined;
          if (
            !taskId &&
            step.activationId &&
            !(
              await tx.client.query(
                `SELECT 1 FROM ${table(tx, 'tf_agent_activations')} WHERE id=$1 AND agent_id=$2 AND revoked_at IS NULL`,
                [step.activationId, step.agentId],
              )
            ).rowCount
          )
            return fail('activation-unavailable');
          const task: AgentWork = {
            kind: 'agent',
            workflowId: idSchema.parse(raw.workflow_id),
            runId: work.runId,
            stepId: step.id,
            workspaceId: work.workspaceId,
            userId: z.string().parse(raw.user_id),
            taskId,
            request: taskId
              ? undefined
              : {
                  requestId: agentRequestId(work.runId, step.id),
                  agentId: step.agentId,
                  ...(step.activationId ? { activationId: step.activationId } : {}),
                  text,
                  limits: step.limits,
                },
          };
          if (!receipt) {
            await tx.client.query(
              `INSERT INTO ${table(tx, 'tf_workflow_steps')} (run_id,step_id,ordinal,status) VALUES ($1,$2,$3,'waiting')`,
              [work.runId, step.id, ordinal],
            );
            await tx.client.query(`UPDATE ${table(tx, 'tf_workflow_runs')} SET status='waiting' WHERE id=$1`, [
              work.runId,
            ]);
          }
          if (
            agent?.handoff !== undefined &&
            agent.work.stepId === step.id &&
            agent.work.request?.requestId === task.request?.requestId
          )
            return failStep(agent.reason ?? 'agent-handoff-required', agent.handoff, 'blocked');
          if (agent && agent.work.request?.requestId === task.request?.requestId && agent.failed)
            return fail('agent-task-unavailable');
          if (agent && agent.work.taskId === task.taskId && agent.failed) return fail('agent-task-unavailable');
          if (agent && agent.work.request?.requestId === task.request?.requestId && agent.taskId) {
            await tx.client.query(
              `UPDATE ${table(tx, 'tf_workflow_steps')} SET output=$3 WHERE run_id=$1 AND step_id=$2`,
              [work.runId, step.id, JSON.stringify({ taskId: agent.taskId })],
            );
            return { kind: 'wait', seconds: 2 };
          }
          if (agent && agent.work.stepId === step.id && agent.work.taskId === task.taskId && agent.result) {
            if (agent.result.status === 'completed') {
              await tx.client.query(
                `UPDATE ${table(tx, 'tf_workflow_steps')} SET status='completed',output=$3 WHERE run_id=$1 AND step_id=$2`,
                [work.runId, step.id, JSON.stringify({ taskId, result: agent.result.text ?? '' })],
              );
              await tx.client.query(`UPDATE ${table(tx, 'tf_workflow_runs')} SET status='running' WHERE id=$1`, [
                work.runId,
              ]);
              return { kind: 'continue' };
            }
            const output = { taskId, status: agent.result.status, pauseReason: agent.result.pauseReason ?? null };
            if (canonical(receipt?.output ?? null) !== canonical(output)) {
              await tx.client.query(
                `UPDATE ${table(tx, 'tf_workflow_steps')} SET output=$3 WHERE run_id=$1 AND step_id=$2`,
                [work.runId, step.id, JSON.stringify(output)],
              );
            }
            if (
              agent.result.status === 'failed' ||
              (agent.result.status === 'paused' &&
                (agent.result.pauseReason === 'model' || agent.result.pauseReason === 'decision'))
            )
              return fail('agent-task-failed');
            return { kind: 'wait', seconds: 2 };
          }
          return task;
        }
        if (step.kind === 'decide') {
          const fail = (error: WorkflowFailureCode) => failStep(error);
          let resolvedInput: unknown;
          try {
            resolvedInput = resolveValue(step.input, payloadSchema.parse(raw.input), outputs);
          } catch {
            return fail('decide-input-invalid');
          }
          const request: DecideWork = {
            kind: 'decide',
            workspaceId: work.workspaceId,
            stepId: step.id,
            input: resolvedInput,
            questions: step.questions,
            minConfidence: step.minConfidence,
            onUncertain: step.onUncertain,
          };
          if (!receipt) {
            await tx.client.query(
              `INSERT INTO ${table(tx, 'tf_workflow_steps')} (run_id,step_id,ordinal,status) VALUES ($1,$2,$3,'waiting')`,
              [work.runId, step.id, ordinal],
            );
            await tx.client.query(`UPDATE ${table(tx, 'tf_workflow_runs')} SET status='waiting' WHERE id=$1`, [
              work.runId,
            ]);
          }
          if (decide?.work.stepId === step.id && decide.error) return fail(`decide-${decide.error}`);
          if (decide?.work.stepId === step.id && decide.result) {
            const anyUncertain =
              decide.result.fallbackUsed || Object.values(decide.result.answers).some(answer => answer.uncertain);
            if (step.onUncertain === 'fail' && anyUncertain) return fail('decide-uncertain');
            await tx.client.query(
              `UPDATE ${table(tx, 'tf_workflow_steps')} SET status='completed',output=$3 WHERE run_id=$1 AND step_id=$2`,
              [work.runId, step.id, JSON.stringify(decide.result)],
            );
            await tx.client.query(`UPDATE ${table(tx, 'tf_workflow_runs')} SET status='running' WHERE id=$1`, [
              work.runId,
            ]);
            return { kind: 'continue' };
          }
          return request;
        }
        if (step.kind === 'http') {
          const fail = (error: WorkflowFailureCode) => failStep(error);
          let headers: Record<string, string>, body: string | undefined;
          try {
            headers = Object.fromEntries(
              Object.entries(step.headers).map(([name, source]) => [
                name,
                z
                  .string()
                  .max(8192)
                  .parse(resolveValue(source, payloadSchema.parse(raw.input), outputs)),
              ]),
            );
            body = step.body
              ? JSON.stringify(resolveValue(step.body, payloadSchema.parse(raw.input), outputs))
              : undefined;
            if (body && !headers['content-type']) headers['content-type'] = 'application/json';
            if (step.credential)
              headers[step.credential.header] = await providers.credential(
                work.workspaceId,
                tx,
                step.credential.integrationId,
                idSchema.parse(raw.membership_id),
              );
          } catch {
            return fail('http-request-invalid');
          }
          const write = step.method !== 'GET';
          const fingerprint = createHash('sha256')
            .update(canonical([step.method, step.url, body ?? null]))
            .digest('hex');
          const stored = write ? httpWriteReceiptSchema.safeParse(receipt?.output) : undefined;
          const operationId =
            stored?.success && stored.data.fingerprint === fingerprint
              ? stored.data.operationId
              : `${work.runId}:${step.id}`;
          const request: HttpWork = {
            kind: 'http',
            operationId,
            method: step.method,
            url: step.url,
            headers: { ...headers, 'idempotency-key': operationId },
            body,
          };
          const serialize = (state: z.infer<typeof httpWriteReceiptSchema>['state']) =>
            JSON.stringify({
              operationId,
              fingerprint,
              state,
              limit: writeLimit,
              deadline: stored?.data?.deadline ?? Date.now() + writeWindowMs,
              attempts: (stored?.data?.attempts ?? 0) + (state === 'dispatching' ? 1 : 0),
            });
          const record = (state: z.infer<typeof httpWriteReceiptSchema>['state']) =>
            tx.client.query(`UPDATE ${table(tx, 'tf_workflow_steps')} SET output=$3 WHERE run_id=$1 AND step_id=$2`, [
              work.runId,
              step.id,
              serialize(state),
            ]);
          const unresolved = async () => {
            await record('unresolved');
            return failStep('http-outcome-unresolved', null, 'blocked');
          };
          const answered =
            http?.work.operationId === operationId && http.work.url === request.url && !http.work.readback;
          if (answered && http.error) {
            if (write && !http.unsent) return step.readback ? { kind: 'continue' } : unresolved();
            if (write) await record('unsent');
            return fail(`http-${http.error}`);
          }
          let result = answered ? http.result : undefined;
          if (
            !result &&
            step.readback &&
            stored?.success &&
            stored.data.fingerprint === fingerprint &&
            (stored.data.state === 'dispatching' || stored.data.state === 'reading')
          ) {
            const input: unknown = body && JSON.parse(body);
            const target =
              input &&
              typeof input === 'object' &&
              !Array.isArray(input) &&
              Object.hasOwn(input, step.readback.targetField)
                ? (input as Record<string, unknown>)[step.readback.targetField]
                : undefined;
            if (typeof target !== 'string' || !target.trim() || stored.data.deadline <= Date.now()) return unresolved();
            const url = new URL(step.readback.url);
            url.searchParams.set('operationId', operationId);
            if (stored.data.state === 'dispatching') {
              await record('reading');
              return {
                kind: 'http',
                readback: true,
                method: 'GET',
                url: url.href,
                operationId,
                headers: step.credential ? { [step.credential.header]: headers[step.credential.header]! } : {},
              };
            }
            if (
              !http?.work.readback ||
              http.work.operationId !== operationId ||
              http.work.url !== url.href ||
              !http.result
            )
              return unresolved();
            result = confirmedResult(http.result, operationId, target);
            if (!result) return unresolved();
          }
          if (result) {
            await tx.client.query(
              `UPDATE ${table(tx, 'tf_workflow_steps')} SET status='completed',output=$3 WHERE run_id=$1 AND step_id=$2`,
              [work.runId, step.id, JSON.stringify(result)],
            );
            await tx.client.query(`UPDATE ${table(tx, 'tf_workflow_runs')} SET status='running' WHERE id=$1`, [
              work.runId,
            ]);
            return { kind: 'continue' };
          }
          if (write && stored?.data?.state === 'dispatching' && stored.data.fingerprint === fingerprint)
            return unresolved();
          if (write && receipt && (stored?.data?.state !== 'unsent' || stored.data.fingerprint !== fingerprint))
            return failStep('http-outcome-unresolved', null, 'blocked');
          if (write && receipt && !retryableWrite(receipt.output))
            return failStep('run-not-retryable', null, 'blocked');
          if (!receipt)
            await tx.client.query(
              `INSERT INTO ${table(tx, 'tf_workflow_steps')} (run_id,step_id,ordinal,status,output) VALUES ($1,$2,$3,'waiting',$4)`,
              [work.runId, step.id, ordinal, write ? serialize('dispatching') : null],
            );
          else if (write) await record('dispatching');
          if (!receipt || write)
            await tx.client.query(`UPDATE ${table(tx, 'tf_workflow_runs')} SET status='waiting' WHERE id=$1`, [
              work.runId,
            ]);
          return request;
        }
        if (isTableStep(step)) {
          const result = await runTableStep(
            { ...tx, workspaceId: work.workspaceId },
            step,
            idSchema.parse(raw.membership_id),
            payloadSchema.parse(raw.input),
            outputs,
          );
          if (result.kind !== 'completed') {
            if (result.kind === 'failed') return failStep(result.error);
            await tx.client.query(`UPDATE ${table(tx, 'tf_workflow_runs')} SET status=$2,error=$3 WHERE id=$1`, [
              work.runId,
              result.kind,
              result.error,
            ]);
            return { kind: 'done' };
          }
          await tx.client.query(
            `INSERT INTO ${table(tx, 'tf_workflow_steps')} (run_id,step_id,ordinal,status,output) VALUES ($1,$2,$3,'completed',$4)`,
            [work.runId, step.id, ordinal, JSON.stringify(result.output)],
          );
          await tx.client.query(`UPDATE ${table(tx, 'tf_workflow_runs')} SET status='running' WHERE id=$1`, [
            work.runId,
          ]);
          return { kind: 'continue' };
        }
        if (step.kind === 'transform') {
          let output;
          try {
            output = transform(step, payloadSchema.parse(raw.input), outputs);
          } catch {
            return failStep('transform-input-invalid');
          }
          await tx.client.query(
            `INSERT INTO ${table(tx, 'tf_workflow_steps')} (run_id,step_id,ordinal,status,output) VALUES ($1,$2,$3,'completed',$4)`,
            [work.runId, step.id, ordinal, JSON.stringify(output)],
          );
          await tx.client.query(`UPDATE ${table(tx, 'tf_workflow_runs')} SET status='running' WHERE id=$1`, [
            work.runId,
          ]);
          return { kind: 'continue' };
        }
        let remaining = receipt ? z.number().parse(receipt.remaining) : null;
        if (remaining === null) {
          let due: Date | null = null;
          if (step.kind === 'wait-until') {
            try {
              due = waitUntilInstant(resolveValue(step.at, payloadSchema.parse(raw.input), outputs));
            } catch {
              return failStep('wait-until-invalid');
            }
          }
          if (due && due.getTime() - (await databaseNow(tx)).getTime() > maxWaitSeconds * 1000) {
            return failStep('wait-until-too-far');
          }
          const prompt =
            step.kind === 'human' ? resolvePrompt(step.prompt, payloadSchema.parse(raw.input), outputs) : null;
          const seconds = step.kind === 'delay' ? step.seconds : step.kind === 'human' ? step.timeoutSeconds : null;
          const inserted = (
            await tx.client.query(
              `INSERT INTO ${table(tx, 'tf_workflow_steps')} (run_id,step_id,ordinal,status,prompt,due_at) VALUES ($1,$2,$3,'waiting',$4,COALESCE($6::timestamptz,clock_timestamp()+$5*interval '1 second')) RETURNING EXTRACT(EPOCH FROM (due_at-clock_timestamp()))::float8 AS remaining`,
              [work.runId, step.id, ordinal, prompt, seconds, due],
            )
          ).rows[0];
          remaining = z.number().parse(inserted.remaining);
          await tx.client.query(`UPDATE ${table(tx, 'tf_workflow_runs')} SET status='waiting' WHERE id=$1`, [
            work.runId,
          ]);
        }
        if (remaining > 0) return { kind: 'wait', seconds: Math.max(1, Math.ceil(remaining)) };
        if (step.kind === 'human') {
          return failStep('human-input-expired');
        }
        await tx.client.query(
          `UPDATE ${table(tx, 'tf_workflow_steps')} SET status='completed',output='null'::jsonb WHERE run_id=$1 AND step_id=$2`,
          [work.runId, step.id],
        );
        return { kind: 'continue' };
      },
      'write',
    );
  }
  async function recordCodeStart({ workspaceId, runId, stepId }: SnippetJob) {
    const recorded = await transaction(
      workspaceId,
      async tx => {
        const active = await tx.client.query(
          `SELECT 1 FROM ${table(tx, 'tf_workflow_runs')} WHERE id=$1 AND status IN ('queued','running','waiting') FOR UPDATE`,
          [runId],
        );
        if (!active.rowCount) return false;
        const updated = await tx.client.query(
          `UPDATE ${table(tx, 'tf_workflow_steps')} SET output='{"accepted":true}'::jsonb,due_at=CASE WHEN output ? 'waitingForSandbox' THEN clock_timestamp()+interval '5 minutes' ELSE due_at END WHERE run_id=$1 AND step_id=$2 AND status='waiting' AND (output IS NULL OR output ? 'waitingForSandbox')`,
          [runId, stepId],
        );
        return (updated.rowCount ?? 0) > 0;
      },
      'write',
    );
    if (!recorded) throw new Error('snippet-start-refused');
  }
  async function releaseEndedCode(value: unknown) {
    const { release } = options.snippets ?? {};
    if (!release) return;
    const { workspaceId, runId } = workSchema.parse(value);
    const steps = await transaction(
      workspaceId,
      async tx =>
        (
          await tx.client.query(
            `SELECT r.revision,s.step_id FROM ${table(tx, 'tf_workflow_runs')} r
             JOIN ${table(tx, 'tf_workflow_steps')} s ON s.run_id=r.id AND s.status<>'completed'
             JOIN ${table(tx, 'tf_workflow_revisions')} d ON d.workflow_id=r.workflow_id AND d.id=r.revision
             CROSS JOIN jsonb_array_elements(d.definition->'steps') e
             WHERE r.id=$1 AND r.status NOT IN ('queued','running','waiting') AND e->>'id'=s.step_id AND e->>'kind'='code'`,
            [runId],
          )
        ).rows,
      'read',
    );
    for (const step of steps)
      await release({ runId, revision: idSchema.parse(step.revision), stepId: z.string().parse(step.step_id) });
  }
  async function advance(value: unknown): Promise<Progress> {
    const progress = await advanceTransaction(value);
    if (progress.kind === 'done') await releaseEndedCode(value);
    if (progress.kind === 'slack') {
      const result = await options.slackActions!.workflow(
        progress.workspaceId,
        progress.runId,
        progress.stepId,
        progress.actionId,
      );
      const next = await advanceTransaction(value, undefined, undefined, undefined, { work: progress, result });
      return isProgress(next) ? next : { kind: 'wait', seconds: 5 };
    }
    if (progress.kind === 'coding') {
      let started = false;
      try {
        if (!options.codingRuns) throw new Error('coding-runner-unavailable');
        await options.codingRuns.start(progress.workspaceId, progress.runId, progress.stepId, progress.jobId);
        started = true;
      } catch (error) {
        log('warn', 'activity', 'call_failed', {
          operation: 'workflow.coding.start',
          outcome: 'error',
          'error.type': error instanceof Error ? error.message.slice(0, 100) : 'unknown',
        });
      }
      const next = await advanceTransaction(value, undefined, undefined, undefined, undefined, {
        work: progress,
        started,
      });
      return isProgress(next) ? next : { kind: 'wait', seconds: 5 };
    }
    if (progress.kind === 'agent') {
      let agentOutcome: {
        handoff?: string;
        reason?: SpendingReason;
        taskId?: string | undefined;
        result?: Awaited<ReturnType<AgentTaskClient['result']>> | undefined;
        failed?: true;
      };
      try {
        if (progress.request) {
          const installed = await options.installedAgent?.({ ...progress, request: progress.request });
          if (installed?.status === 'blocked')
            agentOutcome = {
              handoff: installed.text,
              ...(installed.reason === 'campaign-spending-limit' || installed.reason === 'refund-spending-limit'
                ? { reason: installed.reason }
                : {}),
            };
          else if (installed) agentOutcome = installed.status === 'failed' ? { failed: true } : { result: installed };
          else if (typeof options.agentTasks?.start !== 'function') agentOutcome = { failed: true };
          else {
            const task = await options.agentTasks.start(progress.workspaceId, progress.userId, progress.request);
            agentOutcome = { taskId: task?.id };
          }
        } else if (typeof options.agentTasks?.result !== 'function') {
          agentOutcome = { failed: true };
        } else {
          const result = await options.agentTasks.result(progress.workspaceId, progress.userId, progress.taskId!);
          agentOutcome = { result };
        }
      } catch (error) {
        log('warn', 'activity', 'call_failed', {
          operation: progress.request ? 'workflow.agent.start' : 'workflow.agent.result',
          outcome: 'error',
          'error.type': error instanceof Error ? error.message.slice(0, 100) : 'unknown',
        });
        if (!(error instanceof AccessDenied || error instanceof z.ZodError)) return { kind: 'wait', seconds: 5 };
        agentOutcome = { failed: true };
      }
      try {
        const next = await advanceTransaction(value, undefined, { work: progress, ...agentOutcome });
        return isProgress(next) ? next : { kind: 'wait', seconds: agentOutcome.failed ? 5 : 2 };
      } catch {
        return { kind: 'wait', seconds: 5 };
      }
    }
    if (progress.kind === 'decide') {
      try {
        const result = options.decide
          ? await options.decide({
              workspaceId: progress.workspaceId,
              input: progress.input,
              questions: progress.questions,
              minConfidence: progress.minConfidence,
            })
          : {
              answers: Object.fromEntries(
                Object.keys(progress.questions).map(key => [key, { confidence: 0, uncertain: true }]),
              ),
              fallbackUsed: true,
            };
        const next = await advanceTransaction(value, undefined, undefined, undefined, undefined, undefined, {
          work: progress,
          result,
        });
        return isProgress(next) ? next : { kind: 'continue' };
      } catch (error) {
        log('warn', 'activity', 'call_failed', {
          operation: 'workflow.decide',
          outcome: 'error',
          'error.type': error instanceof Error ? error.message.slice(0, 100) : 'unknown',
        });
        const next = await advanceTransaction(value, undefined, undefined, undefined, undefined, undefined, {
          work: progress,
          error: 'failed',
        });
        return isProgress(next) ? next : { kind: 'continue' };
      }
    }
    if (progress.kind === 'http') {
      let outcome: NonNullable<Parameters<typeof advanceTransaction>[3]>;
      try {
        outcome = { work: progress, result: await requestHttp(progress) };
      } catch (error) {
        if (!(error instanceof HttpStepError)) throw error;
        log('warn', 'activity', 'call_failed', {
          operation: 'workflow.http.request',
          outcome: 'error',
          'error.code': `http-${error.code}`,
          ...(error.reason ? { 'error.type': error.reason } : {}),
        });
        outcome = { work: progress, error: error.code, unsent: error.unsent };
      }
      for (let attempt = 1; ; attempt++) {
        try {
          const next = await advanceTransaction(value, undefined, undefined, outcome);
          return isProgress(next) ? next : { kind: 'continue' };
        } catch (error) {
          if (attempt >= outcomeRecordAttempts) throw error;
          log('warn', 'activity', 'call_failed', {
            operation: 'workflow.http.record',
            outcome: 'error',
            'error.type': error instanceof Error ? error.message.slice(0, 100) : 'unknown',
          });
          await new Promise(resolve => setTimeout(resolve, 250 * attempt));
        }
      }
    }
    if (progress.kind !== 'code') return progress;
    let result: SnippetResult | { kind: 'busy' | 'refused' | 'unreachable' };
    try {
      result = resultSchema.parse(
        await options.snippets?.submit(progress.job, {
          started: progress.started,
          starting: () => recordCodeStart(progress.job),
        }),
      );
    } catch (error) {
      const refused = error instanceof SnippetRefused;
      const kind = refused ? 'refused' : error instanceof SnippetBusy ? 'busy' : 'unreachable';
      log('warn', 'activity', 'call_failed', {
        operation: 'workflow.snippet.submit',
        outcome: 'error',
        'error.code': `snippet-${kind}`,
        ...(refused ? { 'error.type': error.message } : {}),
      });
      result = { kind };
    }
    const next = await advanceTransaction(value, { job: progress.job, result });
    if (next.kind !== 'wait') await options.snippets?.release?.(progress.job);
    return isProgress(next) ? next : { kind: 'continue' };
  }
  async function codingJob(workspaceId: string, runId: string, stepId: string, jobId: string) {
    return transaction(
      workspaceId,
      async tx => {
        const row = (
          await tx.client.query(
            `SELECT r.membership_id,m.user_id,r.workflow_id,r.sponsorship_id,r.request_key,s.output,w.enabled,w.sponsor_membership_id,w.sponsorship_id AS current_sponsorship_id,d.definition->>'name' AS name
             FROM ${table(tx, 'tf_workflow_runs')} r
             JOIN ${table(tx, 'tf_memberships')} m ON m.id=r.membership_id AND m.removed_at IS NULL
             JOIN ${table(tx, 'tf_workflow_steps')} s ON s.run_id=r.id AND s.step_id=$2 AND s.status='waiting'
             JOIN ${table(tx, 'tf_workflows')} w ON w.id=r.workflow_id
             JOIN ${table(tx, 'tf_workflow_revisions')} d ON d.workflow_id=r.workflow_id AND d.id=r.revision
             WHERE r.id=$1 AND r.status IN ('running','waiting') AND s.due_at>clock_timestamp()`,
            [idSchema.parse(runId), stepId],
          )
        ).rows[0];
        if (!row?.membership_id || !row.enabled) return null;
        const authorized =
          (await hasGrant(tx, row.membership_id, row.workflow_id, 'invoke')) &&
          (row.sponsorship_id
            ? row.sponsorship_id === row.current_sponsorship_id && row.membership_id === row.sponsor_membership_id
            : /^(manual|event):/.test(row.request_key));
        const stored = codingReceiptSchema.safeParse(row.output);
        if (!authorized || !stored.success || stored.data.jobId !== jobId || stored.data.result) return null;
        return {
          membershipId: idSchema.parse(row.membership_id),
          userId: z.string().parse(row.user_id),
          workflowName: z.string().parse(row.name),
          job: stored.data.job,
          checkpoint: stored.data.checkpoint,
        };
      },
      'read',
    );
  }
  async function recordCodingResult(
    workspaceId: string,
    runId: string,
    stepId: string,
    jobId: string,
    value: CodingStepResult,
  ) {
    const result = codingStepResultSchema.parse(value);
    return wakeAfter(workspaceId, async (tx, woken) => {
      const args = [idSchema.parse(runId), stepId, jobId];
      const row = (
        await tx.client.query(
          `SELECT output FROM ${table(tx, 'tf_workflow_steps')} WHERE run_id=$1 AND step_id=$2 AND status='waiting' AND output->>'jobId'=$3 AND NOT output ? 'result' AND due_at>clock_timestamp() FOR UPDATE`,
          args,
        )
      ).rows[0];
      if (!row) return false;
      const { job, checkpoint } = codingReceiptSchema.parse(row.output);
      if (checkpoint && (result.kind !== 'failed' || result.error !== 'human-intervention-required')) return false;
      if (result.kind === 'completed' && job.completion && job.completion !== 'open') {
        const { output } = result;
        const pull = output.pullRequest;
        if (
          !output.branch ||
          output.repository !== job.repository ||
          !pull?.repositoryId ||
          !pull.pullRequestId ||
          !pull.headSha ||
          output.shipping
        )
          return false;
        await tx.client.query(
          `UPDATE ${table(tx, 'tf_workflow_steps')} SET output=output||jsonb_build_object('checkpoint',$4::jsonb,'state','running'),due_at=clock_timestamp()+interval '7 days' WHERE run_id=$1 AND step_id=$2 AND output->>'jobId'=$3`,
          [...args, JSON.stringify(output)],
        );
        return true;
      }
      const updated = await tx.client.query(
        `UPDATE ${table(tx, 'tf_workflow_steps')} SET output=output||jsonb_build_object('result',$4::jsonb) WHERE run_id=$1 AND step_id=$2 AND status='waiting' AND output->>'jobId'=$3 AND NOT output ? 'result'`,
        [idSchema.parse(runId), stepId, jobId, JSON.stringify(result)],
      );
      if (updated.rowCount) woken.add(idSchema.parse(runId));
      return (updated.rowCount ?? 0) > 0;
    });
  }

  async function settleCodingStep(
    workspaceId: string,
    runId: string,
    stepId: string,
    jobId: string,
    input: z.infer<typeof codingShippingSchema>,
  ) {
    const shipping = codingShippingSchema.parse(input);
    const found = await codingJob(workspaceId, runId, stepId, jobId);
    if (
      !found?.checkpoint ||
      found.checkpoint.pullRequest?.headSha !== shipping.headSha ||
      (shipping.status === 'ready' && found.job.completion !== 'ready')
    )
      return false;
    const result = { kind: 'completed', output: { ...found.checkpoint, shipping } };
    return wakeAfter(workspaceId, async (tx, woken) => {
      const updated = await tx.client.query(
        `UPDATE ${table(tx, 'tf_workflow_steps')} SET output=output||jsonb_build_object('result',$4::jsonb)
         WHERE run_id=$1 AND step_id=$2 AND status='waiting' AND output->>'jobId'=$3 AND NOT output ? 'result'
         AND output->'checkpoint'=$5::jsonb AND due_at>clock_timestamp()`,
        [runId, stepId, jobId, JSON.stringify(result), JSON.stringify(found.checkpoint)],
      );
      if (updated.rowCount) woken.add(runId);
      return Boolean(updated.rowCount);
    });
  }

  return {
    advance,
    codingJob,
    recordCodingResult,
    settleCodingStep,
  };
}
