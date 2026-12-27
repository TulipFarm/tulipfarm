import { z } from 'zod';

export const MACHINE_SIZE_MEMORY_MIB_OPTIONS = [1024, 2048, 4096, 8192, 16384] as const;

export const DEFAULT_MACHINE_MEMORY_MIB = 4096 as const;

export const MACHINE_SIZE_CPU_MILLIS_OPTIONS = [1000, 2000, 4000, 8000] as const;

export const DEFAULT_MACHINE_CPU_MILLIS = 2000 as const;

export const machineMemoryMiBSchema = z.union([
  z.literal(1024),
  z.literal(2048),
  z.literal(4096),
  z.literal(8192),
  z.literal(16384),
]);

export type MachineMemoryMiB = z.infer<typeof machineMemoryMiBSchema>;

export const machineCpuMillisSchema = z.union([z.literal(1000), z.literal(2000), z.literal(4000), z.literal(8000)]);

export type MachineCpuMillis = z.infer<typeof machineCpuMillisSchema>;

export const DEFAULT_SANDBOX_LIMIT = 10;

export const MAX_SANDBOX_LIMIT = 2147483647;

export const sandboxLimitSchema = z.number().int().min(1).max(MAX_SANDBOX_LIMIT);

export const machineSizeSettingsSchema = z.object({
  revision: z.number().int().nonnegative(),
  codingMemoryMiB: machineMemoryMiBSchema,
  browserMemoryMiB: machineMemoryMiBSchema,
  executionMemoryMiB: machineMemoryMiBSchema,
  codingCpuMillis: machineCpuMillisSchema,
  browserCpuMillis: machineCpuMillisSchema,
  executionCpuMillis: machineCpuMillisSchema,
  sandboxLimit: sandboxLimitSchema.default(DEFAULT_SANDBOX_LIMIT),
});

export type MachineSizeSettings = z.infer<typeof machineSizeSettingsSchema>;

export const defaultMachineSizeSettings: MachineSizeSettings = Object.freeze({
  revision: 0,
  codingMemoryMiB: DEFAULT_MACHINE_MEMORY_MIB,
  browserMemoryMiB: DEFAULT_MACHINE_MEMORY_MIB,
  executionMemoryMiB: DEFAULT_MACHINE_MEMORY_MIB,
  codingCpuMillis: DEFAULT_MACHINE_CPU_MILLIS,
  browserCpuMillis: DEFAULT_MACHINE_CPU_MILLIS,
  executionCpuMillis: DEFAULT_MACHINE_CPU_MILLIS,
  sandboxLimit: DEFAULT_SANDBOX_LIMIT,
});
