import { createHash, randomUUID } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import {
  followExecutionJob as followJob,
  prepareExecutionAllocation as prepareAllocation,
  resolveExecutionProfileForMemory as profileForMemory,
  runExecutionJob as runJob,
  type ExecutionAllocation as Allocation,
  type ExecutionBackend,
  type ExecutionCacheMount,
  type ExecutionCommand,
  type ExecutionFile,
  type ExecutionJobOutput,
  type ExecutionSecret,
  type RunnableExecutionConfiguration as RunnableConfiguration,
} from '@tulipfarm/execution-contract';
import { observeChatDetail } from '@tulipfarm/observability';

export type ChatExecutionLanguage = 'python' | 'javascript' | 'typescript' | 'bash';
export type ChatExecutionResult = ExecutionJobOutput;
export type ChatExecutionOutput =
  | { path: string; bytes: Uint8Array }
  | { path: string; error: 'missing' | 'not-a-file' | 'unchanged' | 'too-large' | 'unreadable' | 'not-run' };
export type ChatExecution = (
  input: {
    workspaceId: string;
    conversationId: string;
    language: ChatExecutionLanguage;
    code: string;
    outputs?: readonly string[];
    fresh?: boolean;
    stage?: (write: (path: string, bytes: Uint8Array) => Promise<void>) => Promise<boolean>;
    save?: (output: ChatExecutionOutput) => Promise<void>;
  },
  signal?: AbortSignal,
) => Promise<ChatExecutionResult | undefined>;

const commands: Record<ChatExecutionLanguage, (code: string) => ExecutionCommand> = {
  python: code => ({ program: 'python3', args: ['-c', code] }),
  javascript: code => ({ program: 'node', args: ['-e', code] }),
  typescript: code => ({ program: 'node', args: ['--input-type=module-typescript', '-e', code] }),
  bash: code => ({ program: 'bash', args: ['-c', code] }),
};
const chatOutputLimit = 65536;
const slack = 120000;
export const chatProfileId = 'computer';
export const chatJobMs = 5 * 60 * 1000;
export const chatMachineMs = 4 * 60 * 60 * 1000;
export const chatIdleSeconds = 30 * 60;
export const chatFileBytes = 10 * 1024 * 1024;
export const chatRunBytes = 200 * 1024 * 1024;
const stopMs = 15000;
const startMs = 60000;
const reattachMs = 10 * 60 * 1000;
const lookupAttempts = 5;

export type IsolatedResume = {
  key: string;
  attempt: number;
  onEnd(cleanup: () => Promise<void>): void;
};

export async function runIsolated(
  backend: ExecutionBackend,
  configuration: RunnableConfiguration,
  input: {
    workspaceId: string;
    areaId: string;
    command: ExecutionCommand;
    timeoutMs?: number;
    limitMs?: number;
    template?: string;
    profileId?: string;
    memoryMiB?: number;
    cpuMillis?: number;
    secrets?: readonly ExecutionSecret[];
    env?: Readonly<Record<string, string>>;
    cache?: ExecutionCacheMount;
    snapshotTemplate?: string;
    outputBytes?: number;
    resume?: IsolatedResume | undefined;
    onStdout?: (data: Buffer) => Promise<void>;
  },
  outer?: AbortSignal,
): Promise<ChatExecutionResult> {
  const { policy } = configuration;
  const defaultProfile = profileForMemory(configuration, {
    profileId: input.profileId,
    memoryMiB: input.memoryMiB,
    cpuMillis: input.cpuMillis,
  });
  const profile = input.template ? { ...defaultProfile, template: input.template } : defaultProfile;
  const timeout = Math.min(input.limitMs ?? policy.limits.jobTimeoutSeconds * 1000, input.timeoutMs ?? Infinity);
  const margin = input.timeoutMs === undefined && input.limitMs === undefined ? slack : Math.min(slack, 5000);
  const signal = AbortSignal.any([AbortSignal.timeout(timeout + margin), ...(outer ? [outer] : [])]);
  const resume = backend.descriptor?.capabilities.reconnect ? input.resume : undefined;
  const outputLimit = input.outputBytes ?? chatOutputLimit;
  const jobOf = (attempt: number) => ({
    areaId: input.areaId,
    allocationId: resume ? stableExecutionId(`isolated-machine-v1:${resume.key}:${attempt}`) : randomUUID(),
    generation: 1,
    jobId: resume ? stableExecutionId(`isolated-job-v1:${resume.key}:${attempt}`) : randomUUID(),
  });
  const job = jobOf(resume?.attempt ?? 1);
  const earlierJobs = Array.from({ length: (resume?.attempt ?? 1) - 1 }, (_, index) => jobOf(index + 1)).reverse();
  const machines = new Set([job, ...earlierJobs]);
  const cleanup = async () => {
    for (const machine of machines)
      await backend.destroy(allocationOf(machine), { signal: AbortSignal.timeout(60000) }).catch(() => undefined);
  };
  resume?.onEnd(cleanup);
  try {
    for (const earlier of earlierJobs) {
      const found = await lookup(async () => {
        const machine = await backend.inspect(allocationOf(earlier), { signal });
        if (machine.state === 'absent') return null;
        return machine.state === 'ready'
          ? backend.inspectJob(earlier, { signal })
          : { state: 'outcome-unknown' as const };
      }, signal);
      if (found && found.state !== 'outcome-unknown')
        return await followJob(backend, earlier, found, outputLimit, signal, input.onStdout);
      if (found) await backend.destroy(allocationOf(earlier), { signal });
      machines.delete(earlier);
    }
    const state = await prepareAllocation(
      backend,
      configuration,
      allocationOf(job),
      {
        workspaceId: input.workspaceId,
        profile,
        deadline: new Date(Date.now() + timeout + (resume ? reattachMs : margin)).toISOString(),
        secrets: input.secrets,
        env: input.env,
        cache: input.cache,
        snapshotTemplate: input.snapshotTemplate,
      },
      signal,
    );
    if (state !== 'ready') throw new Error(`execution-allocation-${state}`);
    if (!resume) return await runJob(backend, job, input.command, timeout, outputLimit, signal, input.onStdout);
    signal.throwIfAborted();
    const started = await backend.startJob(
      { ...job, command: input.command, deadline: new Date(Date.now() + timeout).toISOString() },
      { signal: AbortSignal.timeout(startMs) },
    );
    return await followJob(backend, job, started, outputLimit, signal, input.onStdout);
  } finally {
    if (!resume) await cleanup();
  }
}

const allocationOf = ({ areaId, allocationId, generation }: Allocation): Allocation => ({
  areaId,
  allocationId,
  generation,
});

async function lookup<T>(read: () => Promise<T>, signal: AbortSignal): Promise<T> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await read();
    } catch (error) {
      if (signal.aborted || attempt >= lookupAttempts) throw error;
      await delay(1000 * attempt, undefined, { signal });
    }
  }
}

export function chatAllocationId(workspaceId: string, conversationId: string) {
  return stableExecutionId(`chat-machine-v2:${workspaceId}:${conversationId}`);
}

export function stableExecutionId(value: string) {
  const hash = createHash('sha256').update(value).digest();
  hash.writeUInt8((hash.readUInt8(6) & 0x0f) | 0x40, 6);
  hash.writeUInt8((hash.readUInt8(8) & 0x3f) | 0x80, 8);
  const hex = hash.subarray(0, 16).toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

async function* once(bytes: Uint8Array) {
  yield bytes;
}

const checkOutputs = `m=\${TMPDIR:-/tmp}/.tulipfarm-run-$1; max=$2; shift 2
for p in "$@"; do
  p=./$p
  if [ -L "$p" ]; then echo not-a-file
  elif [ ! -e "$p" ]; then echo missing
  elif [ ! -f "$p" ]; then echo not-a-file
  elif [ -z "$(find "$p" -maxdepth 0 -cnewer "$m" 2>/dev/null)" ]; then echo unchanged
  else
    s=$(stat -c %s -- "$p")
    if [ "$s" -gt "$max" ]; then echo too-large; else echo "ok $s $(sha256sum -- "$p" | cut -c1-64)"; fi
  fi
done
rm -f -- "$m"`;
const checkedSchema = /^(?:ok (\d+) ([a-f0-9]{64})|(missing|not-a-file|unchanged|too-large))$/;

export function createChatExecution(
  backend: ExecutionBackend,
  configuration: RunnableConfiguration,
  options?: {
    readonly resolveMemoryMiB?: (workspaceId: string) => Promise<number | undefined>;
    readonly resolveCpuMillis?: (workspaceId: string) => Promise<number | undefined>;
  },
): ChatExecution {
  const preparing = new Map<string, Promise<void>>();
  async function ready(allocation: Allocation, workspaceId: string, fresh: boolean, signal: AbortSignal) {
    if (fresh) await backend.destroy(allocation, { signal });
    const [memoryMiB, cpuMillis] = await Promise.all([
      options?.resolveMemoryMiB?.(workspaceId),
      options?.resolveCpuMillis?.(workspaceId),
    ]);
    const profile = profileForMemory(configuration, { profileId: chatProfileId, memoryMiB, cpuMillis });
    const prepare = () =>
      prepareAllocation(
        backend,
        configuration,
        allocation,
        {
          workspaceId,
          profile,
          deadline: new Date(Date.now() + chatMachineMs).toISOString(),
          idleSeconds: chatIdleSeconds,
        },
        signal,
      );
    let state = await prepare();
    if (state !== 'ready') {
      await backend.destroy(allocation, { signal });
      state = await prepare();
    }
    if (state !== 'ready') throw new Error(`execution-allocation-${state}`);
  }
  async function job(
    allocation: Allocation,
    command: ExecutionCommand,
    timeout: number,
    signal: AbortSignal,
    jobId: string = randomUUID(),
  ) {
    const running = { ...allocation, jobId };
    try {
      return await runJob(backend, running, command, timeout, chatOutputLimit, signal);
    } catch (error) {
      if (signal.aborted) {
        const stopped = await backend
          .stopJob(running, { signal: AbortSignal.timeout(stopMs) })
          .then(state => ['completed', 'cancelled', 'timed-out'].includes(state.state))
          .catch(() => false);
        if (!stopped) await backend.destroy(allocation, { signal: AbortSignal.timeout(60000) }).catch(() => undefined);
      }
      throw error;
    }
  }
  async function read(allocation: Allocation, file: ExecutionFile, signal: AbortSignal): Promise<ChatExecutionOutput> {
    const parts: Uint8Array[] = [];
    let size = 0;
    try {
      for await (const part of backend.readFile({ ...allocation, file }, { signal })) {
        size += part.byteLength;
        if (size > file.size) return { path: file.path, error: 'unreadable' };
        parts.push(part);
      }
    } catch (error) {
      if (signal.aborted) throw error;
      return { path: file.path, error: 'unreadable' };
    }
    const bytes = Buffer.concat(parts);
    if (bytes.byteLength !== file.size || createHash('sha256').update(bytes).digest('hex') !== file.sha256)
      return { path: file.path, error: 'unreadable' };
    return { path: file.path, bytes };
  }
  return async ({ workspaceId, conversationId, language, code, outputs = [], fresh = false, stage, save }, outer) => {
    const signal = AbortSignal.any([AbortSignal.timeout(chatJobMs + slack), ...(outer ? [outer] : [])]);
    const machine = `${workspaceId}:${conversationId}`;
    const allocation = {
      areaId: conversationId,
      allocationId: chatAllocationId(workspaceId, conversationId),
      generation: 1,
    };
    const prepared = (preparing.get(machine) ?? Promise.resolve()).then(() =>
      ready(allocation, workspaceId, fresh, signal),
    );
    const settled = prepared.then(
      () => undefined,
      () => undefined,
    );
    preparing.set(machine, settled);
    try {
      await observeChatDetail('sandbox-prepare', () => prepared);
    } finally {
      if (preparing.get(machine) === settled) preparing.delete(machine);
    }
    const staged: string[] = [];
    const write = (path: string, bytes: Uint8Array) => {
      staged.push(path);
      return backend.writeFile(
        {
          ...allocation,
          file: {
            path,
            size: bytes.byteLength,
            sha256: createHash('sha256').update(bytes).digest('hex'),
            executable: false,
          },
          bytes: once(bytes),
        },
        { signal },
      );
    };
    const destroy = () =>
      backend.destroy(allocation, { signal: AbortSignal.timeout(60000) }).then(
        () => undefined,
        () => undefined,
      );
    const unstage = async () => {
      if (!staged.length) return;
      const removed = await runJob(
        backend,
        { ...allocation, jobId: randomUUID() },
        { program: 'rm', args: ['-f', '--', ...staged] },
        60000,
        chatOutputLimit,
        AbortSignal.timeout(60000 + slack),
      ).catch(() => undefined);
      if (removed?.state !== 'completed' || removed.exitCode !== 0) await destroy();
    };
    try {
      if (stage && !(await observeChatDetail('sandbox-inputs', () => stage(write)))) {
        await unstage();
        return undefined;
      }
    } catch (error) {
      await unstage();
      throw error;
    }
    try {
      return await execute();
    } catch (error) {
      if (staged.length) await destroy();
      throw error;
    }
    async function execute() {
      const jobId = randomUUID();
      const command = commands[language](code);
      const marked = outputs.length && save;
      const result = await observeChatDetail('sandbox-run', () =>
        job(
          allocation,
          marked
            ? {
                ...command,
                program: 'bash',
                args: [
                  '-c',
                  'touch -- "${TMPDIR:-/tmp}/.tulipfarm-run-$0" && exec "$@"',
                  jobId,
                  command.program,
                  ...command.args,
                ],
              }
            : command,
          chatJobMs,
          signal,
          jobId,
        ),
      );
      if (!outputs.length || !save) return result;
      if (result.state !== 'completed' || result.exitCode !== 0) {
        for (const path of outputs) await save({ path, error: 'not-run' });
        return result;
      }
      const checked = await observeChatDetail('sandbox-check', () =>
        job(
          allocation,
          { program: 'bash', args: ['-c', checkOutputs, 'check', jobId, String(chatFileBytes), ...outputs] },
          60000,
          signal,
        ),
      );
      const lines = checked.stdout.split('\n');
      await observeChatDetail('sandbox-outputs', async () => {
        let total = 0;
        for (const [index, path] of outputs.entries()) {
          const line = checkedSchema.exec(checked.state === 'completed' ? (lines[index] ?? '') : '');
          if (!line) {
            await save({ path, error: 'unreadable' });
            continue;
          }
          if (line[3]) {
            await save({ path, error: line[3] as 'missing' | 'not-a-file' | 'unchanged' | 'too-large' });
            continue;
          }
          const size = Number(line[1]);
          total += size;
          if (total > chatRunBytes) {
            await save({ path, error: 'too-large' });
            continue;
          }
          await save(await read(allocation, { path, size, sha256: line[2]!, executable: false }, signal));
        }
      });
      return result;
    }
  };
}
