import { useState } from 'react';
import { ChevronDownIcon, ChevronRightIcon } from '@tulipfarm/icons';
import { Button } from '@tulipfarm/sprout/button';
import { Status, type StatusState } from '@tulipfarm/sprout/status';
import { ToolActivity } from '@tulipfarm/sprout/tool-activity';
import { toolVisual } from '@/features/chat/tool-labels';
import {
  groupExecutionSteps,
  resolveExecutionStages,
  type ActivityItem,
  type ExecutionPhase,
  type StageSlot,
} from './execution-steps-logic';

export { executionPhaseFromCard, executionPhaseFromRun, groupExecutionSteps } from './execution-steps-logic';

const trackClass: Record<StageSlot['state'], string> = {
  done: 'bg-muted-foreground',
  active: 'bg-info',
  waiting: 'bg-warning',
  failed: 'bg-destructive',
  upcoming: 'bg-border',
};

const statusForSlot: Partial<Record<StageSlot['state'], StatusState>> = {
  active: 'running',
  waiting: 'warning',
  failed: 'error',
};

export function ExecutionStageBar({ phase, hasCompletedSteps }: { phase: ExecutionPhase; hasCompletedSteps: boolean }) {
  const stages = resolveExecutionStages(phase, hasCompletedSteps);
  return (
    <ol aria-label="Execution stages" className="grid grid-cols-4 gap-2">
      {stages.map(stage => {
        const dot = statusForSlot[stage.state];
        const highlighted = stage.state === 'active' || stage.state === 'waiting' || stage.state === 'failed';
        return (
          <li key={stage.key} className="min-w-0 space-y-1.5">
            <div className={`h-0.5 rounded-full ${trackClass[stage.state]}`} />
            <div
              className={`flex items-center gap-1 truncate text-xs ${
                highlighted ? 'font-medium text-foreground' : 'text-muted-foreground'
              }`}
            >
              {dot && <Status state={dot} size="sm" tooltip={false} aria-hidden="true" />}
              <span className="truncate">{stage.label}</span>
            </div>
          </li>
        );
      })}
    </ol>
  );
}

export function GroupedExecutionSteps({ items }: { items: ActivityItem[] }) {
  const [expandedGroups, setExpandedGroups] = useState<Record<string, boolean>>({});
  if (items.length === 0) return null;
  const groups = groupExecutionSteps(items);
  const completedCount = items.filter(item => item.status === 'completed').length;

  const toggle = (id: string) => {
    setExpandedGroups(prev => ({ ...prev, [id]: !prev[id] }));
  };

  return (
    <section aria-label="Execution steps" className="space-y-2.5 rounded-lg border bg-card p-3.5">
      <div className="flex items-center justify-between gap-2">
        <h3 className="text-xs font-medium text-muted-foreground">Steps</h3>
        <span className="text-xs text-muted-foreground tabular-nums">
          {completedCount} of {items.length} completed
        </span>
      </div>
      <div className="space-y-1.5">
        {groups.map(group => {
          const grouped = group.items.length > 1;
          const expanded = Boolean(expandedGroups[group.id]);
          const summaryLabel = grouped ? `${group.label} (${group.items.length} steps)` : group.label;
          return (
            <div key={group.id} className="space-y-1">
              <div className="flex items-center justify-between gap-2">
                <div className="min-w-0 flex-1">
                  <ToolActivity
                    variant="stepper"
                    items={[
                      {
                        id: group.id,
                        label: summaryLabel,
                        status: group.status,
                        visual: toolVisual(group.tool, group.brand),
                      },
                    ]}
                  />
                </div>
                {grouped && (
                  <Button
                    type="button"
                    size="sm"
                    variant="ghost"
                    onClick={() => toggle(group.id)}
                    aria-expanded={expanded}
                  >
                    {expanded ? (
                      <ChevronDownIcon size="xs" aria-hidden="true" />
                    ) : (
                      <ChevronRightIcon size="xs" aria-hidden="true" />
                    )}
                    <span>{expanded ? 'Hide' : 'Details'}</span>
                  </Button>
                )}
              </div>
              {grouped && expanded && (
                <div className="ml-5 border-l pl-3">
                  <ToolActivity
                    variant="stepper"
                    items={group.items.map((item, idx) => ({
                      id: item.id,
                      label: `${item.presentation.label} #${idx + 1}`,
                      status: item.status,
                      visual: toolVisual(item.tool, item.presentation.brand),
                    }))}
                  />
                </div>
              )}
            </div>
          );
        })}
      </div>
    </section>
  );
}
