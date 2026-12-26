import assert from 'node:assert/strict';
import test from 'node:test';
import type { ExecutionBackend, ExecutionOutput, RunnableExecutionConfiguration } from '@tulipfarm/execution-contract';
import {
  buildWarmSnapshot,
  buildWarmSnapshotScript,
  extractGitHubPushChanges,
  parseSetupYaml,
  parseWarmSnapshotMeta,
  resolveSetupCommand,
  shouldRefreshWarmSnapshotForPush,
  warmSnapshotName,
} from '../src/coding-warm-snapshots.ts';

test('warmSnapshotName produces valid lowercase template names per revision', () => {
  const first = warmSnapshotName('ws-1', 'TulipFarm/Demo', 'main', 1);
  const second = warmSnapshotName('ws-1', 'tulipfarm/demo', 'main', 2);
  assert.match(first, /^[a-z][a-z0-9-]{0,63}$/);
  assert.match(second, /^[a-z][a-z0-9-]{0,63}$/);
  assert.equal(first.slice(0, -1), second.slice(0, -1));
  assert.ok(first.endsWith('-1'));
  assert.ok(second.endsWith('-2'));
});

test('parseSetupYaml parses single-line, quoted, and block scalar setup values', () => {
  assert.equal(parseSetupYaml('setup: pnpm install --frozen-lockfile\n'), 'pnpm install --frozen-lockfile');
  assert.equal(parseSetupYaml('setup: "cargo fetch"\n'), 'cargo fetch');
  assert.equal(
    parseSetupYaml('setup: |\n  pnpm install --frozen-lockfile\n  pnpm build\n'),
    'pnpm install --frozen-lockfile\npnpm build',
  );
  assert.equal(parseSetupYaml('other: value\n'), null);
});

test('resolveSetupCommand follows settings > repo file > lockfiles > none precedence', () => {
  assert.deepEqual(
    resolveSetupCommand({
      settingsSetupCommand: 'make deps',
      repoSetupYaml: 'setup: pnpm install',
      presentLockfiles: ['Cargo.lock'],
    }),
    { command: 'make deps', source: 'settings' },
  );
  assert.deepEqual(
    resolveSetupCommand({
      settingsSetupCommand: '   ',
      repoSetupYaml: 'setup: pnpm install && pnpm build',
      presentLockfiles: ['Cargo.lock'],
    }),
    { command: 'pnpm install && pnpm build', source: 'repo-file' },
  );
  assert.deepEqual(
    resolveSetupCommand({
      presentLockfiles: ['pnpm-lock.yaml', 'Cargo.lock'],
    }),
    { command: 'pnpm install --frozen-lockfile && cargo fetch', source: 'auto' },
  );
  assert.deepEqual(resolveSetupCommand({ presentLockfiles: [] }), { command: null, source: 'none' });
});

test('shouldRefreshWarmSnapshotForPush matches lockfiles and .tulipfarm/setup.yml only', () => {
  assert.equal(shouldRefreshWarmSnapshotForPush(['src/index.ts', 'README.md']), false);
  assert.equal(shouldRefreshWarmSnapshotForPush(['.tulipfarm/setup.yml']), true);
  assert.equal(shouldRefreshWarmSnapshotForPush(['apps/web/pnpm-lock.yaml']), true);
  assert.equal(shouldRefreshWarmSnapshotForPush(['Cargo.lock']), true);
  assert.equal(shouldRefreshWarmSnapshotForPush(['go.sum']), true);
});

test('extractGitHubPushChanges extracts repository, branch, and changed files from push payload', () => {
  assert.deepEqual(
    extractGitHubPushChanges({
      ref: 'refs/heads/main',
      repository: { full_name: 'TulipFarm/Demo' },
      commits: [
        { added: ['pnpm-lock.yaml'], modified: ['package.json'], removed: [] },
        { added: [], modified: ['.tulipfarm/setup.yml'], removed: ['yarn.lock'] },
      ],
    }),
    {
      repository: 'tulipfarm/demo',
      branch: 'main',
      changedPaths: ['pnpm-lock.yaml', 'package.json', '.tulipfarm/setup.yml', 'yarn.lock'],
    },
  );
  assert.equal(
    extractGitHubPushChanges({ ref: 'refs/tags/v1.0.0', repository: { full_name: 'TulipFarm/Demo' } }),
    null,
  );
  assert.equal(
    extractGitHubPushChanges({ ref: 'refs/heads/main', deleted: true, repository: { full_name: 'TulipFarm/Demo' } }),
    null,
  );
});

test('parseWarmSnapshotMeta extracts commitSha, lockfileHash, and setupHash', () => {
  const out = 'done\nTF_WARM_SNAPSHOT_META={"commitSha":"abc123","lockfileHash":"def456","setupHash":"ghi789"}\n';
  assert.deepEqual(parseWarmSnapshotMeta(out), {
    commitSha: 'abc123',
    lockfileHash: 'def456',
    setupHash: 'ghi789',
  });
  assert.deepEqual(parseWarmSnapshotMeta('no meta here'), {
    commitSha: '',
    lockfileHash: '',
    setupHash: '',
  });
});

test('buildWarmSnapshotScript clones repo without a token and runs setup', () => {
  const script = buildWarmSnapshotScript({
    repository: 'TulipFarm/Demo',
    branch: 'main',
    settingsSetupCommand: 'pnpm install --frozen-lockfile',
  });
  assert.ok(script.includes('https://github.com/tulipfarm/demo.git'));
  assert.ok(!script.includes('GITHUB_TOKEN'));
  assert.ok(script.includes("SETTINGS_CMD='pnpm install --frozen-lockfile'"));
  assert.ok(script.includes('TF_WARM_SNAPSHOT_META='));
});

test('buildWarmSnapshot boots without cache volume, snapshots, and deletes previous template', async () => {
  const prepared: Parameters<ExecutionBackend['prepare']>[0][] = [];
  const snapshotted: { allocationId: string; name: string }[] = [];
  const deleted: string[] = [];
  let destroyed = false;

  const stdoutChunk = Buffer.from(
    'TF_WARM_SNAPSHOT_META={"commitSha":"deadbeef","lockfileHash":"lk1","setupHash":"st1"}\n',
  ).toString('base64');

  const backend: ExecutionBackend = {
    descriptor: {
      capabilities: {
        isolation: 'microvm',
        network: 'public-only',
        hardDeadlines: true,
        reconnect: true,
        previews: false,
        volumes: true,
        snapshots: true,
      },
      profiles: [
        {
          id: 'default',
          resources: { kind: 'limited', cpuMillis: 2000, memoryMiB: 4096, diskBytes: 10 * 1024 ** 3 },
          template: 'coding',
        },
      ],
    },
    async prepare(input) {
      prepared.push(input);
      return { state: 'ready' };
    },
    async inspect() {
      return { state: 'ready' };
    },
    async destroy() {
      destroyed = true;
      return { state: 'stopped' };
    },
    async startJob() {
      return { state: 'completed', exitCode: 0 };
    },
    async inspectJob() {
      return { state: 'completed', exitCode: 0 };
    },
    async stopJob() {
      return { state: 'cancelled' };
    },
    async *readOutput(): AsyncIterable<ExecutionOutput> {
      yield { kind: 'chunk', sequence: 1, stream: 'stdout', data: stdoutChunk };
      yield { kind: 'end', sequence: 2 };
    },
    async *listFiles() {},
    async *readFile() {},
    async writeFile() {},
    async removeFile() {},
    async snapshot(input) {
      snapshotted.push({ allocationId: input.allocationId, name: input.name });
    },
    async deleteSnapshot(input) {
      deleted.push(input.name);
    },
  };

  const configuration: RunnableExecutionConfiguration = {
    mode: 'extension',
    policyRevision: '0'.repeat(64),
    policy: {
      version: 1,
      baseRevision: '0'.repeat(64),
      defaultProfile: 'default',
      profiles: backend.descriptor.profiles,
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

  let queries = 0;
  const runtime = {
    async transaction<T>(
      _workspaceId: string,
      _compat: unknown,
      fn: (tx: {
        schema: string;
        workspaceId: string;
        commonVersion: number;
        client: { query: (sql: string, params?: unknown[]) => Promise<{ rows: unknown[] }> };
      }) => Promise<T>,
    ): Promise<T> {
      return fn({
        schema: 'ws_test',
        workspaceId: 'ws-1',
        commonVersion: 173,
        client: {
          async query(sql: string) {
            queries += 1;
            if (sql.includes('FOR UPDATE')) {
              return {
                rows: [
                  {
                    revision: 1,
                    snapshot_name: 'tf-warm-old-1',
                    status: 'ready',
                    stale: false,
                  },
                ],
              };
            }
            if (sql.includes('tf_coding_repo_settings')) {
              return { rows: [{ setup_command: 'pnpm install --frozen-lockfile' }] };
            }
            return { rows: [] };
          },
        },
      });
    },
  };

  const result = await buildWarmSnapshot({
    backend,
    configuration,
    runtime: runtime as never,
    workspaceId: 'ws-1',
    repository: 'TulipFarm/Demo',
    branch: 'main',
    githubToken: 'ghs_secret',
    memoryMiB: 4096,
    cpuMillis: 2000,
  });

  assert.equal(result.status, 'ready');
  assert.equal(prepared.length, 1);
  assert.equal(prepared[0]?.cache, undefined);
  assert.equal(prepared[0]?.env, undefined);
  assert.deepEqual(prepared[0]?.secrets, [
    {
      name: 'git',
      value: Buffer.from('x-access-token:ghs_secret').toString('base64'),
      hosts: ['github.com'],
      header: 'Authorization',
      format: 'Basic {value}',
    },
  ]);
  assert.equal(snapshotted.length, 1);
  assert.ok(snapshotted[0]?.name.endsWith('-2'));
  assert.deepEqual(deleted, ['tf-warm-old-1']);
  assert.equal(destroyed, true);
  assert.ok(queries >= 4);
});
