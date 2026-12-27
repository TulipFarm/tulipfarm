import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  DEFAULT_MACHINE_CPU_MILLIS,
  DEFAULT_MACHINE_MEMORY_MIB,
  MACHINE_SIZE_CPU_MILLIS_OPTIONS,
  MACHINE_SIZE_MEMORY_MIB_OPTIONS,
  defaultMachineSizeSettings,
  machineCpuMillisSchema,
  machineMemoryMiBSchema,
  machineSizeSettingsSchema,
} from '../src/machine-sizes-contracts.ts';
import {
  MACHINE_SIZES_COMMON_VERSION,
  loadWorkspaceMachineSizes,
  readMachineSizeSettings,
  type MachineSizeTransaction,
} from '../src/machine-sizes.ts';

test('machine size settings default to 4 GiB and 2 vCPU and validate allowed tiers', () => {
  assert.equal(DEFAULT_MACHINE_MEMORY_MIB, 4096);
  assert.equal(DEFAULT_MACHINE_CPU_MILLIS, 2000);
  assert.deepEqual(defaultMachineSizeSettings, {
    codingMemoryMiB: 4096,
    browserMemoryMiB: 4096,
    executionMemoryMiB: 4096,
    codingCpuMillis: 2000,
    browserCpuMillis: 2000,
    executionCpuMillis: 2000,
    sandboxLimit: 10,
    revision: 0,
  });

  for (const memoryMiB of MACHINE_SIZE_MEMORY_MIB_OPTIONS) {
    assert.equal(machineMemoryMiBSchema.parse(memoryMiB), memoryMiB);
  }

  for (const invalid of [0, 512, 1536, 3072, 32768, '4096', null]) {
    assert.equal(machineMemoryMiBSchema.safeParse(invalid).success, false);
  }

  for (const cpuMillis of MACHINE_SIZE_CPU_MILLIS_OPTIONS) {
    assert.equal(machineCpuMillisSchema.parse(cpuMillis), cpuMillis);
  }

  for (const invalid of [0, 500, 1500, 3000, 16000, '2000', null]) {
    assert.equal(machineCpuMillisSchema.safeParse(invalid).success, false);
  }

  assert.equal(
    machineSizeSettingsSchema.safeParse({
      codingMemoryMiB: 8192,
      browserMemoryMiB: 4096,
      executionMemoryMiB: 2048,
      codingCpuMillis: 4000,
      browserCpuMillis: 2000,
      executionCpuMillis: 1000,
      revision: 2,
    }).success,
    true,
  );
  assert.equal(
    machineSizeSettingsSchema.safeParse({
      codingMemoryMiB: 3000,
      browserMemoryMiB: 4096,
      executionMemoryMiB: 4096,
      codingCpuMillis: 2000,
      browserCpuMillis: 2000,
      executionCpuMillis: 2000,
      revision: 0,
    }).success,
    false,
  );
  assert.equal(
    machineSizeSettingsSchema.safeParse({
      codingMemoryMiB: 4096,
      browserMemoryMiB: 4096,
      executionMemoryMiB: 4096,
      codingCpuMillis: 3000,
      browserCpuMillis: 2000,
      executionCpuMillis: 2000,
      revision: 0,
    }).success,
    false,
  );
});

test('readMachineSizeSettings falls back to 4 GiB defaults before migration 0143 or when row is absent', async () => {
  let queried = false;
  const oldTx: MachineSizeTransaction = {
    schema: 'ws_test',
    commonVersion: MACHINE_SIZES_COMMON_VERSION - 1,
    client: {
      async query() {
        queried = true;
        return { rows: [], rowCount: 0 };
      },
    },
  };
  assert.deepEqual(await readMachineSizeSettings(oldTx), defaultMachineSizeSettings);
  assert.equal(queried, false);

  const emptyTx: MachineSizeTransaction = {
    schema: 'ws_test',
    commonVersion: MACHINE_SIZES_COMMON_VERSION,
    client: {
      async query() {
        return { rows: [], rowCount: 0 };
      },
    },
  };
  assert.deepEqual(await readMachineSizeSettings(emptyTx), defaultMachineSizeSettings);
});

test('readMachineSizeSettings and loadWorkspaceMachineSizes return stored workspace values', async () => {
  const updatedAt = new Date('2026-04-02T12:30:00.000Z');
  const tx: MachineSizeTransaction = {
    schema: 'ws_test',
    commonVersion: MACHINE_SIZES_COMMON_VERSION,
    client: {
      async query() {
        return {
          rows: [
            {
              coding_memory_mib: 8192,
              browser_memory_mib: 2048,
              execution_memory_mib: 16384,
              coding_cpu_millis: 4000,
              browser_cpu_millis: 1000,
              execution_cpu_millis: 8000,
              revision: 3,
              updated_at: updatedAt,
            },
          ],
          rowCount: 1,
        } as never;
      },
    },
  };

  const fromTx = await readMachineSizeSettings(tx);
  assert.deepEqual(fromTx, {
    codingMemoryMiB: 8192,
    browserMemoryMiB: 2048,
    executionMemoryMiB: 16384,
    codingCpuMillis: 4000,
    browserCpuMillis: 1000,
    executionCpuMillis: 8000,
    sandboxLimit: 10,
    revision: 3,
  });

  const fromRuntime = await loadWorkspaceMachineSizes(
    {
      transaction: async (_workspaceId, _compatibility, action) => action(tx),
    },
    'ws-1',
  );
  assert.deepEqual(fromRuntime, fromTx);
});
