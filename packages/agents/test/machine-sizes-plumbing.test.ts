import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import {
  resolveExecutionProfileForMemory,
  type ExecutionBackend,
  type ExecutionConfiguration,
  type ExecutionProfile,
} from '@tulipfarm/execution-contract';
import { createBrowserHostClient } from '@tulipfarm/browser';
import { createChatExecution, runIsolated } from '../src/chat-execution.ts';

const configuration: Exclude<ExecutionConfiguration, { mode: 'off' }> = {
  mode: 'extension',
  policyRevision: 'a'.repeat(64),
  policy: {
    version: 1,
    baseRevision: 'b'.repeat(64),
    defaultProfile: 'standard',
    profiles: [
      {
        id: 'standard',
        template: 'base-template',
        resources: { kind: 'limited', memoryMiB: 2048, cpuMillis: 2000, diskBytes: 8 * 1024 * 1024 * 1024 },
      },
      {
        id: 'large',
        resources: { kind: 'limited', memoryMiB: 8192, cpuMillis: 4000, diskBytes: 16 * 1024 * 1024 * 1024 },
      },
      {
        id: 'shared',
        resources: { kind: 'shared' },
      },
    ],
    network: 'public-only',
    idleTimeoutSeconds: 300,
    limits: {
      jobTimeoutSeconds: 60,
      stopGraceSeconds: 1,
    },
  },
};

test('resolveExecutionProfileForMemory selects matching profile, overrides limited memory and cpu, and leaves shared unchanged', () => {
  const matched = resolveExecutionProfileForMemory(configuration, { memoryMiB: 8192, cpuMillis: 4000 });
  assert.equal(matched.id, 'large');
  assert.equal(matched.template, 'base-template');
  assert.equal(matched.resources.kind, 'limited');
  if (matched.resources.kind === 'limited') {
    assert.equal(matched.resources.memoryMiB, 8192);
    assert.equal(matched.resources.cpuMillis, 4000);
  }

  const overridden = resolveExecutionProfileForMemory(configuration, { memoryMiB: 4096, cpuMillis: 8000 });
  assert.equal(overridden.id, 'standard');
  assert.equal(overridden.resources.kind, 'limited');
  if (overridden.resources.kind === 'limited') {
    assert.equal(overridden.resources.memoryMiB, 4096);
    assert.equal(overridden.resources.cpuMillis, 8000);
  }

  const cpuOnlyOverride = resolveExecutionProfileForMemory(configuration, { memoryMiB: 8192, cpuMillis: 2000 });
  assert.equal(cpuOnlyOverride.id, 'standard');
  assert.equal(cpuOnlyOverride.resources.kind, 'limited');
  if (cpuOnlyOverride.resources.kind === 'limited') {
    assert.equal(cpuOnlyOverride.resources.memoryMiB, 8192);
    assert.equal(cpuOnlyOverride.resources.cpuMillis, 2000);
  }

  const shared = resolveExecutionProfileForMemory(configuration, {
    profileId: 'shared',
    memoryMiB: 4096,
    cpuMillis: 4000,
  });
  assert.equal(shared.id, 'shared');
  assert.deepEqual(shared.resources, { kind: 'shared' });

  const fallback = resolveExecutionProfileForMemory(configuration);
  assert.equal(fallback.id, 'standard');
});

test('runIsolated and createChatExecution propagate resolved memoryMiB and cpuMillis into the execution backend profile', async () => {
  const seenProfiles: ExecutionProfile[] = [];
  const backend: ExecutionBackend = {
    async prepare(request) {
      seenProfiles.push(request.profile);
      return { state: 'ready' };
    },
    async inspect() {
      return { state: 'ready' };
    },
    async startJob() {
      return { state: 'running' };
    },
    async inspectJob() {
      return { state: 'completed', exitCode: 0 };
    },
    async *readOutput() {
      yield { kind: 'end', sequence: 1 };
    },
    async destroy() {
      return { state: 'stopped' };
    },
  };

  await runIsolated(backend, configuration, {
    workspaceId: 'ws-1',
    areaId: 'area-1',
    memoryMiB: 4096,
    cpuMillis: 8000,
    command: { kind: 'shell', script: 'echo ok' },
    timeoutMs: 5_000,
  });

  const chat = createChatExecution(backend, configuration, {
    resolveMemoryMiB: async workspaceId => (workspaceId === 'ws-2' ? 8192 : 4096),
    resolveCpuMillis: async workspaceId => (workspaceId === 'ws-2' ? 4000 : 2000),
  });
  const result = await chat({
    workspaceId: 'ws-2',
    conversationId: 'conv-2',
    language: 'bash',
    code: 'echo ok',
  });
  assert.equal(result?.state, 'completed');

  assert.equal(seenProfiles.length, 2);
  assert.equal(seenProfiles[0]?.resources.kind, 'limited');
  if (seenProfiles[0]?.resources.kind === 'limited') {
    assert.equal(seenProfiles[0].resources.memoryMiB, 4096);
    assert.equal(seenProfiles[0].resources.cpuMillis, 8000);
  }
  assert.equal(seenProfiles[1]?.id, 'large');
  assert.equal(seenProfiles[1]?.resources.kind, 'limited');
  if (seenProfiles[1]?.resources.kind === 'limited') {
    assert.equal(seenProfiles[1].resources.memoryMiB, 8192);
    assert.equal(seenProfiles[1].resources.cpuMillis, 4000);
  }
});

test('createBrowserHostClient forwards memoryMiB and cpuMillis to router and HTTP open requests', async () => {
  let routerOptions: { memoryMiB?: number; cpuMillis?: number } | undefined;
  let capturedBody: unknown;
  const sessionId = randomUUID();
  const statePayload = {
    sessionId,
    url: 'about:blank',
    title: '',
    needsPerson: null,
    signIn: null,
    logins: [],
    usage: { activeSeconds: 0, openSeconds: 0, actions: 0 },
  };

  const routerClient = createBrowserHostClient(
    {
      async open(_sessionId, options) {
        routerOptions = options;
        return { endpoint: 'http://browser.test', headers: {} };
      },
      async locate() {
        return { endpoint: 'http://browser.test', headers: {} };
      },
      async close() {},
    },
    async (_input, init) => {
      capturedBody = init?.body ? JSON.parse(String(init.body)) : undefined;
      return new Response(JSON.stringify(statePayload), {
        status: 200,
        headers: { 'content-type': 'application/json' },
      });
    },
  );

  await routerClient.open(sessionId, { memoryMiB: 8192, cpuMillis: 4000 });
  assert.deepEqual(routerOptions, { memoryMiB: 8192, cpuMillis: 4000 });
  assert.deepEqual(capturedBody, { sessionId });
});
