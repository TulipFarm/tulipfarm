import {
  createKnowledgeAccessRenewal,
  createKnowledgeAgentTools,
  createKnowledgeKeepIndex,
  createKnowledgeSearch,
  type KnowledgeKeepDependencies,
} from '@tulipfarm/knowledge';
import type { KnowledgeToolsFactory } from '@tulipfarm/agents/tools';
import { workerKnowledgeAdapters } from './knowledge-renewal-composition.ts';

type SearchOptions = Parameters<typeof createKnowledgeSearch>[0];

export function createKnowledgeTools(dependencies: {
  runtime: SearchOptions['runtime'];
  env?: NodeJS.ProcessEnv;
  keepClient?: KnowledgeKeepDependencies['client'];
}): KnowledgeToolsFactory {
  const adapters = workerKnowledgeAdapters(dependencies.runtime, dependencies.env);
  const renewal = createKnowledgeAccessRenewal({ runtime: dependencies.runtime, providers: () => adapters });
  const index = createKnowledgeKeepIndex(dependencies.keepClient ? { client: dependencies.keepClient } : {});
  return runtime =>
    createKnowledgeAgentTools({
      runtime,
      search: createKnowledgeSearch({ runtime, ...adapters, index, renewal }),
      renewal,
    });
}
