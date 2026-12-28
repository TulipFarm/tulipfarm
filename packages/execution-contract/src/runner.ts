import { setTimeout as delay } from 'node:timers/promises';
import type {
  ExecutionAllocation,
  ExecutionBackend,
  ExecutionCacheMount,
  ExecutionCommand,
  ExecutionConfiguration,
  ExecutionJob,
  ExecutionJobState,
  ExecutionProfile,
  ExecutionSecret,
} from './index.ts';

export type RunnableExecutionConfiguration = Exclude<ExecutionConfiguration, { mode: 'off' }>;

export type ExecutionJobOutput = {
  state: Exclude<ExecutionJobState['state'], 'running'>;
  exitCode?: number;
  stdout: string;
  stderr: string;
  truncated: boolean;
};

const defaultPollMs = 200;
const defaultLongestPollMs = 2_000;
const maxConsecutivePollErrors = 5;
const liveWaitMs = 5_000;
const livePauseMs = 100;

export function resolveExecutionProfile(configuration: RunnableExecutionConfiguration, id?: string): ExecutionProfile {
  const { policy } = configuration;
  const profile =
    (id && policy.profiles.find(item => item.id === id)) ||
    policy.profiles.find(item => item.id === policy.defaultProfile);
  if (!profile) throw new Error('execution-profile-missing');
  return profile;
}

export function resolveExecutionProfileForMemory(
  configuration: RunnableExecutionConfiguration,
  options: {
    readonly profileId?: string | undefined;
    readonly memoryMiB?: number | undefined;
    readonly cpuMillis?: number | undefined;
  } = {},
): ExecutionProfile {
  const base = resolveExecutionProfile(configuration, options.profileId);
  if (options.memoryMiB === undefined && options.cpuMillis === undefined) return base;
  const matched = configuration.policy.profiles.find(
    item =>
      item.resources.kind === 'limited' &&
      (options.memoryMiB === undefined || item.resources.memoryMiB === options.memoryMiB) &&
      (options.cpuMillis === undefined || item.resources.cpuMillis === options.cpuMillis),
  );
  if (matched) {
    return base.template && !matched.template ? { ...matched, template: base.template } : matched;
  }
  if (base.resources.kind === 'limited') {
    return {
      ...base,
      resources: {
        ...base.resources,
        ...(options.memoryMiB !== undefined ? { memoryMiB: options.memoryMiB } : {}),
        ...(options.cpuMillis !== undefined ? { cpuMillis: options.cpuMillis } : {}),
      },
    };
  }
  return base;
}

export async function prepareExecutionAllocation(
  backend: ExecutionBackend,
  configuration: RunnableExecutionConfiguration,
  allocation: ExecutionAllocation,
  input: {
    workspaceId: string;
    profile: ExecutionProfile;
    deadline: string;
    secrets?: readonly ExecutionSecret[] | undefined;
    idleSeconds?: number | undefined;
    env?: Readonly<Record<string, string>> | undefined;
    cache?: ExecutionCacheMount | undefined;
    snapshotTemplate?: string | undefined;
  },
  signal: AbortSignal,
) {
  let prepared = await backend.prepare(
    {
      ...allocation,
      profile: input.profile,
      baseRevision: configuration.policy.baseRevision,
      policyRevision: configuration.policyRevision,
      deadline: input.deadline,
      workspaceId: input.workspaceId,
      ...(input.secrets?.length ? { secrets: input.secrets } : {}),
      ...(input.idleSeconds ? { idleSeconds: input.idleSeconds } : {}),
      ...(input.env && Object.keys(input.env).length ? { env: input.env } : {}),
      ...(input.cache ? { cache: input.cache } : {}),
      ...(input.snapshotTemplate ? { snapshotTemplate: input.snapshotTemplate } : {}),
    },
    { signal },
  );
  let wait = defaultPollMs;
  while (prepared.state === 'preparing') {
    await delay(wait, undefined, { signal });
    wait = Math.min(wait * 2, defaultLongestPollMs);
    prepared = await backend.inspect(allocation, { signal });
  }
  return prepared.state;
}

export async function runExecutionJob(
  backend: ExecutionBackend,
  job: ExecutionJob,
  command: ExecutionCommand,
  timeoutMs: number,
  outputLimit: number,
  signal: AbortSignal,
  onStdout?: (data: Buffer) => Promise<void>,
): Promise<ExecutionJobOutput> {
  const started = await backend.startJob(
    { ...job, command, deadline: new Date(Date.now() + timeoutMs).toISOString() },
    { signal },
  );
  return followExecutionJob(backend, job, started, outputLimit, signal, onStdout);
}

export async function followExecutionJob(
  backend: ExecutionBackend,
  job: ExecutionJob,
  initial: ExecutionJobState,
  outputLimit: number,
  signal: AbortSignal,
  onStdout?: (data: Buffer) => Promise<void>,
): Promise<ExecutionJobOutput> {
  const streams = { stdout: [] as Buffer[], stderr: [] as Buffer[] };
  let after = 0;
  let bytes = 0;
  let truncated = false;
  let ended = false;
  async function readOnce(waitMs?: number) {
    let seen = false;
    for await (const event of backend.readOutput(
      { ...job, after, maximumBytes: outputLimit, ...(waitMs ? { waitMs } : {}) },
      { signal },
    )) {
      seen = true;
      after = event.sequence;
      if (event.kind === 'end') ended = true;
      else if (event.kind === 'truncated') truncated = true;
      else if (bytes < outputLimit) {
        const data = Buffer.from(event.data, 'base64');
        const kept = data.subarray(0, outputLimit - bytes);
        bytes += kept.length;
        truncated ||= kept.length < data.length;
        streams[event.stream].push(kept);
        if (event.stream === 'stdout') await onStdout?.(kept).catch(() => undefined);
      } else {
        truncated = true;
      }
    }
    return seen;
  }
  let state = initial;
  let wait = defaultPollMs;
  let pollErrors = 0;
  let inspectedAt = Date.now();
  while (state.state === 'running') {
    const startedAt = Date.now();
    const seen = onStdout && !ended ? await readOnce(liveWaitMs).catch(() => false) : false;
    if (seen) {
      wait = defaultPollMs;
      if (!ended) {
        await delay(livePauseMs, undefined, { signal });
        if (Date.now() - inspectedAt < defaultLongestPollMs) continue;
      }
    } else {
      await delay(Math.max(0, wait - (Date.now() - startedAt)), undefined, { signal });
      wait = Math.min(wait * 2, defaultLongestPollMs);
    }
    try {
      state = await backend.inspectJob(job, { signal });
      inspectedAt = Date.now();
      pollErrors = 0;
    } catch (error) {
      if (signal.aborted || ++pollErrors >= maxConsecutivePollErrors) throw error;
      continue;
    }
  }
  while (!ended) {
    const seen = await readOnce();
    if (!seen && !ended) await delay(defaultPollMs, undefined, { signal });
  }
  return {
    state: state.state,
    ...(state.state === 'completed' ? { exitCode: state.exitCode } : {}),
    stdout: Buffer.concat(streams.stdout).toString('utf8'),
    stderr: Buffer.concat(streams.stderr).toString('utf8'),
    truncated,
  };
}
