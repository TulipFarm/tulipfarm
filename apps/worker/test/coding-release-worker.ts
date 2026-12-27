import { spawn } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { NativeConnection, Worker } from '@temporalio/worker';
import { registerExtension } from '@tulipfarm/extensions';
import type { ExecutionAllocation, ExecutionJob, ExecutionOutput } from '@tulipfarm/execution-contract';
import { createWorkspaceRuntime } from '@tulipfarm/workspace-storage/runtime';
import { createCodingRunActivities } from '../dist/coding-runs.js';

const { root, workspaceId, connectionString, address, taskQueue, configuration } = JSON.parse(
  process.env.RELEASE_WORKER ?? '{}',
);
const note = (event: string, id: string) =>
  appendFileSync(join(root, 'events.jsonl'), `${JSON.stringify({ event, id, worker: process.pid })}\n`);
const machineOf = ({ allocationId }: ExecutionAllocation) => join(root, 'machines', allocationId);
const running = { state: 'running' } as const;

const backend = {
  descriptor: {
    capabilities: { secrets: true, reconnect: true },
    profiles: configuration.policy.profiles,
    templates: ['pi'],
  },
  async prepare(input: ExecutionAllocation) {
    note('prepare', input.allocationId);
    if (existsSync(join(root, 'refuse'))) throw new Error('machine-refused');
    mkdirSync(join(machineOf(input), 'work'), { recursive: true });
    return { state: 'ready' };
  },
  inspect: async (input: ExecutionAllocation) => ({ state: existsSync(machineOf(input)) ? 'ready' : 'absent' }),
  async startJob(input: ExecutionJob & { command: { program: string; args: string[] } }) {
    note('start', input.jobId);
    const machine = machineOf(input);
    writeFileSync(join(machine, 'job.json'), JSON.stringify(running));
    writeFileSync(join(machine, 'output.jsonl'), '');
    const child = spawn(
      process.execPath,
      [fileURLToPath(new URL('./coding-release-machine.ts', import.meta.url)), root, machine],
      {
        detached: true,
        stdio: 'ignore',
        env: { ...process.env, MACHINE_COMMAND: JSON.stringify([input.command.program, ...input.command.args]) },
      },
    );
    child.unref();
    writeFileSync(join(machine, 'pid'), String(child.pid));
    return running;
  },
  async inspectJob(input: ExecutionJob) {
    const file = join(machineOf(input), 'job.json');
    return existsSync(file) ? JSON.parse(readFileSync(file, 'utf8')) : { state: 'outcome-unknown' };
  },
  async *readOutput(input: ExecutionJob & { after: number }) {
    const lines = readFileSync(join(machineOf(input), 'output.jsonl'), 'utf8')
      .split('\n')
      .slice(0, -1);
    yield* lines.slice(input.after, input.after + 64).map(line => JSON.parse(line) as ExecutionOutput);
  },
  async destroy(input: ExecutionAllocation) {
    note('destroy', input.allocationId);
    const machine = machineOf(input);
    try {
      process.kill(-Number(readFileSync(join(machine, 'pid'), 'utf8')), 'SIGKILL');
    } catch {}
    rmSync(machine, { recursive: true, force: true });
    return { state: 'absent' };
  },
};

globalThis.fetch = async (input, init) => {
  const { pathname } = new URL(input instanceof Request ? input.url : input);
  if (pathname.endsWith('/pulls') && init?.method === 'POST') {
    if (existsSync(join(root, 'hold-pull-request'))) {
      note('pull-request-held', pathname);
      await new Promise(() => undefined);
    }
    note('pull-request', pathname);
    const { head, base } = JSON.parse(String(init.body)) as { head: string; base: string };
    return Response.json(
      {
        id: 5000,
        number: 7,
        html_url: 'https://github.com/octo/app/pull/7',
        state: 'open',
        head: { ref: head, sha: 'a'.repeat(40), repo: { owner: { login: 'octo' } } },
        base: { ref: base, repo: { id: 42, full_name: 'octo/app' } },
      },
      { status: 201 },
    );
  }
  if (pathname === '/repos/octo/app')
    return Response.json({ id: 42, full_name: 'octo/app', default_branch: 'main', permissions: { push: true } });
  return pathname.endsWith('/pulls') ? Response.json([]) : new Response('{}', { status: 404 });
};

await registerExtension(
  {
    name: 'balance-gate',
    register: slots => slots.creditGate({ available: async () => 10n ** 18n, async debit() {} }),
  },
  { app: 'worker', env: {} },
);
const runtime = createWorkspaceRuntime({
  replicaCount: 1,
  reservedConnections: 2,
  databaseConnectionBudget: 20,
  resolveCredential: async () => ({ workspaceId, generation: 1, connectionString }),
});
const connection = await NativeConnection.connect({ address });
const worker = await Worker.create({
  connection,
  taskQueue,
  workflowsPath: fileURLToPath(new URL('../dist/workflows.js', import.meta.url)),
  activities: createCodingRunActivities(runtime as never, backend as never, configuration, undefined),
  shutdownGraceTime: '1 second',
});
await worker.run();
await runtime.close();
await connection.close();
process.exit(0);
