import { builtInPiConnection, type CodingMeterInput } from '@tulipfarm/agents/coding-runs';
import type { CodingMeter, CodingModelCall } from '@tulipfarm/agents/coding-usage';
import { modelEnvironment } from '@tulipfarm/agents/model-environment';
import { calculateUsageCost, usageTokenCounts, type ServedModel } from '@tulipfarm/config';
import type { ConversationRuntime } from '@tulipfarm/conversations/runtime';
import { recordUsage } from '@tulipfarm/extensions';
import { errorAttributes, log } from '@tulipfarm/observability';
import { chargeModelCredits, CreditsExhausted, requireCredits } from '@tulipfarm/workspace-storage/credits';
import { recordModelUsage } from '@tulipfarm/workspace-storage/model-usage';
import { afterCommit, commonCompatibility, qualified } from '@tulipfarm/workspace-storage/runtime';
import { z } from 'zod';

const picoUsdPerUsd = 1e12;
const reportedPricing = 'coding-agent-reported';

function servedModel(input: CodingMeterInput, reported: string | null): ServedModel | null {
  const { catalog } = modelEnvironment();
  if (input.plan.piRoute && input.model) return catalog.model(input.model) ?? null;
  if (!reported) return null;
  return (
    catalog.models.find(
      model =>
        model.route.type === 'anthropic' &&
        (model.route.model === reported || model.capabilities?.responseModelAliases?.includes(reported)),
    ) ?? null
  );
}

function callTokens(call: CodingModelCall, model: ServedModel | null) {
  const priced = (category: 'cacheWrite' | 'cacheWrite5m' | 'cacheWrite1h') =>
    !model || model.rates.every(rate => rate.usdPerMillionTokens[category] !== undefined);
  const tokens = {
    input: call.input,
    output: call.output,
    cacheRead: call.cacheRead,
    cacheWrite: 0,
    cacheWrite5m: 0,
    cacheWrite1h: 0,
  };
  const long = Math.min(call.cacheWrite1h, call.cacheWrite);
  const short = priced('cacheWrite5m') ? 'cacheWrite5m' : priced('cacheWrite') ? 'cacheWrite' : 'input';
  tokens[priced('cacheWrite1h') ? 'cacheWrite1h' : short] += long;
  tokens[short] += call.cacheWrite - long;
  return tokens;
}

export function priceCodingCall(input: CodingMeterInput, call: CodingModelCall) {
  const model = servedModel(input, call.model);
  const tokens = callTokens(call, model);
  if (model) {
    try {
      const cost = calculateUsageCost({
        modelId: model.id,
        pricingRevision: modelEnvironment().resolve(model.id)?.pricingRevision ?? 'catalog',
        rates: model.rates,
        maxInputTokens: Number.MAX_SAFE_INTEGER,
        maxOutputTokens: Number.MAX_SAFE_INTEGER,
        usage: { kind: 'known', tokens },
        date: new Date().toISOString().slice(0, 10),
      });
      if (cost.kind === 'known')
        return {
          modelId: model.id,
          modelProvider: model.route.provider,
          pricingRevision: cost.pricingRevision,
          providerPicoUsd: cost.providerPicoUsd,
          tokens,
        };
    } catch (error) {
      log('error', 'activity', 'call_failed', { ...errorAttributes(error), operation: 'coding.model-price' });
    }
  }
  log(call.costUsd > 0 ? 'warn' : 'error', 'activity', 'call_failed', {
    operation: 'coding.model-price',
    outcome: call.costUsd > 0 ? 'agent-price' : 'unpriced',
  });
  return {
    modelId: model?.id ?? call.model ?? 'unknown',
    modelProvider: model?.route.provider ?? 'anthropic',
    pricingRevision: reportedPricing,
    providerPicoUsd: BigInt(Math.round(call.costUsd * picoUsdPerUsd)).toString(),
    tokens,
  };
}

export function codingMeter(
  runtime: Pick<ConversationRuntime, 'transaction'>,
  input: CodingMeterInput,
): CodingMeter | null {
  if (input.plan.connectionId !== builtInPiConnection) return null;
  return {
    async admit() {
      try {
        await runtime.transaction(input.workspaceId, commonCompatibility, tx => requireCredits(tx));
        return true;
      } catch (error) {
        if (error instanceof CreditsExhausted) return false;
        throw error;
      }
    },
    async record(calls) {
      const priced = calls.map(call => ({ id: call.id, ...priceCodingCall(input, call) }));
      await runtime.transaction(input.workspaceId, commonCompatibility, async tx => {
        const flowId =
          input.flow.kind === 'task'
            ? z
                .object({ flow_id: z.string() })
                .parse(
                  (
                    await tx.client.query(`SELECT flow_id FROM ${qualified(tx.schema, 'tf_agent_tasks')} WHERE id=$1`, [
                      input.flow.id,
                    ])
                  ).rows[0],
                ).flow_id
            : input.flow.id;
        for (const call of priced) {
          const { modelId, providerPicoUsd, pricingRevision } = call;
          if (
            !(await chargeModelCredits(tx, {
              id: call.id,
              flowId,
              modelId,
              activity: 'agent',
              providerPicoUsd,
              pricingRevision,
            }))
          )
            continue;
          const counts = usageTokenCounts(call.tokens);
          await recordModelUsage(tx, [
            {
              id: call.id,
              activity: 'coding',
              flowId,
              membershipId: input.membershipId,
              agentId: null,
              modelId,
              modelProvider: call.modelProvider,
              paidBy: 'credits',
              connectionId: null,
              ...counts,
              cachedTokens: call.tokens.cacheRead,
              listPicoUsd: providerPicoUsd,
              pricingRevision,
              fallback: null,
            },
          ]);
          afterCommit(
            tx.client,
            () =>
              void recordUsage({
                workspaceId: input.workspaceId,
                flowId,
                modelId,
                agentId: null,
                activity: 'agent',
                ...counts,
                providerPicoUsd,
                at: new Date(),
              }),
          );
        }
      });
    },
  };
}
