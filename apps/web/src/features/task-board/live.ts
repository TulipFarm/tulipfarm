import { duration } from '@/lib/elapsed';
import { useFeatureRead } from '@/lib/query';
import { taskReads } from '@/features/tasks/queries';
import { taskApi, type TaskSummary } from '@/features/tasks/api';
import type { AssignmentActivity } from './api';

export function ago(value: string, now: number) {
  const elapsed = now - new Date(value).getTime();
  return elapsed < 60_000 ? 'just now' : `${duration(elapsed).split(' ')[0]} ago`;
}

export function useAssignmentRun(workspaceId: string, activity: AssignmentActivity | null, me: string | undefined) {
  const taskId = activity?.run?.taskId;
  const readable = Boolean(taskId) && activity?.sponsorMembershipId === me;
  const read = useFeatureRead({
    ...taskReads.summary(taskApi(workspaceId), taskId ?? 'none'),
    enabled: readable,
    pollWhile: (task: TaskSummary) => task.status === 'pending',
    interval: 1500,
    maxChecks: 1200,
    retry: () => false,
  });
  return readable && read.state.kind === 'ready' ? read.state.data : undefined;
}

export function currentStep(run: TaskSummary | undefined) {
  if (!run) return null;
  const running = [...run.activity].reverse().find(item => item.status === 'running');
  return running ? running.presentation.label : run.status === 'pending' ? 'Thinking…' : null;
}

export const sentence = (text: string) => (/[.!?]$/.test(text.trim()) ? text.trim() : `${text.trim()}.`);
