import { useCallback, useMemo, useState, type ReactNode } from 'react';
import type { Definition } from '@tulipfarm/workflows/contracts';
import { BranchIcon, RefreshIcon } from '@tulipfarm/icons';
import { Badge } from '@tulipfarm/sprout/badge';
import { Button } from '@tulipfarm/sprout/button';
import { Alert, AlertDescription } from '@tulipfarm/sprout/alert';
import { WorkflowDiagram, WorkflowStepList, type WorkflowStepState } from '@/components/workflow-diagram';
import { workflowGraph, type WorkflowLabels } from './diagram-model';
import { StepDetails } from './step-details';

export type WorkflowView = {
  key: string;
  definition: Definition;
  labels: WorkflowLabels;
  source: 'Draft' | 'Saved' | 'Active' | 'Run';
  revisionLabel: string;
  notice?: string;
  run?: {
    label: string;
    status: 'queued' | 'running' | 'waiting' | 'completed' | 'cancelled' | 'blocked' | 'failed' | 'skipped';
    states: Record<string, WorkflowStepState>;
    note: string;
    task?: { stepId: string; title: string; status: string };
  };
};

const runStatusVariants: Record<
  NonNullable<WorkflowView['run']>['status'],
  'success' | 'destructive' | 'info' | 'warning' | 'secondary'
> = {
  queued: 'info',
  running: 'info',
  waiting: 'warning',
  completed: 'success',
  cancelled: 'secondary',
  blocked: 'destructive',
  failed: 'destructive',
  skipped: 'secondary',
};

function statusVariant(view: WorkflowView): 'success' | 'destructive' | 'info' | 'warning' | 'secondary' {
  if (view.run) return runStatusVariants[view.run.status];
  return view.source === 'Active' ? 'success' : 'secondary';
}

export function WorkflowViewer({
  view,
  surface = 'page',
  onEdit,
  onRefresh,
  onTask,
  stepContent,
  navigation,
  header = true,
}: {
  view: WorkflowView;
  header?: boolean;
  surface?: 'page' | 'canvas';
  onEdit?: (() => void) | undefined;
  onRefresh: () => void;
  onTask?: (() => void) | undefined;
  navigation?: ReactNode;
  stepContent?: ((id: string) => ReactNode) | undefined;
}) {
  const graph = useMemo(
    () => workflowGraph(view.definition, view.labels, view.run?.states),
    [view.definition, view.labels, view.run?.states],
  );
  const [selection, setSelection] = useState<{ key: string; id: string } | null>(null);
  const [mode, setMode] = useState<'diagram' | 'steps'>('diagram');
  const selected =
    selection?.key === view.key
      ? selection.id
      : (graph.nodes.find(node => node.state === 'active' || node.state === 'waiting')?.id ??
        graph.nodes[1]?.id ??
        '$trigger');
  const inspect = useCallback((id: string) => setSelection({ key: view.key, id }), [view.key]);
  const node = graph.nodes.find(item => item.id === selected) ?? graph.nodes[0]!;
  const task = view.run?.task;
  const actions = (
    <div className="flex shrink-0 items-center gap-1.5">
      <Button variant="ghost" size="icon-sm" aria-label="Refresh workflow" title="Refresh workflow" onClick={onRefresh}>
        <RefreshIcon size="md" aria-hidden="true" />
      </Button>
      {onEdit && (
        <Button variant="outline" size="sm" onClick={onEdit}>
          Edit in chat
        </Button>
      )}
    </div>
  );
  const subtitle =
    view.run?.note ??
    (view.source === 'Draft' ? 'Review before saving' : view.source === 'Active' ? 'Active' : 'Saved · turn on to run');
  return (
    <section className="workflow-viewer" data-surface={surface} aria-label={`${view.definition.name} workflow`}>
      {header && (
        <header className="workflow-viewer-header">
          <div className="flex min-w-0 flex-1 items-start gap-2.5">
            <span className="workflow-viewer-mark" aria-hidden="true">
              <BranchIcon size="md" />
            </span>
            <div className="min-w-0 flex-1 space-y-1">
              <div className="flex flex-wrap items-center gap-2">
                <h2 className="truncate text-sm font-semibold text-foreground">{view.definition.name}</h2>
                <Badge variant={statusVariant(view)}>{view.run?.label ?? view.revisionLabel}</Badge>
              </div>
              <p className="flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs text-muted-foreground">
                <span>
                  {view.definition.steps.length} {view.definition.steps.length === 1 ? 'step' : 'steps'}
                </span>
                <span aria-hidden="true">·</span>
                <span className="min-w-0 wrap-anywhere">{subtitle}</span>
              </p>
            </div>
          </div>
          {actions}
        </header>
      )}
      {view.notice && (
        <div className="border-b border-border px-4 py-2.5">
          <Alert>
            <AlertDescription>{view.notice}</AlertDescription>
          </Alert>
        </div>
      )}
      <div className="workflow-viewer-toolbar">
        <div role="group" aria-label="Workflow display" className="flex items-center gap-1">
          <Button
            variant={mode === 'diagram' ? 'secondary' : 'ghost'}
            size="sm"
            aria-pressed={mode === 'diagram'}
            onClick={() => setMode('diagram')}
          >
            Diagram
          </Button>
          <Button
            variant={mode === 'steps' ? 'secondary' : 'ghost'}
            size="sm"
            aria-pressed={mode === 'steps'}
            onClick={() => setMode('steps')}
          >
            Steps
          </Button>
        </div>
        {header ? (
          navigation && <div className="flex flex-wrap items-center gap-2">{navigation}</div>
        ) : (
          <div className="flex flex-wrap items-center gap-2">
            {navigation}
            {actions}
          </div>
        )}
      </div>
      <div className="workflow-viewer-body">
        <div className="workflow-viewer-diagram-col min-w-0">
          {mode === 'diagram' ? (
            <WorkflowDiagram
              key={view.key}
              nodes={graph.nodes}
              edges={graph.edges}
              selected={node.id}
              onInspect={inspect}
              surface={surface}
            />
          ) : (
            <WorkflowStepList nodes={graph.nodes} selected={node.id} onInspect={inspect} />
          )}
        </div>
        <StepDetails
          node={node}
          details={graph.details[node.id]!}
          onInspect={inspect}
          task={
            task?.stepId === node.id && onTask ? { title: task.title, status: task.status, onOpen: onTask } : undefined
          }
          content={stepContent?.(node.id)}
        />
      </div>
    </section>
  );
}
