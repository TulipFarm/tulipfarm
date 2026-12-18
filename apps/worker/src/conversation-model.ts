import { modelEnvironment } from '@tulipfarm/agents/model-environment';
import type { InferenceRoute } from '@tulipfarm/agents/inference';
import {
  comparableProviderModel,
  isPlanProvider,
  loadModelCatalog,
  type ModelCatalogRole,
  type ResolvedModel,
} from '@tulipfarm/config';

export type ModelPrice = {
  familyId: string;
  modelId: string;
  pricingRevision: string;
  rates: ResolvedModel['rates'];
  maxInputTokens: number;
  maxOutputTokens: number;
};
export type ConversationModel = { route: InferenceRoute; price: ModelPrice };

export function conversationModel(family: string, env: NodeJS.ProcessEnv = process.env): ConversationModel | null {
  const environment = modelEnvironment(env);
  const resolution = environment.resolve(family);
  const route = resolution && environment.inference(resolution);
  if (!resolution || !route) return null;
  const {
    familyId,
    modelId,
    pricingRevision,
    rates,
    route: { maxInputTokens, maxOutputTokens },
  } = resolution;
  return { route, price: { familyId, modelId, pricingRevision, rates, maxInputTokens, maxOutputTokens } };
}

export function conversationFamilyPaused(family: string, env: NodeJS.ProcessEnv = process.env): boolean {
  return modelEnvironment(env).paused(family);
}

export function chatReplyModel(family: string, env: NodeJS.ProcessEnv = process.env): ConversationModel | null {
  return conversationModel(family, env) ?? conversationModel(loadModelCatalog(env).defaultModel.id, env);
}

export function auxiliaryModel(model: ConversationModel | null): ConversationModel | null {
  return model && !isPlanProvider(model.route.provider) ? model : null;
}

export function roleModel(role: ModelCatalogRole, env: NodeJS.ProcessEnv = process.env): ConversationModel | null {
  const catalog = loadModelCatalog(env);
  const model = catalog.role(role) ?? (role === 'title' || role === 'completion-check' ? null : catalog.defaultModel);
  return model && !model.paused ? auxiliaryModel(conversationModel(model.id, env)) : null;
}

export function fastRouteModel(
  chat: ConversationModel,
  env: NodeJS.ProcessEnv = process.env,
): ConversationModel | null {
  const baseInput = chat.price.rates[0]?.usdPerMillionTokens.input;
  if (baseInput === undefined) return null;
  const needsImageInput = Boolean(chat.route.capabilities?.imageInput);
  const candidates = [roleModel('heartbeat', env), roleModel('completion-check', env)];
  for (const candidate of candidates) {
    const candidateInput = candidate?.price.rates[0]?.usdPerMillionTokens.input;
    if (
      candidate &&
      candidateInput !== undefined &&
      candidate.price.familyId !== chat.price.familyId &&
      !conversationFamilyPaused(candidate.price.familyId, env) &&
      (!needsImageInput || Boolean(candidate.route.capabilities?.imageInput)) &&
      candidateInput < baseInput
    ) {
      return candidate;
    }
  }
  return null;
}

export function chatFallbackModel(
  chatFamily: string,
  env: NodeJS.ProcessEnv = process.env,
): ConversationModel | undefined {
  for (const model of loadModelCatalog(env).fallbacks(chatFamily)) {
    if (conversationFamilyPaused(model.id, env)) continue;
    const resolved = auxiliaryModel(conversationModel(model.id, env));
    if (resolved) return resolved;
  }
  return undefined;
}

export function planListModel(
  providerModel: string,
  env: NodeJS.ProcessEnv = process.env,
): { modelId: string; rates: ResolvedModel['rates'] } | null {
  const wanted = comparableProviderModel(providerModel);
  let models: ReturnType<typeof loadModelCatalog>['models'];
  try {
    models = loadModelCatalog(env).models;
  } catch {
    return null;
  }
  const match = models.find(
    model =>
      !isPlanProvider(model.route.provider) &&
      model.pricing !== 'unmetered' &&
      comparableProviderModel(model.route.model) === wanted,
  );
  if (!match) return null;
  return { modelId: conversationModel(match.id, env)?.price.modelId ?? match.id, rates: match.rates };
}
