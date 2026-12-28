import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import { saveWorkspaceMachineSizesSchema, workspaceMachineSizesSchema } from '../dist/machine-sizes-contracts.js';
import { MachineSizesError, createMachineSizesService } from '../dist/machine-sizes.js';
import { WorkspaceSettingsError } from '../dist/settings.js';

function fakeStore(options: {
  role: 'admin' | 'member';
  stored?: {
    coding_memory_mib: number;
    browser_memory_mib: number;
    execution_memory_mib: number;
    coding_cpu_millis: number;
    browser_cpu_millis: number;
    execution_cpu_millis: number;
    sandbox_limit: number;
    revision: number;
  };
}) {
  const workspaceId = randomUUID();
  const userId = randomUUID();
  const membershipId = randomUUID();
  let row = options.stored ?? {
    coding_memory_mib: 4096,
    browser_memory_mib: 4096,
    execution_memory_mib: 4096,
    coding_cpu_millis: 2000,
    browser_cpu_millis: 2000,
    execution_cpu_millis: 2000,
    sandbox_limit: 25,
    revision: 0,
  };
  const audits: unknown[] = [];
  const store = {
    runtime: {
      async transaction<T>(_workspaceId: string, _compatibility: unknown, action: (tx: any) => Promise<T>): Promise<T> {
        return action({
          schema: 'ws_test',
          workspaceId,
          commonVersion: 201,
          client: {
            async query(sql: string, values: unknown[] = []) {
              if (sql.includes('tf_memberships')) {
                return {
                  rows: [
                    {
                      id: membershipId,
                      user_id: userId,
                      role: options.role,
                      status: 'active',
                      display_name: 'Test User',
                      email: 'test@example.com',
                    },
                  ],
                  rowCount: 1,
                };
              }
              if (sql.includes('tf_machine_sizes')) {
                return { rows: [row], rowCount: 1 };
              }
              if (sql.includes('tf_set_machine_sizes')) {
                const [
                  ,
                  ,
                  expectedRevision,
                  codingMem,
                  browserMem,
                  executionMem,
                  codingCpu,
                  browserCpu,
                  executionCpu,
                  limit,
                ] = values as [string, string, number, number, number, number, number, number, number, number];
                if (expectedRevision !== row.revision) {
                  return { rows: [{ saved: false }], rowCount: 1 };
                }
                row = {
                  coding_memory_mib: codingMem,
                  browser_memory_mib: browserMem,
                  execution_memory_mib: executionMem,
                  coding_cpu_millis: codingCpu,
                  browser_cpu_millis: browserCpu,
                  execution_cpu_millis: executionCpu,
                  sandbox_limit: limit,
                  revision: row.revision + 1,
                };
                return { rows: [{ saved: true }], rowCount: 1 };
              }
              if (sql.includes('tf_audit_events')) {
                audits.push(values);
                return { rows: [], rowCount: 1 };
              }
              return { rows: [{ ok: 1 }], rowCount: 1 };
            },
          },
        });
      },
    },
  };
  return { store, workspaceId, userId, audits };
}

test('machine sizes contracts validate payloads and reject extra fields', () => {
  assert.equal(
    saveWorkspaceMachineSizesSchema.safeParse({
      codingMemoryMiB: 8192,
      browserMemoryMiB: 4096,
      executionMemoryMiB: 4096,
      codingCpuMillis: 4000,
      browserCpuMillis: 2000,
      executionCpuMillis: 2000,
      expectedRevision: 0,
    }).success,
    true,
  );
  assert.equal(
    saveWorkspaceMachineSizesSchema.safeParse({
      codingMemoryMiB: 8192,
      browserMemoryMiB: 4096,
      executionMemoryMiB: 4096,
      codingCpuMillis: 4000,
      browserCpuMillis: 2000,
      executionCpuMillis: 2000,
      expectedRevision: 0,
      extra: true,
    }).success,
    false,
  );
  assert.equal(
    workspaceMachineSizesSchema.safeParse({
      codingMemoryMiB: 4096,
      browserMemoryMiB: 4096,
      executionMemoryMiB: 4096,
      codingCpuMillis: 2000,
      browserCpuMillis: 2000,
      executionCpuMillis: 2000,
      revision: 0,
      canManage: true,
    }).success,
    true,
  );
});

test('createMachineSizesService allows members to read, requires admins to save, and enforces optimistic locking', async () => {
  const member = fakeStore({ role: 'member' });
  const memberService = createMachineSizesService(member.store as never);
  const memberSnapshot = await memberService.snapshot(member.workspaceId, member.userId);
  assert.deepEqual(memberSnapshot, {
    codingMemoryMiB: 4096,
    browserMemoryMiB: 4096,
    executionMemoryMiB: 4096,
    codingCpuMillis: 2000,
    browserCpuMillis: 2000,
    executionCpuMillis: 2000,
    sandboxLimit: 25,
    revision: 0,
    canManage: false,
  });

  await assert.rejects(
    memberService.save(member.workspaceId, member.userId, {
      codingMemoryMiB: 8192,
      browserMemoryMiB: 4096,
      executionMemoryMiB: 4096,
      codingCpuMillis: 4000,
      browserCpuMillis: 2000,
      executionCpuMillis: 2000,
      expectedRevision: 0,
    }),
    error => error instanceof MachineSizesError && error.code === 'machine-sizes-admin-required',
  );

  const admin = fakeStore({ role: 'admin' });
  const adminService = createMachineSizesService(admin.store as never);
  const saved = await adminService.save(admin.workspaceId, admin.userId, {
    codingMemoryMiB: 8192,
    browserMemoryMiB: 2048,
    executionMemoryMiB: 16384,
    codingCpuMillis: 4000,
    browserCpuMillis: 1000,
    executionCpuMillis: 8000,
    expectedRevision: 0,
  });
  assert.equal(saved.codingMemoryMiB, 8192);
  assert.equal(saved.browserMemoryMiB, 2048);
  assert.equal(saved.executionMemoryMiB, 16384);
  assert.equal(saved.codingCpuMillis, 4000);
  assert.equal(saved.browserCpuMillis, 1000);
  assert.equal(saved.executionCpuMillis, 8000);
  assert.equal(saved.sandboxLimit, 25);
  assert.equal(saved.revision, 1);
  assert.equal(saved.canManage, true);
  assert.equal(admin.audits.length, 1);

  await assert.rejects(
    adminService.save(admin.workspaceId, admin.userId, {
      codingMemoryMiB: 4096,
      browserMemoryMiB: 4096,
      executionMemoryMiB: 4096,
      codingCpuMillis: 2000,
      browserCpuMillis: 2000,
      executionCpuMillis: 2000,
      expectedRevision: 0,
    }),
    error => error instanceof WorkspaceSettingsError && error.code === 'workspace-settings-revision-conflict',
  );
});
