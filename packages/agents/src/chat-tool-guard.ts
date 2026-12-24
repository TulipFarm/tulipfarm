import { createHash } from 'node:crypto';
import { enrollmentRepair } from '@tulipfarm/conversations/tool-recovery';
import { z } from 'zod';
import { canonicalJson } from '@tulipfarm/tables/canonical';
import { createApiCallGuard } from './api-call-guard.ts';
import { frameworkCallSchema, readOnlyCall, type FrameworkCall } from './tools.ts';

const repeatableTools = new Set<string>(['tables.import.file']);
// eslint-disable-next-line tulipfarm/product-copy -- A tool name, not user-facing copy.
const rerunAfterWrite = new Set<string>(['apps.preview.build']);
const repeatable = (call: { tool: string; method?: unknown; action?: unknown; importSelection?: unknown }) =>
  repeatableTools.has(call.tool) || readOnlyCall(call);
const failedOutput = (output: string) => {
  try {
    const value: unknown = JSON.parse(output.slice(output.indexOf('{')));
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const { error, status } = value as { error?: unknown; status?: unknown };
    return (typeof error === 'string' && error !== 'approval-pending') || status === 'failed';
  } catch {
    return false;
  }
};
const fingerprint = (value: unknown) => createHash('sha256').update(canonicalJson(value)).digest('hex');

export function createChatToolGuard(
  priorCalls: readonly unknown[] = [],
  priorResults: readonly { call: unknown; output: unknown }[] = [],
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
  for (const [index, value] of priorCalls.entries()) {
    if (index === repairIndex) continue;
    const call = z.object({ tool: z.string() }).passthrough().parse(value);
    if (!repeatable(call)) wrote(call);
  }
  const reads = new Set<string>();
  const api = createApiCallGuard(priorCalls, priorResults);
  const writeFailures = new Map<string, number>();
  const failedWrite = (call: { tool: string; method?: unknown }, output: string) => {
    if (repeatable(call) || !failedOutput(output)) return false;
    if (!rerunAfterWrite.has(call.tool)) writeFailures.set(call.tool, (writeFailures.get(call.tool) ?? 0) + 1);
    return true;
  };
  for (const { call, output } of priorResults) {
    const parsed = z.object({ tool: z.string() }).passthrough().safeParse(call);
    if (parsed.success && parsed.data.tool !== 'api.request')
      failedWrite(parsed.data, typeof output === 'string' ? output : JSON.stringify(output ?? null));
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
        return;
      }
      if (!repeatable(call)) {
        wrote(call);
        reads.clear();
        idleRounds = 0;
      } else {
        const key = fingerprint([call, output]);
        if (!reads.has(key)) idleRounds = 0;
        reads.add(key);
      }
    },
  };
}
