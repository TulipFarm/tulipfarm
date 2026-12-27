import { z } from 'zod';
import {
  DEFAULT_MACHINE_CPU_MILLIS,
  DEFAULT_MACHINE_MEMORY_MIB,
  DEFAULT_SANDBOX_LIMIT,
  defaultMachineSizeSettings,
  MACHINE_SIZE_CPU_MILLIS_OPTIONS,
  MACHINE_SIZE_MEMORY_MIB_OPTIONS,
  MAX_SANDBOX_LIMIT,
  machineCpuMillisSchema,
  machineMemoryMiBSchema,
  machineSizeSettingsSchema,
  sandboxLimitSchema,
  type MachineCpuMillis,
  type MachineMemoryMiB,
  type MachineSizeSettings,
} from '@tulipfarm/workspace-storage/machine-sizes-contracts';

export {
  DEFAULT_MACHINE_CPU_MILLIS,
  DEFAULT_MACHINE_MEMORY_MIB,
  DEFAULT_SANDBOX_LIMIT,
  defaultMachineSizeSettings,
  MACHINE_SIZE_CPU_MILLIS_OPTIONS,
  MACHINE_SIZE_MEMORY_MIB_OPTIONS,
  MAX_SANDBOX_LIMIT,
  machineCpuMillisSchema,
  machineMemoryMiBSchema,
  machineSizeSettingsSchema,
  sandboxLimitSchema,
  type MachineCpuMillis,
  type MachineMemoryMiB,
  type MachineSizeSettings,
};

const revision = z.number().int().nonnegative();

export const workspaceMachineSizesSchema = machineSizeSettingsSchema.extend({
  canManage: z.boolean(),
});

export type WorkspaceMachineSizes = z.infer<typeof workspaceMachineSizesSchema>;

export const saveWorkspaceMachineSizesSchema = z.strictObject({
  expectedRevision: revision,
  codingMemoryMiB: machineMemoryMiBSchema,
  browserMemoryMiB: machineMemoryMiBSchema,
  executionMemoryMiB: machineMemoryMiBSchema,
  codingCpuMillis: machineCpuMillisSchema,
  browserCpuMillis: machineCpuMillisSchema,
  executionCpuMillis: machineCpuMillisSchema,
  sandboxLimit: sandboxLimitSchema.optional(),
});

export type SaveWorkspaceMachineSizes = z.infer<typeof saveWorkspaceMachineSizesSchema>;
