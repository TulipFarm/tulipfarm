import { z } from 'zod';
import { resolveHuman, type HumanActor } from '@tulipfarm/access';
import { inferWithSystem, pricedUsage } from '@tulipfarm/agents/inference';
import { activeMembers, takenAssistantNames } from '@tulipfarm/agents/members';
import { estimateInputTokens, reserveModelCost, usageTokenCounts } from '@tulipfarm/config';
import { createBudAssistant } from '@tulipfarm/conversations/bud-assistant';
import { assistantNameIdeasPrompt } from '@tulipfarm/conversations/assistant-name';
import type { ConversationRuntime } from '@tulipfarm/conversations/runtime';
import { recordUsage } from '@tulipfarm/extensions';
import { errorAttributes, log } from '@tulipfarm/observability';
import { CreditAttemptAlreadyDispatched, reserveCredits, settleCredits } from '@tulipfarm/workspace-storage/credits';
import { commonCompatibility } from '@tulipfarm/workspace-storage/runtime';
import { chatTitleModel } from './conversation-activities.ts';
import type { ConversationModel } from './conversation-model.ts';

const nameIdeasTimeoutMs = 15_000;

function nameIdeasMeter(
  runtime: ConversationRuntime,
  workspaceId: string,
  actor: HumanActor,
  { price, route }: ConversationModel,
): NonNullable<Parameters<typeof inferWithSystem>[3]> {
  return async ({ inputBytes, maxOutputTokens }) => {
    if (estimateInputTokens(inputBytes) + 4096 > price.maxInputTokens) throw new Error('assistant-name-context-limit');
    const quote = {
      modelId: price.modelId,
      pricingRevision: price.pricingRevision,
      rates: price.rates,
      maxInputTokens: Math.min(inputBytes + 4096, price.maxInputTokens),
      maxOutputTokens,
      date: new Date().toISOString().slice(0, 10),
    };
    const reserved = reserveModelCost(quote);
    const id = `assistant-names:${actor.membershipId}`;
    const usageOf = { flowId: actor.membershipId, modelId: price.modelId, agentId: null, activity: 'other' as const };
    const admitted = await runtime.transaction(workspaceId, commonCompatibility, tx =>
      reserveCredits(tx, { id, ...usageOf, providerPicoUsd: reserved, pricingRevision: quote.pricingRevision }),
    );
    if (!admitted) throw new CreditAttemptAlreadyDispatched();
    return async usage => {
      if (usage.kind !== 'known') {
        await runtime.transaction(workspaceId, commonCompatibility, tx => settleCredits(tx, id, '0'));
        return;
      }
      const { kind, ...tokens } = usage;
      const cost = pricedUsage({ ...quote, usage: { kind, tokens } }, BigInt(reserved), route);
      if (cost.kind !== 'known') return;
      await runtime.transaction(workspaceId, commonCompatibility, tx => settleCredits(tx, id, cost.providerPicoUsd));
      void recordUsage({
        workspaceId,
        ...usageOf,
        ...usageTokenCounts(tokens),
        providerPicoUsd: cost.providerPicoUsd,
        at: new Date(),
      });
    };
  };
}

export function createAssistantNameActivities(
  runtime: ConversationRuntime,
  nameModel: () => ConversationModel | undefined = chatTitleModel,
) {
  const service = createBudAssistant(runtime);
  return {
    async prepareAssistantNames(workspace: string, user: string) {
      const workspaceId = z.uuid().parse(workspace);
      const userId = z.string().min(1).parse(user);
      const { actor, name, taken } = await runtime.transaction(workspaceId, commonCompatibility, async tx => {
        const actor = await resolveHuman(tx, userId);
        const [member] = await activeMembers(tx, [actor.membershipId]);
        return { actor, name: member?.name, taken: await takenAssistantNames(tx) };
      });
      const model = nameModel();
      let ideas: string[] = [];
      if (model) {
        try {
          const answer = await inferWithSystem(
            { ...model.route, timeoutMs: Math.min(model.route.timeoutMs ?? nameIdeasTimeoutMs, nameIdeasTimeoutMs) },
            assistantNameIdeasPrompt,
            [{ role: 'user', text: JSON.stringify({ person: name ?? null }) }],
            nameIdeasMeter(runtime, workspaceId, actor, model),
          );
          ideas = answer.split('\n').map(line => line.replace(/^[\s\d.)*•-]+/u, '').trim());
        } catch (error) {
          log('warn', 'activity', 'call_failed', { ...errorAttributes(error), operation: 'assistant-name.suggest' });
        }
      }
      await service.suggestNames(workspaceId, userId, ideas, taken);
    },
  };
}
