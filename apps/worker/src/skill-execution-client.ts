import { createHash, randomUUID } from 'node:crypto';
import { z } from 'zod';
import { errorAttributes, log } from '@tulipfarm/observability';
import {
  prepareExecutionAllocation,
  resolveExecutionProfileForMemory,
  runExecutionJob as runJob,
  type ExecutionAllocation,
  type ExecutionBackend,
  type ExecutionCommand,
  type RunnableExecutionConfiguration as RunnableConfiguration,
} from '@tulipfarm/execution-contract';
import {
  skillJobSchema,
  skillResultSchema,
  skillRuntimePathSchema,
  type SkillClient,
  type SkillJob,
  type SkillResult,
} from '@tulipfarm/workflow-snippets/skill-protocol';

const skillTimeoutMs = 30_000;
const inspectTimeoutMs = 15_000;
const allocationMarginMs = 20_000;
const maxPackageBytes = 10 * 1024 * 1024;
const maxOutputBytes = 10 * 1024 * 1024;
const maxOutputFiles = 64;
const maxLogBytes = 131_072;

const skillRunnerScript = `root=$PWD
pkg=$root/package
out=$root/output
inp=$root/input.json
mkdir -p -- "$out"
chmod -R a-w -- "$pkg" 2>/dev/null || true
ln -sfn "$pkg" /package 2>/dev/null || true
lang=$1
entry=$2
shift 2
cd -- "$pkg" || exit 1
export TULIPFARM_OUTPUT_DIR="$out"
case "$lang" in
  bash) exec bash -- "$entry" "$@" < "$inp" ;;
  python) PYTHONPATH="$pkg" exec python3 -B -- "$entry" "$@" < "$inp" ;;
  node) exec node -- "$entry" "$@" < "$inp" ;;
  *) exit 126 ;;
esac`;

const inspectOutputsScript = `import hashlib, json, os, stat, sys
root = os.path.join(os.getcwd(), "output")
files = []
total = 0
if os.path.isdir(root):
    for dirpath, dirnames, filenames in os.walk(root, followlinks=False):
        dirnames.sort()
        filenames.sort()
        for name in dirnames:
            full = os.path.join(dirpath, name)
            st = os.lstat(full)
            if stat.S_ISLNK(st.st_mode) or not stat.S_ISDIR(st.st_mode):
                print(json.dumps({"error": "invalid-output"}))
                sys.exit(0)
        for name in filenames:
            full = os.path.join(dirpath, name)
            st = os.lstat(full)
            if stat.S_ISLNK(st.st_mode) or not stat.S_ISREG(st.st_mode):
                print(json.dumps({"error": "invalid-output"}))
                sys.exit(0)
            if len(files) >= 64:
                print(json.dumps({"error": "output-limit"}))
                sys.exit(0)
            total += st.st_size
            if total > 10485760:
                print(json.dumps({"error": "output-limit"}))
                sys.exit(0)
            h = hashlib.sha256()
            with open(full, "rb") as f:
                while True:
                    chunk = f.read(65536)
                    if not chunk:
                        break
                    h.update(chunk)
            rel = os.path.relpath(full, root).replace(os.sep, "/")
            files.append({"path": rel, "size": st.st_size, "sha256": h.hexdigest()})
print(json.dumps({"files": files}))`;

const outputManifestSchema = z.union([
  z.strictObject({ error: z.enum(['invalid-output', 'output-limit']) }),
  z.strictObject({
    files: z
      .array(
        z.strictObject({
          path: z.string(),
          size: z.number().int().nonnegative(),
          sha256: z.string().regex(/^[a-f0-9]{64}$/),
        }),
      )
      .max(maxOutputFiles),
  }),
]);

type StagedFile = {
  path: string;
  bytes: Buffer;
  sha256: string;
};

function sha256Hex(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

async function* singleChunk(bytes: Uint8Array): AsyncIterable<Uint8Array> {
  yield bytes;
}

function normalizeExitCode(code: number | undefined): number {
  if (code === undefined) return 1;
  if (code >= 0 && code <= 255) return code;
  const normalized = ((code % 256) + 256) % 256;
  return normalized === 0 && code !== 0 ? 1 : normalized;
}

export function validateSkillPackageFiles(job: SkillJob): StagedFile[] | null {
  const seen = new Set<string>();
  const staged: StagedFile[] = [];
  let totalBytes = 0;
  let hasEntrypoint = false;

  for (const file of job.files) {
    const key = file.path.toLowerCase();
    if (seen.has(key)) return null;
    seen.add(key);

    const decoded = Buffer.from(file.content, 'base64');
    if (decoded.toString('base64') !== file.content) return null;

    totalBytes += decoded.byteLength;
    if (totalBytes > maxPackageBytes) return null;

    const digest = sha256Hex(decoded);
    if (digest !== file.digest) return null;

    if (file.path === job.entrypoint) hasEntrypoint = true;
    staged.push({ path: file.path, bytes: decoded, sha256: digest });
  }

  return hasEntrypoint ? staged : null;
}

export function skillExecutionCommand(job: Pick<SkillJob, 'language' | 'entrypoint' | 'args'>): ExecutionCommand {
  return {
    program: 'bash',
    args: ['-c', skillRunnerScript, 'skill', job.language, job.entrypoint, ...job.args],
  };
}

async function readOutputFile(
  backend: ExecutionBackend,
  allocation: ExecutionAllocation,
  entry: { path: string; size: number; sha256: string },
  signal: AbortSignal,
): Promise<Buffer | null> {
  const parts: Uint8Array[] = [];
  let size = 0;
  for await (const part of backend.readFile(
    {
      ...allocation,
      file: { path: `output/${entry.path}`, size: entry.size, sha256: entry.sha256, executable: false },
    },
    { signal },
  )) {
    size += part.byteLength;
    if (size > entry.size) return null;
    parts.push(part);
  }
  const bytes = Buffer.concat(parts);
  if (bytes.byteLength !== entry.size || sha256Hex(bytes) !== entry.sha256) return null;
  return bytes;
}

export function createExecutionSkillClient(
  backend: ExecutionBackend,
  configuration: RunnableConfiguration,
  options?: {
    readonly resolveMemoryMiB?: (workspaceId: string) => Promise<number | undefined>;
    readonly resolveCpuMillis?: (workspaceId: string) => Promise<number | undefined>;
  },
): SkillClient {
  return {
    async available() {
      return true;
    },
    async submit(job): Promise<SkillResult> {
      const parsed = skillJobSchema.safeParse(job);
      if (!parsed.success) return { kind: 'failed', error: 'invalid-input' };
      const validJob = parsed.data;

      const stagedFiles = validateSkillPackageFiles(validJob);
      if (!stagedFiles) return { kind: 'failed', error: 'invalid-input' };

      const timeoutMs = Math.min(configuration.policy.limits.jobTimeoutSeconds * 1000, skillTimeoutMs);
      const signal = AbortSignal.timeout(timeoutMs + allocationMarginMs);
      const allocation: ExecutionAllocation = {
        areaId: validJob.invocationId,
        allocationId: randomUUID(),
        generation: 1,
      };

      let phase = 'profile';
      const started = performance.now();
      try {
        const [memoryMiB, cpuMillis] = await Promise.all([
          options?.resolveMemoryMiB?.(validJob.workspaceId),
          options?.resolveCpuMillis?.(validJob.workspaceId),
        ]);
        const profile = resolveExecutionProfileForMemory(configuration, { memoryMiB, cpuMillis });
        phase = 'allocate';
        const state = await prepareExecutionAllocation(
          backend,
          configuration,
          allocation,
          {
            workspaceId: validJob.workspaceId,
            profile,
            deadline: new Date(Date.now() + timeoutMs + allocationMarginMs).toISOString(),
          },
          signal,
        );
        if (state !== 'ready') throw new Error(`execution-allocation-${state}`);

        phase = 'stage';
        for (const file of stagedFiles) {
          await backend.writeFile(
            {
              ...allocation,
              file: {
                path: `package/${file.path}`,
                size: file.bytes.byteLength,
                sha256: file.sha256,
                executable: false,
              },
              bytes: singleChunk(file.bytes),
            },
            { signal },
          );
        }

        const inputBytes = Buffer.from(JSON.stringify(validJob.input), 'utf8');
        await backend.writeFile(
          {
            ...allocation,
            file: {
              path: 'input.json',
              size: inputBytes.byteLength,
              sha256: sha256Hex(inputBytes),
              executable: false,
            },
            bytes: singleChunk(inputBytes),
          },
          { signal },
        );

        phase = 'run';
        const run = await runJob(
          backend,
          { ...allocation, jobId: randomUUID() },
          skillExecutionCommand(validJob),
          timeoutMs,
          maxLogBytes,
          signal,
        );

        if (run.state === 'timed-out') return { kind: 'failed', error: 'deadline' };
        if (run.state === 'cancelled') return { kind: 'failed', error: 'interrupted' };
        if (run.state === 'outcome-unknown') return { kind: 'pending' };
        if (
          run.truncated ||
          Buffer.byteLength(run.stdout, 'utf8') + Buffer.byteLength(run.stderr, 'utf8') > maxLogBytes
        )
          return { kind: 'failed', error: 'output-limit' };

        const exitCode = normalizeExitCode(run.exitCode);
        if (exitCode !== 0) {
          return skillResultSchema.parse({
            kind: 'completed',
            exitCode,
            stdout: run.stdout,
            stderr: run.stderr,
            files: [],
          });
        }

        phase = 'inspect';
        const inspected = await runJob(
          backend,
          { ...allocation, jobId: randomUUID() },
          { program: 'python3', args: ['-c', inspectOutputsScript] },
          inspectTimeoutMs,
          maxLogBytes,
          signal,
        );
        if (inspected.state !== 'completed' || inspected.exitCode !== 0 || inspected.truncated)
          return { kind: 'failed', error: 'invalid-output' };

        let manifestJson: unknown;
        try {
          manifestJson = JSON.parse(inspected.stdout);
        } catch {
          return { kind: 'failed', error: 'invalid-output' };
        }
        const manifest = outputManifestSchema.safeParse(manifestJson);
        if (!manifest.success) return { kind: 'failed', error: 'invalid-output' };
        if ('error' in manifest.data) return { kind: 'failed', error: manifest.data.error };

        const seenPaths = new Set<string>();
        let totalOutputBytes = 0;
        for (const entry of manifest.data.files) {
          if (!skillRuntimePathSchema.safeParse(entry.path).success) return { kind: 'failed', error: 'invalid-output' };
          const lower = entry.path.toLowerCase();
          if (seenPaths.has(lower)) return { kind: 'failed', error: 'invalid-output' };
          seenPaths.add(lower);
          totalOutputBytes += entry.size;
          if (totalOutputBytes > maxOutputBytes) return { kind: 'failed', error: 'output-limit' };
        }

        phase = 'collect';
        const outputFiles: { path: string; content: string }[] = [];
        let collectedBytes = 0;
        for (const entry of manifest.data.files) {
          const bytes = await readOutputFile(backend, allocation, entry, signal);
          if (!bytes) return { kind: 'failed', error: 'invalid-output' };
          collectedBytes += bytes.byteLength;
          if (collectedBytes > maxOutputBytes) return { kind: 'failed', error: 'output-limit' };
          outputFiles.push({ path: entry.path, content: bytes.toString('base64') });
        }

        const result = skillResultSchema.safeParse({
          kind: 'completed',
          exitCode: 0,
          stdout: run.stdout,
          stderr: run.stderr,
          files: outputFiles,
        });
        return result.success ? result.data : { kind: 'failed', error: 'output-limit' };
      } catch (error) {
        log('warn', 'activity', 'call_failed', {
          operation: `skills.execute.${phase}`,
          outcome: signal.aborted ? 'deadline-elapsed' : 'error',
          duration_ms: Math.round(performance.now() - started),
          ...errorAttributes(error),
        });
        throw error;
      } finally {
        try {
          await backend.destroy(allocation, { signal: AbortSignal.timeout(60_000) });
        } catch (error) {
          log('warn', 'activity', 'call_failed', {
            operation: 'skills.execute.cleanup',
            outcome: 'error',
            ...errorAttributes(error),
          });
        }
      }
    },
  };
}
