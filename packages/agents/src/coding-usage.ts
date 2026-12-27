import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import type { ExecutionBackend, ExecutionJob } from '@tulipfarm/execution-contract';
import { errorAttributes, log } from '@tulipfarm/observability';

export const codingUsageMarker = 'TULIPFARM_CODING_USAGE ';
export const codingCreditsExhaustedMessage =
  'This workspace is out of credits, so the coding agent did not start. Add credits in Usage, or use your own plan or API key for coding.';

const flushEveryMs = 30_000;
const flushTimeoutMs = 15_000;
const destroyTimeoutMs = 30_000;
const finalAttempts = 3;
const readBytes = 1024 * 1024;

const tokenCount = z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER);
const callSchema = z.object({
  model: z.string().max(300).nullable(),
  input: tokenCount,
  output: tokenCount,
  cacheRead: tokenCount,
  cacheWrite: tokenCount,
  cacheWrite1h: tokenCount,
  costUsd: z.number().nonnegative().max(100_000),
});
export type CodingModelCall = z.infer<typeof callSchema> & { id: string };

export type CodingMeter = {
  admit(): Promise<boolean>;
  record(calls: readonly CodingModelCall[]): Promise<void>;
};

const usageProgram = `
const fs = require('node:fs');
const { StringDecoder } = require('node:string_decoder');
const write = text => fs.writeSync(1, text);
const count = value => (Number.isSafeInteger(value) && value > 0 ? value : 0);
let model = null;
const report = usage => {
  if (!usage || typeof usage !== 'object') return;
  const cost = usage.cost && usage.cost.total;
  const call = {
    model,
    input: count(usage.input),
    output: count(usage.output),
    cacheRead: count(usage.cacheRead),
    cacheWrite: count(usage.cacheWrite),
    cacheWrite1h: count(usage.cacheWrite1h),
    costUsd: Number.isFinite(cost) && cost > 0 ? cost : 0,
  };
  if (call.input + call.output + call.cacheRead + call.cacheWrite > 0)
    write(${JSON.stringify(codingUsageMarker)} + JSON.stringify(call) + '\\n');
};
const meter = event => {
  if (event.type === 'message_end' && event.message && event.message.role === 'assistant') {
    if (typeof event.message.model === 'string') model = event.message.model.slice(0, 300);
    report(event.message.usage);
  } else if (event.type === 'compaction_end') report(event.result && event.result.usage);
};
const lines = each => {
  const decoder = new StringDecoder('utf8');
  let parts = [];
  process.stdin.on('data', chunk => {
    const pieces = decoder.write(chunk).split('\\n');
    for (let i = 0; i < pieces.length - 1; i++) {
      parts.push(pieces[i]);
      each(parts.join(''));
      parts = [];
    }
    parts.push(pieces[pieces.length - 1]);
  });
  process.stdin.on('end', () => {
    const last = parts.join('') + decoder.end();
    if (last) each(last);
  });
};
const parse = line => {
  try {
    const event = JSON.parse(line);
    return event && typeof event === 'object' ? event : null;
  } catch {
    return null;
  }
};
`;

export const piLogMeter = `${usageProgram}
const file = fs.openSync(process.argv[1], 'w');
process.stdin.on('data', chunk => {
  for (let at = 0; at < chunk.length; ) at += fs.writeSync(file, chunk, at);
});
lines(line => {
  if (!line.includes('"message_end"') && !line.includes('"compaction_end"')) return;
  const event = parse(line);
  if (event) meter(event);
});
`;

export const piStreamMeter = `${usageProgram}
const longestDelta = 2000;
let kind = null;
let text = '';
const send = event => write(JSON.stringify(event) + '\\n');
const flush = () => {
  if (text) send({ type: 'message_update', assistantMessageEvent: { type: kind, delta: text } });
  text = '';
};
lines(line => {
  if (!line.trim()) return;
  const event = parse(line);
  if (!event) {
    flush();
    write(line + '\\n');
    return;
  }
  const update = event.type === 'message_update' && event.assistantMessageEvent;
  if (update) {
    if ((update.type !== 'text_delta' && update.type !== 'thinking_delta') || typeof update.delta !== 'string') return;
    if (kind !== update.type) flush();
    kind = update.type;
    text += update.delta;
    if (text.length >= longestDelta) flush();
    return;
  }
  flush();
  meter(event);
  if (event.type === 'tool_execution_start') send({ type: event.type, toolName: event.toolName });
  else if (event.type === 'tool_execution_end')
    send({ type: event.type, toolName: event.toolName, isError: event.isError === true });
  else if (event.type === 'compaction_end') send({ type: event.type, result: { usage: event.result && event.result.usage } });
  else if (event.type === 'message_end' && event.message && event.message.role === 'assistant') {
    const { role, model, usage, stopReason, errorMessage } = event.message;
    send({
      type: event.type,
      message: { role, model, usage, stopReason, ...(errorMessage ? { errorMessage: String(errorMessage).slice(0, 2000) } : {}) },
    });
  }
});
process.stdin.on('end', flush);
`;

function parseUsageLine(line: string): z.infer<typeof callSchema> | null {
  if (!line.startsWith(codingUsageMarker)) return null;
  try {
    return callSchema.safeParse(JSON.parse(line.slice(codingUsageMarker.length))).data ?? null;
  } catch {
    return null;
  }
}

function jobMeter(backend: ExecutionBackend, job: ExecutionJob, meter: CodingMeter) {
  let after = 0;
  let count = 0;
  let rest = Buffer.alloc(0);
  let pending: CodingModelCall[] = [];
  const add = (data: Buffer) => {
    const bytes = Buffer.concat([rest, data]);
    const end = bytes.lastIndexOf(10);
    rest = Buffer.from(bytes.subarray(end + 1));
    if (end < 0) return;
    for (const line of bytes.subarray(0, end).toString('utf8').split('\n')) {
      const call = parseUsageLine(line);
      if (call) pending.push({ ...call, id: `coding:${job.jobId}:${count++}` });
    }
  };
  async function read(signal: AbortSignal) {
    for (;;) {
      let seen = false;
      for await (const event of backend.readOutput({ ...job, after, maximumBytes: readBytes }, { signal })) {
        if (event.sequence <= after) continue;
        after = event.sequence;
        if (event.kind === 'end') return;
        seen = true;
        if (event.kind === 'chunk' && event.stream === 'stdout') add(Buffer.from(event.data, 'base64'));
      }
      if (!seen) return;
    }
  }
  async function flushOnce() {
    let failure: unknown;
    try {
      await read(AbortSignal.timeout(flushTimeoutMs));
    } catch (error) {
      failure = error;
    }
    if (pending.length) {
      await meter.record(pending);
      pending = [];
    }
    if (failure) throw failure;
  }
  let last: Promise<void> = Promise.resolve();
  return {
    pending: () => pending.length,
    flush() {
      last = last.catch(() => undefined).then(flushOnce);
      return last;
    },
  };
}

export function meteredBackend(backend: ExecutionBackend, meter: CodingMeter | null): ExecutionBackend {
  if (!meter) return backend;
  let current: ReturnType<typeof jobMeter> | null = null;
  let currentJob = '';
  let flushedAt = 0;
  const report = (error: unknown, final: boolean) =>
    log(final ? 'error' : 'warn', 'activity', 'call_failed', {
      ...errorAttributes(error),
      operation: 'coding.model-usage',
      outcome: final ? 'uncharged' : 'retrying',
      'coding.pending_calls': current?.pending() ?? 0,
    });
  return {
    ...backend,
    async startJob(input, options) {
      const { areaId, allocationId, generation, jobId } = input;
      current = jobMeter(backend, { areaId, allocationId, generation, jobId }, meter);
      currentJob = jobId;
      flushedAt = Date.now();
      return backend.startJob(input, options);
    },
    async inspectJob(input, options) {
      const state = await backend.inspectJob(input, options);
      if (state.state !== 'outcome-unknown' && currentJob !== input.jobId) {
        const { areaId, allocationId, generation, jobId } = input;
        current = jobMeter(backend, { areaId, allocationId, generation, jobId }, meter);
        currentJob = jobId;
      }
      if (current && Date.now() - flushedAt >= flushEveryMs) {
        await current.flush().catch(error => report(error, false));
        flushedAt = Date.now();
      }
      return state;
    },
    async destroy(input, options) {
      try {
        for (let attempt = 1; current; attempt++) {
          try {
            await current.flush();
            break;
          } catch (error) {
            const final = attempt >= finalAttempts || options.signal.aborted;
            report(error, final);
            if (final) break;
            await delay(500 * attempt);
          }
        }
      } finally {
        current = null;
      }
      return backend.destroy(
        input,
        options.signal.aborted ? { signal: AbortSignal.timeout(destroyTimeoutMs) } : options,
      );
    },
  };
}
