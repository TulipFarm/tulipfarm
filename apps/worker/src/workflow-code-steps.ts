import { runIsolated, type ChatExecutionResult } from '@tulipfarm/agents/chat-execution';
import type { ExecutionBackend, ExecutionCommand, ExecutionConfiguration } from '@tulipfarm/execution-contract';
import {
  snippetPayloadSchema,
  SnippetRefused,
  type SnippetClient,
  type SnippetJob,
  type SnippetResult,
} from '@tulipfarm/workflow-snippets/protocol';

const stepTimeoutMs = 20000;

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

export function createExecutionSnippetClient(
  backend: ExecutionBackend,
  configuration: Exclude<ExecutionConfiguration, { mode: 'off' }>,
  options?: {
    readonly resolveMemoryMiB?: (workspaceId: string) => Promise<number | undefined>;
    readonly resolveCpuMillis?: (workspaceId: string) => Promise<number | undefined>;
  },
): SnippetClient {
  return {
    async submit(job) {
      const [memoryMiB, cpuMillis] = await Promise.all([
        options?.resolveMemoryMiB?.(job.workspaceId),
        options?.resolveCpuMillis?.(job.workspaceId),
      ]);
      const run = await runIsolated(backend, configuration, {
        workspaceId: job.workspaceId,
        areaId: job.runId,
        ...(memoryMiB !== undefined ? { memoryMiB } : {}),
        ...(cpuMillis !== undefined ? { cpuMillis } : {}),
        command: stepCommand(job.language, job.source, JSON.stringify(job.input)),
        timeoutMs: stepTimeoutMs,
      }).catch((error: unknown) => {
        const code = refusalCode(error);
        throw code ? new SnippetRefused(code) : error;
      });
      return stepResult(job.language, run);
    },
  };
}
