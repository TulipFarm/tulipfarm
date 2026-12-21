import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { skillRuntimeEnabled } from '@tulipfarm/workflow-snippets/skill-protocol';
import { createExecutionSkillClient } from '../src/skill-execution-client.ts';

const profile = { id: 'small', resources: { kind: 'limited', cpuMillis: 1000, memoryMiB: 512, diskBytes: 1048576 } };
const configuration = {
  mode: 'extension',
  policyRevision: 'a'.repeat(64),
  policy: {
    version: 1,
    baseRevision: 'b'.repeat(64),
    defaultProfile: 'small',
    profiles: [profile],
    network: 'public-only',
    idleTimeoutSeconds: 300,
    limits: {
      jobTimeoutSeconds: 30,
      queueTimeoutSeconds: 30,
      stopGraceSeconds: 5,
      checkpointIntervalSeconds: 10,
      workspaceConcurrency: 2,
      deploymentConcurrency: 4,
      workspaceStorageBytes: 104857600,
      fileBytes: 10485760,
      fileCount: 256,
      outputBytes: 1048576,
      jobBudgetPicoUsd: '1000000',
    },
  },
};

function makeJob(overrides = {}) {
  const files = overrides.files ?? [
    { path: 'scripts/run.sh', content: 'cat data.txt > "$TULIPFARM_OUTPUT_DIR/out.txt"\nprintf "ok"' },
    { path: 'data.txt', content: 'hello' },
  ];
  return {
    kind: 'skill',
    version: 1,
    workspaceId: randomUUID(),
    invocationId: randomUUID(),
    packageDigest: 'a'.repeat(64),
    language: 'bash',
    entrypoint: 'scripts/run.sh',
    args: [],
    input: { greeting: 'world' },
    ...overrides,
    files: files.map(file => {
      const buf = Buffer.isBuffer(file.content) ? file.content : Buffer.from(file.content);
      return {
        path: file.path,
        content: file.rawBase64 ?? buf.toString('base64'),
        digest: file.digest ?? createHash('sha256').update(buf).digest('hex'),
      };
    }),
  };
}

function createLocalExecutionBackend(scratchRoot) {
  const allocations = new Map();
  const jobs = new Map();
  const destroyed = [];
  let prepareSecrets;

  return {
    destroyed,
    get prepareSecrets() {
      return prepareSecrets;
    },
    backend: {
      async prepare(input) {
        prepareSecrets = input.secrets;
        const dir = await mkdtemp(join(scratchRoot, 'alloc-'));
        allocations.set(input.allocationId, dir);
        return { state: 'ready' };
      },
      async inspect(input) {
        return { state: allocations.has(input.allocationId) ? 'ready' : 'absent' };
      },
      async destroy(input) {
        destroyed.push(input.allocationId);
        const dir = allocations.get(input.allocationId);
        allocations.delete(input.allocationId);
        if (dir) {
          spawnSync('chmod', ['-R', 'u+w', dir]);
          await rm(dir, { recursive: true, force: true });
        }
        return { state: 'stopped' };
      },
      async writeFile(input) {
        const dir = allocations.get(input.allocationId);
        assert.ok(dir, 'allocation must exist');
        const full = join(dir, input.file.path);
        await mkdir(dirname(full), { recursive: true });
        const parts = [];
        for await (const chunk of input.bytes) parts.push(chunk);
        await writeFile(full, Buffer.concat(parts));
      },
      async *readFile(input) {
        const dir = allocations.get(input.allocationId);
        assert.ok(dir, 'allocation must exist');
        yield await readFile(join(dir, input.file.path));
      },
      async startJob(input) {
        const dir = allocations.get(input.allocationId);
        assert.ok(dir, 'allocation must exist');
        const cwd = input.command.cwd ? join(dir, input.command.cwd) : dir;
        const child = spawnSync(input.command.program, input.command.args, { cwd });
        const result = {
          state: 'completed',
          exitCode: child.status ?? 1,
          stdout: child.stdout ?? Buffer.alloc(0),
          stderr: child.stderr ?? Buffer.alloc(0),
        };
        jobs.set(input.jobId, result);
        return { state: 'completed', exitCode: result.exitCode };
      },
      async inspectJob(input) {
        const result = jobs.get(input.jobId);
        return { state: result.state, exitCode: result.exitCode };
      },
      async stopJob() {
        return { state: 'cancelled' };
      },
      async *readOutput(input) {
        if (input.after > 0) return;
        const result = jobs.get(input.jobId);
        let seq = 1;
        let budget = input.maximumBytes;
        let truncated = false;
        for (const stream of ['stdout', 'stderr']) {
          const buf = result[stream];
          if (!buf.length) continue;
          const kept = buf.subarray(0, budget);
          budget -= kept.length;
          if (kept.length < buf.length) truncated = true;
          if (kept.length) yield { kind: 'chunk', sequence: seq++, stream, data: kept.toString('base64') };
        }
        if (truncated) yield { kind: 'truncated', sequence: seq++ };
        yield { kind: 'end', sequence: seq++ };
      },
    },
  };
}

test('skillRuntimeEnabled reflects TULIPFARM_EXECUTION_BACKEND', () => {
  assert.equal(skillRuntimeEnabled({}), false);
  assert.equal(skillRuntimeEnabled({ TULIPFARM_EXECUTION_BACKEND: 'off' }), false);
  assert.equal(skillRuntimeEnabled({ TULIPFARM_EXECUTION_BACKEND: 'extension' }), true);
  assert.equal(skillRuntimeEnabled({ TULIPFARM_EXECUTION_BACKEND: 'docker' }), true);
  assert.equal(skillRuntimeEnabled({ TULIPFARM_EXECUTION_BACKEND: 'local' }), true);
});

test('executes bash, python and node skill packages with JSON stdin, args and output files', async t => {
  const scratch = await mkdtemp(join(import.meta.dirname, '.skill-exec-'));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const local = createLocalExecutionBackend(scratch);
  const client = createExecutionSkillClient(local.backend, configuration);
  assert.equal(await client.available(), true);

  const cases = [
    {
      language: 'bash',
      entrypoint: 'scripts/run.sh',
      args: ['--flag', 'val'],
      input: { count: 2 },
      files: [
        {
          path: 'scripts/run.sh',
          content:
            'mkdir -p "$TULIPFARM_OUTPUT_DIR/nested"\ninput=$(cat)\nprintf "%s|%s|%s" "$(cat data.txt)" "$1:$2" "$input" > "$TULIPFARM_OUTPUT_DIR/nested/result.txt"\nprintf "bash-ok"',
        },
        { path: 'data.txt', content: 'exact' },
      ],
      expectedStdout: 'bash-ok',
      expectedPath: 'nested/result.txt',
      expectedContent: 'exact|--flag:val|{"count":2}',
    },
    {
      language: 'python',
      entrypoint: 'scripts/run.py',
      args: ['arg1'],
      input: { n: 7 },
      files: [
        {
          path: 'scripts/run.py',
          content:
            'import json, os, sys\nfrom helper import label\ndata = json.load(sys.stdin)\nwith open(os.path.join(os.environ["TULIPFARM_OUTPUT_DIR"], "result.json"), "w") as f:\n    json.dump({"label": label, "arg": sys.argv[1], "n": data["n"]}, f)\nprint("py-ok", end="")',
        },
        { path: 'helper.py', content: 'label = "from-helper"' },
      ],
      expectedStdout: 'py-ok',
      expectedPath: 'result.json',
      expectedContent: '{"label": "from-helper", "arg": "arg1", "n": 7}',
    },
    {
      language: 'node',
      entrypoint: 'scripts/run.cjs',
      args: ['x'],
      input: { ok: true },
      files: [
        {
          path: 'scripts/run.cjs',
          content:
            'const fs = require("node:fs");\nconst input = fs.readFileSync(0, "utf8");\nfs.writeFileSync(process.env.TULIPFARM_OUTPUT_DIR + "/out.txt", process.argv[2] + ":" + input);\nprocess.stdout.write("node-ok");',
        },
      ],
      expectedStdout: 'node-ok',
      expectedPath: 'out.txt',
      expectedContent: 'x:{"ok":true}',
    },
  ];

  for (const c of cases) {
    const result = await client.submit(
      makeJob({ language: c.language, entrypoint: c.entrypoint, args: c.args, input: c.input, files: c.files }),
    );
    assert.equal(result.kind, 'completed');
    assert.equal(result.exitCode, 0);
    assert.equal(result.stdout, c.expectedStdout);
    assert.equal(result.files.length, 1);
    assert.equal(result.files[0].path, c.expectedPath);
    assert.equal(Buffer.from(result.files[0].content, 'base64').toString('utf8'), c.expectedContent);
    assert.equal(local.prepareSecrets, undefined, 'Skill runs never receive backend secrets');
  }
  assert.equal(local.destroyed.length, cases.length, 'Every allocation is destroyed after execution');
});

test('validates package files before touching the backend', async t => {
  const scratch = await mkdtemp(join(import.meta.dirname, '.skill-exec-'));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const local = createLocalExecutionBackend(scratch);
  const client = createExecutionSkillClient(local.backend, configuration);

  const tampered = makeJob();
  tampered.files[0].digest = 'f'.repeat(64);
  assert.deepEqual(await client.submit(tampered), { kind: 'failed', error: 'invalid-input' });

  assert.deepEqual(await client.submit(makeJob({ entrypoint: '../escape.sh' })), {
    kind: 'failed',
    error: 'invalid-input',
  });

  assert.deepEqual(await client.submit(makeJob({ entrypoint: 'scripts/missing.sh' })), {
    kind: 'failed',
    error: 'invalid-input',
  });

  assert.deepEqual(
    await client.submit(
      makeJob({
        entrypoint: 'a.sh',
        files: [
          { path: 'a.sh', content: 'true' },
          { path: 'A.sh', content: 'true' },
        ],
      }),
    ),
    { kind: 'failed', error: 'invalid-input' },
  );

  assert.equal(local.destroyed.length, 0, 'Invalid jobs never prepare an allocation');
});

test('enforces output file budgets, non-regular file rejection, log limits and non-zero exits', async t => {
  const scratch = await mkdtemp(join(import.meta.dirname, '.skill-exec-'));
  t.after(() => rm(scratch, { recursive: true, force: true }));
  const local = createLocalExecutionBackend(scratch);
  const client = createExecutionSkillClient(local.backend, configuration);

  const nonZero = await client.submit(
    makeJob({
      entrypoint: 'fail.sh',
      files: [{ path: 'fail.sh', content: 'printf "err msg" >&2; exit 42' }],
    }),
  );
  assert.deepEqual(nonZero, { kind: 'completed', exitCode: 42, stdout: '', stderr: 'err msg', files: [] });

  const symlink = await client.submit(
    makeJob({
      entrypoint: 'sym.sh',
      files: [{ path: 'sym.sh', content: 'ln -s /etc/hosts "$TULIPFARM_OUTPUT_DIR/link.txt"' }],
    }),
  );
  assert.deepEqual(symlink, { kind: 'failed', error: 'invalid-output' });

  const tooMany = await client.submit(
    makeJob({
      entrypoint: 'many.sh',
      files: [{ path: 'many.sh', content: 'for i in $(seq 1 65); do echo x > "$TULIPFARM_OUTPUT_DIR/f$i.txt"; done' }],
    }),
  );
  assert.deepEqual(tooMany, { kind: 'failed', error: 'output-limit' });

  const hugeLog = await client.submit(
    makeJob({
      language: 'python',
      entrypoint: 'log.py',
      files: [{ path: 'log.py', content: 'print("x" * 131073, end="")' }],
    }),
  );
  assert.deepEqual(hugeLog, { kind: 'failed', error: 'output-limit' });

  const exactLog = await client.submit(
    makeJob({
      language: 'python',
      entrypoint: 'exact.py',
      files: [{ path: 'exact.py', content: 'print("x" * 131072, end="")' }],
    }),
  );
  assert.equal(exactLog.kind, 'completed');
  assert.equal(exactLog.stdout.length, 131072);

  const nfd = await client.submit(
    makeJob({
      language: 'python',
      entrypoint: 'nfd.py',
      files: [
        {
          path: 'nfd.py',
          content: 'import os; open(os.path.join(os.environ["TULIPFARM_OUTPUT_DIR"], "e\\u0301.txt"), "w").write("hi")',
        },
      ],
    }),
  );
  assert.deepEqual(nfd, { kind: 'failed', error: 'invalid-output' });
});

test('a staging exception reports its phase without leaking data or masking the failure during cleanup', async t => {
  const lines = [];
  const write = process.stdout.write.bind(process.stdout);
  t.mock.method(process.stdout, 'write', (line, ...args) => {
    if (typeof line !== 'string' || !line.startsWith('{"level":')) return write(line, ...args);
    lines.push(line);
    return true;
  });
  const failure = new Error('PRIVATE input');
  const client = createExecutionSkillClient(
    {
      prepare: async () => ({ state: 'ready' }),
      inspect: async () => ({ state: 'ready' }),
      writeFile: async () => {
        throw failure;
      },
      destroy: async () => {
        throw new Error('PRIVATE cleanup');
      },
    },
    configuration,
  );
  await assert.rejects(client.submit(makeJob()), error => error === failure);
  assert.deepEqual(
    lines.map(line => JSON.parse(line).operation),
    ['skills.execute.stage', 'skills.execute.cleanup'],
  );
  assert.ok(!lines.join('').includes('PRIVATE'));
});

test('maps backend job states (timed-out, cancelled, outcome-unknown) to skillResultSchema', async () => {
  for (const [state, expected] of [
    ['timed-out', { kind: 'failed', error: 'deadline' }],
    ['cancelled', { kind: 'failed', error: 'interrupted' }],
    ['outcome-unknown', { kind: 'pending' }],
  ]) {
    let destroyed = false;
    const backend = {
      prepare: async () => ({ state: 'ready' }),
      inspect: async () => ({ state: 'ready' }),
      destroy: async () => {
        destroyed = true;
        return { state: 'stopped' };
      },
      writeFile: async () => undefined,
      startJob: async () => ({ state }),
      inspectJob: async () => ({ state }),
      readOutput: async function* () {
        yield { kind: 'end', sequence: 1 };
      },
    };
    const client = createExecutionSkillClient(backend, configuration);
    assert.deepEqual(await client.submit(makeJob()), expected);
    assert.equal(destroyed, true);
  }
});
