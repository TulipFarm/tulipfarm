import type { Definition } from '@tulipfarm/workflows/contracts';
import {
  DEFAULT_CODE_STEP_CPU_MILLIS,
  DEFAULT_CODE_STEP_MEMORY_MIB,
} from '@tulipfarm/workspaces/machine-sizes-contracts';

export type MachineStep = Extract<Definition['steps'][number], { kind: 'code' | 'coding' }>;

export const formatCpu = (cpuMillis: number) => `${cpuMillis / 1000} vCPU`;
export const formatMemory = (memoryMiB: number) => `${memoryMiB / 1024} GiB`;

export function describeStepMachine(step: MachineStep) {
  const { cpuMillis, memoryMiB } = step.machine ?? {};
  if (step.kind === 'code')
    return `${formatCpu(cpuMillis ?? DEFAULT_CODE_STEP_CPU_MILLIS)}, ${formatMemory(memoryMiB ?? DEFAULT_CODE_STEP_MEMORY_MIB)}`;
  if (!cpuMillis && !memoryMiB) return 'Workspace default for coding';
  return `${cpuMillis ? formatCpu(cpuMillis) : 'Workspace default CPU'}, ${memoryMiB ? formatMemory(memoryMiB) : 'workspace default memory'}`;
}
