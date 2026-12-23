import { Link } from '@tanstack/react-router';
import { Button } from '@tulipfarm/sprout/button';
import { Skeleton } from '@tulipfarm/sprout/skeleton';
import { DataListLink } from '@/components/data-list';
import type { TaskSummary } from './api';
import { useTaskIdentity } from './queries';
export { useTaskIdentity } from './queries';

export function TaskIdentity({ workspaceId, slug, task }: { workspaceId: string; slug: string; task: TaskSummary }) {
  const read = useTaskIdentity(workspaceId, task.id, task.agentId, task.agentLifecycle, task.historyAvailable);
  const hidden = task.historyAvailable === false;
  if (!hidden && read.state.kind === 'loading')
    return (
      <div role="status" aria-label="Loading task identity">
        <Skeleton />
      </div>
    );
  if (hidden || read.state.kind !== 'ready')
    return (
      <div className="space-y-2">
        <p>Task request unavailable. Check your source access{hidden ? '.' : ' or retry.'}</p>
        <div className="flex flex-wrap gap-2">
          {!hidden && (
            <Button variant="outline" onClick={() => void read.refresh()}>
              Retry task identity
            </Button>
          )}
          <Button
            variant="link"
            nativeButton={false}
            render={<Link to="/$workspaceSlug/agent-tasks/$taskId" params={{ workspaceSlug: slug, taskId: task.id }} />}
          >
            Check task {task.id.slice(0, 8)}
          </Button>
        </div>
      </div>
    );
  return (
    <div className="grid min-w-0 grid-cols-1 gap-1">
      <DataListLink
        render={<Link to="/$workspaceSlug/agent-tasks/$taskId" params={{ workspaceSlug: slug, taskId: task.id }} />}
      >
        {read.state.data.title}
      </DataListLink>
      <p className="break-words text-sm text-muted-foreground">{read.state.data.agent}</p>
      {read.state.error && (
        <p role="alert">
          Task identity could not refresh.{' '}
          <Button variant="link" onClick={() => void read.refresh()}>
            Retry task identity
          </Button>
        </p>
      )}
    </div>
  );
}

export function taskTime(value: string) {
  return new Date(value).toLocaleString(undefined, { dateStyle: 'medium', timeStyle: 'short' });
}
