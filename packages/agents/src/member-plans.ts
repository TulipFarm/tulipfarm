import type { ConversationRuntime } from '@tulipfarm/conversations/runtime';
import { isByokProvider, planModelOfFamily, type PlanProvider } from '@tulipfarm/config';
import { createGitHubAccounts, githubConfiguration } from '@tulipfarm/github';
import { integrationCredentialKeyring } from '@tulipfarm/integrations';
import { ByokPlanError, createByokPlans } from '@tulipfarm/integrations/byok-plans';
import { ChatGptPlanError, createChatGptPlan } from '@tulipfarm/integrations/chatgpt';
import { copilotGitHubClient, createTokenPlan, TokenPlanError } from '@tulipfarm/integrations/token-plans';
import {
  createSubscriptions,
  type SubscriptionCandidate,
  type SubscriptionModel,
  type Subscriptions,
} from '@tulipfarm/integrations/subscriptions';
import { log } from '@tulipfarm/observability';
import type { PlanFailure } from './inference.ts';

export type PlanCredentials = {
  accessToken(workspaceId: string, connectionId: string): Promise<string>;
  accessCredential?(
    workspaceId: string,
    connectionId: string,
  ): Promise<{ token: string; endpoint: string | null; generation?: number }>;
  requireReconnect(workspaceId: string, connectionId: string, generation?: number): Promise<unknown>;
};

export function planCredentialsFromEnvironment(
  runtime: ConversationRuntime,
  provider: PlanProvider,
  env: NodeJS.ProcessEnv = process.env,
): PlanCredentials {
  const keyring = integrationCredentialKeyring(env);
  if (isByokProvider(provider)) {
    const byok = createByokPlans({ runtime, keyring, env });
    return {
      async accessToken(workspaceId, connectionId) {
        return (await byok.accessCredential(workspaceId, provider, connectionId)).apiKey;
      },
      async accessCredential(workspaceId, connectionId) {
        const { apiKey, endpoint, generation } = await byok.accessCredential(workspaceId, provider, connectionId);
        return { token: apiKey, endpoint, generation };
      },
      requireReconnect: (workspaceId, connectionId, generation) =>
        byok.markReconnectRequired(workspaceId, provider, connectionId, generation),
    };
  }
  if (provider === 'chatgpt') return createChatGptPlan({ runtime, keyring });
  const github = provider === 'copilot' ? githubConfiguration(env) : null;
  return createTokenPlan({
    provider,
    runtime,
    keyring,
    ...(provider === 'copilot'
      ? {
          ...copilotGitHubClient(env),
          ...(github
            ? {
                githubAccountToken: createGitHubAccounts({ runtime, configuration: github, keyring }).memberAccessToken,
              }
            : {}),
        }
      : {}),
    verify: async () => {
      throw new TokenPlanError(provider, 'unavailable');
    },
  });
}

export const isUnusablePlan = (error: unknown) =>
  error instanceof ChatGptPlanError || error instanceof TokenPlanError || error instanceof ByokPlanError;

export function subscriptionsFromEnvironment(runtime: ConversationRuntime) {
  return createSubscriptions({ runtime });
}

export function findCandidateModel(candidate: SubscriptionCandidate, targetModel: string): SubscriptionModel | null {
  const targetLower = targetModel.toLowerCase();
  if (candidate.modelDetails?.length) {
    const exact = candidate.modelDetails.find(item => item.slug === targetModel);
    if (exact) return exact;
    const ci = candidate.modelDetails.find(item => item.slug.toLowerCase() === targetLower);
    if (ci) return ci;
  }
  const exactSlug = candidate.models.find(slug => slug === targetModel);
  if (exactSlug) return { slug: exactSlug, label: exactSlug };
  const ciSlug = candidate.models.find(slug => slug.toLowerCase() === targetLower);
  if (ciSlug) return { slug: ciSlug, label: ciSlug };
  return null;
}

type MemberPlanInput = {
  provider: PlanProvider;
  credentials: PlanCredentials | null;
  subscriptions: Subscriptions;
  workspaceId: string;
  caller: string | null;
  model: string;
  familyId?: string | null;
  preferredConnectionId?: string | null;
  ownerOnly?: boolean;
};

export async function memberPlanCandidates(input: MemberPlanInput): Promise<SubscriptionCandidate[]> {
  if (!input.credentials) return [];
  const targetLower = input.model.toLowerCase();
  const requiredPrefix = input.familyId ? planModelOfFamily(input.familyId)?.connectionPrefix : undefined;
  const eligible = await input.subscriptions.eligible(
    input.workspaceId,
    input.provider,
    input.caller,
    'chat',
    input.preferredConnectionId ?? null,
  );
  return eligible.filter(candidate => {
    if (input.ownerOnly && (!input.caller || candidate.ownerMembershipId !== input.caller)) return false;
    if (requiredPrefix && !candidate.connectionId.replaceAll('-', '').toLowerCase().startsWith(requiredPrefix)) {
      return false;
    }
    const disabled = candidate.disabled.some(slug => slug === input.model || slug.toLowerCase() === targetLower);
    if (disabled) return false;
    return !candidate.models.length || findCandidateModel(candidate, input.model) !== null;
  });
}

export async function memberPlans(input: MemberPlanInput) {
  const { credentials, subscriptions, workspaceId } = input;
  const candidates = await memberPlanCandidates(input);
  let current: {
    candidate: SubscriptionCandidate;
    token: string;
    endpoint: string | null;
    generation?: number | undefined;
    resolvedModel: SubscriptionModel | null;
  } | null = null;
  let lastOwn = false;
  let switched: { from: string; failure: PlanFailure } | null = null;

  async function advance(): Promise<{
    token: string;
    endpoint: string | null;
    model: string;
    maxInputTokens?: number | undefined;
    maxOutputTokens?: number | undefined;
    imageInput?: boolean | undefined;
  } | null> {
    while (credentials && candidates.length) {
      const candidate = candidates.shift()!;
      try {
        const resolved = credentials.accessCredential
          ? await credentials.accessCredential(workspaceId, candidate.connectionId)
          : { token: await credentials.accessToken(workspaceId, candidate.connectionId), endpoint: null };
        const matched = findCandidateModel(candidate, input.model);
        current = {
          candidate,
          token: resolved.token,
          endpoint: resolved.endpoint,
          generation: resolved.generation,
          resolvedModel: matched,
        };
        lastOwn = input.caller !== null && candidate.ownerMembershipId === input.caller;
        await subscriptions.markUsed(workspaceId, candidate.connectionId).catch(() => undefined);
        return {
          token: resolved.token,
          endpoint: resolved.endpoint,
          model: matched?.slug ?? input.model,
          maxInputTokens: matched?.maxInputTokens,
          maxOutputTokens: matched?.maxOutputTokens,
          imageInput: matched?.imageInput,
        };
      } catch (error) {
        if (!isUnusablePlan(error)) throw error;
      }
    }
    current = null;
    return null;
  }

  async function retire(failure: PlanFailure, retryAfterMs?: number) {
    if (!current || !credentials) return;
    const { candidate, generation } = current;
    log('warn', 'activity', 'call_completed', {
      operation: 'chat.plan-failover',
      outcome: failure,
    });
    if (failure === 'reconnect')
      await credentials.requireReconnect(workspaceId, candidate.connectionId, generation).catch(() => undefined);
    else
      await subscriptions
        .coolDown(workspaceId, candidate.connectionId, retryAfterMs, failure === 'usage-limit')
        .catch(() => undefined);
  }

  const first = await advance();
  return {
    token: first?.token ?? null,
    endpoint: first?.endpoint ?? null,
    model: first?.model ?? input.model,
    maxInputTokens: first?.maxInputTokens,
    maxOutputTokens: first?.maxOutputTokens,
    imageInput: first?.imageInput,
    async next(failure: PlanFailure, retryAfterMs?: number) {
      const from = (current as { candidate: SubscriptionCandidate } | null)?.candidate.connectionId;
      await retire(failure, retryAfterMs);
      if (from) switched = { from, failure };
      const nextCred = await advance();
      if (!nextCred) return null;
      return { token: nextCred.token, endpoint: nextCred.endpoint, model: nextCred.model };
    },
    source: () => ({
      connectionId: (current as { candidate: SubscriptionCandidate } | null)?.candidate.connectionId ?? null,
      switched,
    }),
    retire,
    async answered() {
      if (current) await subscriptions.answered(workspaceId, current.candidate.connectionId).catch(() => undefined);
    },
    own: () => lastOwn,
  };
}

export function memberPlanAccess(runtime: ConversationRuntime): MemberPlanAccess {
  const subscriptions = subscriptionsFromEnvironment(runtime);
  const credentials: Partial<Record<PlanProvider, PlanCredentials | null>> = {};
  const credentialsFor = (provider: PlanProvider) => {
    if (!(provider in credentials))
      try {
        credentials[provider] = planCredentialsFromEnvironment(runtime, provider);
      } catch {
        credentials[provider] = null;
      }
    return credentials[provider] ?? null;
  };
  return input =>
    memberPlans({
      provider: input.provider,
      credentials: credentialsFor(input.provider),
      subscriptions,
      workspaceId: input.workspaceId,
      caller: input.membershipId,
      model: input.model,
      familyId: input.familyId ?? null,
    });
}

export type MemberPlanAccess = (input: {
  provider: PlanProvider;
  workspaceId: string;
  membershipId: string;
  model: string;
  familyId?: string | null;
}) => Promise<
  Pick<
    Awaited<ReturnType<typeof memberPlans>>,
    | 'token'
    | 'endpoint'
    | 'model'
    | 'maxInputTokens'
    | 'maxOutputTokens'
    | 'imageInput'
    | 'next'
    | 'source'
    | 'answered'
  >
>;
