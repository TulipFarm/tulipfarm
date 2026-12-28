import { createKnowledgeAccessRenewal, type KnowledgeAccessProviders } from '@tulipfarm/knowledge';
import { createWorkerGoogleKnowledge } from './knowledge-google-composition.ts';
import { createWorkerSlackKnowledge } from './knowledge-slack-composition.ts';
import { createWorkerGitHubKnowledge } from './knowledge-github-composition.ts';
import { createWorkerAtlassianKnowledge } from './knowledge-atlassian-composition.ts';

type Runtime = Parameters<typeof createKnowledgeAccessRenewal>[0]['runtime'];

export function workerKnowledgeAdapters(runtime: Runtime, env: NodeJS.ProcessEnv = process.env) {
  return {
    google: createWorkerGoogleKnowledge({ runtime }),
    slack: createWorkerSlackKnowledge({ runtime, env }),
    github: createWorkerGitHubKnowledge({ runtime, env }),
    atlassian: createWorkerAtlassianKnowledge({ runtime, env }),
  };
}

const renewals = new WeakMap<Runtime, ReturnType<typeof createKnowledgeAccessRenewal>>();

export function workerKnowledgeRenewal(runtime: Runtime) {
  let renewal = renewals.get(runtime);
  if (!renewal) {
    let adapters: KnowledgeAccessProviders | undefined;
    renewal = createKnowledgeAccessRenewal({
      runtime,
      providers: () => (adapters ??= workerKnowledgeAdapters(runtime)),
    });
    renewals.set(runtime, renewal);
  }
  return renewal;
}
