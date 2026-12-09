import type { AgentDetail } from './api';
import type { AgentEditTab } from './tab-values.ts';
export {
  agentEditTabValues,
  agentTabValues,
  normalizeEditTab,
  type AgentEditTab,
  type AgentTab,
} from './tab-values.ts';

export function canEditAgent(capabilities: readonly string[]) {
  return capabilities.includes('edit') || capabilities.includes('manage') || capabilities.includes('delete');
}

export const agentEditTabs: readonly {
  value: AgentEditTab;
  label: string;
  description: string;
  visible: (capabilities: readonly string[]) => boolean;
}[] = [
  {
    value: 'instructions',
    label: 'Instructions',
    description: 'Role, model, skills, permitted actions, and default context.',
    visible: capabilities => capabilities.includes('edit'),
  },
  {
    value: 'access',
    label: 'Access & data',
    description: 'Who can use or manage this agent, team enrollment, and allowed tables.',
    visible: capabilities => capabilities.includes('manage'),
  },
  {
    value: 'execution',
    label: 'Activation',
    description: 'Turn execution on, set run limits, and publish your latest instructions.',
    visible: capabilities => capabilities.includes('manage'),
  },
  {
    value: 'triggers',
    label: 'Triggers & Slack',
    description: 'Workflow triggers, attached Slack channels, and Slack posting settings.',
    visible: capabilities => capabilities.includes('manage') || capabilities.includes('invoke'),
  },
  {
    value: 'evals',
    label: 'Evals & lessons',
    description: 'Test cases to verify behavior and lessons learned from past runs.',
    visible: capabilities => capabilities.includes('invoke') || capabilities.includes('edit'),
  },
  {
    value: 'settings',
    label: 'Settings',
    description: 'Limits, technical details, archiving, and deletion.',
    visible: capabilities => canEditAgent(capabilities) || capabilities.includes('invoke'),
  },
];

export const agentTabs = agentEditTabs;

export function visibleEditTabs(capabilities: readonly string[]) {
  return agentEditTabs.filter(tab => tab.visible(capabilities));
}

export function visibleTabs(capabilities: readonly string[]) {
  return visibleEditTabs(capabilities);
}

export type AgentStatus = { kind: 'draft' | 'active' | 'earlier' | 'off'; label: string };
type Activation = 'current' | 'earlier' | 'none';

function activationOf(detail: Pick<AgentDetail, 'activations' | 'definitionRevision'>): Activation {
  if (detail.activations.some(activation => activation.revision === detail.definitionRevision)) return 'current';
  return detail.activations.length ? 'earlier' : 'none';
}

export function agentStatus(
  detail: Pick<AgentDetail, 'activations' | 'definitionRevision'>,
  execution: ExecutionCheck,
): AgentStatus {
  const activation = activationOf(detail);
  if (activation === 'none') return { kind: 'draft', label: 'Draft' };
  if (execution === 'off') return { kind: 'off', label: 'Execution off' };
  return activation === 'current'
    ? { kind: 'active', label: 'Active' }
    : { kind: 'earlier', label: 'Active, earlier instructions' };
}

export type SetupLink =
  | { kind: 'tab'; label: string; tab: AgentEditTab; target: string }
  | { kind: 'models'; label: string }
  | { kind: 'retry-models'; label: string };
export type SetupStep = {
  id: 'instructions' | 'execution' | 'activation' | 'access' | 'model';
  title: string;
  status: 'done' | 'todo' | 'waiting' | 'checking';
  detail: string;
  link?: SetupLink;
};
export type ExecutionCheck = 'on' | 'off' | 'checking' | 'error' | 'hidden';
export type ModelCheck =
  | { kind: 'checking' }
  | { kind: 'error' }
  | { kind: 'none' }
  | { kind: 'available'; name: string }
  | { kind: 'unavailable' };

const executionSteps: Record<Exclude<ExecutionCheck, 'hidden'>, Pick<SetupStep, 'status' | 'detail' | 'link'>> = {
  checking: { status: 'checking', detail: 'Checking execution settings…' },
  error: {
    status: 'todo',
    detail: 'Execution settings could not load.',
    link: { kind: 'tab', label: 'Go to Execution', tab: 'execution', target: 'agent-execution' },
  },
  on: { status: 'done', detail: 'Execution is on.' },
  off: {
    status: 'todo',
    detail: 'Check Enable execution, then save execution settings.',
    link: { kind: 'tab', label: 'Go to Enable execution', tab: 'execution', target: 'agent-enable-execution' },
  },
};

export function agentSetup({
  detail,
  execution,
  model,
}: {
  detail: Pick<AgentDetail, 'activations' | 'definitionRevision' | 'capabilities'>;
  execution: ExecutionCheck;
  model: ModelCheck;
}): SetupStep[] {
  const can = (capability: string) => detail.capabilities.includes(capability);
  const activation = activationOf(detail);
  const steps: SetupStep[] = [
    {
      id: 'instructions',
      title: 'Save instructions',
      status: 'done',
      detail: 'The instructions are saved.',
      ...(can('edit')
        ? { link: { kind: 'tab', label: 'Edit instructions', tab: 'instructions', target: 'agent-instructions' } }
        : {}),
    },
  ];

  if (execution !== 'hidden') steps.push({ id: 'execution', title: 'Turn on execution', ...executionSteps[execution] });

  if (execution === 'hidden')
    steps.push({
      id: 'activation',
      title: 'Activate the instructions',
      status: activation === 'none' ? 'waiting' : 'done',
      detail:
        activation === 'none'
          ? 'An agent manager must turn on execution and activate the saved instructions.'
          : `${activation === 'current' ? 'The current saved instructions are' : 'An earlier version of the instructions is'} active. An agent manager controls execution, which is checked when work starts.`,
    });
  else if (activation === 'current')
    steps.push({
      id: 'activation',
      title: 'Activate the instructions',
      status: 'done',
      detail: 'The current saved instructions are active.',
    });
  else if (execution === 'checking' || execution === 'error')
    steps.push({
      id: 'activation',
      title: 'Activate the instructions',
      status: execution === 'checking' ? 'checking' : 'waiting',
      detail: 'Available after execution settings load.',
    });
  else if (execution === 'off')
    steps.push({
      id: 'activation',
      title: 'Activate the instructions',
      status: 'waiting',
      detail: 'Available after execution is turned on and saved in step 2.',
    });
  else
    steps.push({
      id: 'activation',
      title: 'Activate the instructions',
      status: 'todo',
      detail:
        activation === 'earlier'
          ? 'An earlier version is active. Activate the current saved instructions to use your latest changes.'
          : 'Activate the saved instructions so the agent can run.',
      link: { kind: 'tab', label: 'Go to Activate', tab: 'execution', target: 'agent-activate' },
    });

  if (can('invoke'))
    steps.push({
      id: 'access',
      title: 'Get run access',
      status: 'done',
      detail: 'You can start tasks with this agent.',
    });
  else if (can('manage'))
    steps.push({
      id: 'access',
      title: 'Get run access',
      status: 'todo',
      detail: 'Grant yourself or your team run access, then save sharing.',
      link: { kind: 'tab', label: 'Go to Access', tab: 'access', target: 'agent-ownership' },
    });
  else
    steps.push({
      id: 'access',
      title: 'Get run access',
      status: 'waiting',
      detail: 'Ask an agent manager to share run access with you.',
    });

  if (model.kind === 'checking')
    steps.push({ id: 'model', title: 'Model available', status: 'checking', detail: 'Checking model availability…' });
  else if (model.kind === 'error')
    steps.push({
      id: 'model',
      title: 'Model available',
      status: 'todo',
      detail: 'Model availability could not be checked.',
      link: { kind: 'retry-models', label: 'Check model availability again' },
    });
  else if (model.kind === 'available')
    steps.push({ id: 'model', title: 'Model available', status: 'done', detail: `${model.name} is available.` });
  else if (model.kind === 'none')
    steps.push({
      id: 'model',
      title: 'Model available',
      status: 'done',
      detail: 'Uses the workspace default model.',
    });
  else
    steps.push({
      id: 'model',
      title: 'Model available',
      status: 'todo',
      detail: 'The saved model preference is unavailable.',
      link: { kind: 'models', label: 'Open model access' },
    });

  return steps;
}
