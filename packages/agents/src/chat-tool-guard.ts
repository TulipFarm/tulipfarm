import { createHash } from 'node:crypto';
import { enrollmentRepair, unclaimedStepError } from '@tulipfarm/conversations/tool-recovery';
import { z } from 'zod';
import { toolOutcomeStatus } from '@tulipfarm/conversations/tool-activity';
import { canonicalJson } from '@tulipfarm/tables/canonical';
import { createApiCallGuard } from './api-call-guard.ts';
import { frameworkCallSchema, readOnlyCall, type FrameworkCall } from './tools.ts';

const repeatedReadBytes = 1024 * 1024;
const repeatableTools = new Set<string>(['tables.import.file']);
// eslint-disable-next-line tulipfarm/product-copy -- A tool name, not user-facing copy.
const rerunAfterWrite = new Set<string>(['apps.preview.build']);
const repeatable = (call: { tool: string; method?: unknown; action?: unknown; importSelection?: unknown }) =>
  repeatableTools.has(call.tool) || readOnlyCall(call);
const outputFields = z
  .looseObject({ error: z.unknown(), status: z.unknown(), executed: z.unknown(), attemptId: z.unknown() })
  .partial();
const parseOutput = (output: string) => {
  try {
    return outputFields.safeParse(JSON.parse(output.slice(output.indexOf('{')))).data;
  } catch {
    return undefined;
  }
};
const skippedOutput = (output: string) => parseOutput(output)?.executed === false;
const unclaimedOutput = (output: string) => parseOutput(output)?.error === unclaimedStepError;
const claimedStep = (call: { tool: string }, output: string) =>
  call.tool === 'plans.claim' && typeof parseOutput(output)?.attemptId === 'string';
const failedOutput = (output: string) => {
  const { error, status } = parseOutput(output) ?? {};
  return (typeof error === 'string' && error !== 'approval-pending') || status === 'failed';
};
const outputText = (output: unknown) => (typeof output === 'string' ? output : JSON.stringify(output ?? null));
const fingerprint = (value: unknown) => createHash('sha256').update(canonicalJson(value)).digest('hex');

export function createChatToolGuard(
  priorCalls: readonly unknown[] = [],
  priorResults: readonly { call: unknown; output: unknown; beforeRetry?: boolean | undefined }[] = [],
) {
  const writes = new Set<string>();
  const index = priorResults.length === priorCalls.length ? enrollmentRepair(priorResults) : -1;
  const repairIndex =
    index >= 0 &&
    fingerprint(priorCalls[index]) === fingerprint(priorResults[index]?.call) &&
    fingerprint(priorCalls[index + 1]) === fingerprint(priorResults[index + 1]?.call)
      ? index
      : -1;
  const wrote = (call: { tool: string }) => {
    if (!rerunAfterWrite.has(call.tool)) for (const tool of rerunAfterWrite) writes.delete(fingerprint({ tool }));
    writes.add(fingerprint(call));
  };
  const skipped: string[] = [];
  const unclaimed = new Set<string>();
  for (const { call, output } of priorResults) {
    const text = outputText(output);
    const parsed = z.looseObject({ tool: z.string() }).safeParse(call).data;
    if (skippedOutput(text)) skipped.push(fingerprint(call));
    else if (unclaimedOutput(text)) unclaimed.add(fingerprint(call));
    else if (parsed && claimedStep(parsed, text)) {
      skipped.push(...unclaimed);
      unclaimed.clear();
    }
  }
  for (const [index, value] of priorCalls.entries()) {
    if (index === repairIndex) continue;
    const call = z.object({ tool: z.string() }).passthrough().parse(value);
    if (repeatable(call)) continue;
    const skip = skipped.indexOf(fingerprint(call));
    if (skip < 0) wrote(call);
    else skipped.splice(skip, 1);
  }
  const reads = new Set<string>();
  const answered = new Set<string>();
  let repeatedBytes = 0;
  const readAgain = (call: { tool: string }, output: string) => {
    const key = fingerprint(call);
    if (!answered.has(key)) {
      answered.add(key);
      return false;
    }
    repeatedBytes += Buffer.byteLength(output);
    return repeatedBytes > repeatedReadBytes;
  };
  const forgetReads = () => {
    answered.clear();
    repeatedBytes = 0;
  };
  const api = createApiCallGuard(priorCalls, priorResults);
  const writeFailures = new Map<string, number>();
  const failedWrite = (call: { tool: string; method?: unknown }, output: string) => {
    if (repeatable(call) || !failedOutput(output)) return false;
    if (!unclaimedOutput(output) && !rerunAfterWrite.has(call.tool))
      writeFailures.set(call.tool, (writeFailures.get(call.tool) ?? 0) + 1);
    return true;
  };
  const settledWrite = (call: { tool: string; method?: unknown }, output: string) => {
    if (!repeatable(call) && toolOutcomeStatus(parseOutput(output), call.tool) === 'completed')
      writeFailures.delete(call.tool);
  };
  for (const { call, output, beforeRetry } of priorResults) {
    const parsed = z.object({ tool: z.string() }).passthrough().safeParse(call);
    if (beforeRetry || !parsed.success || parsed.data.tool === 'api.request') continue;
    const text = outputText(output);
    if (skippedOutput(text) || failedWrite(parsed.data, text)) continue;
    settledWrite(parsed.data, text);
    if (repeatable(parsed.data)) readAgain(parsed.data, text);
    else forgetReads();
  }
  let idleRounds = 0;
  return {
    enrollmentDraft() {
      if (repairIndex < 0) return;
      const call = frameworkCallSchema.safeParse(priorCalls[repairIndex]).data;
      if (call?.tool === 'agents.draft' && !writes.has(fingerprint(call))) return call;
    },
    get writeFailuresSpent() {
      return [...writeFailures.values()].some(count => count >= 2);
    },
    get apiLimitReached() {
      return api.limitReached;
    },
    get apiFailuresSpent() {
      return api.failuresSpent;
    },
    get apiStoppingReply() {
      return api.stoppingReply;
    },
    refused(call: FrameworkCall) {
      return api.refused(call);
    },
    get stalled() {
      return idleRounds >= 3;
    },
    round() {
      idleRounds++;
    },
    progress() {
      idleRounds = 0;
    },
    duplicate(call: FrameworkCall) {
      return api.refused(call) || (!repeatable(call) && writes.has(fingerprint(call)));
    },
    record(call: FrameworkCall, output: string) {
      if (call.tool !== 'api.request' && skippedOutput(output)) return;
      let failed = false;
      if (call.tool === 'api.request')
        try {
          failed = api.record(call, JSON.parse(output.slice(output.indexOf('{'))));
        } catch {
          api.record(call, undefined);
        }
      if (failed) {
        if (!repeatable(call)) writes.add(fingerprint(call));
        return;
      }
      if (failedWrite(call, output)) {
        writes.add(fingerprint(call));
        if (unclaimedOutput(output)) unclaimed.add(fingerprint(call));
        return;
      }
      if (!repeatable(call)) {
        settledWrite(call, output);
        wrote(call);
        if (claimedStep(call, output)) {
          for (const refused of unclaimed) writes.delete(refused);
          unclaimed.clear();
        }
        reads.clear();
        forgetReads();
        idleRounds = 0;
      } else {
        const key = fingerprint([call, output]);
        const wasteful = readAgain(call, output);
        if (!wasteful && !reads.has(key)) idleRounds = 0;
        reads.add(key);
      }
    },
  };
}
