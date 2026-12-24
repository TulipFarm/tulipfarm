import {
  inferenceRouteSchema,
  planFailure,
  pricedUsage,
  type inferWithSystem,
  type PlanFailure,
} from '@tulipfarm/agents/inference';
import { memberPlanCandidates } from '@tulipfarm/agents/member-plans';
import {
  estimateInputTokens,
  isByokProvider,
  isPlanProvider,
  reserveModelCost,
  usageTokenCounts,
  type PlanProvider,
} from '@tulipfarm/config';
import { modelFallbackReason } from '@tulipfarm/config/model-fallback';
import type { CompactionFence } from '@tulipfarm/conversations/compaction';
import type { ConversationRuntime, ReplyFence } from '@tulipfarm/conversations/runtime';
import { creditPricing, creditRates, recordUsage } from '@tulipfarm/extensions';
import { modelCallDiagnostics } from '@tulipfarm/observability';
import {
  CreditAttemptAlreadyDispatched,
  creditUnitsForProviderCost,
  holdReplyCredits,
  reserveCredits,
  settleCredits,
  settleReplyCredits,
} from '@tulipfarm/workspace-storage/credits';
import { recordModelUsage, type ModelUsageRecord } from '@tulipfarm/workspace-storage/model-usage';
import { commonCompatibility, qualified } from '@tulipfarm/workspace-storage/runtime';
import { planListModel, type ConversationModel } from './conversation-model.ts';
import {
  findCandidateModel,
  memberPlans,
  planCredentialsFromEnvironment,
  subscriptionsFromEnvironment,
  turnCaller,
  turnPreferredPlan,
  type PlanCredentials,
} from './member-plans.ts';
import { listCost, planFee } from './reply-session.ts';

type Tx = Parameters<Parameters<ConversationRuntime['transaction']>[2]>[0];
type Meter = NonNullable<Parameters<typeof inferWithSystem>[3]>;
type Generate = (model: ConversationModel, id: string, connection: PlanConnection) => Promise<string>;
export type PlanConnection = {
  connectionId: string | null;
  switched: { from: string; failure: PlanFailure } | null;
};

export const planFallbackReason = (provider: string, failure: PlanFailure) =>
  modelFallbackReason(`${provider}-${failure}`) ?? null;

export function compactionPlans(runtime: ConversationRuntime, sharedPlansOnly: boolean) {
  const subscriptions = subscriptionsFromEnvironment(runtime);
  const credentials = new Map<PlanProvider, PlanCredentials | null>();
  const credentialsFor = (provider: PlanProvider) => {
    if (!credentials.has(provider))
      try {
        credentials.set(provider, planCredentialsFromEnvironment(runtime, provider));
      } catch {
        credentials.set(provider, null);
      }
    return credentials.get(provider) ?? null;
  };

  async function privateCaller(fence: ReplyFence) {
    if (sharedPlansOnly) return null;
    const personal = await runtime.transaction(
      fence.workspaceId,
      commonCompatibility,
      async tx =>
        (
          await tx.client.query(
            `SELECT 1 FROM ${qualified(tx.schema, 'tf_conversations')} WHERE id=$1 AND project_id IS NULL`,
            [fence.conversationId],
          )
        ).rowCount === 1,
    );
    return personal ? turnCaller(runtime, fence) : null;
  }

  async function selection(fence: ReplyFence, { route, price }: ConversationModel) {
    if (!isPlanProvider(route.provider)) throw new Error('compaction-model-unavailable');
    const caller = await privateCaller(fence);
    return {
      provider: route.provider,
      credentials: credentialsFor(route.provider),
      subscriptions,
      workspaceId: fence.workspaceId,
      caller,
      model: route.model,
      familyId: price.familyId,
      preferredConnectionId: caller ? await turnPreferredPlan(runtime, fence) : null,
    };
  }

  return {
    async windows(fence: CompactionFence, model: ConversationModel) {
      if (!('turnId' in fence)) return [];
      const candidates = await memberPlanCandidates(await selection(fence, model));
      return candidates.map(
        candidate => findCandidateModel(candidate, model.route.model)?.maxInputTokens ?? model.price.maxInputTokens,
      );
    },
    async answer(fence: CompactionFence, model: ConversationModel, id: string, generate: Generate) {
      if (!('turnId' in fence)) return null;
      const plans = await memberPlans(await selection(fence, model));
      if (!plans.token) return null;
      const price = {
        ...model.price,
        maxInputTokens: plans.maxInputTokens ?? model.price.maxInputTokens,
        maxOutputTokens: plans.maxOutputTokens ?? model.price.maxOutputTokens,
      };
      let credential: { token: string; endpoint: string | null; model: string } = {
        token: plans.token,
        endpoint: plans.endpoint,
        model: plans.model,
      };
      for (let account = 0; ; account++) {
        const route = inferenceRouteSchema.parse({
          ...model.route,
          endpoint: credential.endpoint ?? model.route.endpoint,
          model: credential.model,
          accessToken: credential.token,
        });
        try {
          const text = await generate({ route, price }, account ? `${id}:plan${account}` : id, plans.source());
          await plans.answered();
          return text;
        } catch (error) {
          const failure = planFailure(error);
          const next = failure && (await plans.next(failure, modelCallDiagnostics(error)?.retryAfterMs));
          if (!next) throw error;
          credential = next;
        }
      }
    },
  };
}

export function compactionMeter(input: {
  runtime: ConversationRuntime;
  fence: CompactionFence;
  id: string;
  model: ConversationModel;
  authorize: (tx: Tx) => Promise<void>;
  membershipId: string | null;
  connection: PlanConnection | null;
  fallback: ModelUsageRecord['fallback'];
}): Meter {
  const { runtime, fence, id, connection } = input;
  const { route, price } = input.model;
  const { modelId, pricingRevision, rates } = price;
  const inTransaction = (operation: (tx: Tx) => Promise<unknown>) =>
    runtime.transaction(fence.workspaceId, commonCompatibility, operation);
  return async ({ inputBytes, maxOutputTokens }) => {
    if (estimateInputTokens(inputBytes) + 4096 > price.maxInputTokens) throw new Error('compaction-ineffective');
    const quote = {
      modelId,
      pricingRevision,
      rates,
      maxInputTokens: Math.min(inputBytes + 4096, price.maxInputTokens),
      maxOutputTokens,
      date: new Date().toISOString().slice(0, 10),
    };
    const reserved = reserveModelCost(quote);
    const planRate = creditRates().plan;
    const listed = connection && !isByokProvider(route.provider) ? planListModel(route.model) : null;
    const worstFee =
      listed && planRate > 0n ? planRate * BigInt(reserveModelCost({ ...quote, rates: listed.rates })) : 0n;
    await runtime.transaction(fence.workspaceId, commonCompatibility, async tx => {
      await input.authorize(tx);
      const units = creditUnitsForProviderCost(BigInt(reserved)) + creditPricing().round(worstFee) + 1n;
      const admitted = connection
        ? await holdReplyCredits(tx, {
            id,
            flowId: fence.conversationId,
            modelId,
            activity: 'chat',
            pricingRevision,
            minimum: units,
            preferred: units,
            planAttemptId: null,
          })
        : await reserveCredits(tx, {
            id,
            flowId: fence.conversationId,
            modelId,
            agentId: null,
            activity: 'chat',
            providerPicoUsd: reserved,
            pricingRevision,
          });
      if (admitted === null || admitted === false) throw new CreditAttemptAlreadyDispatched();
    });
    return async (usage, outcome) => {
      const cost =
        usage.kind === 'known'
          ? pricedUsage(
              { ...quote, usage: { kind: usage.kind, tokens: (({ kind: _kind, ...tokens }) => tokens)(usage) } },
              BigInt(reserved),
              route,
            )
          : null;
      if (usage.kind !== 'known' || cost?.kind !== 'known') {
        if (connection) await inTransaction(tx => settleReplyCredits(tx, id, []));
        else if (usage.kind !== 'known') await inTransaction(tx => settleCredits(tx, id, '0'));
        return;
      }
      const { kind: _kind, ...tokens } = usage;
      const { providerPicoUsd } = cost;
      const listPicoUsd = connection
        ? listed && listCost({ modelId, pricingRevision }, listed, tokens)
        : providerPicoUsd;
      const counts = usageTokenCounts(tokens);
      await inTransaction(async tx => {
        if (connection)
          await settleReplyCredits(tx, id, [
            {
              id,
              modelId,
              pricingRevision,
              providerPicoUsd,
              feeUnits: planFee({ worstFee, rejected: outcome?.rejected ?? false, usage: { listPicoUsd } }, planRate),
              planMilliseconds: null,
            },
          ]);
        else await settleCredits(tx, id, providerPicoUsd);
        await recordModelUsage(tx, [
          {
            id,
            activity: 'chat',
            flowId: fence.conversationId,
            membershipId: input.membershipId,
            agentId: null,
            modelId: listed?.modelId ?? modelId,
            modelProvider: route.provider,
            paidBy: connection ? 'plan' : 'credits',
            connectionId: connection?.connectionId ?? null,
            inputTokens: counts.inputTokens,
            outputTokens: counts.outputTokens,
            cachedTokens: tokens.cacheRead,
            listPicoUsd,
            pricingRevision,
            fallback: input.fallback,
          },
        ]);
      });
      void recordUsage({
        workspaceId: fence.workspaceId,
        flowId: fence.conversationId,
        modelId,
        agentId: null,
        activity: 'chat',
        ...counts,
        providerPicoUsd,
        at: new Date(),
      });
    };
  };
}
