import {
  isPlanProvider,
  loadModelCatalog,
  modelImageLimits,
  ModelResolutionError,
  planProviderNames,
  resolveModelBundle,
  servedModelBundle,
  serverRouteLocation,
  type ResolvedModel,
  type ServedModelCatalog,
} from '@tulipfarm/config';
import {
  inferDecision,
  inferenceRouteSchema,
  isPlanRoute,
  planRouteFailure,
  routeCapabilities,
  type InferenceResult,
  type InferenceRoute,
  type PlanRouteProvider,
} from './inference.ts';
import type { ModelContinuity, RunMember } from './continuity.ts';
import type { MemberPlanAccess } from './member-plans.ts';
import type { ModelRouteHealth } from './model-health.ts';
import type { ModelBundleStore } from './model-bundles.ts';

const runBudgetPicoUsd = '10000000000000';
const maxPlanBundles = 1000;

type Environment = ReturnType<typeof buildModelEnvironment>;
const environments = new WeakMap<ServedModelCatalog, Map<string, Environment>>();

export function modelEnvironment(env: NodeJS.ProcessEnv = process.env): Environment {
  const catalog = loadModelCatalog(env);
  const credentials = catalog.models.map(model => env[model.route.apiKeyEnv]?.trim());
  const key = JSON.stringify(credentials);
  const cache = environments.get(catalog) ?? new Map<string, Environment>();
  environments.set(catalog, cache);
  const cached = cache.get(key);
  if (cached) return cached;
  const environment = buildModelEnvironment(catalog, credentials);
  cache.set(key, environment);
  return environment;
}

function buildModelEnvironment(catalog: ServedModelCatalog, credentials: readonly (string | undefined)[]) {
  const { bundle, entries } = servedModelBundle(catalog);
  const configure = ({ model, route }: (typeof entries)[number], credential: string | undefined) => {
    const common = {
      endpoint: model.route.endpoint,
      model: model.route.model,
      maxOutputTokens: route.maxOutputTokens,
      ...(model.capabilities ? { capabilities: model.capabilities } : {}),
    };
    const inference = inferenceRouteSchema.safeParse(
      model.route.type === 'azure'
        ? { ...common, provider: 'azure', auth: { kind: 'api-key', value: credential } }
        : isPlanProvider(model.route.type)
          ? { ...common, provider: model.route.type }
          : { ...common, provider: model.route.type, apiKey: credential },
    );
    if (!inference.success)
      throw new Error(`Invalid server model configuration: model ${model.id} cannot use ${model.route.provider}`);
    if ('auth' in inference.data) Object.freeze(inference.data.auth);
    return { familyId: model.id, route, inference: Object.freeze(inference.data) };
  };
  const configured = entries.map((entry, index) => configure(entry, credentials[index]));
  const planBundles = new Map<string, { bundle: typeof bundle; item: (typeof configured)[number] }>();
  const planBundle = (familyId: string) => {
    const cached = planBundles.get(familyId);
    if (cached) return cached;
    const model = configured.some(item => item.familyId === familyId) ? undefined : catalog.model(familyId);
    if (!model || !isPlanProvider(model.route.type)) return null;
    const served = servedModelBundle({ models: [model] });
    const built = { bundle: served.bundle, item: configure(served.entries[0]!, undefined) };
    if (planBundles.size >= maxPlanBundles) planBundles.delete(planBundles.keys().next().value!);
    planBundles.set(familyId, built);
    return built;
  };
  const planItems = () => [...planBundles.values()].map(built => built.item);
  const restrictions = Object.freeze({
    allowedProviders: Object.freeze([
      ...new Set([...configured.map(item => item.route.provider), ...planProviderNames]),
    ]),
    allowedLocations: Object.freeze([serverRouteLocation]),
  });
  const defaultFamily = catalog.defaultModel.id;
  const paused = (familyId: string) => catalog.model(familyId)?.paused ?? false;
  const binding = (resolution: ResolvedModel) => {
    planBundle(resolution.familyId);
    return (
      [...configured, ...planItems()].find(
        item =>
          item.route.id === resolution.route.id && JSON.stringify(item.route) === JSON.stringify(resolution.route),
      ) ?? null
    );
  };
  const inference = (resolution: ResolvedModel): InferenceRoute | null => binding(resolution)?.inference ?? null;
  const isPlanFamily = (familyId: string) => {
    const type = catalog.model(familyId)?.route.type;
    return type !== undefined && isPlanProvider(type);
  };
  const deploymentKey = (resolution: ResolvedModel) => {
    const route = inference(resolution);
    if (!route) throw new Error('Model route unavailable');
    return JSON.stringify([
      route.provider,
      route.endpoint,
      route.model,
      route.provider === 'azure' ? route.auth : 'apiKey' in route ? route.apiKey : null,
    ]);
  };
  return Object.freeze({
    catalog,
    bundle,
    restrictions,
    defaultFamily,
    inference,
    paused,
    route: (familyId: string) =>
      (configured.find(item => item.familyId === familyId) ?? planBundle(familyId)?.item)?.inference ?? null,
    resolve(familyId: string) {
      try {
        return resolveModelBundle({ bundle: planBundle(familyId)?.bundle ?? bundle, familyId, ...restrictions });
      } catch (error) {
        if (
          error instanceof ModelResolutionError &&
          (error.code === 'unknown-family' || error.code === 'route-unavailable')
        )
          return null;
        throw error;
      }
    },
    continuity(
      health: (deploymentKey: (resolution: ResolvedModel) => string) => ModelRouteHealth,
      bundles?: Pick<ModelBundleStore, 'read'> & Partial<Pick<ModelBundleStore, 'register'>>,
      plans?: MemberPlanAccess,
    ): ModelContinuity {
      const registered = new Set<string>();
      const planDecision = async (
        familyId: string,
        route: Extract<InferenceRoute, { provider: PlanRouteProvider }>,
        input: Parameters<ModelContinuity['infer']>[1],
        timeoutMs: number,
        signal: AbortSignal,
        member: RunMember,
      ): Promise<InferenceResult> => {
        if (!member.membershipId || !plans) return inferDecision({ ...route, timeoutMs }, input, signal);
        const deadline = Date.now() + timeoutMs;
        const access = await plans({
          provider: route.provider,
          workspaceId: member.workspaceId,
          membershipId: member.membershipId,
          model: route.model,
          familyId,
        });
        let token = access.token;
        let endpoint = access.endpoint;
        let model = access.model;
        let result: InferenceResult | undefined;
        while (token) {
          const capabilities =
            access.imageInput !== undefined
              ? { ...route.capabilities, imageInput: access.imageInput }
              : route.capabilities;
          result = await inferDecision(
            {
              ...route,
              endpoint: endpoint ?? route.endpoint,
              model: model ?? route.model,
              ...(access.maxOutputTokens ? { maxOutputTokens: access.maxOutputTokens } : {}),
              ...(capabilities ? { capabilities } : {}),
              accessToken: token,
              timeoutMs: Math.max(1, deadline - Date.now()),
            },
            input,
            signal,
          );
          if (result.kind !== 'failure' || signal.aborted || deadline - Date.now() < 2000) break;
          const failure = planRouteFailure(result.reason);
          if (!failure) break;
          const nextCred = await access.next(failure, result.retryAfterMs ?? undefined);
          token = nextCred?.token ?? null;
          endpoint = nextCred?.endpoint ?? null;
          model = nextCred?.model ?? route.model;
        }
        if (!result) return inferDecision({ ...route, timeoutMs }, input, signal);
        if (result.kind === 'success') await access.answered();
        return { ...result, planConnectionId: access.source().connectionId };
      };
      return {
        activeBundle: (_workspaceId, familyId) => {
          const plan = familyId === undefined ? null : planBundle(familyId);
          if (!plan) return { bundle, activationRevision: 0 };
          const active = { bundle: plan.bundle, activationRevision: 0 };
          if (!bundles?.register || registered.has(plan.bundle.id)) return active;
          return bundles.register(plan.bundle).then(() => {
            registered.add(plan.bundle.id);
            return active;
          });
        },
        trustedBundle: bundleId => {
          if (bundleId === bundle.id) return bundle;
          const plan = [...planBundles.values()].find(built => built.bundle.id === bundleId);
          if (plan) return plan.bundle;
          if (!bundles) throw new Error('Model configuration changed');
          return bundles.read(bundleId);
        },
        restrictions: () => restrictions,
        allowed: (_workspaceId, resolution) => binding(resolution) !== null,
        actualModelIds: resolution => {
          const route = binding(resolution)?.inference;
          return route ? [route.model, ...routeCapabilities(route).responseModelAliases] : [];
        },
        budgetPicoUsd: () => runBudgetPicoUsd,
        defaultFamily: () => defaultFamily,
        paused,
        fallbacks: familyId =>
          isPlanFamily(familyId)
            ? []
            : catalog
                .fallbacks(familyId)
                .filter(model => !isPlanProvider(model.route.type))
                .map(model => model.id),
        imageInput: resolution => {
          const route = inference(resolution);
          return route && routeCapabilities(route).imageInput ? modelImageLimits(route.provider, route.model) : null;
        },
        imageCatalog: catalog,
        health: health(deploymentKey),
        infer: (resolution, input, timeoutMs, signal, member) => {
          const route = inference(resolution);
          if (!route) throw new Error('Model route unavailable');
          if (isPlanRoute(route)) return planDecision(resolution.familyId, route, input, timeoutMs, signal, member);
          return inferDecision({ ...route, timeoutMs }, input, signal);
        },
      };
    },
  });
}
export type ModelEnvironment = ReturnType<typeof modelEnvironment>;
