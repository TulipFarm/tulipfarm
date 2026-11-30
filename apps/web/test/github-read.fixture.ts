import { randomUUID } from 'node:crypto';
import { githubFixture } from '../../../packages/github/test/fixture.mjs';
import { createGitHubReads } from '@tulipfarm/github/reads';
import { createGitHubBatches } from '@tulipfarm/github/batches';
import { withGitHubSourceAuthorization } from '@tulipfarm/github/source-runtime';
import { createConversations } from '@tulipfarm/conversations';
import { createConversationExecutor } from '@tulipfarm/conversations/runtime';
import { requireDraftSources } from '@tulipfarm/agents/draft-sources';

export async function githubChatFixture(options?: Parameters<typeof githubFixture>[0]) {
  const f = await githubFixture(options);
  const env = {
    ANTHROPIC_API_KEY: 'synthetic-model-key',
    INTEGRATION_CREDENTIAL_KEY_ID: 'test',
    INTEGRATION_CREDENTIAL_KEY: f.keyring.keys.test,
    GITHUB_OAUTH_CLIENT_ID: f.configuration.clientId,
    GITHUB_OAUTH_CLIENT_SECRET: f.configuration.clientSecret,
    GITHUB_OAUTH_REDIRECT_URI: f.configuration.redirectUri,
  };
  const prior = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  Object.assign(process.env, env);
  f.runtime = withGitHubSourceAuthorization(f.runtime);
  const originalFetch = globalThis.fetch;
  const providerCalls: Array<{ url: string; init: RequestInit | undefined }> = [];
  const modelRequests: unknown[] = [];
  let provider = async (_url: string | URL | Request, _init?: RequestInit) =>
    Response.json({ name: 'private-repository', description: 'Private account content' });
  let scriptedCalls: Array<Record<string, unknown> | ((request: unknown) => Record<string, unknown>)> = [];
  let scriptedAnswer: string | ((request: unknown) => string) = 'Ready. Select a GitHub account to begin.';

  globalThis.fetch = async (url, init) => {
    if (String(url).startsWith('https://api.github.com/') || String(url).startsWith('https://uploads.github.com/')) {
      providerCalls.push({ url: String(url), init });
      return provider(url, init);
    }
    return originalFetch(url, init);
  };

  const store = createConversations(f.runtime);
  const reads = createGitHubReads({ runtime: f.runtime, accounts: f.service });
  const batches = createGitHubBatches({
    runtime: f.runtime,
    accounts: f.service,
    requireSources: requireDraftSources,
  });

  const executor = createConversationExecutor(f.runtime, async ({ fence, executeTool }) => {
    const workspaceId = fence.workspaceId;
    const actor = f.member.userId;
    const conversationId = fence.conversationId;
    const turnId = fence.turnId;
    const readOrigin = { conversationId, turnId };
    const proposeOrigin = { conversationId, turnId, sources: [] as const };
    for (const entry of scriptedCalls) {
      const call = typeof entry === 'function' ? entry({}) : entry;
      const tool = String(call.tool);
      if (tool === 'github.personal.account') {
        await executeTool('github.personal.account', false, async () => {
          const current = await reads.current(workspaceId, actor, conversationId);
          return { provider: 'github-personal', selected: current?.login ?? null };
        });
      } else if (tool === 'github.personal.read') {
        await executeTool('github.personal.read', false, async () => {
          try {
            return await reads.read(workspaceId, actor, readOrigin, call.operation as never);
          } catch (error) {
            return { error: error instanceof Error ? error.message : String(error) };
          }
        });
      } else if (tool === 'github.personal.propose') {
        await executeTool('github.personal.propose', false, async () => {
          const view = await batches.propose(workspaceId, actor, randomUUID(), proposeOrigin, {
            actions: call.actions as never,
          });
          return {
            batchId: view.snapshot.id,
            decision: view.decision,
            statuses: view.actions.map(action => action.status),
          };
        });
      } else if (tool === 'github.personal.execute') {
        await executeTool('github.personal.execute', false, async () => {
          const view = await batches.execute(workspaceId, actor, conversationId, String(call.batchId), turnId);
          return {
            batchId: view.snapshot.id,
            decision: view.decision,
            statuses: view.actions.map(action => action.status),
          };
        });
      }
    }
    return typeof scriptedAnswer === 'function' ? scriptedAnswer({}) : scriptedAnswer;
  });

  async function chat() {
    const id = randomUUID();
    await store.create(f.one.id, f.member.userId, { chatId: id, commandId: randomUUID() });
    return id;
  }

  function decide(
    calls: Array<Record<string, unknown> | ((request: unknown) => Record<string, unknown>)>,
    answer: string | ((request: unknown) => string) = 'The selected GitHub account returned private-repository.',
  ) {
    scriptedCalls = calls;
    scriptedAnswer = answer;
  }

  async function processReply(chatId: string, turnId: string) {
    return executor.process({
      workspaceId: f.one.id,
      conversationId: chatId,
      turnId,
      generation: 0,
    });
  }

  async function send(chatId: string, text = 'Read my repository.') {
    const sent = await store.send(f.one.id, f.member.userId, chatId, {
      commandId: randomUUID(),
      messageId: randomUUID(),
      model: 'claude-sonnet',
      parts: [{ kind: 'text', text }],
    });
    return { ...sent, status: await processReply(chatId, sent.turnId) };
  }

  return {
    ...f,
    store,
    reads,
    chat,
    decide,
    process: processReply,
    send,
    providerCalls,
    modelRequests,
    setProvider(value: typeof provider) {
      provider = value;
    },
    async close() {
      globalThis.fetch = originalFetch;
      for (const [key, value] of Object.entries(prior)) {
        if (value === undefined) delete process.env[key];
        else process.env[key] = value;
      }
      await f.close();
    },
  };
}
