import { Link } from '@tanstack/react-router';
import { WorkflowIcon } from '@tulipfarm/icons';
import { Button } from '@tulipfarm/sprout/button';
import { Popover, PopoverContent, PopoverTitle, PopoverTrigger } from '@tulipfarm/sprout/popover';
import type { TableWorkflows } from './api';

export function WorkflowLinks({
  workflows,
  workspaceSlug,
  label,
  align,
}: {
  workflows: TableWorkflows;
  workspaceSlug: string;
  label: string;
  align: 'start' | 'end';
}) {
  const count = `${workflows.length} ${workflows.length === 1 ? 'workflow' : 'workflows'}`;
  return (
    <Popover>
      <PopoverTrigger render={<Button size="sm" variant="link" />} aria-label={`View ${count} using ${label}`}>
        {count}
      </PopoverTrigger>
      <PopoverContent size="menu" align={align}>
        <div className="p-1">
          <div className="px-3 py-2 wrap-anywhere">
            <PopoverTitle>Workflows using {label}</PopoverTitle>
          </div>
          <ul className="max-h-64 overflow-y-auto">
            {workflows.map(workflow => (
              <li key={workflow.id} className="grid grid-cols-1 rounded-md hover:bg-muted focus-within:bg-muted">
                <Link to="/$workspaceSlug/workflows/$workflowId" params={{ workspaceSlug, workflowId: workflow.id }}>
                  <span className="flex min-h-11 w-full items-center gap-2 px-3 py-2 text-sm">
                    <WorkflowIcon size="sm" aria-hidden="true" />
                    <span className="min-w-0 flex-1 wrap-anywhere">{workflow.name}</span>
                    <span className="text-xs text-muted-foreground">{workflow.status}</span>
                  </span>
                </Link>
              </li>
            ))}
          </ul>
        </div>
      </PopoverContent>
    </Popover>
  );
}
