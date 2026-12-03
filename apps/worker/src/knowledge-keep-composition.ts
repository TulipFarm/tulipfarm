import { keepConfiguration } from '@tulipfarm/config/keep';
import { createKnowledgeKeepFeed, type KnowledgeKeepDependencies } from '@tulipfarm/knowledge';
import { createKnowledgeKeepActivities } from './knowledge-keep-activities.ts';

export function createKnowledgeKeepParts(
  dependencies: {
    runtime: Parameters<typeof createKnowledgeKeepFeed>[0]['runtime'];
    env?: NodeJS.ProcessEnv;
  } & KnowledgeKeepDependencies,
) {
  const env = dependencies.env ?? process.env;
  if (!dependencies.client && keepConfiguration(env).status !== 'configured') return undefined;
  const feed = createKnowledgeKeepFeed({
    runtime: dependencies.runtime,
    ...(dependencies.client ? { client: dependencies.client } : {}),
  });
  return { feed, activities: createKnowledgeKeepActivities(feed) };
}
