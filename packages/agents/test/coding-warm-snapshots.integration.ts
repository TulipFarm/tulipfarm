import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { ExecutionBackend, ExecutionOutput, RunnableExecutionConfiguration } from '@tulipfarm/execution-contract';
import { createWorkspaceRuntime } from '@tulipfarm/workspace-storage/runtime';
import { fixture } from '../../workspace-storage/test/integration/fixture.ts';
import { buildWarmSnapshot, findUsableWarmSnapshot } from '../src/coding-warm-snapshots.ts';

const profile = {
  id: 'default',
  resources: { kind: 'limited', cpuMillis: 2000, memoryMiB: 4096, diskBytes: 10 * 1024 ** 3 },
} as const;

test('a warm snapshot the backend lost is skipped and built again', { timeout: 60000 }, async t => {
  const db = await fixture();
  t.after(() => db.close());
  const workspace = await db.create();
  const runtime = createWorkspaceRuntime({
    replicaCount: 1,
    reservedConnections: 2,
    databaseConnectionBudget: 20,
    resolveCredential: async workspaceId => ({
      workspaceId,
      generation: 1,
      connectionString: db.login(workspace),
    }),
  });
  t.after(() => runtime.close());

  const stored = new Set<string>();
  let reachable = true;
  const own = (input: { workspaceId?: string }) => assert.equal(input.workspaceId, workspace.id);
  const backend: ExecutionBackend = {
    descriptor: {
      capabilities: {
        isolation: 'microvm',
        network: 'public-only',
        hardDeadlines: true,
        reconnect: true,
        previews: false,
        snapshots: true,
      },
      profiles: [profile],
    },
    prepare: async () => ({ state: 'ready' }),
    inspect: async () => ({ state: 'ready' }),
    destroy: async () => ({ state: 'stopped' }),
    startJob: async () => ({ state: 'completed', exitCode: 0 }),
    inspectJob: async () => ({ state: 'completed', exitCode: 0 }),
    stopJob: async () => ({ state: 'cancelled' }),
    async *readOutput(): AsyncIterable<ExecutionOutput> {
      yield { kind: 'end', sequence: 1 };
    },
    async *listFiles() {},
    async *readFile() {},
    writeFile: async () => {},
    removeFile: async () => {},
    async snapshot({ name }) {
      stored.add(name);
    },
    async hasSnapshot(input) {
      own(input);
      if (!reachable) throw new Error('unreachable');
      return stored.has(input.name);
    },
    async deleteSnapshot(input) {
      own(input);
      stored.delete(input.name);
    },
  };
  const configuration: RunnableExecutionConfiguration = {
    mode: 'extension',
    policyRevision: '0'.repeat(64),
    policy: {
      version: 1,
      baseRevision: '0'.repeat(64),
      defaultProfile: 'default',
      profiles: [profile],
      network: 'public-only',
      idleTimeoutSeconds: 300,
      limits: {
        jobTimeoutSeconds: 1800,
        queueTimeoutSeconds: 60,
        stopGraceSeconds: 10,
        checkpointIntervalSeconds: 60,
        workspaceConcurrency: 4,
        deploymentConcurrency: 16,
        workspaceStorageBytes: 10 * 1024 ** 3,
        fileBytes: 10 * 1024 ** 2,
        fileCount: 1000,
        outputBytes: 1024 * 1024,
        jobBudgetPicoUsd: '0',
      },
    },
  };
  const repo = { runtime, workspaceId: workspace.id, repository: 'TulipFarm/Demo', branch: 'main' };
  const usable = async (from = backend) =>
    (await findUsableWarmSnapshot({ ...repo, backend: from, signal: AbortSignal.timeout(10_000) }))?.snapshotName ??
    null;
  const build = async () => {
    const built = await buildWarmSnapshot({ ...repo, backend, configuration, githubToken: 'token' });
    assert.equal(built.status, 'ready');
    return built.status === 'ready' ? built.snapshotName : null;
  };

  assert.equal(await usable(), null);
  const first = await build();
  assert.equal(await usable(), first);

  reachable = false;
  assert.equal(await usable(), first);
  reachable = true;

  stored.clear();
  assert.equal(await usable({ ...backend, hasSnapshot: undefined }), first);
  assert.equal(await usable(), null);

  const second = await build();
  assert.notEqual(second, first);
  assert.equal(await usable(), second);
  assert.deepEqual([...stored], [second]);
});
