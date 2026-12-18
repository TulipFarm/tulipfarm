import type { PlanView } from '@tulipfarm/agents/plan-contracts';

export function blockedPrerequisiteChecks(view: Partial<Pick<PlanView, 'lifecycle' | 'pause' | 'planning' | 'tasks'>>) {
  if (view.lifecycle !== 'paused' || view.pause !== 'progress') return [];
  const blocked = (view.planning?.prerequisites ?? []).filter(check => check.status === 'blocked' && !check.optional);
  if (!blocked.length) return [];
  const work = (view.tasks ?? []).filter(task => task.kind === 'work');
  if (work.some(task => task.state !== 'blocked' && task.state !== 'completed')) return [];
  return blocked;
}
