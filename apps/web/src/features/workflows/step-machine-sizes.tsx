import { useId, useState } from 'react';
import type { z } from 'zod';
import {
  DEFAULT_CODE_STEP_CPU_MILLIS,
  DEFAULT_CODE_STEP_MEMORY_MIB,
  workflowSchema,
} from '@tulipfarm/workflows/contracts';
import {
  MACHINE_SIZE_CPU_MILLIS_OPTIONS,
  MACHINE_SIZE_MEMORY_MIB_OPTIONS,
} from '@tulipfarm/workspaces/machine-sizes-contracts';
import { Alert, AlertDescription } from '@tulipfarm/sprout/alert';
import { Label } from '@tulipfarm/sprout/label';
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@tulipfarm/sprout/select';
import { useWorkspaceMachineSizes } from '@/features/settings/machine-sizes-api';
import { useAutoReview } from '@/features/settings/use-auto-review';
import { activateSavedWorkflow } from './activation-feedback';
import { workflowRequest, WorkflowRequestError } from './api';
import { formatCpu, formatMemory, type MachineStep } from './step-machine';

type Workflow = z.infer<typeof workflowSchema>;
type Machine = NonNullable<MachineStep['machine']>;

const agentNames = { 'claude-code': 'Claude Code', codex: 'Codex', copilot: 'Copilot', pi: 'Pi' };
const languageNames = { javascript: 'JavaScript', typescript: 'TypeScript', python: 'Python', bash: 'Bash' };

type SectionProps = {
  workspaceId: string;
  workflow: Workflow;
  blocked: boolean;
  onSaved: (workflow: Workflow, notice: string) => void;
  onDenied: () => void;
};

export function StepMachineSizes({ workspaceId, workflow, blocked, onSaved, onDenied }: SectionProps) {
  const steps = workflow.definition.steps.filter(
    (step): step is MachineStep => step.kind === 'code' || step.kind === 'coding',
  );
  if (!steps.length || !workflow.capabilities.manage || workflow.archivedAt) return null;
  return (
    <MachineSizesSection
      workspaceId={workspaceId}
      workflow={workflow}
      steps={steps}
      blocked={blocked}
      onSaved={onSaved}
      onDenied={onDenied}
    />
  );
}

function MachineSizesSection({
  workspaceId,
  workflow,
  steps,
  blocked,
  onSaved,
  onDenied,
}: SectionProps & { steps: MachineStep[] }) {
  const { auto } = useAutoReview(workspaceId);
  const sizes = useWorkspaceMachineSizes(workspaceId);
  const coding = sizes.state.kind === 'ready' ? sizes.state.data : null;
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);

  async function save(step: MachineStep, change: Partial<Machine>) {
    setBusy(true);
    setFailure(null);
    const machine = { ...step.machine, ...change };
    if (!machine.cpuMillis) delete machine.cpuMillis;
    if (!machine.memoryMiB) delete machine.memoryMiB;
    const next = { ...step, machine };
    if (!Object.keys(machine).length) delete (next as MachineStep).machine;
    try {
      const saved = workflowSchema.parse(
        await workflowRequest(`/workspaces/${workspaceId}/workflows/${workflow.id}`, 'PUT', {
          revision: crypto.randomUUID(),
          expectedRevision: workflow.revision,
          definition: {
            ...workflow.definition,
            steps: workflow.definition.steps.map(item => (item.id === step.id ? next : item)),
          },
        }),
      );
      if (auto && saved.enabled && workflow.activeRevision === workflow.revision) {
        const activated = await activateSavedWorkflow(workspaceId, saved);
        return onSaved(activated.workflow, activated.notice);
      }
      onSaved(
        saved,
        saved.enabled ? 'Machine size saved. Activate the saved revision to use it.' : 'Machine size saved.',
      );
    } catch (error) {
      if (error instanceof WorkflowRequestError && [401, 403, 404].includes(error.status)) return onDenied();
      setFailure(
        error instanceof WorkflowRequestError && ['stale-revision', 'revision-conflict'].includes(error.code)
          ? 'This workflow changed since you opened it. Refresh the page and pick the size again.'
          : 'Couldn’t save the machine size. Try again.',
      );
    } finally {
      setBusy(false);
    }
  }

  return (
    <section aria-labelledby="step-machine-sizes" className="space-y-3">
      <div className="space-y-1">
        <h2 id="step-machine-sizes" className="text-base font-semibold">
          Machine sizes
        </h2>
        <p className="max-w-prose text-sm text-muted-foreground">
          Set the CPU and memory for each step that runs code. Raise them only when a step needs more.
        </p>
      </div>
      <ul className="divide-y divide-border rounded-xl border border-border">
        {steps.map(step => (
          <MachineSizeRow
            key={step.id}
            step={step}
            defaults={
              step.kind === 'code'
                ? { cpuMillis: DEFAULT_CODE_STEP_CPU_MILLIS, memoryMiB: DEFAULT_CODE_STEP_MEMORY_MIB }
                : { cpuMillis: coding?.codingCpuMillis, memoryMiB: coding?.codingMemoryMiB }
            }
            disabled={blocked || busy}
            onChange={change => void save(step, change)}
          />
        ))}
      </ul>
      {failure && (
        <Alert variant="destructive">
          <AlertDescription>{failure}</AlertDescription>
        </Alert>
      )}
    </section>
  );
}

function MachineSizeRow({
  step,
  defaults,
  disabled,
  onChange,
}: {
  step: MachineStep;
  defaults: { cpuMillis: number | undefined; memoryMiB: number | undefined };
  disabled: boolean;
  onChange: (change: Partial<Machine>) => void;
}) {
  return (
    <li className="grid gap-3 px-4 py-3 sm:grid-cols-3 sm:items-end">
      <div className="min-w-0 space-y-0.5">
        <p className="truncate text-sm font-medium">{step.id}</p>
        <p className="truncate text-sm text-muted-foreground">
          {step.kind === 'code' ? `${languageNames[step.language]} code` : agentNames[step.agent]}
        </p>
      </div>
      <SizeSelect
        label="CPU"
        step={step.id}
        options={MACHINE_SIZE_CPU_MILLIS_OPTIONS}
        format={formatCpu}
        value={step.machine?.cpuMillis}
        fallback={defaults.cpuMillis}
        disabled={disabled}
        onChange={cpuMillis => onChange({ cpuMillis })}
      />
      <SizeSelect
        label="Memory"
        step={step.id}
        options={MACHINE_SIZE_MEMORY_MIB_OPTIONS}
        format={formatMemory}
        value={step.machine?.memoryMiB}
        fallback={defaults.memoryMiB}
        disabled={disabled}
        onChange={memoryMiB => onChange({ memoryMiB })}
      />
    </li>
  );
}

function SizeSelect<Size extends number>({
  label,
  step,
  options,
  format,
  value,
  fallback,
  disabled,
  onChange,
}: {
  label: string;
  step: string;
  options: readonly Size[];
  format: (size: number) => string;
  value: Size | undefined;
  fallback: number | undefined;
  disabled: boolean;
  onChange: (value: Size | undefined) => void;
}) {
  const id = useId();
  const fallbackLabel = fallback ? `Default (${format(fallback)})` : 'Default';
  return (
    <div className="grid gap-1.5">
      <Label htmlFor={id}>{label}</Label>
      <Select
        value={value ? String(value) : 'default'}
        disabled={disabled}
        onValueChange={next => {
          const size = options.find(option => String(option) === next);
          if (size !== value) onChange(size);
        }}
      >
        <SelectTrigger id={id} aria-label={`${label} for ${step}`} width="full" size="sm">
          <SelectValue>{value ? format(value) : fallbackLabel}</SelectValue>
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="default">{fallbackLabel}</SelectItem>
          {options.map(option => (
            <SelectItem key={option} value={String(option)}>
              {format(option)}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </div>
  );
}
