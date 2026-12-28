import { runIsolated, stableExecutionId, type ChatExecutionResult } from '@tulipfarm/agents/chat-execution';
import {
  executionBusy,
  followExecutionJob,
  prepareExecutionAllocation,
  resolveExecutionProfileForMemory,
  type ExecutionBackend,
  type ExecutionCommand,
  type ExecutionConfiguration,
} from '@tulipfarm/execution-contract';
import {
  DEFAULT_CODE_STEP_CPU_MILLIS,
  DEFAULT_CODE_STEP_MEMORY_MIB,
  snippetPayloadSchema,
  SnippetBusy,
  SnippetRefused,
  type SnippetClient,
  type SnippetJob,
  type SnippetResult,
} from '@tulipfarm/workflow-snippets/protocol';

const stepTimeoutMs = 20_000;
const machineMs = 6 * 60_000;
const releaseMs = 5_000;
const outputBytes = 65_536;

const javascript = `const write = process.stdout.write.bind(process.stdout);
process.stdout.write = process.stderr.write.bind(process.stderr);
const [source, input] = process.argv.slice(-2);
const AsyncFunction = (async () => {}).constructor;
new AsyncFunction('input', 'require', source)(JSON.parse(input), require).then(
  value => write(JSON.stringify(value ?? null)),
  error => { console.error(error); process.exitCode = 1; },
);`;
const typescript = (source: string) => `const write = process.stdout.write.bind(process.stdout);
process.stdout.write = process.stderr.write.bind(process.stderr);
(async (input: any): Promise<unknown> => {
${source}
})(JSON.parse(process.argv.at(-1) ?? 'null')).then(
  value => write(JSON.stringify(value ?? null)),
  error => { console.error(error); process.exitCode = 1; },
);`;
const python = `import json, sys
source, raw = sys.argv[1], sys.argv[2]
out, sys.stdout = sys.stdout, sys.stderr
body = "def step(input):\\n" + "".join("    " + line + "\\n" for line in source.splitlines()) + "    pass\\n"
scope = {}
exec(compile(body, "<step>", "exec"), scope)
out.write(json.dumps(scope["step"](json.loads(raw)), allow_nan=False))
out.flush()`;

export function stepCommand(language: SnippetJob['language'], source: string, input: string): ExecutionCommand {
  switch (language) {
    case 'javascript':
      return { program: 'node', args: ['-e', javascript, '--', source, input] };
    case 'typescript':
      return { program: 'node', args: ['--input-type=commonjs-typescript', '-e', typescript(source), '--', input] };
    case 'python':
      return { program: 'python3', args: ['-c', python, source, input] };
    case 'bash':
      return { program: 'bash', args: ['-c', `INPUT=$1\n${source}`, 'step', input] };
  }
}

export function stepResult(language: SnippetJob['language'], run: ChatExecutionResult): SnippetResult {
  if (run.state === 'timed-out') return { kind: 'failed', error: 'deadline' };
  if (run.state !== 'completed') return { kind: 'failed', error: 'interrupted' };
  if (run.truncated) return { kind: 'failed', error: 'output-limit' };
  if (run.exitCode !== 0) return { kind: 'failed', error: 'execution-failed' };
  let output: unknown;
  if (language === 'bash') {
    const text = run.stdout.trim();
    try {
      output = JSON.parse(text);
    } catch {
      output = text;
    }
  } else {
    try {
      output = JSON.parse(run.stdout);
    } catch {
      return { kind: 'failed', error: 'invalid-output' };
    }
  }
  const parsed = snippetPayloadSchema.safeParse(output);
  return parsed.success ? { kind: 'completed', output: parsed.data } : { kind: 'failed', error: 'output-limit' };
}

const retriedStatuses = new Set(['408', '409', '425', '429']);
export function refusalCode(error: unknown) {
  if (!(error instanceof Error)) return null;
  const configured = /^execution-(?:profile|template)[a-z-]*/.exec(error.message);
  if (configured) return configured[0];
  const answered = /^[a-z]+-(4\d\d)\b/.exec(error.message);
  return answered?.[1] && !retriedStatuses.has(answered[1]) ? answered[0] : null;
}

const machineOf = ({ runId, revision, stepId }: Pick<SnippetJob, 'runId' | 'revision' | 'stepId'>) => ({
  areaId: runId,
  allocationId: stableExecutionId(`code-step-machine-v1:${runId}:${revision}:${stepId}`),
  generation: 1,
});

export function createExecutionSnippetClient(
  backend: ExecutionBackend,
  configuration: Exclude<ExecutionConfiguration, { mode: 'off' }>,
  { attemptMs = stepTimeoutMs }: { attemptMs?: number } = {},
): SnippetClient {
  const resources = (job: SnippetJob) => ({
    memoryMiB: job.machine?.memoryMiB ?? DEFAULT_CODE_STEP_MEMORY_MIB,
    cpuMillis: job.machine?.cpuMillis ?? DEFAULT_CODE_STEP_CPU_MILLIS,
  });
  const commandOf = (job: SnippetJob) => stepCommand(job.language, job.source, JSON.stringify(job.input));

  const run = (job: SnippetJob, signal: AbortSignal) => {
    const machine = machineOf(job);
    return backend.startJob(
      {
        ...machine,
        jobId: machine.allocationId,
        command: commandOf(job),
        deadline: new Date(Date.now() + stepTimeoutMs).toISOString(),
      },
      { signal },
    );
  };

  async function start(job: SnippetJob, signal: AbortSignal, starting?: () => Promise<void>) {
    const state = await prepareExecutionAllocation(
      backend,
      configuration,
      machineOf(job),
      {
        workspaceId: job.workspaceId,
        profile: resolveExecutionProfileForMemory(configuration, resources(job)),
        deadline: new Date(Date.now() + machineMs).toISOString(),
      },
      signal,
    );
    if (state !== 'ready') throw new Error(`execution-allocation-${state}`);
    await starting?.();
    return run(job, signal);
  }

  async function resume(job: SnippetJob, signal: AbortSignal) {
    const machine = machineOf(job);
    const found = await backend.inspectJob({ ...machine, jobId: machine.allocationId }, { signal });
    if (found.state !== 'outcome-unknown') return found;
    const { state } = await backend.inspect(machine, { signal });
    if (state === 'preparing') throw new Error(`execution-allocation-${state}`);
    return state === 'ready' ? run(job, signal) : found;
  }

  async function attempt(
    job: SnippetJob,
    { started, starting }: { started: boolean; starting?: () => Promise<void> },
  ): Promise<SnippetResult> {
    const signal = AbortSignal.timeout(attemptMs);
    const machine = machineOf(job);
    const execution = { ...machine, jobId: machine.allocationId };
    const state = started ? await resume(job, signal) : await start(job, signal, starting);
    if (state.state === 'outcome-unknown') return { kind: 'failed', error: 'interrupted' };
    try {
      return stepResult(job.language, await followExecutionJob(backend, execution, state, outputBytes, signal));
    } catch (error) {
      if (signal.aborted) return { kind: 'pending' };
      throw error;
    }
  }

  const reconnects = backend.descriptor.capabilities.reconnect;
  return {
    async submit(job, given = { started: false }) {
      try {
        if (reconnects) return await attempt(job, given);
        const run = await runIsolated(backend, configuration, {
          workspaceId: job.workspaceId,
          areaId: job.runId,
          ...resources(job),
          command: commandOf(job),
          timeoutMs: stepTimeoutMs,
        });
        return stepResult(job.language, run);
      } catch (error) {
        if (executionBusy(error)) throw new SnippetBusy();
        const code = refusalCode(error);
        throw code ? new SnippetRefused(code) : error;
      }
    },
    async release(job) {
      if (!reconnects) return;
      await backend.destroy(machineOf(job), { signal: AbortSignal.timeout(releaseMs) }).catch(() => undefined);
    },
  };
}
