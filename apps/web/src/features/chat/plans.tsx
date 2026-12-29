import { useEffect, useMemo, useRef, useState } from 'react';
import { z } from 'zod';
import { Link } from '@tanstack/react-router';
import {
  AgentIcon,
  BookOpenIcon,
  BranchIcon,
  ChevronRightIcon,
  DatabaseIcon,
  PauseIcon,
  PlayIcon,
  SidebarRightIcon,
  TasksIcon,
} from '@tulipfarm/icons';
import {
  planListItemSchema,
  planReceiptSchema,
  planViewSchema,
  type PlanTaskSpec,
  type PlanView,
} from '@tulipfarm/agents/plan-contracts';
import { maximumTaskLimits } from '@tulipfarm/agents/contracts';
import { formatDateTime } from '@tulipfarm/plan-documents/stamp';
import { Alert, AlertDescription, AlertTitle } from '@tulipfarm/sprout/alert';
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogTitle,
} from '@tulipfarm/sprout/alert-dialog';
import { Badge } from '@tulipfarm/sprout/badge';
import { Button } from '@tulipfarm/sprout/button';
import { WorkspaceUpdatingPanel } from '@/components/read-feedback';
import { ResultCard } from '@tulipfarm/sprout/result-card';
import { CanvasSection } from '@tulipfarm/sprout/canvas';
import { Collapsible, CollapsibleContent, CollapsibleTrigger } from '@tulipfarm/sprout/collapsible';
import {
  PlanOutline,
  type PlanOutlineMark,
  type PlanOutlineTask,
  type PlanOutlineTone,
} from '@tulipfarm/sprout/plan-outline';
import { SchemaDiagram, type SchemaField, type SchemaLink, type SchemaTable } from '@tulipfarm/sprout/schema-diagram';
import { Skeleton } from '@tulipfarm/sprout/skeleton';
import { Spinner } from '@tulipfarm/sprout/spinner';
import { StatePanel } from '@tulipfarm/sprout/state-panel';
import type { StatusState } from '@tulipfarm/sprout/status';
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@tulipfarm/sprout/tabs';
import {
  WorkflowDiagram,
  type WorkflowDiagramEdge,
  type WorkflowDiagramNode,
  type WorkflowNodeKind,
} from '@/components/workflow-diagram';
import { layoutRowSpacing } from '@/features/workflows/diagram-layout';
import type { TaskTreeTask } from '@tulipfarm/sprout/task-tree';
import { lazyCard } from '@/components/lazy-card';
import { RefreshingIndicator } from '@/components/read-feedback';
import { TableRequestError } from '@/features/tables/request-state';
import { apiOrigin } from '@/lib/auth';
import { jsonResponse, readJson } from '@/lib/http';
import { useFeatureChanges, useFeatureRead } from '@/lib/query';
import { workspaceRoute } from '@/router';
import { useApprovalDockNeedsAttention } from './approval-dock';
import { useCanvas, useResultAttention, type CanvasItem } from './canvas-state';
import { conversationKeys } from './queries';
import { blockedPrerequisiteChecks } from './plan-prerequisites';
import { PlanDocument } from './plan-document';
import type { ConversationMessage } from './conversation-api';
import { toolPresentation } from '@tulipfarm/conversations/tool-activity';
import { resultActivityApps } from './result-activity';
import { useAutoReview } from '@/features/settings/use-auto-review';

const TaskTree = lazyCard(() => import('@tulipfarm/sprout/task-tree').then(module => module.TaskTree));

export type PlanSummary = z.infer<typeof planListItemSchema>;

export type PlanDetail = PlanView;
type PlanTask = PlanView['tasks'][number];
type PlanControl =
  | { action: 'start' }
  | { action: 'approve'; contentRevision: number; timeZone: string; budget?: PlanView['budget'] }
  | { action: 'pause' }
  | { action: 'resume'; budget?: PlanView['budget'] }
  | { action: 'stop' };

const failures: Record<string, string> = {
  'version-conflict': 'The plan changed while you were deciding. Check its latest state, then try again.',
  'plan-closed': 'This plan has already finished or stopped.',
  'budget-lowered': 'A plan’s budget can only go up.',
  'not-starter': 'Only the person who started this plan can do this.',
  'plan-source-unavailable': 'A source this plan uses can’t be checked right now. Try again in a few minutes.',
  'approval-required': 'This plan needs your approval. Review it, then approve it.',
  'revision-conflict': 'The plan changed. Review the latest revision.',
  'document-unavailable': 'Plan documents aren’t available in this workspace.',
};

export function planApi(workspaceId: string) {
  const base = `${apiOrigin}/v1/workspaces/${encodeURIComponent(workspaceId)}`;
  async function request(path: string, signal: AbortSignal, body?: unknown) {
    const response = await jsonResponse(`${base}${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      ...(body === undefined ? {} : { body }),
      signal,
      cache: 'no-store',
    });
    const value = await readJson(response, true);
    if (!response.ok) {
      const code = z.object({ error: z.string() }).safeParse(value).data?.error ?? 'plan-operation-unavailable';
      const revision = z.object({ plan: z.object({ contentRevision: z.number() }) }).safeParse(value).data
        ?.plan.contentRevision;
      throw new TableRequestError(
        response.status,
        code,
        (code === 'revision-conflict' && revision ? `The plan changed. Review revision ${revision}.` : undefined) ??
          failures[code] ??
          (response.status === 404
            ? 'This plan is unavailable to your current membership.'
            : 'Couldn’t reach the plan. Check your connection and try again.'),
      );
    }
    return value;
  }
  const plan = (planId: string) => `/agent-plans/${encodeURIComponent(planId)}`;
  return {
    list: async (chatId: string, signal: AbortSignal) =>
      z.object({ plans: z.array(planListItemSchema) }).parse(await request(`/conversations/${chatId}/plans`, signal))
        .plans,
    read: async (planId: string, signal: AbortSignal) =>
      planViewSchema.parse(await request(`/agent-plans/${planId}`, signal)),
    document: async (planId: string, revision: number, signal: AbortSignal) => {
      const response = await jsonResponse(`${base}${plan(planId)}/document/${revision}`, { signal });
      if (!response.ok) {
        const code =
          z.object({ error: z.string() }).safeParse(await readJson(response, true)).data?.error ??
          'plan-document-unavailable';
        throw new TableRequestError(
          response.status,
          code,
          failures[code] ?? 'Couldn’t load the document. Check your connection and try again.',
        );
      }
      return response.text();
    },
    retryDocument: async (planId: string) => {
      await request(`${plan(planId)}/document/retry`, AbortSignal.timeout(15_000), {});
    },
    saveDocumentPdf: async (planId: string) => {
      await request(`${plan(planId)}/document/pdf`, AbortSignal.timeout(15_000), {});
    },
    control: async (planId: string, input: PlanControl & { requestId: string; expectedVersion: number }) =>
      planReceiptSchema.parse(await request(`/agent-plans/${planId}/control`, AbortSignal.timeout(15_000), input)),
  };
}
export type PlanApi = ReturnType<typeof planApi>;

const open = (plan: Pick<PlanView, 'lifecycle'>) =>
  plan.lifecycle === 'draft' || plan.lifecycle === 'active' || plan.lifecycle === 'paused';

export const documentPending = (plan: Pick<PlanDetail, 'contentRevision' | 'documentRender'>) =>
  !!plan.documentRender &&
  (plan.documentRender.status === 'pending' ||
    plan.documentRender.status === 'rendering' ||
    plan.documentRender.pdfStatus === 'saving' ||
    (plan.documentRender.status === 'ready' && plan.documentRender.revision < plan.contentRevision));

export function usePlans(api: PlanApi, chatId: string, enabled: boolean) {
  return useFeatureRead({ key: conversationKeys.planList(chatId), load: signal => api.list(chatId, signal), enabled });
}

export function usePlan(api: PlanApi, chatId: string, planId: string) {
  const plan = {
    key: conversationKeys.plan(chatId, planId),
    load: (signal: AbortSignal) => api.read(planId, signal),
    maxChecks: Infinity,
  };
  useFeatureRead({
    ...plan,
    pollWhile: (view: PlanDetail) => view.documentRender?.pdfStatus === 'saving',
    interval: 2_000,
  });
  return useFeatureRead({
    ...plan,
    pollWhile: (view: PlanDetail) => open(view) || documentPending(view),
    interval: 15_000,
  });
}

const shownState = (task: Pick<PlanTask, 'state'> & Partial<Pick<PlanTask, 'reportOutcome'>>): PlanTask['state'] =>
  task.state === 'failed' && task.reportOutcome === 'blocked' ? 'blocked' : task.state;

function taskLabel(
  task: Pick<PlanTask, 'state' | 'dependsOn'> & Partial<Pick<PlanTask, 'reportOutcome'>>,
  starter: boolean,
) {
  switch (shownState(task)) {
    case 'pending':
      return task.dependsOn.length ? 'Waiting on earlier tasks' : 'Not started';
    case 'ready':
      return 'Up next';
    case 'running':
      return 'Working';
    case 'verifying':
      return 'Needs verification';
    case 'waiting-input':
      return starter ? 'Needs your answer' : 'Waiting for an answer';
    case 'waiting-approval':
      return starter ? 'Needs your review' : 'Waiting for a review';
    case 'blocked':
      return 'Blocked';
    case 'completed':
      return 'Done';
    case 'failed':
      return 'Failed';
    case 'cancelled':
      return 'Cancelled';
  }
}
const taskMarks: Record<PlanTask['state'], PlanOutlineMark> = {
  pending: 'pending',
  ready: 'pending',
  running: 'running',
  verifying: 'attention',
  'waiting-input': 'attention',
  'waiting-approval': 'attention',
  blocked: 'blocked',
  completed: 'done',
  failed: 'failed',
  cancelled: 'cancelled',
};
const groupMarks: Record<NonNullable<PlanTask['summary']>['outcome'], PlanOutlineMark> = {
  empty: 'pending',
  active: 'running',
  waiting: 'attention',
  completed: 'done',
  failed: 'failed',
};

const taskStates: Record<PlanTask['state'], StatusState> = {
  pending: 'pending',
  ready: 'pending',
  running: 'running',
  verifying: 'running',
  'waiting-input': 'paused',
  'waiting-approval': 'paused',
  blocked: 'paused',
  completed: 'success',
  failed: 'error',
  cancelled: 'stopped',
};

function planTree(view: PlanView): TaskTreeTask[] {
  const children = new Map<string | null, PlanTask[]>();
  for (const task of view.tasks) children.set(task.parent, [...(children.get(task.parent) ?? []), task]);
  const row = (task: PlanTask): TaskTreeTask =>
    task.kind === 'group'
      ? {
          id: task.id,
          title: task.title,
          children: (children.get(task.key) ?? []).sort((a, b) => a.position - b.position).map(row),
        }
      : {
          id: task.id,
          title: task.title,
          state: taskStates[shownState(task)],
          detail: ['waiting-input', 'waiting-approval', 'blocked'].includes(shownState(task))
            ? taskLabel(task, view.canControl)
            : undefined,
        };
  return (children.get(null) ?? []).sort((a, b) => a.position - b.position).map(row);
}

function assignee(task: PlanTask, hideCoordinator: boolean) {
  if (!task.assignee) return undefined;
  if (task.assignee.kind === 'coordinator') return hideCoordinator ? undefined : 'Main agent';
  return task.assignee.kind === 'agent'
    ? (task.assignee.name ?? 'Saved agent')
    : `${task.assignee.name} · created for this plan`;
}

function specIcon(spec: PlanTaskSpec) {
  switch (spec.kind) {
    case 'table':
      return { icon: <DatabaseIcon size="sm" aria-hidden="true" />, label: 'Table' };
    case 'workflow':
      return { icon: <BranchIcon size="sm" aria-hidden="true" />, label: 'Workflow' };
    case 'agent':
      return { icon: <AgentIcon size="sm" aria-hidden="true" />, label: 'Agent' };
    case 'skill':
      return { icon: <BookOpenIcon size="sm" aria-hidden="true" />, label: 'Skill' };
  }
}

type TablePlanSpec = Extract<PlanTaskSpec, { kind: 'table' }>;
type WorkflowPlanSpec = Extract<PlanTaskSpec, { kind: 'workflow' }>;

function planTablesDiagram(specs: readonly TablePlanSpec[]) {
  const tables: SchemaTable[] = specs.map((spec, index) => {
    const id = `plan-table-${index}`;
    const fields: SchemaField[] = spec.columns.map(column => ({
      id: `${id}:${column.name}`,
      label: column.name,
      type: column.type,
      required: Boolean(column.required),
      ...(column.description ? { detail: column.description } : {}),
    }));
    return { id, label: spec.name, state: 'new', fields };
  });
  const links: SchemaLink[] = [];
  for (let i = 0; i < specs.length; i++) {
    const sourceSpec = specs[i];
    const sourceTable = tables[i];
    if (!sourceSpec || !sourceTable) continue;
    for (const column of sourceSpec.columns) {
      if (!column.references) continue;
      const targetName = column.references.toLowerCase();
      const targetIndex = specs.findIndex(
        (candidate, candidateIndex) => candidateIndex !== i && candidate.name.toLowerCase() === targetName,
      );
      if (targetIndex < 0) continue;
      const targetTable = tables[targetIndex];
      if (!targetTable) continue;
      links.push({
        id: `${sourceTable.id}:${column.name}->${targetTable.id}`,
        source: sourceTable.id,
        field: `${sourceTable.id}:${column.name}`,
        target: targetTable.id,
        label: 'link',
      });
    }
  }
  return { tables, links };
}

function inferWorkflowNodeKind(name: string, description?: string): WorkflowNodeKind {
  const text = `${name} ${description ?? ''}`;
  if (/\b(?:slack|notify)\b/i.test(text)) return 'slack-message';
  if (/\b(?:webhook|http|api)\b/i.test(text)) return 'http';
  if (/\b(?:verify|check|validate|branch)\b/i.test(text)) return 'condition';
  if (/\b(?:upsert|create|insert)\b/i.test(text)) return 'create-row';
  if (/\bupdate\b/i.test(text)) return 'update-row';
  if (/\b(?:find|lookup|query)\b/i.test(text)) return 'find-rows';
  if (/\b(?:wait|delay)\b/i.test(text)) return 'delay';
  if (/\b(?:approve|review)\b/i.test(text)) return 'human';
  if (/\b(?:agent|ai)\b/i.test(text)) return 'agent';
  if (/\b(?:code|script)\b/i.test(text)) return 'code';
  return 'transform';
}

function planWorkflowDiagram(spec: WorkflowPlanSpec) {
  const nodes: WorkflowDiagramNode[] = [
    {
      id: 'trigger',
      kind: 'trigger',
      title: 'Trigger',
      summary: spec.trigger,
      actor: spec.name,
      ordinal: 0,
      state: 'definition',
      position: { x: 0, y: 0 },
    },
    ...spec.steps.map((step, index): WorkflowDiagramNode => ({
      id: `step-${index}`,
      kind: inferWorkflowNodeKind(step.name, step.description),
      title: step.name,
      summary: step.description ?? '',
      actor: spec.name,
      ordinal: index + 1,
      state: 'definition',
      position: { x: 0, y: (index + 1) * layoutRowSpacing },
    })),
  ];
  const edges: WorkflowDiagramEdge[] = nodes.slice(1).map((node, index) => ({
    id: `edge-${index}`,
    source: nodes[index]!.id,
    target: node.id,
    kind: 'order',
    state: 'default',
  }));
  return { nodes, edges };
}

function PlanWorkflowPreview({ spec }: { spec: WorkflowPlanSpec }) {
  const [selected, setSelected] = useState<string | null>(null);
  const { nodes, edges } = useMemo(() => planWorkflowDiagram(spec), [spec]);
  return (
    <div className="space-y-1.5">
      <div className="flex items-center justify-between gap-2 text-xs">
        <div className="flex min-w-0 items-center gap-1.5 font-medium text-foreground">
          <BranchIcon size="sm" aria-hidden="true" />
          <span className="truncate">{spec.name}</span>
        </div>
        <Badge variant="outline">
          {spec.steps.length} {spec.steps.length === 1 ? 'step' : 'steps'}
        </Badge>
      </div>
      {spec.description && <p className="text-xs text-muted-foreground">{spec.description}</p>}
      <WorkflowDiagram
        nodes={nodes}
        edges={edges}
        selected={selected}
        onInspect={id => setSelected(current => (current === id ? null : id))}
        surface="canvas"
      />
    </div>
  );
}

function PlanTaskSpecs({ specs }: { specs: readonly PlanTaskSpec[] }) {
  const tableSpecs = useMemo(() => specs.filter((spec): spec is TablePlanSpec => spec.kind === 'table'), [specs]);
  const otherSpecs = useMemo(() => specs.filter(spec => spec.kind !== 'table'), [specs]);
  const tableDiagram = useMemo(() => (tableSpecs.length ? planTablesDiagram(tableSpecs) : null), [tableSpecs]);
  if (!specs.length) return null;
  const totalColumns = tableSpecs.reduce((sum, spec) => sum + spec.columns.length, 0);
  const tableTitle = tableSpecs.map(spec => spec.name).join(', ');
  return (
    <div className="space-y-3">
      {tableDiagram && (
        <div className="space-y-1.5">
          <div className="flex items-center justify-between gap-2 text-xs">
            <div className="flex min-w-0 items-center gap-1.5 font-medium text-foreground">
              <DatabaseIcon size="sm" aria-hidden="true" />
              <span className="truncate">{tableTitle}</span>
            </div>
            <Badge variant="outline">
              {tableSpecs.length} {tableSpecs.length === 1 ? 'table' : 'tables'} · {totalColumns}{' '}
              {totalColumns === 1 ? 'column' : 'columns'}
            </Badge>
          </div>
          <SchemaDiagram
            tables={tableDiagram.tables}
            links={tableDiagram.links}
            label={`Schema diagram for ${tableTitle}`}
          />
        </div>
      )}
      {otherSpecs.map((spec, index) => {
        if (spec.kind === 'workflow') {
          return <PlanWorkflowPreview key={`workflow-${spec.name}-${index}`} spec={spec} />;
        }
        const meta = specIcon(spec);
        return (
          <div
            key={`${spec.kind}-${spec.name}-${index}`}
            className="overflow-hidden rounded-md border border-border/70 bg-muted/20"
          >
            <div className="flex items-center justify-between gap-2 border-b border-border/60 bg-muted/30 px-3 py-1.5">
              <div className="flex min-w-0 items-center gap-1.5 text-xs font-medium text-foreground">
                <span className="shrink-0 text-muted-foreground">{meta.icon}</span>
                <span className="truncate">{spec.name}</span>
              </div>
              <Badge variant="outline">{meta.label}</Badge>
            </div>
            {spec.kind === 'agent' && (
              <div className="space-y-1.5 px-3 py-2 text-xs">
                <p className="text-muted-foreground">{spec.role}</p>
                {!!spec.tools?.length && (
                  <div className="flex flex-wrap items-center gap-1">
                    <span className="font-medium text-muted-foreground">Tools:</span>
                    {spec.tools.map(tool => (
                      <Badge key={tool} variant="secondary">
                        {tool}
                      </Badge>
                    ))}
                  </div>
                )}
                {!!spec.sources?.length && (
                  <div className="flex flex-wrap items-center gap-1">
                    <span className="font-medium text-muted-foreground">Sources:</span>
                    {spec.sources.map(source => (
                      <Badge key={source} variant="outline">
                        {source}
                      </Badge>
                    ))}
                  </div>
                )}
              </div>
            )}
            {spec.kind === 'skill' && (
              <div className="space-y-1.5 px-3 py-2 text-xs">
                <p className="text-muted-foreground">{spec.summary}</p>
                {!!spec.triggers?.length && (
                  <div className="flex flex-wrap items-center gap-1">
                    <span className="font-medium text-muted-foreground">Triggers:</span>
                    {spec.triggers.map(trigger => (
                      <Badge key={trigger} variant="outline">
                        {trigger}
                      </Badge>
                    ))}
                  </div>
                )}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
}

export function planOutline(view: PlanView, slug: string): PlanOutlineTask[] {
  const byKey = new Map(view.tasks.map(task => [task.key, task]));
  const children = new Map<string | null, PlanTask[]>();
  for (const task of view.tasks) children.set(task.parent, [...(children.get(task.parent) ?? []), task]);
  const hasSpecialist = view.tasks.some(task => task.assignee && task.assignee.kind !== 'coordinator');
  const row = (task: PlanTask): PlanOutlineTask => {
    if (task.kind === 'group') {
      const counts = task.summary?.counts;
      const mark = task.summary
        ? task.summary.outcome === 'active' && !counts?.running
          ? 'pending'
          : groupMarks[task.summary.outcome]
        : 'pending';
      return {
        id: task.id,
        title: task.title,
        mark,
        label: counts?.total
          ? `${counts.completed} of ${counts.total} done`
          : counts?.cancelled
            ? `${counts.cancelled} cancelled`
            : 'No tasks yet',
        brief: task.brief || undefined,
        children: (children.get(task.key) ?? []).sort((a, b) => a.position - b.position).map(row),
      };
    }
    return {
      id: task.id,
      title: task.title,
      mark: taskMarks[shownState(task)],
      label:
        task.state === 'completed' && task.report?.outcome === 'passed' ? 'Verified' : taskLabel(task, view.canControl),
      typeIcon: task.specs[0] ? specIcon(task.specs[0]) : undefined,
      assignee: assignee(task, !hasSpecialist),
      brief: task.brief || undefined,
      criteria: task.criteria,
      reason: task.reason ?? undefined,
      dependencies: task.dependsOn.flatMap(key => {
        const dependency = byKey.get(key);
        return dependency
          ? [
              {
                id: dependency.id,
                title: dependency.title,
                label: dependency.kind === 'group' ? 'Group' : taskLabel(dependency, view.canControl),
              },
            ]
          : [];
      }),
      action:
        task.specs.length || task.waitingTaskId || task.report || task.reportHidden ? (
          <div className="w-full min-w-0 space-y-3">
            <PlanTaskSpecs specs={task.specs} />
            {task.waitingTaskId && (
              <Button
                variant="outline"
                size="sm"
                nativeButton={false}
                render={
                  <Link
                    to="/$workspaceSlug/agent-tasks/$taskId"
                    params={{ workspaceSlug: slug, taskId: task.waitingTaskId }}
                  />
                }
              >
                {task.state === 'waiting-approval' ? 'Review in task' : 'Answer in task'}
              </Button>
            )}
            {task.reportHidden && (
              <p className="text-xs text-muted-foreground">
                This task’s report uses sources you can’t open. Ask the plan’s starter about the result.
              </p>
            )}
            {task.report && (
              <div className="space-y-2 text-xs text-muted-foreground">
                <p>{task.report.summary}</p>
                <Collapsible>
                  <CollapsibleTrigger render={<Button variant="ghost" size="sm" />}>
                    Verification details
                  </CollapsibleTrigger>
                  <CollapsibleContent>
                    <ul className="mt-2 space-y-2">
                      {task.report.checks.map(check => (
                        <li key={check.criterion}>
                          <p>
                            {task.criteria[check.criterion]}: {check.outcome}
                          </p>
                          {check.evidence.map(item => (
                            <p key={item.callId}>
                              {item.summary} <code className="break-all">{item.callId}</code>
                            </p>
                          ))}
                        </li>
                      ))}
                      {task.report.requirements.map(check => (
                        <li key={check.key}>
                          <p>
                            {view.planning?.requirements.find(item => item.key === check.key)?.description ?? check.key}
                            : {check.outcome}
                          </p>
                          {check.evidence.map(item => (
                            <p key={item.callId}>
                              {item.summary} <code className="break-all">{item.callId}</code>
                            </p>
                          ))}
                        </li>
                      ))}
                    </ul>
                  </CollapsibleContent>
                </Collapsible>
              </div>
            )}
          </div>
        ) : undefined,
    };
  };
  return (children.get(null) ?? []).sort((a, b) => a.position - b.position).map(row);
}

export function planStatus(
  view: Pick<PlanView, 'lifecycle' | 'outcome' | 'counts' | 'pause'> & Partial<Pick<PlanView, 'planning' | 'tasks'>>,
): { status: string; tone: PlanOutlineTone } {
  switch (view.lifecycle) {
    case 'draft':
      return { status: 'Ready to review', tone: 'neutral' };
    case 'active':
      return view.outcome === 'waiting'
        ? { status: 'Waiting', tone: 'attention' }
        : { status: 'Running', tone: 'active' };
    case 'paused':
      return { status: 'Paused', tone: 'attention' };
    case 'stopped':
      return { status: 'Stopped', tone: 'neutral' };
    case 'completed':
      return {
        status: view.tasks?.some(
          task =>
            task.key === view.planning?.verificationTask &&
            task.report?.outcome === 'passed' &&
            task.report.requirements.every(requirement => requirement.outcome === 'passed'),
        )
          ? 'Plan verified'
          : 'Plan complete',
        tone: 'done',
      };
    case 'failed':
      return { status: 'Failed', tone: 'failed' };
  }
}

export function planProgress(counts: PlanView['counts'], tasks: PlanView['tasks'] = []) {
  const notDone = tasks.filter(task => task.state === 'failed' && shownState(task) === 'blocked').length;
  if (counts.total === 0) return counts.cancelled ? `${counts.cancelled} cancelled` : 'No tasks yet';
  const parts = [`${counts.completed} of ${counts.total} done`];
  if (counts.running) parts.push(`${counts.running} working`);
  if (counts.verifying) parts.push(`${counts.verifying} need verification`);
  const waiting = counts['waiting-input'] + counts['waiting-approval'];
  if (waiting) parts.push(`${waiting} waiting for input`);
  if (counts.failed > notDone) parts.push(`${counts.failed - notDone} failed`);
  if (notDone) parts.push(`${notDone} blocked`);
  if (counts.cancelled) parts.push(`${counts.cancelled} cancelled`);
  return parts.join(' · ');
}

function PlanNotice({ view }: { view: PlanView }) {
  const waiting = view.tasks.filter(task => task.waitingTaskId).length;
  const waitingApprovals = view.tasks.filter(task => task.state === 'waiting-approval' && !task.waitingTaskId).length;
  const waitingAnswers = view.tasks.filter(task => task.state === 'waiting-input' && !task.waitingTaskId);
  const blockedPrereqs = blockedPrerequisiteChecks(view);
  const notice =
    view.lifecycle === 'paused'
      ? view.pause === 'awaiting-approval'
        ? {
            title: 'Waiting for approval',
            body: `The plan changed after it was approved. Saved agents finish their current task, and nothing new starts until ${view.canControl ? 'you approve' : 'the person who started it approves'} revision ${view.contentRevision}.`,
          }
        : view.pause === 'budget'
          ? {
              title: 'Paused at its budget',
              body: `The plan used its budget of ${budgetText(view.budget)}. Nothing new starts until ${view.canControl ? 'you add budget and resume it' : 'the person who started it resumes it'}.`,
            }
          : view.pause === 'starter-access'
            ? {
                title: 'Paused after an access change',
                body: 'The person who started this plan can no longer use this chat, so no new work starts.',
              }
            : view.pause === 'progress'
              ? blockedPrereqs.length > 0
                ? {
                    title: 'Blocked by a missing prerequisite',
                    body: blockedPrereqs.map(check => check.reason ?? check.title).join(' '),
                  }
                : {
                    title: 'Needs attention',
                    body: 'Work stopped before all requirements were verified. Check the task details and existing action results before resuming.',
                  }
              : view.pause === 'sources-unavailable'
                ? {
                    title: 'Needs attention',
                    body: `A saved agent's sources, such as GitHub, couldn't be checked for over an hour. Nothing was revoked. ${view.canControl ? 'Resume' : 'The person who started it can resume'} the plan to try again.`,
                  }
                : {
                    title: 'Paused',
                    body: `Running specialists stopped and will start again on resume. Saved agents finish their current task. Nothing new starts until ${view.canControl ? 'you resume it' : 'the person who started it resumes it'}.`,
                  }
      : view.lifecycle === 'draft'
        ? {
            title: 'Plan only',
            body: 'Research and the plan are saved. Nothing has been created yet. Expand any step to inspect its schema or setup, then start the plan to apply it.',
          }
        : view.lifecycle === 'stopped'
          ? { title: 'Stopped', body: 'Unfinished tasks were cancelled. Finished work is kept.' }
          : view.lifecycle === 'failed'
            ? { title: 'Some tasks failed', body: 'Tasks that depended on them did not run. Other tasks continued.' }
            : waiting && view.lifecycle === 'active'
              ? {
                  title: waiting === 1 ? 'A task needs your input' : `${waiting} tasks need your input`,
                  body: 'Open the task from the list to answer or review it. Other tasks keep running.',
                }
              : waitingApprovals > 0 && view.lifecycle === 'active'
                ? {
                    title: 'Waiting for your approval',
                    body: 'Review and approve the pending card in chat to continue this plan.',
                  }
                : waitingAnswers.length > 0 && view.lifecycle === 'active'
                  ? {
                      title: view.canControl ? 'Waiting for your answer' : 'Waiting for an answer',
                      body: `${waitingAnswers.map(task => task.reason ?? task.title).join(' ')} ${view.canControl ? 'Reply in this chat to continue.' : 'The person who started this plan can reply in this chat.'}`,
                    }
                  : null;
  if (!notice) return null;
  return (
    <Alert variant={view.lifecycle === 'failed' ? 'destructive' : 'default'}>
      <AlertTitle>{notice.title}</AlertTitle>
      <AlertDescription>{notice.body}</AlertDescription>
    </Alert>
  );
}

export function PlanCanvas({
  workspaceId,
  chatId,
  planId,
  title,
}: {
  workspaceId: string;
  chatId: string;
  planId: string;
  title: string;
}) {
  const { workspaceSlug } = workspaceRoute.useParams();
  const api = useMemo(() => planApi(workspaceId), [workspaceId]);
  const read = usePlan(api, chatId, planId);
  const list = usePlans(api, chatId, false).state;
  const summary = list.kind === 'ready' ? list.data.find(plan => plan.id === planId) : undefined;
  const dockNeedsAttention = useApprovalDockNeedsAttention();
  const state = read.state;
  if (state.kind === 'loading')
    return (
      <CanvasSection>
        <div role="status" aria-label={`Loading ${title}`} className="flex flex-col gap-4">
          <Skeleton shape="title" />
          <Skeleton />
          <Skeleton />
          <Skeleton />
          <Skeleton />
        </div>
      </CanvasSection>
    );
  if (state.kind === 'unavailable')
    return (
      <StatePanel
        kind="unavailable"
        heading="h3"
        icon={TasksIcon}
        title="Plan unavailable"
        description="We couldn’t load this plan. Check that you still have access to the chat and its sources."
      >
        <Button variant="outline" onClick={() => void read.refresh()}>
          Load plan again
        </Button>
      </StatePanel>
    );
  if (state.kind === 'error')
    return (
      <StatePanel
        kind="error"
        heading="h3"
        title="Couldn’t load this plan"
        description="The plan keeps running on the server. Your chat is unchanged."
      >
        <Button variant="outline" onClick={() => void read.refresh()}>
          Load plan again
        </Button>
      </StatePanel>
    );
  const view = state.data;
  const newer = summary && summary.version > view.version ? summary : null;
  const { status, tone } = planStatus(newer ? { ...newer, pause: null } : view);
  const verification = view.tasks.find(task => task.key === view.planning?.verificationTask)?.report;
  const prerequisites = view.planning?.prerequisites ?? [];
  const requirements = view.planning?.requirements ?? [];
  const checkedPrereqs = prerequisites.filter(check => check.status === 'verified').length;
  const hasUncheckedPrereqs = prerequisites.some(check => check.status !== 'verified');
  const scopeParts = [
    requirements.length > 0 ? `${requirements.length} ${requirements.length === 1 ? 'goal' : 'goals'}` : null,
    prerequisites.length > 0 ? `${checkedPrereqs}/${prerequisites.length} checks passed` : null,
  ].filter(Boolean);
  const scopeAndChecks =
    view.planning && (requirements.length > 0 || prerequisites.length > 0) ? (
      <div className="rounded-lg border border-border/70 bg-muted/20 px-3 py-2">
        <Collapsible defaultOpen={hasUncheckedPrereqs}>
          <div className="flex items-center justify-between gap-2">
            <CollapsibleTrigger render={<Button variant="ghost" size="sm" />}>
              <ChevronRightIcon size="sm" aria-hidden="true" />
              Requirements &amp; checks
            </CollapsibleTrigger>
            <div className="flex items-center gap-2 text-xs text-muted-foreground">
              <span>{scopeParts.join(' · ')}</span>
              {prerequisites.length > 0 && !hasUncheckedPrereqs && <Badge variant="success">Ready</Badge>}
            </div>
          </div>
          <CollapsibleContent>
            <div className="mt-3 space-y-4 border-t border-border/60 pt-3">
              {requirements.length > 0 && (
                <section aria-label="Original requirements">
                  <h4 className="text-xs font-medium tracking-wide text-muted-foreground uppercase">Goals</h4>
                  <ul className="mt-1.5 list-disc space-y-1 pl-4 text-xs text-foreground">
                    {requirements.map(item => {
                      const checked = verification?.requirements.find(check => check.key === item.key);
                      return (
                        <li key={item.key}>
                          {item.description}
                          {checked && (
                            <span className="ml-2 text-muted-foreground">
                              {checked.outcome === 'passed' ? 'Verified' : checked.outcome}
                            </span>
                          )}
                        </li>
                      );
                    })}
                  </ul>
                </section>
              )}
              {prerequisites.length > 0 && (
                <section aria-label="Prerequisite checks">
                  <h4 className="text-xs font-medium tracking-wide text-muted-foreground uppercase">Pre-checks</h4>
                  <ul className="mt-1.5 divide-y divide-border/50">
                    {prerequisites.map(check => (
                      <li key={check.key} className="py-1.5">
                        <Collapsible>
                          <div className="flex items-center justify-between gap-2 text-xs">
                            <span className="min-w-0 flex-1 text-foreground">{check.title}</span>
                            <div className="flex shrink-0 items-center gap-1.5">
                              <Badge variant={check.status === 'verified' ? 'success' : 'warning'}>
                                {check.status === 'verified'
                                  ? 'Checked'
                                  : check.status === 'unknown'
                                    ? 'Not checked'
                                    : 'Blocked'}
                              </Badge>
                              {check.optional && check.status !== 'verified' && (
                                <Badge variant="outline">Optional</Badge>
                              )}
                              {check.evidence.length > 0 && (
                                <CollapsibleTrigger render={<Button variant="ghost" size="sm" />}>
                                  Details
                                </CollapsibleTrigger>
                              )}
                            </div>
                          </div>
                          {check.reason && check.status !== 'verified' && (
                            <p className="mt-1 text-xs text-muted-foreground">{check.reason}</p>
                          )}
                          {view.hiddenChecks.includes(check.key) && (
                            <p className="mt-1 text-xs text-muted-foreground">
                              This check uses sources you can’t open.
                            </p>
                          )}
                          {check.evidence.length > 0 && (
                            <CollapsibleContent>
                              <ul className="mt-1.5 space-y-1 pl-2 text-xs text-muted-foreground">
                                {check.evidence.map(item => (
                                  <li key={item.callId}>
                                    {item.summary} <code className="break-all">{item.callId}</code>
                                  </li>
                                ))}
                              </ul>
                            </CollapsibleContent>
                          )}
                        </Collapsible>
                      </li>
                    ))}
                  </ul>
                </section>
              )}
            </div>
          </CollapsibleContent>
        </Collapsible>
      </div>
    ) : null;
  const outline = newer ? (
    <div className="flex flex-col gap-2">
      <h3 className="text-sm font-medium">{newer.title}</h3>
      <p role="status" className="text-xs text-muted-foreground">
        <span>{status}</span> · {planProgress(newer.counts)}
      </p>
    </div>
  ) : (
    <PlanOutline
      title={view.title}
      brief={view.brief}
      status={status}
      tone={tone}
      progress={planProgress(view.counts, view.tasks)}
      tasks={planOutline(view, workspaceSlug)}
    />
  );
  return (
    <CanvasSection>
      {(state.error || (newer && !state.refreshing)) && (
        <Alert>
          <AlertTitle>Showing the last loaded plan</AlertTitle>
          <AlertDescription>Newer progress couldn’t be loaded.</AlertDescription>
          <div className="mt-2">
            <Button variant="outline" size="sm" disabled={state.refreshing} onClick={() => void read.refresh()}>
              {state.refreshing ? 'Checking…' : 'Check again'}
            </Button>
          </div>
        </Alert>
      )}
      <Tabs defaultValue="outline">
        <TabsList variant="line" aria-label="Plan views">
          <TabsTrigger value="outline">Outline</TabsTrigger>
          <TabsTrigger value="document">Document</TabsTrigger>
        </TabsList>
        <TabsContent value="outline">
          <div className="flex flex-col gap-4 pt-3">
            {outline}
            {newer ? (
              state.refreshing && <RefreshingIndicator label="Refreshing plan…" inline />
            ) : (
              <PlanNotice view={view} />
            )}
            {!newer && view.canControl && open(view) && (
              <PlanControls
                api={api}
                workspaceId={workspaceId}
                chatId={chatId}
                view={view}
                stopOnly={!!state.error}
                demotePrimary={dockNeedsAttention}
              />
            )}
            {!newer && scopeAndChecks}
          </div>
        </TabsContent>
        <TabsContent value="document">
          <div className="pt-4">
            <PlanDocument api={api} workspaceSlug={workspaceSlug} chatId={chatId} view={view} />
          </div>
        </TabsContent>
      </Tabs>
    </CanvasSection>
  );
}

export function planCanvasItem(
  workspaceId: string,
  chatId: string,
  plan: Pick<PlanSummary, 'id' | 'title'>,
): CanvasItem {
  return { id: `plan:${plan.id}`, title: plan.title, content: { kind: 'plan', workspaceId, chatId, planId: plan.id } };
}

export function ChatPlans({
  workspaceId,
  chatId,
  revision,
  foreground,
  tools = [],
}: {
  workspaceId: string;
  chatId: string;
  revision: string;
  foreground: boolean;
  tools?: ConversationMessage['tools'];
}) {
  const api = useMemo(() => planApi(workspaceId), [workspaceId]);
  const read = usePlans(api, chatId, true);
  const seen = useRef(revision);
  const { refresh } = read;
  useEffect(() => {
    if (seen.current === revision) return;
    seen.current = revision;
    void refresh();
  }, [revision, refresh]);
  const plans = read.state.kind === 'ready' ? read.state.data : null;
  const canvas = useCanvas();
  const observed = useRef<{ chatId: string; ids: Set<string> } | null>(null);
  useEffect(() => {
    if (!plans) return;
    const previous = observed.current;
    if (!previous || previous.chatId !== chatId) {
      observed.current = { chatId, ids: new Set(plans.map(plan => plan.id)) };
      return;
    }
    const added = plans.find(plan => !previous.ids.has(plan.id));
    for (const plan of plans) previous.ids.add(plan.id);
    if (added && foreground && !canvas.activeId && window.matchMedia('(min-width: 768px)').matches)
      canvas.show(planCanvasItem(workspaceId, chatId, added));
  }, [plans, chatId, workspaceId, foreground, canvas.activeId, canvas.show]);
  if (read.state.kind === 'loading') return null;
  if (read.state.kind === 'error' && read.state.updating)
    return (
      <WorkspaceUpdatingPanel
        thing="plans"
        retrying={read.state.updating === 'retrying'}
        refresh={() => void refresh()}
      />
    );
  if (read.state.kind === 'error')
    return (
      <Alert>
        <AlertTitle>Couldn’t load plans</AlertTitle>
        <AlertDescription>Your chat is still available.</AlertDescription>
        <Button variant="outline" size="sm" onClick={() => void refresh()}>
          Load plans again
        </Button>
      </Alert>
    );
  if (!plans?.length) return null;
  return (
    <>
      {read.state.kind === 'ready' && read.state.refreshing && <RefreshingIndicator label="Refreshing plans…" />}
      <ul aria-label="Plans in this chat" className="mt-8 flex flex-col gap-2">
        {[...plans]
          .sort((a, b) => a.createdAt.localeCompare(b.createdAt))
          .map(plan => (
            <li key={plan.id}>
              <PlanReference api={api} workspaceId={workspaceId} chatId={chatId} plan={plan} tools={tools} />
            </li>
          ))}
      </ul>
    </>
  );
}

function PlanReference({
  api,
  workspaceId,
  chatId,
  plan,
  tools,
}: {
  api: PlanApi;
  workspaceId: string;
  chatId: string;
  plan: PlanSummary;
  tools: ConversationMessage['tools'];
}) {
  const canvas = useCanvas();
  const dockNeedsAttention = useApprovalDockNeedsAttention();
  const read = usePlan(api, chatId, plan.id);
  const view = read.state.kind === 'ready' ? read.state.data : null;
  const failed =
    read.state.kind === 'error' ||
    read.state.kind === 'unavailable' ||
    (read.state.kind === 'ready' && read.state.error !== null);
  const latest = view && view.version >= plan.version ? view : null;
  const behind = view !== null && !latest;
  const refreshing = read.state.kind === 'ready' && read.state.refreshing;
  const requested = useRef<number | null>(null);
  const { refresh } = read;
  useEffect(() => {
    if (!behind || refreshing || failed || requested.current === plan.version) return;
    requested.current = plan.version;
    void refresh();
  }, [behind, refreshing, failed, plan.version, refresh]);
  const current = latest ?? plan;
  const controlled = latest ?? (view || failed ? plan : null);
  const { status, tone } = planStatus({ ...current, pause: latest?.pause ?? null });
  const viewingInCanvas = canvas.open && canvas.activeId === `plan:${plan.id}` && view !== null;
  const activeTask = latest?.tasks.find(task => task.state === 'running');
  useResultAttention(`plan:${plan.id}`, tone === 'attention', 'A plan needs your attention');
  const evidence = new Set(
    view?.tasks.flatMap(task =>
      task.report
        ? [...task.report.checks, ...task.report.requirements].flatMap(check => check.evidence.map(item => item.callId))
        : [],
    ),
  );
  const apps = resultActivityApps(
    tools
      .filter(tool => evidence.has(tool.id))
      .map(tool => ({
        id: tool.id,
        tool: tool.tool,
        status: tool.activityStatus ?? tool.status,
        presentation: tool.presentation ?? toolPresentation(tool.tool, undefined, tool.activity),
      })),
  );
  const finished = !open(current);
  const showPlan = () => canvas.show(planCanvasItem(workspaceId, chatId, current));
  if (viewingInCanvas || finished) {
    const toneVariant =
      tone === 'done'
        ? 'success'
        : tone === 'failed'
          ? 'destructive'
          : tone === 'active'
            ? 'info'
            : tone === 'attention'
              ? 'warning'
              : 'secondary';
    return (
      <section
        aria-label={`Plan: ${current.title}`}
        className="flex items-center gap-3 rounded-xl border border-border bg-card px-3.5 py-2.5"
      >
        <span className="shrink-0 text-muted-foreground">
          {tone === 'active' ? <Spinner aria-hidden="true" /> : <TasksIcon size="md" aria-hidden="true" />}
        </span>
        <div className="min-w-0 flex-1">
          <div className={finished ? 'flex items-center gap-2' : 'flex flex-wrap items-center gap-2'}>
            <p className="truncate text-sm font-medium text-foreground">{current.title}</p>
            <span role="status" className="shrink-0">
              <Badge variant={toneVariant}>{status}</Badge>
            </span>
          </div>
          {!finished && (
            <p className="mt-0.5 truncate text-xs text-muted-foreground tabular-nums">
              {activeTask ? `Working on: ${activeTask.title}` : planProgress(current.counts, latest?.tasks)}
            </p>
          )}
        </div>
        {viewingInCanvas ? (
          <span className="hidden shrink-0 items-center gap-1 text-xs text-muted-foreground sm:inline-flex">
            <SidebarRightIcon size="sm" aria-hidden="true" />
            Open in canvas
          </span>
        ) : (
          <Button variant="outline" size="sm" onClick={showPlan}>
            Open plan
          </Button>
        )}
      </section>
    );
  }
  return (
    <ResultCard
      title={current.title}
      kind="Plan"
      apps={apps}
      icon={<TasksIcon size="lg" />}
      status={status}
      state={tone === 'done' ? 'success' : tone === 'failed' ? 'error' : tone === 'active' ? 'running' : 'default'}
      action={{ label: 'Open plan', onClick: showPlan }}
    >
      {latest?.tasks.length ? (
        <TaskTree tasks={planTree(latest)} summary={planProgress(latest.counts, latest.tasks)} />
      ) : (
        <p className="text-xs text-muted-foreground tabular-nums">{planProgress(current.counts)}</p>
      )}
      {refreshing && !failed && <RefreshingIndicator label="Refreshing plan…" inline />}
      {failed && (
        <div className="flex flex-wrap items-center gap-2">
          <p role="status" className="text-xs text-muted-foreground">
            {read.state.kind === 'unavailable'
              ? current.lifecycle === 'paused' && current.canControl
                ? 'We couldn’t load your paused plan’s details, so Resume isn’t available.'
                : 'This plan’s details can’t be shown right now.'
              : view
                ? 'Couldn’t refresh this plan’s details.'
                : 'Couldn’t load this plan’s details.'}
          </p>
          <Button size="sm" variant="ghost" onClick={() => void read.refresh()}>
            Load details again
          </Button>
        </div>
      )}
      {controlled?.canControl && open(controlled) && (
        <PlanControls
          api={api}
          workspaceId={workspaceId}
          chatId={chatId}
          view={controlled}
          stopOnly={failed || !latest}
          demotePrimary={dockNeedsAttention}
        />
      )}
    </ResultCard>
  );
}

function budgetText(budget: PlanView['budget']) {
  return `${budget.toolCalls.toLocaleString()} tool calls and ${Math.ceil(budget.activeMilliseconds / 60000).toLocaleString()} active minutes`;
}

function raised(budget: PlanView['budget']): PlanView['budget'] {
  return {
    toolCalls: Math.min(budget.toolCalls * 2, maximumTaskLimits.toolCalls),
    activeMilliseconds: Math.min(budget.activeMilliseconds * 2, maximumTaskLimits.activeMilliseconds),
  };
}

function formatApproval(approval: NonNullable<PlanView['approval']>) {
  return Number.isNaN(new Date(approval.approvedAt).getTime())
    ? null
    : formatDateTime(approval.approvedAt, approval.timeZone);
}

function PlanControls({
  api,
  workspaceId,
  chatId,
  view,
  stopOnly,
  demotePrimary = false,
}: {
  api: PlanApi;
  workspaceId: string;
  chatId: string;
  stopOnly: boolean;
  view: Pick<PlanView, 'id' | 'lifecycle' | 'version'> &
    Partial<
      Pick<
        PlanView,
        | 'pause'
        | 'budget'
        | 'contentRevision'
        | 'approval'
        | 'awaitingApproval'
        | 'autoReview'
        | 'changesSinceApproval'
        | 'planning'
        | 'tasks'
      >
    >;
  demotePrimary?: boolean;
}) {
  const { change } = useFeatureChanges();
  const { auto } = useAutoReview(workspaceId);
  const revision = view.contentRevision;
  const awaiting = view.lifecycle === 'paused' && view.awaitingApproval === true;
  const approvedAt = view.approval ? formatApproval(view.approval) : null;
  const [busy, setBusy] = useState<PlanControl['action'] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [confirmStop, setConfirmStop] = useState(false);
  const request = useRef<{ key: string; id: string } | null>(null);
  const current = view.pause === 'budget' ? view.budget : undefined;
  const budget = current && raised(current);
  const atMaximum =
    !!budget &&
    !!current &&
    budget.toolCalls === current.toolCalls &&
    budget.activeMilliseconds === current.activeMilliseconds;
  const unapproved = !view.autoReview && !!revision && view.approval?.revision !== revision;
  const approve = () =>
    revision &&
    void run({
      action: 'approve',
      contentRevision: revision,
      timeZone: Intl.DateTimeFormat().resolvedOptions().timeZone,
      ...(paused && budget && { budget }),
    });
  const run = async (control: PlanControl) => {
    const key = `${control.action}:${view.version}`;
    if (request.current?.key !== key) request.current = { key, id: crypto.randomUUID() };
    setBusy(control.action);
    setError(null);
    try {
      await api.control(view.id, { ...control, requestId: request.current.id, expectedVersion: view.version });
      request.current = null;
      setConfirmStop(false);
    } catch (failure) {
      setError(
        failure instanceof Error ? failure.message : 'Couldn’t reach the plan. Check your connection and try again.',
      );
      if (failure instanceof TableRequestError) request.current = null;
    } finally {
      await change({ keys: [conversationKeys.plans(chatId)] });
      setBusy(null);
    }
  };
  const paused = view.lifecycle === 'paused';
  const blockedByPrerequisite = blockedPrerequisiteChecks(view).length > 0;
  return (
    <div className="flex flex-col gap-2 border-t pt-3">
      {!stopOnly && paused && budget && (
        <p className="text-xs text-muted-foreground">
          {atMaximum
            ? 'This plan already has the largest budget allowed.'
            : `Resuming raises the budget to ${budgetText(budget)}.`}
        </p>
      )}
      {view.approval && (
        <p className="text-xs text-muted-foreground">
          You approved revision {view.approval.revision}
          {approvedAt && ` · ${approvedAt}`}
        </p>
      )}
      {awaiting && view.changesSinceApproval?.length ? (
        <div className="flex flex-col gap-1 text-xs text-muted-foreground">
          <p>Changes since you approved revision {view.approval?.revision}:</p>
          <ul className="list-disc pl-4">
            {view.changesSinceApproval.map(item => (
              <li key={item.revision}>
                Revision {item.revision}:{' '}
                {item.changeKind === 'starter' ? 'Changed by you in chat' : 'Added by the plan while running'}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      <div className="flex flex-wrap items-center gap-2">
        {stopOnly ? null : view.lifecycle === 'draft' || awaiting ? (
          <Button
            size="sm"
            variant={demotePrimary ? 'outline' : 'default'}
            disabled={!!busy || !revision}
            aria-busy={busy === 'approve'}
            onClick={approve}
          >
            <PlayIcon size="sm" aria-hidden="true" />
            {busy === 'approve'
              ? view.lifecycle === 'draft'
                ? 'Starting…'
                : 'Resuming…'
              : view.lifecycle === 'draft'
                ? 'Start plan'
                : 'Resume plan'}
          </Button>
        ) : paused ? (
          view.pause === undefined || blockedByPrerequisite ? null : (
            <Button
              size="sm"
              variant={demotePrimary ? 'outline' : 'default'}
              disabled={!!busy || atMaximum || view.pause === 'starter-access'}
              aria-busy={busy === 'resume' || busy === 'approve'}
              onClick={() => (unapproved ? approve() : void run({ action: 'resume', ...(budget && { budget }) }))}
            >
              <PlayIcon size="sm" aria-hidden="true" />
              {busy === 'resume' || busy === 'approve'
                ? 'Resuming…'
                : unapproved
                  ? budget
                    ? 'Approve with added budget'
                    : 'Approve and resume'
                  : budget
                    ? 'Add budget and resume'
                    : 'Resume plan'}
            </Button>
          )
        ) : (
          <Button
            size="sm"
            variant="outline"
            disabled={!!busy}
            aria-busy={busy === 'pause'}
            onClick={() => void run({ action: 'pause' })}
          >
            <PauseIcon size="sm" aria-hidden="true" />
            {busy === 'pause' ? 'Pausing…' : 'Pause plan'}
          </Button>
        )}
        <Button
          size="sm"
          variant="ghost"
          disabled={!!busy}
          aria-busy={busy === 'stop'}
          onClick={() => (auto ? void run({ action: 'stop' }) : setConfirmStop(true))}
        >
          {busy === 'stop' ? 'Stopping…' : 'Stop plan'}
        </Button>
      </div>
      {error && (
        <p role="alert" className="text-xs text-destructive">
          {error}
        </p>
      )}
      <AlertDialog
        open={confirmStop}
        onOpenChange={value => {
          if (!busy) setConfirmStop(value);
        }}
      >
        <AlertDialogContent>
          <AlertDialogTitle>Stop this plan?</AlertDialogTitle>
          <AlertDialogDescription>
            Unfinished tasks are cancelled and saved agents pause. Finished work is kept. A stopped plan can’t be
            resumed; ask in chat to start a new plan.
          </AlertDialogDescription>
          {error && (
            <p role="alert" className="text-sm text-destructive">
              {error}
            </p>
          )}
          <AlertDialogFooter>
            <AlertDialogCancel disabled={!!busy}>Keep running</AlertDialogCancel>
            <AlertDialogAction
              variant="destructive"
              disabled={!!busy}
              aria-busy={busy === 'stop'}
              onClick={() => void run({ action: 'stop' })}
            >
              {busy === 'stop' ? 'Stopping…' : 'Stop plan'}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
