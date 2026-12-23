import { inferWithSystem, pricedUsage } from '@tulipfarm/agents/inference';
import type { TaskCompactor } from '@tulipfarm/agents/task-runtime';
import { estimateInputTokens, reserveModelCost, usageTokenCounts } from '@tulipfarm/config';
import { recordUsage } from '@tulipfarm/extensions';
import {
  CreditAttemptAlreadyDispatched,
  CreditsExhausted,
  reserveCredits,
  settleCredits,
} from '@tulipfarm/workspace-storage/credits';
import { AccessDenied } from '@tulipfarm/access';
import { commonCompatibility, type createWorkspaceRuntime } from '@tulipfarm/workspace-storage/runtime';
import type { ConversationModel } from './conversation-model.ts';

type WorkspaceStorageRuntime = ReturnType<typeof createWorkspaceRuntime>;

export function taskCompactor(
  runtime: Pick<WorkspaceStorageRuntime, 'transaction'>,
  resolve: (family: string) => ConversationModel | null,
): TaskCompactor {
  return {
    async window(families) {
      const windows = families.flatMap(family => {
        const resolved = resolve(family);
        return resolved ? [resolved.price.maxInputTokens] : [];
      });
      return windows.length ? Math.min(...windows) : 100_000;
    },
    async summarize({ fence, step, system, messages, families }) {
      let failure: unknown = new Error('compaction-model-unavailable');
      for (const family of families) {
        const resolved = resolve(family);
        if (!resolved) continue;
        const { route, price } = resolved;
        const id = `task-compact:${fence.taskId}:${fence.activityId}:${step}:${family}`;
        let text: string;
        try {
          text = await inferWithSystem(
            { ...route, maxOutputTokens: price.maxOutputTokens },
            system,
            messages,
            async ({ inputBytes, maxOutputTokens }) => {
              if (estimateInputTokens(inputBytes) + 4096 > price.maxInputTokens)
                throw new Error('compaction-ineffective');
              const maxInputTokens = Math.min(inputBytes + 4096, price.maxInputTokens);
              const quote = {
                modelId: price.modelId,
                pricingRevision: price.pricingRevision,
                rates: price.rates,
                maxInputTokens,
                maxOutputTokens,
                date: new Date().toISOString().slice(0, 10),
              };
              const reserved = reserveModelCost(quote);
              const admitted = await runtime.transaction(fence.workspaceId, commonCompatibility, tx =>
                reserveCredits(tx, {
                  id,
                  taskId: fence.taskId,
                  flowId: fence.flowId,
                  modelId: price.modelId,
                  agentId: null,
                  activity: 'agent',
                  providerPicoUsd: reserved,
                  pricingRevision: quote.pricingRevision,
                }),
              );
              if (!admitted) throw new CreditAttemptAlreadyDispatched();
              return async usage => {
                if (usage.kind !== 'known') {
                  await runtime.transaction(fence.workspaceId, commonCompatibility, tx => settleCredits(tx, id, '0'));
                  return;
                }
                const { kind, ...tokens } = usage;
                const cost = pricedUsage({ ...quote, usage: { kind, tokens } }, BigInt(reserved), route);
                if (cost.kind !== 'known') return;
                await runtime.transaction(fence.workspaceId, commonCompatibility, tx =>
                  settleCredits(tx, id, cost.providerPicoUsd),
                );
                void recordUsage({
                  workspaceId: fence.workspaceId,
                  flowId: fence.flowId,
                  modelId: price.modelId,
                  agentId: null,
                  activity: 'agent',
                  ...usageTokenCounts(tokens),
                  providerPicoUsd: cost.providerPicoUsd,
                  at: new Date(),
                });
              };
            },
          );
        } catch (error) {
          if (
            error instanceof CreditsExhausted ||
            error instanceof CreditAttemptAlreadyDispatched ||
            error instanceof AccessDenied
          )
            throw error;
          failure = error;
          continue;
        }
        return { text, familyId: family, fallbackFrom: family !== families[0] ? families[0]! : null };
      }
      throw failure;
    },
  };
}
