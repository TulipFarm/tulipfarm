import { qualified } from './names.ts';
import { commonCompatibility, type SqlClient } from './runtime.ts';
import {
  defaultMachineSizeSettings,
  machineSizeSettingsSchema,
  type MachineSizeSettings,
} from './machine-sizes-contracts.ts';

export {
  DEFAULT_MACHINE_CPU_MILLIS,
  DEFAULT_MACHINE_MEMORY_MIB,
  DEFAULT_SANDBOX_LIMIT,
  defaultMachineSizeSettings,
  MACHINE_SIZE_CPU_MILLIS_OPTIONS,
  MACHINE_SIZE_MEMORY_MIB_OPTIONS,
  machineCpuMillisSchema,
  machineMemoryMiBSchema,
  machineSizeSettingsSchema,
  type MachineCpuMillis,
  type MachineMemoryMiB,
  type MachineSizeSettings,
} from './machine-sizes-contracts.ts';

export const MACHINE_SIZES_COMMON_VERSION = 143;

export const SANDBOX_LIMIT_COMMON_VERSION = 201;

export type MachineSizeTransaction = {
  readonly client: SqlClient;
  readonly schema: string;
  readonly commonVersion?: number;
};

export type MachineSizeRuntime = {
  transaction<T>(
    workspaceId: string,
    compatibility: { readonly minimum: number; readonly maximum: number },
    action: (tx: MachineSizeTransaction) => Promise<T>,
  ): Promise<T>;
};

export async function readMachineSizeSettings(tx: MachineSizeTransaction): Promise<MachineSizeSettings> {
  if (tx.commonVersion !== undefined && tx.commonVersion < MACHINE_SIZES_COMMON_VERSION) {
    return defaultMachineSizeSettings;
  }
  const limited = tx.commonVersion === undefined || tx.commonVersion >= SANDBOX_LIMIT_COMMON_VERSION;
  const { rows } = await tx.client.query<{
    revision: number;
    coding_memory_mib: number;
    browser_memory_mib: number;
    execution_memory_mib: number;
    coding_cpu_millis: number;
    browser_cpu_millis: number;
    execution_cpu_millis: number;
    sandbox_limit?: number;
  }>(
    `SELECT revision, coding_memory_mib, browser_memory_mib, execution_memory_mib, coding_cpu_millis, browser_cpu_millis, execution_cpu_millis${limited ? ', sandbox_limit' : ''}
     FROM ${qualified(tx.schema, 'tf_machine_sizes')}
     WHERE id = 1`,
  );
  const row = rows[0];
  if (!row) return defaultMachineSizeSettings;
  return machineSizeSettingsSchema.parse({
    revision: row.revision,
    codingMemoryMiB: row.coding_memory_mib,
    browserMemoryMiB: row.browser_memory_mib,
    executionMemoryMiB: row.execution_memory_mib,
    codingCpuMillis: row.coding_cpu_millis,
    browserCpuMillis: row.browser_cpu_millis,
    executionCpuMillis: row.execution_cpu_millis,
    sandboxLimit: row.sandbox_limit,
  });
}

export async function loadWorkspaceMachineSizes(
  runtime: MachineSizeRuntime,
  workspaceId: string,
): Promise<MachineSizeSettings> {
  return runtime.transaction(workspaceId, commonCompatibility, tx => readMachineSizeSettings(tx));
}
