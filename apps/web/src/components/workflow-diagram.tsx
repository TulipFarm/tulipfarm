import { useEffect, useMemo, useRef, useState, type ComponentType, type RefObject } from 'react';
import {
  Background,
  BaseEdge,
  Controls,
  EdgeLabelRenderer,
  getSmoothStepPath,
  Handle,
  Position,
  ReactFlow,
  useReactFlow,
  useViewportStore,
  type Edge,
  type EdgeProps,
  type Node,
  type NodeProps,
} from '@xyflow/react';
import '@xyflow/react/dist/base.css';
import {
  BranchIcon,
  ClockIcon,
  CodeIcon,
  DatabaseIcon,
  GlobeIcon,
  MessageEditIcon,
  PlayIcon,
  PlugIcon,
  SparkleIcon,
  TerminalIcon,
  UsersIcon,
} from '@tulipfarm/icons';
import { Badge } from '@tulipfarm/sprout/badge';
import { BrandIcon, type Brand } from '@tulipfarm/sprout/brand-icon';
import { MonsterAvatar } from '@tulipfarm/sprout/monster-avatar';
import { layoutColumnSpacing, layoutRowSpacing } from '@/features/workflows/diagram-layout';
import { LanguageLogo, type LogoLanguage } from './language-logo';

export type WorkflowNodeKind =
  | 'trigger'
  | 'condition'
  | 'decide'
  | 'transform'
  | 'delay'
  | 'wait-until'
  | 'human'
  | 'code'
  | 'agent'
  | 'coding'
  | 'http'
  | 'slack-message'
  | 'find-rows'
  | 'create-row'
  | 'update-row';
export type WorkflowStepState =
  | 'definition'
  | 'pending'
  | 'next'
  | 'active'
  | 'waiting'
  | 'completed'
  | 'skipped'
  | 'failed'
  | 'unknown'
  | 'withheld';
type WorkflowIdentity =
  | { kind: 'app'; brand: Brand }
  | { kind: 'agent'; agentId: string; name: string }
  | { kind: 'language'; language: LogoLanguage };
export type WorkflowDiagramNode = {
  id: string;
  kind: WorkflowNodeKind;
  title: string;
  summary: string;
  actor: string;
  ordinal: number;
  state: WorkflowStepState;
  position: { x: number; y: number };
  identity?: WorkflowIdentity;
};
export type WorkflowDiagramEdge = {
  id: string;
  source: string;
  target: string;
  kind: 'order' | 'gate' | 'route' | 'requirement';
  label?: string;
  state: 'default' | 'completed' | 'active' | 'muted';
};

export const workflowStepLabels: Record<WorkflowStepState, string> = {
  definition: 'Configured',
  pending: 'Not reached',
  active: 'Working',
  waiting: 'Waiting',
  completed: 'Done',
  skipped: 'Not selected',
  failed: 'Failed',
  unknown: 'Unconfirmed',
  next: 'Next eligible',
  withheld: 'Output hidden',
};
const badges = {
  definition: 'secondary',
  pending: 'secondary',
  next: 'outline',
  active: 'info',
  waiting: 'warning',
  completed: 'success',
  skipped: 'secondary',
  failed: 'destructive',
  unknown: 'outline',
  withheld: 'outline',
} as const;
const icons: Record<WorkflowNodeKind, ComponentType<{ size?: number }>> = {
  trigger: PlugIcon,
  condition: BranchIcon,
  decide: BranchIcon,
  transform: CodeIcon,
  delay: ClockIcon,
  'wait-until': ClockIcon,
  human: UsersIcon,
  code: CodeIcon,
  agent: SparkleIcon,
  coding: TerminalIcon,
  http: GlobeIcon,
  'slack-message': MessageEditIcon,
  'find-rows': DatabaseIcon,
  'create-row': DatabaseIcon,
  'update-row': DatabaseIcon,
};
export const workflowKindLabels: Record<WorkflowNodeKind, string> = {
  trigger: 'Trigger',
  condition: 'Condition',
  decide: 'Decision',
  transform: 'Transform',
  delay: 'Delay',
  'wait-until': 'Wait until',
  human: 'Human decision',
  code: 'Code',
  agent: 'Agent task',
  coding: 'Coding agent',
  http: 'HTTP request',
  'slack-message': 'Slack message',
  'find-rows': 'Find rows',
  'create-row': 'Create row',
  'update-row': 'Update row',
};

type LayoutDirection = 'horizontal' | 'vertical';
type StepNode = Node<
  { step: WorkflowDiagramNode; inspected: boolean; inspect: (id: string) => void; direction: LayoutDirection },
  'workflow-step'
>;
type FlowEdge = Edge<{ connection: WorkflowDiagramEdge; motion: boolean }, 'workflow-path'>;
const maxDiagramHeight = 480;

export function WorkflowStepIcon({
  kind,
  identity,
}: {
  kind: WorkflowNodeKind;
  identity?: WorkflowIdentity | undefined;
}) {
  if (identity?.kind === 'agent')
    return (
      <span className="workflow-step-identity" aria-hidden="true">
        <MonsterAvatar agentId={identity.agentId} size={32} />
      </span>
    );
  if (identity?.kind === 'app')
    return (
      <span className="workflow-step-identity" aria-hidden="true">
        <BrandIcon brand={identity.brand} size="glyph" />
      </span>
    );
  if (identity?.kind === 'language')
    return (
      <span className="workflow-step-identity" aria-hidden="true">
        <LanguageLogo language={identity.language} />
      </span>
    );
  const Icon = icons[kind];
  return (
    <span className="workflow-step-icon" data-kind={kind} aria-hidden="true">
      <Icon size={18} />
    </span>
  );
}

export function WorkflowStepList({
  nodes,
  selected,
  onInspect,
}: {
  nodes: readonly WorkflowDiagramNode[];
  selected: string;
  onInspect: (id: string) => void;
}) {
  return (
    <ol className="workflow-step-list" aria-label="Workflow steps">
      {nodes.map(step => (
        <li key={step.id} data-inspected={step.id === selected}>
          <span className="workflow-step-number" aria-hidden="true">
            {step.ordinal || <PlayIcon size="xs" />}
          </span>
          <button
            type="button"
            className="workflow-step-row"
            onClick={() => onInspect(step.id)}
            aria-pressed={step.id === selected}
          >
            <span className="sr-only">Inspect </span>
            <WorkflowStepIcon kind={step.kind} identity={step.identity} />
            <span className="workflow-step-copy">
              <span className="workflow-step-row-title">{step.title}</span>
              <span className="workflow-step-row-summary">{step.summary}</span>
              {step.actor && <span className="workflow-step-row-actor">{step.actor}</span>}
            </span>
            {step.state !== 'definition' && (
              <Badge variant={badges[step.state]}>{workflowStepLabels[step.state]}</Badge>
            )}
          </button>
        </li>
      ))}
    </ol>
  );
}

const maxOutlineNodes = 5;

export function WorkflowStepOutline({ nodes }: { nodes: readonly WorkflowDiagramNode[] }) {
  const [expanded, setExpanded] = useState(false);
  const collapsed = !expanded && nodes.length > maxOutlineNodes;
  const visible = collapsed ? nodes.slice(0, maxOutlineNodes - 1) : nodes;
  const hiddenCount = nodes.length - visible.length;
  return (
    <div className="min-w-0 space-y-2">
      <ol className="workflow-step-outline" aria-label="Workflow steps">
        {visible.map(step => (
          <li key={step.id}>
            <WorkflowStepIcon kind={step.kind} identity={step.identity} />
            <span className="workflow-step-copy">
              <span className="workflow-step-row-title">{step.title}</span>
              <span className="workflow-step-row-summary">{step.summary}</span>
            </span>
          </li>
        ))}
      </ol>
      {nodes.length > maxOutlineNodes && (
        <button type="button" className="workflow-outline-toggle" onClick={() => setExpanded(current => !current)}>
          {collapsed ? `+ ${hiddenCount} more ${hiddenCount === 1 ? 'step' : 'steps'}` : 'Show fewer steps'}
        </button>
      )}
    </div>
  );
}

function StepCard({ data: { step, inspected, inspect, direction } }: NodeProps<StepNode>) {
  const horizontal = direction === 'horizontal';
  return (
    <section className="workflow-node" data-state={step.state} data-inspected={inspected} data-step-id={step.id}>
      <Handle type="target" id="top" position={Position.Top} isConnectable={false} />
      <Handle type="target" id="left" position={Position.Left} isConnectable={false} />
      <Handle
        type="target"
        id="gate-in"
        position={horizontal ? Position.Bottom : Position.Right}
        isConnectable={false}
      />
      <button
        type="button"
        className="nodrag nopan workflow-node-inspect"
        aria-pressed={inspected}
        onClick={() => inspect(step.id)}
      >
        <span className="sr-only">Inspect </span>
        <span className="workflow-node-heading">
          <WorkflowStepIcon kind={step.kind} identity={step.identity} />
          <span className="workflow-node-type">
            {step.ordinal ? `${step.ordinal}. ${workflowKindLabels[step.kind]}` : 'Starts when'}
          </span>
          {step.state !== 'definition' && <Badge variant={badges[step.state]}>{workflowStepLabels[step.state]}</Badge>}
        </span>
        <span className="workflow-node-title">{step.title}</span>
        <span className="workflow-node-summary">{step.summary}</span>
        {(step.actor || step.state === 'active' || step.state === 'completed') && (
          <span className="workflow-node-actor">
            {(step.state === 'active' || step.state === 'completed') && (
              <span className="workflow-activity-mark" aria-hidden="true" />
            )}
            {step.actor}
          </span>
        )}
      </button>
      <Handle type="source" id="bottom" position={Position.Bottom} isConnectable={false} />
      <Handle type="source" id="right" position={Position.Right} isConnectable={false} />
      <Handle
        type="source"
        id="gate-out"
        position={horizontal ? Position.Bottom : Position.Right}
        isConnectable={false}
      />
    </section>
  );
}

function FlowPath({
  id,
  sourceX,
  sourceY,
  targetX,
  targetY,
  sourcePosition,
  targetPosition,
  data,
}: EdgeProps<FlowEdge>) {
  const [path, x, y] = getSmoothStepPath({
    sourceX,
    sourceY,
    targetX,
    targetY,
    sourcePosition,
    targetPosition,
    borderRadius: 16,
    offset: data?.connection.kind === 'requirement' ? 56 : 24,
  });
  const active = data?.connection.state === 'active';
  return (
    <g data-path-kind={data?.connection.kind} data-path-state={data?.connection.state} className="workflow-path">
      <BaseEdge id={id} path={path} />
      {active && data.motion && (
        <circle r="3" className="workflow-path-marker" aria-hidden="true">
          <animateMotion dur="2s" repeatCount="indefinite" path={path} />
        </circle>
      )}
      {data?.connection.label && (
        <EdgeLabelRenderer>
          <span
            className="workflow-edge-label"
            data-kind={data.connection.kind}
            style={{ transform: `translate(-50%, -50%) translate(${x}px, ${y}px)` }}
          >
            {data.connection.label}
          </span>
        </EdgeLabelRenderer>
      )}
    </g>
  );
}

function WorkflowViewport({ adjusted, layoutKey }: { adjusted: RefObject<boolean>; layoutKey: string }) {
  const width = useViewportStore(state => state.width),
    height = useViewportStore(state => state.height);
  const flow = useReactFlow();
  const fitted = useRef<{ width: number; height: number; layoutKey: string } | null>(null);
  useEffect(() => {
    if (!flow.viewportInitialized || !width || !height) return;
    const fit = () => {
      fitted.current = { width, height, layoutKey };
      const allNodes = flow.getNodes();
      if (!allNodes.length) return;
      const bounds = flow.getNodesBounds(allNodes);
      if (!bounds.width || !bounds.height) return;
      const zoom = Math.max(0.25, Math.min(1, (width - 64) / bounds.width, (height - 64) / bounds.height));
      void flow.setViewport({
        x: width / 2 - (bounds.x + bounds.width / 2) * zoom,
        y: height / 2 - (bounds.y + bounds.height / 2) * zoom,
        zoom,
      });
    };
    if (fitted.current && fitted.current.layoutKey === layoutKey) {
      const previous = fitted.current;
      if (previous.width === width && previous.height === height) return;
      if (!adjusted.current) return fit();
      const viewport = flow.getViewport();
      fitted.current = { width, height, layoutKey };
      void flow.setViewport({
        ...viewport,
        x: viewport.x + (width - previous.width) / 2,
        y: viewport.y + (height - previous.height) / 2,
      });
      return;
    }
    adjusted.current = false;
    const frame = window.requestAnimationFrame(fit);
    const timer = window.setTimeout(() => {
      if (!adjusted.current) fit();
    }, 180);
    return () => {
      window.cancelAnimationFrame(frame);
      window.clearTimeout(timer);
    };
  }, [width, height, flow, adjusted, layoutKey]);
  return null;
}

function useVisibleMotion(ref: RefObject<HTMLDivElement | null>) {
  const [allowed, setAllowed] = useState(false);
  useEffect(() => {
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)');
    let visible = false;
    const update = () => setAllowed(visible && !document.hidden && !reduced.matches);
    const observer = new IntersectionObserver(([entry]) => {
      visible = entry?.isIntersecting ?? false;
      update();
    });
    if (ref.current) observer.observe(ref.current);
    reduced.addEventListener('change', update);
    document.addEventListener('visibilitychange', update);
    return () => {
      observer.disconnect();
      reduced.removeEventListener('change', update);
      document.removeEventListener('visibilitychange', update);
    };
  }, [ref]);
  return allowed;
}

const nodeTypes = { 'workflow-step': StepCard };
const edgeTypes = { 'workflow-path': FlowPath };

function useContainerWidth(ref: RefObject<HTMLDivElement | null>, fallback: number) {
  const [width, setWidth] = useState(fallback);
  useEffect(() => {
    const element = ref.current;
    if (!element) return;
    const update = () => {
      const next = Math.round(element.getBoundingClientRect().width);
      if (next > 0) setWidth(next);
    };
    update();
    const observer = new ResizeObserver(update);
    observer.observe(element);
    return () => observer.disconnect();
  }, [ref]);
  return width;
}

function arrangeWorkflow(steps: readonly WorkflowDiagramNode[], direction: LayoutDirection) {
  if (direction === 'vertical') {
    const positions = new Map(steps.map(step => [step.id, step.position]));
    const maxY = Math.max(0, ...steps.map(step => step.position.y + 136));
    return { positions, height: Math.min(maxDiagramHeight, Math.max(360, maxY + 80)) };
  }

  const positions = new Map<string, { x: number; y: number }>();
  const laneValues = new Set<number>();
  for (const step of steps) {
    const rank = Math.round(step.position.y / layoutRowSpacing);
    const lane = step.position.x / layoutColumnSpacing;
    laneValues.add(lane);
    positions.set(step.id, {
      x: rank * 324,
      y: lane * 172,
    });
  }
  const laneCount = Math.max(1, laneValues.size);
  const height = Math.min(maxDiagramHeight, Math.max(320, laneCount * 172 + 120));
  return { positions, height };
}

export function WorkflowDiagram({
  nodes: steps,
  edges: connections,
  selected,
  onInspect,
  surface = 'page',
}: {
  nodes: readonly WorkflowDiagramNode[];
  edges: readonly WorkflowDiagramEdge[];
  selected: string | null;
  onInspect: (id: string) => void;
  surface?: 'page' | 'canvas';
}) {
  const element = useRef<HTMLDivElement>(null);
  const motion = useVisibleMotion(element);
  const adjusted = useRef(false);
  const containerWidth = useContainerWidth(element, surface === 'canvas' ? 480 : 900);
  const direction: LayoutDirection = containerWidth >= 600 && steps.length >= 2 ? 'horizontal' : 'vertical';
  const arranged = useMemo(() => arrangeWorkflow(steps, direction), [steps, direction]);
  const layoutKey = `${direction}:${steps.length}`;
  const nodes = useMemo(
    () =>
      steps.map((step): StepNode => ({
        id: step.id,
        type: 'workflow-step',
        position: arranged.positions.get(step.id) ?? step.position,
        draggable: false,
        connectable: false,
        selectable: false,
        focusable: false,
        width: 280,
        height: 136,
        data: { step, inspected: step.id === selected, inspect: onInspect, direction },
      })),
    [steps, selected, onInspect, arranged, direction],
  );
  const edges = useMemo(
    () =>
      connections.map((connection): FlowEdge => {
        const handles =
          connection.kind === 'requirement'
            ? { sourceHandle: 'gate-out', targetHandle: 'gate-in' }
            : direction === 'horizontal'
              ? { sourceHandle: 'right', targetHandle: 'left' }
              : { sourceHandle: 'bottom', targetHandle: 'top' };
        return {
          id: connection.id,
          source: connection.source,
          target: connection.target,
          type: 'workflow-path',
          ...handles,
          ariaLabel: `${steps.find(step => step.id === connection.source)?.title} to ${steps.find(step => step.id === connection.target)?.title}${connection.label ? `: ${connection.label}` : ''}`,
          reconnectable: false,
          selectable: false,
          focusable: false,
          data: { connection, motion },
        };
      }),
    [connections, motion, steps, direction],
  );
  return (
    <div
      ref={element}
      className="workflow-diagram"
      style={surface === 'canvas' ? undefined : { height: arranged.height }}
      data-surface={surface}
      data-motion={motion}
      role="figure"
      aria-label="Read-only workflow diagram"
    >
      <ReactFlow
        nodes={nodes}
        edges={edges}
        nodeTypes={nodeTypes}
        edgeTypes={edgeTypes}
        nodesDraggable={false}
        nodesConnectable={false}
        edgesReconnectable={false}
        elementsSelectable={false}
        nodesFocusable={false}
        edgesFocusable={false}
        deleteKeyCode={null}
        selectionKeyCode={null}
        minZoom={0.15}
        maxZoom={1.5}
        zoomOnScroll={surface === 'canvas'}
        zoomOnDoubleClick={false}
        preventScrolling={surface === 'canvas'}
        proOptions={{ hideAttribution: true }}
        onMoveStart={event => {
          if (event) adjusted.current = true;
        }}
      >
        <Background gap={20} size={1} />
        <WorkflowViewport adjusted={adjusted} layoutKey={layoutKey} />
        <Controls
          showInteractive={false}
          position="bottom-right"
          onZoomIn={() => (adjusted.current = true)}
          onZoomOut={() => (adjusted.current = true)}
          onFitView={() => (adjusted.current = false)}
        />
      </ReactFlow>
    </div>
  );
}
