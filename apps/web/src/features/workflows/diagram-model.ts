import { describeStepMachine } from './step-machine.ts';
import { stepGates, stepValues, type Definition, type Step, type Trigger } from '@tulipfarm/workflows/contracts';
import type {
  WorkflowDiagramEdge,
  WorkflowDiagramNode,
  WorkflowStepState,
} from '../../components/workflow-diagram.tsx';
import type { Brand } from '@tulipfarm/sprout/brand-icon';
import { cronSummary, ordinaryCron, runTime } from './calendar-schedule.ts';
import { workflowLayout } from './diagram-layout.ts';
import {
  comparisonWords,
  describeGitHubTrigger,
  describeFills,
  describeSlackText,
  describeValue,
  filterPhrase,
  githubInstallNote,
  recordScheduleDescription,
  type GitHubNames,
  type WorkflowValue,
} from './definition-description.ts';
import { codeLanguages } from './code-languages.ts';

export type WorkflowLabels = {
  actor: string;
  trigger?: { title: string; summary: string; brand?: Brand };
  steps?: Record<string, { title: string; summary: string; brand?: Brand }>;
  agents?: Record<string, string>;
  tables?: Record<string, string>;
  fields?: Record<string, string>;
  options?: Record<string, string>;
  destinations?: Record<string, string>;
  provider?: string;
  providerBrand?: Brand;
  github?: GitHubNames;
};
export type WorkflowStepDetails = {
  facts: { label: string; value: string }[];
  gates: { stepId: string; label: string; choice: 'Yes' | 'No' }[];
  references: { stepId: string; label: string }[];
  configuration: readonly Trigger[] | Step;
};
export type WorkflowGraph = {
  nodes: WorkflowDiagramNode[];
  edges: WorkflowDiagramEdge[];
  details: Record<string, WorkflowStepDetails>;
};

const stepTitles: Record<Step['kind'], string> = {
  condition: 'Check a condition',
  decide: 'Evaluate decision',
  transform: 'Prepare data',
  delay: 'Wait before continuing',
  'wait-until': 'Wait until a date',
  human: 'Ask for a decision',
  code: 'Run code',
  agent: 'Run an agent task',
  coding: 'Run a coding agent',
  http: 'Make a request',
  'slack-message': 'Send a Slack message',
  'find-rows': 'Find matching rows',
  'create-row': 'Create a row',
  'update-row': 'Update a row',
};
const codingAgentNames = { 'claude-code': 'Claude Code', codex: 'Codex', copilot: 'Copilot', pi: 'Pi' };
export const triggerTitles: Record<Trigger['kind'], string> = {
  webhook: 'Webhook received',
  event: 'Event received',
  provider: 'Connected app event',
  github: 'GitHub event',
  gmail: 'Gmail message received',
  once: 'At a scheduled time',
  interval: 'On a repeating schedule',
  cron: 'On a calendar schedule',
  record: 'When a row date is due',
  row: 'When a row changes',
};

export function rowTriggerLine(trigger: Pick<Extract<Trigger, { kind: 'row' }>, 'event'>, table: string | undefined) {
  if (trigger.event === 'created') return table ? `When a row is added to ${table}` : 'When a row is added';
  if (trigger.event === 'deleted') return table ? `When a row is deleted from ${table}` : 'When a row is deleted';
  return table ? `When a row in ${table} changes` : triggerTitles.row;
}

export function workflowDuration(seconds: number) {
  const parts: string[] = [];
  for (const [unit, size] of [
    ['day', 86400],
    ['hour', 3600],
    ['minute', 60],
    ['second', 1],
  ] as const) {
    const amount = Math.floor(seconds / size);
    if (amount) parts.push(`${amount} ${unit}${amount === 1 ? '' : 's'}`);
    seconds %= size;
  }
  return parts.join(' ') || '0 seconds';
}

function sourceText(step: Step, labels: WorkflowLabels, timezone: string): string {
  switch (step.kind) {
    case 'condition':
      return 'Only the selected steps continue';
    case 'decide': {
      const count = Object.keys(step.questions).length;
      return `${count} decision ${count === 1 ? 'question' : 'questions'}`;
    }
    case 'transform':
      return `${Object.keys(step.fields).length} output ${Object.keys(step.fields).length === 1 ? 'field' : 'fields'}`;
    case 'delay':
      return workflowDuration(step.seconds);
    case 'wait-until':
      return step.at.kind !== 'literal'
        ? 'Date from an earlier input'
        : typeof step.at.value === 'string' && Number.isFinite(Date.parse(step.at.value))
          ? runTime(step.at.value, timezone)
          : 'Invalid date. Update this step in chat.';
    case 'human':
      return typeof step.prompt === 'string' ? step.prompt : step.prompt.template;
    case 'code':
      return codeLanguages[step.language].name;
    case 'agent':
      return labels.agents?.[step.agentId] ?? 'Agent name unavailable';
    case 'coding':
      return `${codingAgentNames[step.agent]}${step.model ? ` (${step.model})` : ''} · ${step.repository.kind === 'literal' ? String(step.repository.value) : describeValue(step.repository)}`;
    case 'http':
      return `${step.method} ${new URL(step.url).hostname}`;
    case 'slack-message':
      return labels.destinations?.[step.destinationId] ?? 'Destination unavailable';
    case 'find-rows':
    case 'create-row':
    case 'update-row':
      return labels.tables?.[step.tableId] ?? 'Table name unavailable';
  }
}

function triggerText(trigger: Trigger, labels: WorkflowLabels) {
  switch (trigger.kind) {
    case 'webhook':
      return 'An authenticated incoming event';
    case 'event':
      return trigger.name === 'manual' ? 'A person with run access starts it' : trigger.name;
    case 'provider':
      return `${labels.provider ?? 'Connected source'} / every ${workflowDuration(trigger.minutes * 60)}`;
    case 'github':
      return describeGitHubTrigger(trigger, labels.github);
    case 'once':
      return runTime(trigger.at, trigger.timezone ?? Intl.DateTimeFormat().resolvedOptions().timeZone);
    case 'interval':
      return `Every ${workflowDuration(trigger.minutes * 60)}`;
    case 'cron':
      return ordinaryCron(trigger.expression)
        ? cronSummary(trigger).replace(/\.$/, '')
        : `${trigger.expression} / ${trigger.timezone}`;
    case 'record':
    case 'row':
      return labels.tables?.[trigger.tableId] ?? 'Table name unavailable';
    case 'gmail':
      return `Every ${workflowDuration(trigger.minutes * 60)}${trigger.repliesOnly ? ' · replies only' : ''}`;
  }
}

function triggerFacts(trigger: Trigger, labels: WorkflowLabels): WorkflowStepDetails['facts'] {
  const field = (id: string) => labels.fields?.[id] ?? 'Unavailable field';
  if (trigger.kind === 'webhook') {
    const dedupe = trigger.payload?.dedupe;
    return [
      {
        label: 'Input',
        value: !trigger.payload
          ? 'The input field of a request ID envelope'
          : trigger.payload.headers?.length
            ? 'Raw JSON body and copied headers'
            : 'Raw JSON body',
      },
      {
        label: 'Duplicate check',
        value: !dedupe
          ? 'Request ID'
          : dedupe.source === 'body'
            ? `Body field ${dedupe.path.join('.')}`
            : dedupe.source === 'header'
              ? `Header ${dedupe.name}`
              : 'Body hash',
      },
      { label: 'Copied headers', value: trigger.payload?.headers?.join(', ') || 'None' },
    ];
  }
  if (trigger.kind === 'provider')
    return [{ label: 'Starts for', value: trigger.event === 'updated' ? 'Updated rows' : 'New items' }];
  if (trigger.kind === 'github') return [{ label: 'Delivery', value: githubInstallNote }];
  if (trigger.kind !== 'row' && trigger.kind !== 'record') return [];
  const facts =
    trigger.kind === 'record'
      ? [{ label: 'Schedule', value: recordScheduleDescription(trigger.field, field(trigger.field.fieldId)) }]
      : [{ label: 'Watched fields', value: trigger.fieldIds?.map(field).join(', ') || 'All fields' }];
  const filter = trigger.filter;
  if (filter) {
    const shown = !('value' in filter)
      ? null
      : filter.value.kind === 'single-select'
        ? (labels.options?.[filter.value.optionId] ?? 'Unavailable option')
        : String(filter.value.value);
    facts.push({
      label: 'Only rows where',
      value: `${field(filter.fieldId)} ${filterPhrase(filter, shown)}${filter.match === 'is-not' ? '. Rows with no value also run.' : ''}`,
    });
  }
  return facts;
}
export function keyLabel(key: string) {
  const words = key
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/[_-]+/g, ' ')
    .trim()
    .toLowerCase();
  return words ? words[0]!.toUpperCase() + words.slice(1) : key;
}
function stepFacts(step: Step, labels: WorkflowLabels): WorkflowStepDetails['facts'] {
  const fields = (values: Record<string, WorkflowValue>, table = false) =>
    Object.entries(values).map(([id, value]) => ({
      label: table ? (labels.fields?.[id] ?? 'Unavailable field') : keyLabel(id),
      value: describeValue(value),
    }));
  switch (step.kind) {
    case 'transform':
      return fields(step.fields);
    case 'condition':
      return [
        {
          label: 'Checks',
          value: `${describeValue(step.when.left)} ${comparisonWords[step.when.op]}${'right' in step.when ? ` ${describeValue(step.when.right)}` : ''}`,
        },
      ];
    case 'decide':
      return [
        { label: 'Input', value: describeValue(step.input) },
        ...Object.entries(step.questions).map(([key, question]) => ({
          label: keyLabel(key),
          value: question.question,
        })),
      ];
    case 'agent':
      return [{ label: 'Task', value: describeValue(step.prompt) }];
    case 'coding':
      return [
        { label: 'Repository', value: describeValue(step.repository) },
        ...(step.model ? [{ label: 'Model', value: step.model }] : []),
        { label: 'Task', value: describeValue(step.prompt) },
        ...(step.branch ? [{ label: 'Starts from', value: describeValue(step.branch) }] : []),
        {
          label: 'GitHub login',
          value: step.githubAccount
            ? `@${step.githubAccount}`
            : 'First login with Coding on that can push to the repository',
        },
        { label: 'Machine', value: describeStepMachine(step) },
        { label: 'Result', value: step.pullRequest ? 'Opens a pull request' : 'Returns the changes; pushes nothing' },
      ];
    case 'slack-message':
      return [
        { label: 'Message', value: describeSlackText(step.text) },
        ...(step.text.kind === 'template' ? [{ label: 'Fills in', value: describeFills(step.text) }] : []),
        {
          label: 'Posts as',
          value: step.sender === 'app' ? 'TulipFarm app' : 'Slack account of the person running this workflow',
        },
      ];
    case 'http':
      return [
        { label: 'URL', value: step.url },
        ...fields(step.headers),
        ...(step.body ? [{ label: 'Body', value: describeValue(step.body) }] : []),
      ];
    case 'code':
      return [
        { label: 'Input', value: describeValue(step.input) },
        { label: 'Machine', value: describeStepMachine(step) },
      ];
    case 'wait-until':
      return step.at.kind === 'literal' ? [] : [{ label: 'Date input', value: describeValue(step.at) }];
    case 'find-rows':
      return [
        { label: 'Maximum rows', value: String(step.limit) },
        ...step.filters.map(filter => ({
          label: labels.fields?.[filter.fieldId] ?? 'Unavailable field',
          value: `${filter.op}${'value' in filter ? ` ${describeValue(filter.value)}` : ''}`,
        })),
      ];
    case 'create-row':
      return fields(step.fields, true);
    case 'update-row':
      return [{ label: 'Row', value: describeValue(step.row) }, ...fields(step.fields, true)];
    case 'human':
      return typeof step.prompt === 'string' ? [] : [{ label: 'Fills in', value: describeFills(step.prompt) }];
    case 'delay':
      return [];
  }
}

export function workflowGraph(
  definition: Definition,
  labels: WorkflowLabels,
  states?: Readonly<Record<string, WorkflowStepState>>,
): WorkflowGraph {
  const state = (id: string): WorkflowStepState => (states ? (states[id] ?? 'unknown') : 'definition');
  const title = (step: Step) => labels.steps?.[step.id]?.title ?? stepTitles[step.kind];
  const gates = stepGates(definition.steps);
  const triggers = definition.triggers;
  const only = triggers.length === 1 ? triggers[0] : undefined;
  const timezone =
    triggers
      .map(trigger =>
        'timezone' in trigger
          ? trigger.timezone
          : trigger.kind === 'record' && 'timezone' in trigger.field
            ? trigger.field.timezone
            : undefined,
      )
      .find(Boolean) ?? Intl.DateTimeFormat().resolvedOptions().timeZone;
  const kinds = new Set(triggers.map(trigger => trigger.kind));
  const triggerBrand =
    labels.trigger?.brand ??
    (kinds.size === 1 && kinds.has('provider')
      ? labels.providerBrand
      : kinds.size === 1 && kinds.has('github')
        ? 'github'
        : undefined);
  const rowLine = (trigger: Extract<Trigger, { kind: 'row' }>) =>
    rowTriggerLine(trigger, labels.tables?.[trigger.tableId]);
  const name = (trigger: Trigger) =>
    trigger.label ??
    (trigger.kind === 'event' && trigger.name === 'manual'
      ? 'Started by hand'
      : trigger.kind === 'row'
        ? rowLine(trigger)
        : triggerTitles[trigger.kind]);
  const starts = (trigger: Trigger) =>
    trigger.kind === 'row' && trigger.label ? rowLine(trigger) : triggerText(trigger, labels);
  const nodes: WorkflowDiagramNode[] = [
    {
      id: '$trigger',
      kind: 'trigger',
      title:
        labels.trigger?.title ??
        (only ? name(only) : triggers.length ? `${triggers.length} triggers` : 'Started by a person'),
      summary:
        labels.trigger?.summary ??
        (only
          ? triggerText(only, labels)
          : triggers.length
            ? triggers.map(name).join(', ')
            : 'A person with run access starts it'),
      actor: `Runs as ${labels.actor}`,
      ordinal: 0,
      state: state('$trigger'),
      position: { x: 0, y: 0 },
      ...(triggerBrand ? { identity: { kind: 'app', brand: triggerBrand } as const } : {}),
    },
  ];
  const edges: WorkflowDiagramEdge[] = [];
  const details: WorkflowGraph['details'] = {
    $trigger: {
      facts: [
        ...(triggers.length
          ? triggers.flatMap(trigger => [
              { label: name(trigger), value: starts(trigger) },
              ...triggerFacts(trigger, labels).map(fact => ({
                ...fact,
                label: only ? fact.label : `${name(trigger)}: ${fact.label}`,
              })),
            ])
          : [{ label: 'Starts', value: 'A person with run access starts it' }]),
        { label: 'Runs as', value: labels.actor },
      ],
      gates: [],
      references: [],
      configuration: triggers,
    },
  };
  for (const [index, step] of definition.steps.entries()) {
    const required = [...(gates.get(step.id) ?? [])].map(gate => {
      const [conditionId, branch] = gate.split(':');
      const condition = definition.steps.find(candidate => candidate.id === conditionId);
      if (!condition) throw new Error(`Missing workflow condition: ${conditionId}`);
      return {
        stepId: condition.id,
        label: title(condition),
        choice: branch === 'ifMet' ? ('Yes' as const) : ('No' as const),
      };
    });
    const summary = labels.steps?.[step.id]?.summary ?? sourceText(step, labels, timezone);
    const actor = step.kind === 'agent' ? (labels.agents?.[step.agentId] ?? 'Agent unavailable') : labels.actor;
    const brand =
      step.kind === 'slack-message' ? 'slack' : step.kind === 'coding' ? 'github' : labels.steps?.[step.id]?.brand;
    nodes.push({
      id: step.id,
      kind: step.kind,
      title: title(step),
      summary,
      actor: step.kind === 'agent' ? actor : step.kind === 'human' ? `Response from ${actor}` : '',
      ordinal: index + 1,
      state: state(step.id),
      position: { x: 0, y: 0 },
      ...(brand
        ? { identity: { kind: 'app', brand } as const }
        : step.kind === 'code'
          ? { identity: { kind: 'language', language: step.language } as const }
          : step.kind === 'agent' && labels.agents?.[step.agentId]
            ? { identity: { kind: 'agent', agentId: step.agentId, name: actor } as const }
            : {}),
    });
    details[step.id] = {
      facts: [
        { label: 'Action', value: sourceText(step, labels, timezone) },
        { label: 'Acts as', value: actor },
        ...(step.kind === 'agent'
          ? [
              {
                label: 'Limits',
                value: `${step.limits.toolCalls} tool calls / ${workflowDuration(step.limits.activeMilliseconds / 1000)}`,
              },
            ]
          : []),
        ...(step.kind === 'human' ? [{ label: 'Respond within', value: workflowDuration(step.timeoutSeconds) }] : []),
        ...stepFacts(step, labels),
      ],
      gates: required,
      references: [...new Set(stepValues(step).flatMap(value => (value.kind === 'step' ? [value.step] : [])))].map(
        id => {
          const source = definition.steps.find(candidate => candidate.id === id);
          if (!source) throw new Error(`Missing workflow input step: ${id}`);
          return { stepId: id, label: title(source) };
        },
      ),
      configuration: step,
    };
  }
  const predecessors = workflowLayout(nodes, gates);
  const pathState = (source: WorkflowDiagramNode, target: WorkflowDiagramNode): WorkflowDiagramEdge['state'] => {
    if (source.state === 'skipped' || target.state === 'skipped') return 'muted';
    const confirmed =
      source.state === 'completed' &&
      nodes.slice(source.ordinal + 1, target.ordinal).every(node => node.state === 'skipped');
    return confirmed && target.state === 'active'
      ? 'active'
      : confirmed && ['completed', 'waiting'].includes(target.state)
        ? 'completed'
        : 'default';
  };
  for (const node of nodes.slice(1)) {
    const previous = predecessors.get(node.id)!;
    for (const source of previous) {
      const gate = details[node.id]!.gates.find(gate => gate.stepId === source.id);
      edges.push({
        id: `flow:${source.id}:${node.id}`,
        source: source.id,
        target: node.id,
        kind: gate ? 'gate' : 'order',
        ...(gate ? { label: gate.choice } : {}),
        state: pathState(source, node),
      });
    }
    for (const gate of details[node.id]!.gates) {
      if (
        previous.some(
          source =>
            source.id === gate.stepId ||
            details[source.id]!.gates.some(
              inherited => inherited.stepId === gate.stepId && inherited.choice === gate.choice,
            ),
        )
      )
        continue;
      edges.push({
        id: `requirement:${gate.stepId}:${node.id}`,
        source: gate.stepId,
        target: node.id,
        kind: 'requirement',
        label: gate.choice,
        state: node.state === 'skipped' ? 'muted' : 'default',
      });
    }
  }
  for (const condition of definition.steps.filter(step => step.kind === 'condition')) {
    for (const [branch, choice] of [
      ['ifMet', 'Yes'],
      ['otherwise', 'No'],
    ] as const) {
      if (condition[branch].length || (!condition.ifMet.length && !condition.otherwise.length)) continue;
      const source = nodes.find(node => node.id === condition.id)!;
      const next = nodes.find(
        node =>
          node.ordinal > source.ordinal &&
          details[node.id]!.gates.every(gate =>
            details[source.id]!.gates.some(parent => parent.stepId === gate.stepId && parent.choice === gate.choice),
          ),
      );
      if (next && !edges.some(edge => edge.source === source.id && edge.target === next.id)) {
        edges.push({
          id: `bypass:${source.id}:${next.id}`,
          source: source.id,
          target: next.id,
          kind: 'gate',
          label: choice,
          state: pathState(source, next),
        });
      }
    }
  }
  let previous: WorkflowDiagramNode | undefined;
  for (const node of nodes) {
    if (node.state === 'skipped') continue;
    if (
      previous?.state === 'completed' &&
      node.ordinal - previous.ordinal > 1 &&
      ['completed', 'active', 'waiting'].includes(node.state)
    ) {
      if (!edges.some(edge => edge.kind !== 'requirement' && edge.source === previous!.id && edge.target === node.id)) {
        edges.push({
          id: `route:${previous.id}:${node.id}`,
          source: previous.id,
          target: node.id,
          kind: 'route',
          label: 'Taken path',
          state: node.state === 'active' ? 'active' : 'completed',
        });
      }
    }
    previous = node;
  }
  return { nodes, edges, details };
}
