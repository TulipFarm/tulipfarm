import { agentToolNameSchema, agentToolNames } from '@tulipfarm/workspaces/agent-document';

export const toolNameSchema = agentToolNameSchema;

export const taskDirectToolNames = agentToolNames;
export const agentRuntimeToolNames = {
  task: agentToolNames,
  workflowStep: agentToolNames,
  slackChannel: agentToolNames,
} as const;

const runtimeLabels = {
  task: 'private tasks',
  workflowStep: 'workflow steps',
  slackChannel: 'Slack channel agents',
} as const;

export function supportedAgentToolRuntimes(tool: string) {
  return (Object.keys(agentRuntimeToolNames) as (keyof typeof agentRuntimeToolNames)[]).filter(runtime =>
    (agentRuntimeToolNames[runtime] as readonly string[]).includes(tool),
  );
}

export function agentToolRuntimeDescription(tool: string) {
  const labels = supportedAgentToolRuntimes(tool).map(runtime => runtimeLabels[runtime]);
  return labels.length ? `Available to ${labels.join(', ')}.` : 'Unavailable to saved-agent runtimes.';
}

export function withBrowserGrant<T extends string>(
  tools: readonly T[],
): (T | 'browser.handoff' | 'browser.signIn' | 'browser.upload')[] {
  return tools.includes('browser.act' as T)
    ? [...tools, 'browser.handoff', 'browser.signIn', 'browser.upload']
    : [...tools];
}
