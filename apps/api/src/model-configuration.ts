import { isPlanProvider } from '@tulipfarm/config';
import type { Pool } from 'pg';
import { createModelRouteHealth, type ModelContinuity } from '@tulipfarm/agents/chat';
import type { ModelFamilyEligibility } from '@tulipfarm/agents/model-policy';
import { modelBundleStore } from '@tulipfarm/agents/model-bundles';
import { memberPlanAccess, type MemberPlanAccess } from '@tulipfarm/agents/member-plans';
import type { ConversationRuntime } from '@tulipfarm/conversations/runtime';
import type { ModelCatalogSnapshot } from './model-catalog.ts';
import { modelEnvironment } from './model-environment.ts';

export function createModelConfiguration(input: {
  pool: Pool;
  env?: NodeJS.ProcessEnv;
  workspaces?: () => ConversationRuntime | undefined;
}) {
  const environment = modelEnvironment(input.env);
  const modelFamilyResolution: ModelCatalogSnapshot['modelFamilyResolution'] = request => {
    const resolution = environment.resolve(request.modelFamilyId);
    if (!resolution) return null;
    return {
      familyId: resolution.familyId,
      modelId: resolution.modelId,
      mappingRevision: resolution.mappingRevision,
      pricingRevision: resolution.pricingRevision,
      rates: resolution.rates,
      route: {
        modelId: resolution.route.modelId,
        provider: resolution.route.provider,
        lifecycle: resolution.route.lifecycle,
        boundedDecision: resolution.route.boundedDecision,
      },
    };
  };
  const modelFamilyPaused = (familyId: string) => environment.paused(familyId);
  const isPlan = (familyId: string) => {
    const type = environment.catalog.model(familyId)?.route.type;
    return type !== undefined && isPlanProvider(type);
  };
  const snapshot: ModelCatalogSnapshot = {
    catalog: environment.catalog,
    modelFamilyResolution,
    modelFamilyPaused,
    modelFamilyEligibility: request => {
      if (!modelFamilyResolution(request)) return false;
      if (
        !request.existing &&
        (modelFamilyPaused(request.modelFamilyId) || !environment.catalog.model(request.modelFamilyId)?.selectable)
      )
        return false;
      if (request.fallbackFor === undefined) return true;
      if (isPlan(request.modelFamilyId) || isPlan(request.fallbackFor)) return false;
      return (
        request.fallbackFor !== request.modelFamilyId &&
        modelFamilyResolution({ workspaceId: request.workspaceId, modelFamilyId: request.fallbackFor }) !== null
      );
    },
  };
  const modelFamilyEligibility: ModelFamilyEligibility = async request =>
    (request.purpose === 'agent-model' || !isPlan(request.modelFamilyId)) && snapshot.modelFamilyEligibility(request);
  const bundles = modelBundleStore(input.pool);
  let access: MemberPlanAccess | undefined;
  const plans: MemberPlanAccess = async request => {
    const runtime = input.workspaces?.();
    if (!runtime) throw new Error('Workspace storage is unavailable');
    access ??= memberPlanAccess(runtime);
    return access(request);
  };
  const modelContinuity: ModelContinuity = environment.continuity(
    key => createModelRouteHealth(input.pool, key),
    bundles,
    plans,
  );
  const registerModelBundle = async () => {
    await bundles.register(environment.bundle);
  };
  return {
    catalog: environment.catalog,
    modelCatalogSnapshot: async (_workspaceId: string) => snapshot,
    modelFamilyEligibility,
    modelContinuity,
    registerModelBundle,
  };
}
