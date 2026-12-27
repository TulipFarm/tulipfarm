import { z } from 'zod';
import {
  conditionOutputSchema,
  foundRowsSchema,
  rowChangeSchema,
  unfinishedStatuses,
  withheldOutputSchema,
  resolveValue,
  payloadSchema,
  type Definition,
  type receiptSchema,
  type runSchema,
} from '@tulipfarm/workflows/contracts';
import { runInputPaths } from './run-input.ts';
import { workflowFailureGuidance } from './failure-guidance.ts';

const scheduledInput = z.object({
  scheduledFor: z.iso.datetime(),
  missedThrough: z.iso.datetime().optional(),
  missedCount: z.number().int().positive().optional(),
  missedCountCapped: z.literal(true).optional(),
});
const rowSkipInput = z.union([
  z.object({
    firstChangedAt: z.iso.datetime(),
    lastChangedAt: z.iso.datetime(),
    coalescedCount: z.number().int().positive(),
  }),
  z.object({ event: z.enum(['created', 'updated', 'deleted']), recordId: z.string(), changedAt: z.iso.datetime() }),
]);
const when = (iso: string) =>
  new Date(iso).toLocaleString(undefined, {
    year: 'numeric',
    month: 'short',
    day: 'numeric',
    hour: 'numeric',
    minute: '2-digit',
    timeZoneName: 'short',
  });

type Receipt = z.infer<typeof receiptSchema>;
const declinedOutput = z.object({ approved: z.literal(false) });

export function declinedReceipt(run: Pick<z.infer<typeof runSchema>, 'status'> & { steps?: Receipt[] }) {
  if (run.status !== 'declined') return undefined;
  return (
    run.steps?.filter(step => step.respondedBy && declinedOutput.safeParse(step.output).success).at(-1) ??
    run.steps?.at(-1)
  );
}

export function runNote(
  run: Pick<z.infer<typeof runSchema>, 'source' | 'status' | 'input' | 'error'> & {
    steps?: Receipt[];
  },
) {
  const declined = declinedReceipt(run);
  if (declined) {
    const step = declined.stepId.replaceAll('_', ' ');
    return `${declined.respondedBy ? `${declined.respondedBy.name} declined the request` : 'The request was declined'} at ${step}. No later steps ran.`;
  }
  if (run.source === 'row') return rowNote(run);
  if (run.source === 'github')
    return run.status === 'skipped' && run.error === 'github-repository-not-connected'
      ? "Skipped because this private repository isn't connected in GitHub Knowledge for the person who turned this workflow on. Connect it there to run on its events."
      : null;
  const input = run.source === 'schedule' || run.source === 'record' ? scheduledInput.safeParse(run.input) : null;
  if (!input?.success) return null;
  const { scheduledFor, missedThrough, missedCount = 1, missedCountCapped } = input.data;
  if (run.source === 'record') {
    if (run.status !== 'skipped') return null;
    if (run.error === 'record-values-too-large')
      return `Skipped the run scheduled for ${when(scheduledFor)} because the record's values are larger than a workflow run can receive.`;
    if (run.error !== 'missed-occurrences-coalesced') return null;
    if (missedCount === 1)
      return `Missed the record run scheduled for ${when(scheduledFor)}. It was more than a day late, so it did not run.`;
    const span =
      missedThrough && missedThrough !== scheduledFor
        ? `from ${when(scheduledFor)} through ${when(missedThrough)}`
        : `for ${when(scheduledFor)}`;
    return `Missed ${missedCount.toLocaleString()} record runs scheduled ${span}. They were more than a day late, so they did not run.`;
  }
  const times =
    missedCount > 1 && missedThrough
      ? `${missedCountCapped ? 'more than ' : ''}${missedCount.toLocaleString()} scheduled runs from ${when(scheduledFor)} through ${when(missedThrough)}`
      : `the run scheduled for ${when(scheduledFor)}`;
  if (run.status === 'skipped' && run.error === 'previous-run-unfinished')
    return `Skipped ${times} because the previous scheduled run had not finished.`;
  if (run.status === 'skipped' && run.error === 'missed-occurrences-coalesced')
    return `Missed ${times}. One late run started instead of catching up.`;
  return `Scheduled for ${when(scheduledFor)}.`;
}

const orderInput = z.object({
  order_id: z.union([
    z
      .string()
      .trim()
      .regex(/^[\w#.-]{1,64}$/),
    z.int().nonnegative(),
  ]),
});

const webhookOrder = z.object({ body: orderInput });
export function runOrderReference(input: unknown, source: string) {
  const order = orderInput.safeParse(input);
  if (!order.success && source === 'webhook') {
    const wrapped = webhookOrder.safeParse(input);
    return wrapped.success ? String(wrapped.data.body.order_id) : null;
  }
  return order.success ? String(order.data.order_id) : null;
}

const runErrors: Record<string, string> = {
  'request-declined': 'Someone declined the request, so no later steps ran.',
  'recovery-limit':
    'This run was skipped because too many runs were waiting, or it waited more than 7 days, while a service was not available.',
  'snippet-runner-unavailable':
    'TulipFarm could not start the code in this step. This is a TulipFarm problem, not a problem with your workflow.',
  'refund-spending-limit':
    'The spending limit blocked the simulated refund. Check available funds and holds, then get new approval before resubmitting.',
  'campaign-spending-limit':
    'Campaign blocked by the spending limit. Check available funds and outstanding holds before requesting a new publication.',
  'http-outcome-unresolved':
    'An HTTP request may have changed data in the other system, but TulipFarm did not receive confirmation. It was not sent again. Check that system using the operation ID on the step before running the workflow again.',
  'transform-input-invalid': 'The workflow couldn’t prepare the data. Check for missing or invalid input values.',
  'table-input-invalid':
    'A table step received missing or invalid input. Check the input fields and their types in Input JSON, then run the workflow again.',
  'table-task-not-shared':
    'Task not assigned: it is private and that person can’t open it. Ask the task owner to share it with them, then run the workflow again.',
  'missing-value':
    'A value needed by a step is missing. Fill in the run input, or correct the step mapping, then run the workflow again.',
  'wait-until-invalid':
    'The wait step needs a valid date or date and time. Correct its input, then run the workflow again.',
  'slack-app-not-in-channel':
    'Slack message not sent: the TulipFarm app is not in this Slack channel. Add the app to the channel, then run the workflow again.',
  'slack-requester-not-in-channel':
    'Slack message not sent: the person this workflow runs as is not in this Slack channel. They need to join it, then run the workflow again.',
  'slack-account-not-linked':
    'Slack message not sent: the person this workflow runs as needs to connect or reconnect their Slack account. Then run the workflow again.',
  'slack-destination-unavailable':
    "Slack message not sent: this channel is no longer a Slack destination. Add it again in Agents, on an agent's Execution tab under Slack destinations, then run the workflow again.",
};

export function runErrorNote(error: string) {
  return workflowFailureGuidance(error)?.explanation ?? (Object.hasOwn(runErrors, error) ? runErrors[error] : null);
}

export function inputErrorNote(error: string, steps: Definition['steps'], input: unknown) {
  if (!['table-input-invalid', 'missing-value', 'wait-until-invalid'].includes(error)) return null;
  const paths = runInputPaths(steps).filter(path => path.length);
  const parsed = payloadSchema.safeParse(input);
  const missing = paths.filter(path => {
    try {
      if (!parsed.success) return true;
      const value = resolveValue({ kind: 'input', path }, parsed.data, new Map());
      return value === null || value === '';
    } catch {
      return true;
    }
  });
  const names = [...new Set((missing.length ? missing : paths).map(path => `"${path.join('.')}"`))];
  if (!names.length) return runErrorNote(error);
  const subject = `Input ${names.length === 1 ? 'field' : 'fields'} ${names.join(', ')}`;
  return missing.length
    ? `${subject} ${names.length === 1 ? 'is' : 'are'} missing. Fill in ${names.length === 1 ? 'this field' : 'these fields'} and run the workflow again.`
    : `${subject} ${names.length === 1 ? 'has an invalid value' : 'have invalid values'}. Correct ${names.length === 1 ? 'its value' : 'their values'} or type in Input JSON, then run the workflow again.`;
}

const shortId = (id: string) => id.slice(0, 8);
const count = (amount: number, noun: string) => `${amount.toLocaleString()} ${amount === 1 ? noun : `${noun}s`}`;

function rowNote(run: Pick<z.infer<typeof runSchema>, 'status' | 'input' | 'error'>) {
  const input = run.status === 'skipped' ? rowSkipInput.safeParse(run.input) : null;
  if (!input?.success) return null;
  const skip = input.data;
  if (run.error === 'row-changes-coalesced' && 'coalescedCount' in skip) {
    const span =
      skip.firstChangedAt === skip.lastChangedAt
        ? `at ${when(skip.firstChangedAt)}`
        : `from ${when(skip.firstChangedAt)} through ${when(skip.lastChangedAt)}`;
    return `Skipped ${count(skip.coalescedCount, 'row change')} ${span} because more changes arrived than the workflow can queue.`;
  }
  if (run.error === 'record-values-too-large' && 'recordId' in skip)
    return `Skipped the run for row ${shortId(skip.recordId)}, ${skip.event} at ${when(skip.changedAt)}, because the row's values are larger than a workflow run can receive.`;
  return null;
}

const stepNames = (ids: string[]) => {
  const names = ids.map(id => id.replaceAll('_', ' '));
  return names.length > 1 ? `${names.slice(0, -1).join(', ')} and ${names.at(-1)}` : names.join('');
};

function conditionNote({ matched, ran, skipped }: z.infer<typeof conditionOutputSchema>) {
  const actions = [
    ran.length ? `ran ${stepNames(ran)}` : '',
    skipped.length ? `skipped ${stepNames(skipped)}` : '',
  ].filter(Boolean);
  const joined = actions.join(ran.length > 1 || skipped.length > 1 ? ', and ' : ' and ');
  return `Condition ${matched ? 'met' : 'not met'}${joined ? `, so it ${joined}` : ''}.`;
}

const sandboxWaitSchema = z.strictObject({ waitingForSandbox: z.literal(true) });

export function stepNote(output: unknown) {
  if (withheldOutputSchema.safeParse(output).success)
    return 'This step’s output is hidden because it uses information you cannot access.';
  const condition = conditionOutputSchema.safeParse(output);
  if (condition.success) return conditionNote(condition.data);
  if (sandboxWaitSchema.safeParse(output).success) return 'No sandbox was free when this step was ready.';
  const change = rowChangeSchema.safeParse(output);
  if (change.success)
    return `${change.data.operation === 'created' ? 'Created' : 'Updated'} row ${shortId(change.data.recordId)}, writing ${count(change.data.fieldIds.length, 'field')}.`;
  const found = foundRowsSchema.safeParse(output);
  if (!found.success) return null;
  const { rows, more } = found.data;
  if (!rows.length) return 'Found no matching rows.';
  return `Found ${count(rows.length, 'row')}${more ? ' and left out further matches' : ''}: ${rows.map(row => shortId(row.recordId)).join(', ')}.`;
}

type RunStatus = z.infer<typeof runSchema>['status'];

export const runIsLive = (status: RunStatus) => unfinishedStatuses.some(live => live === status);

export function stepStatusLabel(runStatus: RunStatus, stepStatus: 'waiting' | 'completed', declined = false) {
  if (stepStatus === 'completed') return declined ? 'Declined' : 'Completed';
  if (runIsLive(runStatus)) return 'Waiting';
  return runStatus === 'failed' ? 'Failed' : runStatus === 'cancelled' ? 'Cancelled' : 'Stopped';
}
