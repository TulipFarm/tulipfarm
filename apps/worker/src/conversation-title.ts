import { inferChatTitle, inferenceRouteSchema, pricedUsage, type ToolModelMeter } from '@tulipfarm/agents/inference';
import { pausedFamilyReplacement } from '@tulipfarm/agents/model-policy';
import {
  estimateInputTokens,
  isPlanProvider,
  loadModelCatalog,
  reserveModelCost,
  usageTokenCounts,
} from '@tulipfarm/config';
import type { ConversationRuntime } from '@tulipfarm/conversations/runtime';
import { conversationTitleWorkSchema, createConversationTitles } from '@tulipfarm/conversations/titles';
import { recordUsage } from '@tulipfarm/extensions';
import { recordTitleGeneration, withChatMeasurements, type TitleGenerationOutcome } from '@tulipfarm/observability';
import { CreditsExhausted, reserveCredits, settleCredits } from '@tulipfarm/workspace-storage/credits';
import { commonCompatibility } from '@tulipfarm/workspace-storage/runtime';
import {
  auxiliaryModel,
  conversationFamilyPaused,
  conversationModel,
  type ConversationModel,
} from './conversation-model.ts';
import { chatTitleModel } from './conversation-activities.ts';

export const conversationTitleTimeoutMs = 20_000;
export type ConversationTitleResult = TitleGenerationOutcome | 'retry';

class TitleUnavailable extends Error {
  constructor() {
    super('model-invalid-response');
  }
}

const transientModelFailures = new Set([
  'model-timeout',
  'model-rate-limit',
  'model-overload',
  'model-unavailable',
  'model-transport',
]);

function classify(error: unknown): { outcome: 'failed' | 'timeout'; code: string; transient: boolean } {
  if (error instanceof CreditsExhausted) return { outcome: 'failed', code: 'credit-limit', transient: false };
  if (error instanceof TitleUnavailable) return { outcome: 'failed', code: 'model-invalid-response', transient: false };
  const { name, message } = (typeof error === 'object' && error !== null ? error : {}) as {
    name?: unknown;
    message?: unknown;
  };
  if (name === 'TimeoutError' || name === 'AbortError' || message === 'model-timeout')
    return { outcome: 'timeout', code: 'timeout', transient: true };
  if ((typeof message === 'string' && transientModelFailures.has(message)) || error instanceof TypeError)
    return { outcome: 'failed', code: 'model-request-failed', transient: true };
  return { outcome: 'failed', code: 'model-request-failed', transient: false };
}

export function conversationTitleActivity(
  runtime: ConversationRuntime,
  resolve: (family: string) => ConversationModel | null = conversationModel,
  titleModel: () => ConversationModel | undefined = chatTitleModel,
) {
  const titles = createConversationTitles(runtime);
  return async (input: unknown, attempt = 1, final = true): Promise<ConversationTitleResult> =>
    withChatMeasurements(async () => {
      const work = conversationTitleWorkSchema.parse(input);
      const started = performance.now();
      const finish = (outcome: TitleGenerationOutcome, code?: string) => {
        recordTitleGeneration(outcome, (performance.now() - started) / 1000, code);
        return outcome;
      };
      try {
        const request = await titles.request(work);
        if (!request) return finish('skipped');
        const model = auxiliaryModel(
          titleModel() ?? (await chatModel(runtime, resolve, work.workspaceId, request.model)),
        );
        if (!model) return finish('failed', 'model-unavailable');
        const route = inferenceRouteSchema.parse({
          ...model.route,
          timeoutMs: Math.min(model.route.timeoutMs ?? conversationTitleTimeoutMs, conversationTitleTimeoutMs),
        });
        const title = await inferChatTitle(route, request.text, titleMeter(runtime, work, model, attempt));
        if (!title) throw new TitleUnavailable();
        return finish(await titles.save(work, title));
      } catch (error) {
        const failure = classify(error);
        if (failure.transient && !final) return 'retry';
        return finish(failure.outcome, failure.code);
      }
    });
}

async function chatModel(
  runtime: ConversationRuntime,
  resolve: (family: string) => ConversationModel | null,
  workspaceId: string,
  family: string,
) {
  const replacement = conversationFamilyPaused(family)
    ? await runtime.transaction(workspaceId, commonCompatibility, tx =>
        pausedFamilyReplacement(tx, family, conversationFamilyPaused),
      )
    : null;
  const model = resolve(replacement ?? family);
  if (!model) throw new Error('conversation-model-unavailable');
  if (isPlanProvider(model.route.provider)) {
    const fallback = resolve(loadModelCatalog().defaultModel.id);
    if (!fallback) throw new Error('conversation-model-unavailable');
    return fallback;
  }
  return model;
}

function titleMeter(
  runtime: ConversationRuntime,
  work: { workspaceId: string; conversationId: string; turnId: string; generation: number },
  model: ConversationModel,
  attempt: number,
): ToolModelMeter {
  return async ({ inputBytes, maxOutputTokens, provider, model: providerModel }) => {
    const priced = model.price;
    if (estimateInputTokens(inputBytes) + 4096 > priced.maxInputTokens)
      throw new Error('conversation-context-overflow');
    const maxInputTokens = Math.min(inputBytes + 4096, priced.maxInputTokens);
    const quote = {
      modelId: priced.modelId,
      pricingRevision: priced.pricingRevision,
      rates: priced.rates,
      maxInputTokens,
      maxOutputTokens,
      date: new Date().toISOString().slice(0, 10),
    };
    const reserved = reserveModelCost(quote);
    const id = `chat-title:${work.turnId}:${work.generation}:${attempt}`;
    const admitted = await runtime.transaction(work.workspaceId, commonCompatibility, tx =>
      reserveCredits(tx, {
        id,
        flowId: work.conversationId,
        modelId: priced.modelId,
        agentId: null,
        activity: 'chat',
        providerPicoUsd: reserved,
        pricingRevision: quote.pricingRevision,
      }),
    );
    if (!admitted) throw new Error('model-request-not-dispatched');
    return async usage => {
      if (usage.kind !== 'known') {
        await runtime.transaction(work.workspaceId, commonCompatibility, tx => settleCredits(tx, id, '0'));
        return;
      }
      const { kind, ...tokens } = usage;
      const cost = pricedUsage({ ...quote, usage: { kind, tokens } }, BigInt(reserved), {
        provider,
        model: providerModel,
      });
      if (cost.kind !== 'known') return;
      await runtime.transaction(work.workspaceId, commonCompatibility, tx =>
        settleCredits(tx, id, cost.providerPicoUsd),
      );
      void recordUsage({
        workspaceId: work.workspaceId,
        flowId: work.conversationId,
        modelId: priced.modelId,
        agentId: null,
        activity: 'chat',
        ...usageTokenCounts(tokens),
        providerPicoUsd: cost.providerPicoUsd,
        at: new Date(),
      });
    };
  };
}
