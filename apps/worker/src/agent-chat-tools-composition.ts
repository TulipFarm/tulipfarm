import type { createAgentExecutor } from '@tulipfarm/agents';
import { catalogEligibility } from '@tulipfarm/evals/workspace';
import { modelEnvironment } from '@tulipfarm/agents/model-environment';
import { slackActionsFromEnvironment, slackAgentSetupFromEnvironment } from '@tulipfarm/agents/slack-environment';
import { createIntegrationService, integrationCredentialKeyring } from '@tulipfarm/integrations';
import { atlassianChatOperations } from './atlassian-composition.ts';
import { chatConnections } from './connection-composition.ts';
import { githubChatReads } from './github-composition.ts';
import { googleOperations } from './google-composition.ts';
import { createKnowledgeTools } from './knowledge-tools-composition.ts';
import type { KnowledgeToolsFactory } from '@tulipfarm/agents/tools';
import type { FileBytes } from '@tulipfarm/files';
import type { FileOutputStore } from '@tulipfarm/conversations/file-outputs';
import type { SkillExecutionFactory } from '@tulipfarm/agents/skill-execution';
import type { TableImportOptions } from '@tulipfarm/tables/imports';

type Runtime = Parameters<typeof createAgentExecutor>[0]['runtime'];
type AgentChatToolsOptions = NonNullable<Parameters<typeof createAgentExecutor>[0]['chatTools']>;

export function agentChatToolsComposition(
  runtime: Runtime,
  options: {
    knowledge?: KnowledgeToolsFactory;
    objects?: Pick<TableImportOptions, 'attachments' | 'snapshots'>;
    outputs?: FileOutputStore;
    fileBytes?: FileBytes;
    skillExecution?: SkillExecutionFactory;
  } = {},
): AgentChatToolsOptions {
  return {
    integrations: createIntegrationService({ runtime, keyring: integrationCredentialKeyring() }),
    atlassian: atlassianChatOperations(runtime),
    google: googleOperations,
    connections: chatConnections(runtime),
    slack: slackActionsFromEnvironment(),
    github: githubChatReads(runtime),
    knowledge: options.knowledge ?? createKnowledgeTools({ runtime }),
    knowledgeBudgetRuntime: runtime,
    ...(options.objects ? { objects: options.objects } : {}),
    ...(options.outputs ? { outputs: { files: options.outputs, autonomous: true } } : {}),
    ...(options.fileBytes ? { fileBytes: options.fileBytes } : {}),
    ...(options.skillExecution ? { skillExecution: options.skillExecution } : {}),
    modelFamilyEligibility: request => catalogEligibility(modelEnvironment())(request),
    agentSetup: slackAgentSetupFromEnvironment(runtime),
  };
}
