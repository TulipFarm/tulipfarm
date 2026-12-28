import type { FastifyInstance } from 'fastify';
import type { Pool } from 'pg';
import { createFiles } from '@tulipfarm/files';
import {
  createAtlassianKnowledge,
  createConversationKnowledge,
  createDefaultKnowledge,
  createGitHubKnowledge,
  createGoogleKnowledge,
  createKnowledgeAccessRenewal,
  createKnowledgeKeepFeed,
  createKnowledgeKeepIndex,
  createKnowledgeRetention,
  createKnowledgeSearch,
  createLocalKnowledge,
  createSlackKnowledge,
  KnowledgeError,
  type AtlassianCorpusProvider,
  type DefaultKnowledge,
  type GitHubCorpusProvider,
  type KnowledgeAccessRenewal,
  type KnowledgeKeepDependencies,
  type LocalKnowledgeOptions,
  type SlackCorpusProvider,
} from '@tulipfarm/knowledge';
import { createGoogleWorkspaceService } from '@tulipfarm/google-workspace';
import { createGoogleCorpusProvider } from '@tulipfarm/google-workspace/corpus';
import { slackCorpusFromEnvironment } from '@tulipfarm/slack/corpus';
import { githubCorpusFromEnvironment } from '@tulipfarm/github/corpus';
import { atlassianCorpusFromEnvironment } from '@tulipfarm/atlassian/corpus';
import type { createTemporalClient } from './temporal.ts';
import { githubKnowledgeEventsFromEnvironment } from './knowledge-github-events.ts';
import { registerKnowledgeKeepDispatch } from './knowledge-keep-dispatch.ts';
import { registerKnowledgeRetentionDispatch } from './knowledge-retention-dispatch.ts';
import {
  registerAtlassianKnowledgeDispatch,
  registerGoogleKnowledgeDispatch,
  registerSlackKnowledgeDispatch,
} from './knowledge-provider-dispatch.ts';
import { registerGitHubKnowledgeDispatch } from './knowledge-github-dispatch.ts';
import { registerDefaultKnowledgeDispatch, type defaultKnowledgeStarter } from './knowledge-defaults-dispatch.ts';

export type KnowledgeServiceDependencies = {
  runtime: LocalKnowledgeOptions['runtime'];
  files?: LocalKnowledgeOptions['files'];
  pool?: Pool;
  env?: NodeJS.ProcessEnv;
  recognitionAvailable?: LocalKnowledgeOptions['recognitionAvailable'];
  googleService?: ReturnType<typeof createGoogleWorkspaceService>;
  providerFetch?: typeof fetch;
  slackCorpus?: SlackCorpusProvider;
  githubCorpus?: GitHubCorpusProvider;
  atlassianCorpus?: AtlassianCorpusProvider;
  defaultKnowledge?: ReturnType<typeof defaultKnowledgeStarter>;
  renewal?: KnowledgeAccessRenewal;
  keepClient?: KnowledgeKeepDependencies['client'];
};

export type KnowledgeServices = ReturnType<typeof createKnowledgeServices>;

export function createKnowledgeServices(dependencies: KnowledgeServiceDependencies) {
  const unavailable = async (): Promise<never> => {
    throw new KnowledgeError('adapter-required');
  };
  const files =
    dependencies.files ??
    createFiles(dependencies.runtime, { read: unavailable, putIfAbsent: unavailable, remove: unavailable });
  const service = createLocalKnowledge({
    runtime: dependencies.runtime,
    files,
    ...(dependencies.recognitionAvailable ? { recognitionAvailable: dependencies.recognitionAvailable } : {}),
  });
  const conversations = createConversationKnowledge({ runtime: dependencies.runtime });
  const google = createGoogleKnowledge({
    runtime: dependencies.runtime,
    provider: createGoogleCorpusProvider({
      service:
        dependencies.googleService ??
        createGoogleWorkspaceService({
          runtime: dependencies.runtime,
          ...(dependencies.providerFetch ? { providerFetch: dependencies.providerFetch } : {}),
        }),
      ...(dependencies.providerFetch ? { providerFetch: dependencies.providerFetch } : {}),
    }),
  });
  const slack = createSlackKnowledge({
    runtime: dependencies.runtime,
    provider:
      dependencies.slackCorpus ??
      slackCorpusFromEnvironment({
        runtime: dependencies.runtime,
        ...(dependencies.env ? { env: dependencies.env } : {}),
      }),
  });
  const github = createGitHubKnowledge({
    runtime: dependencies.runtime,
    provider:
      dependencies.githubCorpus ??
      githubCorpusFromEnvironment({
        runtime: dependencies.runtime,
        ...(dependencies.env ? { env: dependencies.env } : {}),
      }),
  });
  const atlassian = createAtlassianKnowledge({
    runtime: dependencies.runtime,
    provider:
      dependencies.atlassianCorpus ??
      atlassianCorpusFromEnvironment({
        runtime: dependencies.runtime,
        ...(dependencies.env ? { env: dependencies.env } : {}),
      }),
  });
  const defaults: DefaultKnowledge = createDefaultKnowledge({
    runtime: dependencies.runtime,
    engines: { google, slack, github, atlassian },
  });
  dependencies.defaultKnowledge?.attach(defaults);
  const renewal = dependencies.renewal ?? createKnowledgeAccessRenewal({ runtime: dependencies.runtime });
  renewal.attach({ google, slack, github, atlassian });
  const keepClient = dependencies.keepClient ? { client: dependencies.keepClient } : {};
  const search = createKnowledgeSearch({
    runtime: dependencies.runtime,
    google,
    slack,
    github,
    atlassian,
    index: createKnowledgeKeepIndex(keepClient),
    renewal,
  });
  const githubEvents = githubKnowledgeEventsFromEnvironment(dependencies.pool, dependencies.env ?? process.env);
  const keep = createKnowledgeKeepFeed({ runtime: dependencies.runtime, ...keepClient });
  const { keepClient: client } = dependencies;
  const retention = createKnowledgeRetention({
    runtime: dependencies.runtime,
    ...(client ? { keepLive: () => client() !== undefined } : {}),
  });
  return {
    service,
    conversations,
    google: renewal.renewingReads(google),
    slack: renewal.renewingReads(slack),
    github: renewal.renewingReads(github),
    atlassian: renewal.renewingReads(atlassian),
    defaults,
    renewal,
    search,
    githubEvents,
    keep,
    retention,
  };
}

export function registerKnowledgeSweeps(
  app: FastifyInstance,
  dependencies: { pool: Pool; temporal: ReturnType<typeof createTemporalClient> },
  services: KnowledgeServices,
) {
  const { pool, temporal } = dependencies;
  registerDefaultKnowledgeDispatch(app, { pool, temporal, service: services.defaults });
  registerKnowledgeKeepDispatch(app, { pool, temporal, feed: services.keep });
  registerKnowledgeRetentionDispatch(app, { pool, temporal, retention: services.retention });
  registerGoogleKnowledgeDispatch(app, { pool, temporal, service: services.google });
  registerSlackKnowledgeDispatch(app, { pool, temporal, service: services.slack });
  registerGitHubKnowledgeDispatch(app, { pool, temporal, service: services.github, events: services.githubEvents });
  registerAtlassianKnowledgeDispatch(app, { pool, temporal, service: services.atlassian });
}
