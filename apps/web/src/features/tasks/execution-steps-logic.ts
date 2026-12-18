import type { TaskSummary } from './api';

export type ExecutionPhase =
  | 'not-started'
  | 'queued'
  | 'working'
  | 'waiting'
  | 'waiting-approval'
  | 'waiting-clarification'
  | 'paused'
  | 'completed'
  | 'failed';

export type StageSlot = {
  key: string;
  label: string;
  state: 'done' | 'active' | 'waiting' | 'failed' | 'upcoming';
};

export type ActivityItem = TaskSummary['activity'][number];

export type StepGroup = {
  id: string;
  label: string;
  status: ActivityItem['status'];
  tool: string;
  brand?: ActivityItem['presentation']['brand'];
  items: ActivityItem[];
};

export function executionPhaseFromRun(status: TaskSummary['status']): ExecutionPhase {
  if (status === 'pending') return 'working';
  return status;
}

export function executionPhaseFromCard(
  cardState: 'queued' | 'working' | 'waiting' | 'done' | 'failed' | null,
  runStatus?: TaskSummary['status'],
): ExecutionPhase {
  if (runStatus) return executionPhaseFromRun(runStatus);
  if (cardState === 'done') return 'completed';
  if (cardState === null) return 'not-started';
  return cardState;
}

export function resolveExecutionStages(phase: ExecutionPhase, hasCompletedSteps: boolean): StageSlot[] {
  const queuedState: StageSlot['state'] = phase === 'not-started' ? 'upcoming' : phase === 'queued' ? 'active' : 'done';
  const investigatedState: StageSlot['state'] =
    phase === 'not-started' || phase === 'queued'
      ? 'upcoming'
      : phase === 'working' && !hasCompletedSteps
        ? 'active'
        : phase === 'failed' && !hasCompletedSteps
          ? 'failed'
          : 'done';
  const executionLabel =
    phase === 'waiting-approval'
      ? '3. Approval'
      : phase === 'waiting-clarification'
        ? '3. Question'
        : phase === 'waiting'
          ? '3. Waiting'
          : phase === 'paused'
            ? '3. Paused'
            : '3. Execution';
  const executionState: StageSlot['state'] =
    phase === 'not-started' || phase === 'queued'
      ? 'upcoming'
      : phase === 'working'
        ? hasCompletedSteps
          ? 'active'
          : 'upcoming'
        : phase === 'waiting' || phase === 'waiting-approval' || phase === 'waiting-clarification' || phase === 'paused'
          ? 'waiting'
          : phase === 'failed'
            ? hasCompletedSteps
              ? 'failed'
              : 'upcoming'
            : 'done';
  const doneState: StageSlot['state'] = phase === 'completed' ? 'done' : 'upcoming';

  return [
    { key: 'queued', label: '1. Queued', state: queuedState },
    { key: 'investigated', label: '2. Investigated', state: investigatedState },
    { key: 'execution', label: executionLabel, state: executionState },
    { key: 'done', label: '4. Done', state: doneState },
  ];
}

export function groupExecutionSteps(items: ActivityItem[]): StepGroup[] {
  const groups: StepGroup[] = [];
  for (const item of items) {
    const prev = groups.at(-1);
    const sameCompletedGroup =
      prev &&
      prev.status === 'completed' &&
      item.status === 'completed' &&
      prev.label === item.presentation.label &&
      prev.tool === item.tool;
    if (sameCompletedGroup) {
      prev.items.push(item);
    } else {
      groups.push({
        id: item.id,
        label: item.presentation.label,
        status: item.status,
        tool: item.tool,
        brand: item.presentation.brand,
        items: [item],
      });
    }
  }
  return groups;
}
