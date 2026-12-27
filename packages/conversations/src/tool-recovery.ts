import { createHash } from 'node:crypto';
import { toolFailure, type ToolErrorCategory } from '@tulipfarm/access';
import { z } from 'zod';

import type { ConversationPlanning } from './runtime-helpers.ts';
import { readOnlyTool } from './tool-errors.ts';
import { toolOutcomeStatus } from './tool-activity.ts';

export const enrollmentPrompt = "Which team should provide the agent's table access?";
const blockedEnrollment = z.object({
  call: z.object({
    tool: z.literal('agents.draft'),
    input: z.object({ setup: z.object({ enrollment: z.tuple([z.string()]) }) }),
  }),
  output: z.object({
    error: z.literal('agent-table-access-unavailable'),
    repairable: z.literal(true),
    details: z.object({
      reason: z.literal('enrolled-team-grant-incompatible'),
      compatibleTeams: z.array(z.object({ id: z.string() })).min(2),
    }),
  }),
});
const enrollmentAnswer = z.object({
  call: z.object({
    tool: z.literal('present.choice'),
    prompt: z.literal(enrollmentPrompt),
    choices: z.array(z.object({ id: z.string(), label: z.string() })),
  }),
  output: z.object({
    status: z.literal('answered'),
    answer: z.object({ kind: z.literal('choices'), choiceIds: z.tuple([z.string()]) }),
  }),
});

export function enrollmentRepair(results: readonly { call: unknown; output: unknown }[]) {
  const response = enrollmentAnswer.safeParse(results.at(-1)).data;
  if (!response) return -1;
  const blocked = blockedEnrollment.safeParse(results.at(-2)).data;
  if (!blocked) return -1;
  const [team] = response.output.answer.choiceIds;
  const index = results.length - 2;
  const key = identity('agents.draft', results[index]?.call);
  if (
    team !== blocked.call.input.setup.enrollment[0] ||
    response.call.choices.filter(option => option.id === team).length !== 1 ||
    !blocked.output.details.compatibleTeams.some(option => option.id === team) ||
    results.slice(0, index).some(entry => identity('agents.draft', entry.call) === key)
  )
    return -1;
  return index;
}

const outcome = z.object({
  rolledBack: z.boolean().optional(),
  result: z.object({
    error: z.string().optional(),
    status: z.string().optional(),
    priorReviewClosed: z.boolean().optional(),
    category: z.enum(['Denied', 'NotFound', 'Validation', 'Conflict', 'Retryable']).optional(),
    details: z.object({ reason: z.string().optional() }).optional(),
  }),
});

function identity(name: string, call: unknown) {
  const json = JSON.stringify([name, call], (_, value: unknown) =>
    value && typeof value === 'object' && !Array.isArray(value)
      ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      : value,
  );
  return createHash('sha256').update(json).digest('hex');
}

const claimedStep = z.object({ result: z.object({ attemptId: z.string() }) });
export const unclaimedStepError = 'plan-claim-required';

type Stop = ToolErrorCategory | 'recorded' | 'unknown' | 'ambiguous' | 'failed' | 'refreshed';

function stopped(reason: Stop) {
  const guidance = recoveryGuidance(reason);
  return {
    status: 'skipped',
    executed: false,
    message: 'This request did not run. There is no new result.',
    instruction: `Do not count skipped requests as lookups, retries or actions. Report only what actually ran, even if asked to repeat it. Explain the outcome in plain language without internal names, identifiers or error codes. ${guidance.instruction}`,
    error: guidance.error,
    ...('category' in guidance ? { category: guidance.category, repairable: guidance.repairable } : {}),
    retryable: false,
  };
}

function recoveryGuidance(reason: Stop) {
  if (reason === 'refreshed')
    return {
      error: 'refresh-limit',
      instruction:
        'Current state was already requested. Revalidate the corrected inputs and version guards before one new submission for review. If still unresolved, stop and explain the blocker.',
    };
  if (reason === 'recorded' || reason === 'unknown')
    return {
      error: reason === 'recorded' ? 'operation-recorded' : 'outcome-unconfirmed',
      instruction:
        'Do not repeat this action or claim success. Check the original receipt, review or saved state. If the outcome cannot be verified, explain the uncertainty and stop.',
    };
  if (reason === 'failed')
    return {
      error: 'tool-failed',
      instruction: 'Stop this step. Do not repeat it or infer missing permissions or success.',
    };
  const failure = toolFailure(
    reason === 'ambiguous' ? 'NotFound' : reason,
    reason === 'ambiguous' ? 'table-ambiguous' : 'repeated-tool-failure',
  );
  return {
    ...failure,
    retryable: false,
    instruction:
      reason === 'ambiguous'
        ? 'Ask which visible table the person meant. Do not create another table or write anything.'
        : reason === 'Retryable'
          ? 'The retry budget is exhausted. Stop and explain that the step is temporarily unavailable.'
          : reason === 'NotFound'
            ? 'The earlier lookup found no match in the visible results. Do not claim workspace-wide absence or infer missing permissions. Use authorized discovery or ask for clarification; do not repeat the same lookup.'
            : `Do not repeat this call with the same inputs. ${failure.instruction}`,
  };
}

export function readsOnly(readOnlyCall: ConversationPlanning['readOnlyCall'], tool: string, call: unknown) {
  return (
    readOnlyCall?.({
      tool,
      method: call && typeof call === 'object' && 'method' in call ? call.method : undefined,
    }) ?? readOnlyTool(tool)
  );
}

export function turnToolRecovery(readOnlyCall?: ConversationPlanning['readOnlyCall']) {
  const effect = (tool: string, call: unknown) => !readsOnly(readOnlyCall, tool, call);
  const stops = new Map<string, Stop>();
  const unclaimed = new Set<string>();
  const receiptOnly = new Map<string, Stop>();
  const pending = new Map<string, Promise<void>>();
  let uncertain = false;
  const repairs = new Map<string, number>();
  const refreshed = new Set<string>();
  const refreshTools = new Set<string>();

  function restore(name: string, status: string, call: unknown, output: unknown) {
    if (output != null && status !== 'running') return remember(name, call, output);
    if (!effect(name, call)) return;
    if (status === 'running') {
      uncertain = true;
      return;
    }
    if (status === 'failed') {
      receiptOnly.set(name, 'unknown');
      return;
    }
    const reason = status === 'completed' ? 'recorded' : 'Denied';
    if (call == null) receiptOnly.set(name, reason);
    else stops.set(identity(name, call), reason);
  }

  function remember(name: string, call: unknown, output: unknown, external = false) {
    const key = identity(name, call);
    const parsed = outcome.safeParse(output).data;
    const result = parsed?.result;
    const code = result?.error;
    const raw = output && typeof output === 'object' && 'result' in output ? output.result : output;
    if (
      effect(name, call) &&
      (output == null ||
        toolOutcomeStatus(raw, name) === 'unknown' ||
        ((external || (call !== undefined && !parsed?.rolledBack)) &&
          (result?.category === 'Retryable' || code === 'tool-failed' || code === 'internal-error')) ||
        result?.status === 'outcome-unconfirmed' ||
        code === 'outcome-unconfirmed' ||
        code === 'outcome-unknown' ||
        code === 'execution-outcome-unknown' ||
        code === 'unknown')
    ) {
      if (call === undefined) receiptOnly.set(name, 'unknown');
      else uncertain = true;
      return;
    }
    if (call === undefined) return;
    if (code === 'review-unavailable' && result?.priorReviewClosed && name.startsWith('rows.')) return;
    if (code === 'table-still-applying' || code === 'table-not-ready' || code === 'table-maintenance') return;
    if (code === unclaimedStepError) {
      stops.set(key, 'Conflict');
      unclaimed.add(key);
      return;
    }
    if (name === 'plans.claim' && claimedStep.safeParse(output).success) {
      for (const refused of unclaimed) stops.delete(refused);
      unclaimed.clear();
    }
    if (refreshTools.has(name)) refreshed.add(key);
    if (code === 'table-ambiguous') stops.set(key, 'ambiguous');
    else if (code === 'table-not-found') stops.set(key, 'NotFound');
    else if (result?.details?.reason === 'requester-access-denied' || result?.category === 'Denied')
      stops.set(key, 'Denied');
    else if (
      result?.category === 'Validation' ||
      result?.category === 'Conflict' ||
      (code &&
        [
          'draft-stale',
          'stale-revision',
          'stale-generation',
          'stale-record',
          'record-conflict',
          'invalid-arguments',
          'invalid-values',
        ].includes(code))
    ) {
      const category = result?.category === 'Validation' || code?.startsWith('invalid-') ? 'Validation' : 'Conflict';
      stops.set(key, category);
      if (effect(name, call)) {
        repairs.set(name, (repairs.get(name) ?? 0) + 1);
        const reads =
          name === 'agents.draft'
            ? ['agents.context', 'agents.read']
            : name === 'workflows.draft'
              ? ['workflows.list', 'workflows.read']
              : ['schema.inspect', 'tables.definitions', 'rows.get', 'rows.list'];
        for (const read of reads) refreshTools.add(read);
      }
    } else if (result?.category) stops.set(key, result.category);
    else if (code) stops.set(key, 'failed');
    else if (effect(name, call)) {
      stops.set(key, 'recorded');
      repairs.delete(name);
      refreshed.clear();
      refreshTools.clear();
    }
  }

  async function run(
    name: string,
    external: boolean,
    call: unknown,
    execute: (stop?: ReturnType<typeof stopped>) => Promise<unknown>,
  ) {
    const write = effect(name, call);
    const key = identity(name, call);
    const lane = write ? 'effect' : key;
    const previous = pending.get(lane);
    let resolve!: () => void;
    const promise = new Promise<void>(done => {
      resolve = done;
    });
    pending.set(lane, promise);
    try {
      await previous;
      const reason =
        write && uncertain
          ? 'unknown'
          : ((write ? receiptOnly.get(name) : undefined) ??
            (call === undefined
              ? undefined
              : (stops.get(key) ??
                (refreshed.has(key) ? 'refreshed' : (repairs.get(name) ?? 0) >= 2 ? 'failed' : undefined))));
      if (reason) return await execute(stopped(reason));
      try {
        const output = await execute();
        remember(name, call, output, external);
        return output;
      } catch (error) {
        if (write) uncertain = true;
        throw error;
      }
    } finally {
      resolve();
      if (pending.get(lane) === promise) pending.delete(lane);
    }
  }
  return { restore, run };
}
