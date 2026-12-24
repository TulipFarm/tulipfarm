import { AccessDenied, lockAuthorization } from '@tulipfarm/access';
import { matchedInventorySources, readWorkspaceInventory } from '@tulipfarm/agents/tools';
import type { McpExecutionFactory, McpExecutionPort } from '@tulipfarm/agents/mcp-runtime';
import type { SlackActionsFactory } from '@tulipfarm/agents/slack-actions';
import { archivedEvidenceTargets, requireDraftSources } from '@tulipfarm/agents/draft-sources';
import { coordinatorReplyBudget, recordCoordinatorReplyTime } from '@tulipfarm/agents/plan-runtime';
import type { InferenceUsage, ToolModelMeter } from '@tulipfarm/agents/inference';
import {
  calculateUsageCost,
  isByokProvider,
  isPlanProvider,
  reserveModelCost,
  usageTokenCounts,
} from '@tulipfarm/config';
import { modelFallbackReason } from '@tulipfarm/config/model-fallback';
import {
  renewConversationReplyLease,
  type ConversationRuntime,
  type ExternalConversationContext,
  type ReplyFence,
  type ReplySettlement,
  type ReplyTransaction,
} from '@tulipfarm/conversations/runtime';
import { recoverImageHolds } from '@tulipfarm/conversations/image-outputs';
import { mergeSources, type SourceDependency } from '@tulipfarm/conversations/results';
import {
  requireCurrentConversationSources,
  requireGitHubSources,
  requireGoogleSources,
  requireKnowledgeSources,
  requireReplyMcpSources,
  requireResultSources,
} from '@tulipfarm/conversations/source-access';
import { turnRequester } from '@tulipfarm/conversations/turn-requester';
import { creditPricing, creditRates, recordUsage } from '@tulipfarm/extensions';
import { billingSource, errorSite, log, observeChatDetail } from '@tulipfarm/observability';
import { canonicalJson } from '@tulipfarm/tables/canonical';
import {
  CreditAttemptAlreadyDispatched,
  creditUnitsForProviderCost,
  holdReplyCredits,
  providerCostAtUnits,
  recoverReplyHolds,
  settleReplyCredits,
} from '@tulipfarm/workspace-storage/credits';
import { recordModelUsage, type ModelUsageRecord } from '@tulipfarm/workspace-storage/model-usage';
import { commonCompatibility, qualified, StorageUnavailableError } from '@tulipfarm/workspace-storage/runtime';
import { planListModel, type ConversationModel } from './conversation-model.ts';
import type { PlanFailure } from '@tulipfarm/agents/inference';
import type { ConversationInventory } from './conversation-inventory.ts';
import { keepReplyLease } from './reply-lease.ts';

type Tx = ReplyTransaction;
const turnPlanSwitchVersion = 89;
type Requester = Awaited<ReturnType<typeof turnRequester>>;
type Inventory = Awaited<ReturnType<typeof readWorkspaceInventory>>['inventory'];
type Catalog = Awaited<ReturnType<McpExecutionPort['catalog']>>['model'];
type Call = {
  id: string;
  modelId: string;
  pricingRevision: string;
  worst: bigint;
  listed: ListedModel | null;
  worstFee: bigint;
  started: number;
  usage?: {
    providerPicoUsd: string;
    tokens: Parameters<typeof usageTokenCounts>[0];
    listPicoUsd: string | null;
  };
  rejected?: boolean;
  milliseconds?: number;
  source: Pick<ModelUsageRecord, 'modelProvider' | 'paidBy' | 'connectionId' | 'fallback'> & { providerModel: string };
};
export type PlanSource = () => {
  connectionId: string | null;
  switched: { from: string; failure: PlanFailure } | null;
};
type Hold = { id: string; held: bigint; calls: Call[] };
type ListedModel = NonNullable<ReturnType<typeof planListModel>>;
type Worst = { cost: bigint; units: bigint; fee: bigint };
type Plan = { attemptId: string; remainingUnits: bigint; remainingMilliseconds: number };

const leaseRenewalMilliseconds = 30_000;
const replyLeaseMilliseconds = 60_000;
const holdSlackBytes = 128 * 1024;
const inventoryTools = ['tables.', 'schema.', 'agents.', 'workflows.', 'skills.'];

const followUpSlackTokens = 4096;
function promptBound(attempt: Pick<Parameters<ToolModelMeter>[0], 'inputBytes' | 'imageInputTokens' | 'previous'>) {
  const bytes = attempt.inputBytes + attempt.imageInputTokens + 4096;
  const { previous } = attempt;
  if (!previous || attempt.inputBytes < previous.inputBytes) return bytes;
  const added =
    attempt.inputBytes - previous.inputBytes + Math.max(0, attempt.imageInputTokens - previous.imageInputTokens);
  return Math.min(bytes, previous.inputTokens + added + followUpSlackTokens);
}
const units = (providerPicoUsd: string) => creditUnitsForProviderCost(BigInt(providerPicoUsd));
const quote = (
  model: ConversationModel,
  maxInputTokens: number,
  maxOutputTokens: number,
  rates: ConversationModel['price']['rates'] = model.price.rates,
) =>
  BigInt(
    reserveModelCost({
      modelId: model.price.modelId,
      pricingRevision: model.price.pricingRevision,
      rates,
      maxInputTokens,
      maxOutputTokens,
      date: new Date().toISOString().slice(0, 10),
    }),
  );
export function listCost(
  call: Pick<Call, 'modelId' | 'pricingRevision'>,
  listed: ListedModel,
  tokens: Parameters<typeof usageTokenCounts>[0],
) {
  try {
    const cost = calculateUsageCost({
      modelId: call.modelId,
      pricingRevision: call.pricingRevision,
      rates: listed.rates,
      maxInputTokens: Number.MAX_SAFE_INTEGER,
      maxOutputTokens: Number.MAX_SAFE_INTEGER,
      usage: { kind: 'known', tokens },
      date: new Date().toISOString().slice(0, 10),
    });
    return cost.kind === 'known' ? cost.providerPicoUsd : null;
  } catch {
    return null;
  }
}

export function planFee(
  call: Pick<Call, 'worstFee' | 'rejected'> & { usage?: Pick<NonNullable<Call['usage']>, 'listPicoUsd'> },
  planRate: bigint,
) {
  if (!call.worstFee || call.rejected) return 0n;
  if (!call.usage) return call.worstFee;
  if (call.usage.listPicoUsd === null) return 0n;
  const value = planRate * BigInt(call.usage.listPicoUsd);
  return value < call.worstFee ? value : call.worstFee;
}

export async function beginReplySession(input: {
  runtime: ConversationRuntime;
  fence: ReplyFence;
  chat: ConversationModel;
  fallback?: ConversationModel | undefined;
  completionCheck?: ConversationModel | undefined;
  planSource?: PlanSource | undefined;
  externalContext: ExternalConversationContext | undefined;
  slack: SlackActionsFactory | undefined;
  mcp: McpExecutionFactory | null | undefined;
  outputs: boolean;
  requester: boolean;
  inventory: boolean;
  inventoryRead?: Promise<ConversationInventory> | undefined;
  inventoryRequest?: ((inventory: NonNullable<Inventory>) => string) | string | undefined;
  retainedSources: readonly SourceDependency[];
  describedHandles: () => readonly string[];
  contextBytes: number;
  settle: ((settlement: ReplySettlement) => void) | undefined;
}) {
  const { runtime, fence, chat, externalContext } = input;
  const chatId = (step: number) => `chat:${fence.turnId}:${fence.generation}:${fence.epoch}:${step}`;
  const planRate = creditRates().plan;
  const listedModels = new Map<ConversationModel, ListedModel | null>();
  const listedFor = (model: ConversationModel) => {
    if (!isPlanProvider(model.route.provider) || isByokProvider(model.route.provider)) return null;
    if (!listedModels.has(model)) listedModels.set(model, planListModel(model.route.model));
    return listedModels.get(model)!;
  };
  const worstCase = (model: ConversationModel, maxInputTokens: number, maxOutputTokens: number): Worst => {
    const cost = quote(model, maxInputTokens, maxOutputTokens);
    const listed = planRate > 0n ? listedFor(model) : null;
    const fee = listed ? planRate * quote(model, maxInputTokens, maxOutputTokens, listed.rates) : 0n;
    return { cost, units: units(cost.toString()) + creditPricing().round(fee), fee };
  };
  const estimate = (model: ConversationModel, inputBytes: number) =>
    worstCase(model, Math.min(inputBytes + 4096, model.price.maxInputTokens), model.price.maxOutputTokens);
  const preferred = (bytes: number) => 2n * estimate(chat, bytes + holdSlackBytes).units;
  const minimum = estimate(chat, 0);
  const withCatalog = Boolean(input.mcp) && !externalContext;
  const modelSources = (input.mcp || input.inventory) && !externalContext;

  const local = (tx: Tx): ConversationRuntime => ({
    transaction: async (workspaceId, range, operation) => {
      if (workspaceId !== fence.workspaceId) throw new AccessDenied();
      if (tx.commonVersion < range.minimum || tx.commonVersion > range.maximum)
        throw new StorageUnavailableError('incompatible_version');
      return operation(tx);
    },
  });

  let requester: Requester | null = null;
  let inventory: Inventory | undefined;
  let inventoryRead: ConversationInventory | undefined;
  let inventorySources: SourceDependency[] = [];
  const preloadedSkillIds = new Set<string>();
  let catalog: Catalog | undefined;
  let catalogSources: SourceDependency[] = [];
  let authorizedKey: string | undefined;
  let modelSourcesKey: string | undefined;
  let plan: Plan | null = null;
  let hold: Hold | undefined;
  let flushedMilliseconds = 0;
  let lastStep = -1;
  let lastInputBytes = input.contextBytes;
  let holds = 0;
  const settledCalls: Call[] = [];
  const ranTools = new Set<string>();

  const contextSources = () => mergeSources([...catalogSources, ...inventorySources]);
  const keyOf = (sources: readonly SourceDependency[]) => canonicalJson(mergeSources([...sources]));
  const fee = (call: Call) => planFee(call, planRate);
  const charge = (call: Call) =>
    (call.usage
      ? units(call.usage.providerPicoUsd) + creditPricing().round(fee(call))
      : call.rejected
        ? 0n
        : call.worst) + 1n;
  const consumed = () => (hold?.calls ?? []).reduce((total, call) => total + charge(call), 0n);
  const unflushed = () =>
    [...settledCalls, ...(hold?.calls ?? [])].reduce((total, call) => total + (call.milliseconds ?? 0), 0) -
    flushedMilliseconds;

  const resolveInventorySources = (read: ConversationInventory | undefined): SourceDependency[] => {
    if (!read?.inventory) return [];
    if (input.inventoryRequest === undefined) return read.sources;
    const request =
      typeof input.inventoryRequest === 'function' ? input.inventoryRequest(read.inventory) : input.inventoryRequest;
    return matchedInventorySources(read, request, [...preloadedSkillIds]);
  };

  async function readInventory(tx: Tx, slackActor: Requester | null) {
    const row = (
      await tx.client.query(
        `SELECT project_id,EXISTS(SELECT 1 FROM ${qualified(tx.schema, 'tf_slack_default_turns')} WHERE conversation_id=$1) AS external FROM ${qualified(tx.schema, 'tf_conversations')} WHERE id=$1`,
        [fence.conversationId],
      )
    ).rows[0];
    if (!row) throw new AccessDenied();
    if (slackActor || row.external || row.project_id)
      return { inventory: undefined, sources: [], itemSources: undefined };
    return readWorkspaceInventory(
      local(tx),
      fence.workspaceId,
      requester ?? (await turnRequester(tx, fence.conversationId, fence.turnId)),
    );
  }

  async function readCatalog(tx: Tx) {
    if (!input.mcp || !requester || externalContext) return undefined;
    return input.mcp(local(tx)).catalog(
      {
        workspaceId: fence.workspaceId,
        actor: requester,
        origin: {
          kind: 'private-chat',
          conversationId: fence.conversationId,
          turnId: fence.turnId,
          stepId: fence.turnId,
        },
      },
      input.describedHandles(),
    );
  }

  async function authorize(
    tx: Tx,
    slackActor: Requester | null,
    sources: readonly SourceDependency[],
    drafts: SourceDependency[],
  ) {
    const merged = mergeSources([...sources]);
    const human = slackActor ?? (await turnRequester(tx, fence.conversationId, fence.turnId));
    if (input.inventory) {
      const archived = slackActor ? undefined : await archivedEvidenceTargets(tx, human, fence.conversationId, drafts);
      await requireDraftSources(
        tx,
        human,
        drafts,
        undefined,
        undefined,
        false,
        false,
        undefined,
        undefined,
        false,
        false,
        false,
        archived,
      );
    }
    await requireGitHubSources(tx, human, merged);
    await requireGoogleSources(tx, human, merged);
    await requireKnowledgeSources(tx, human, merged);
    await requireReplyMcpSources(tx, human, fence.conversationId, merged);
    if (slackActor) await requireResultSources(tx, slackActor, fence.conversationId, merged);
    await externalContext?.(tx, fence, merged);
    return canonicalJson(merged);
  }

  async function recordModelSources(tx: Tx, step: number, sources: SourceDependency[]) {
    if (!modelSources) return modelSourcesKey;
    const key = canonicalJson(sources);
    if (key === modelSourcesKey) return key;
    await tx.client.query(
      `INSERT INTO ${qualified(tx.schema, 'tf_conversation_model_sources')} (turn_id,epoch,step,sources) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING`,
      [fence.turnId, fence.epoch, step, JSON.stringify(sources)],
    );
    return key;
  }

  async function settleHold(tx: Tx, current: Hold | undefined) {
    if (!current) return;
    const known = current.calls.flatMap(call => (call.usage ? [{ call, usage: call.usage }] : []));
    for (const call of current.calls)
      if (!call.usage && !call.rejected)
        log('warn', 'activity', 'call_failed', {
          operation: 'chat.credit-usage',
          'error.type': 'usage-unknown',
          'gen_ai.request.model': call.modelId,
        });
    await settleReplyCredits(
      tx,
      current.id,
      current.calls.map(call => ({
        id: call.id,
        modelId: call.modelId,
        pricingRevision: call.pricingRevision,
        providerPicoUsd:
          call.usage?.providerPicoUsd ??
          (call.rejected ? '0' : providerCostAtUnits(call.worst - creditPricing().round(call.worstFee))),
        feeUnits: fee(call),
        planMilliseconds: plan && call.milliseconds !== undefined ? Math.ceil(call.milliseconds) : null,
      })),
      () => {
        for (const { call, usage } of known)
          void recordUsage({
            workspaceId: fence.workspaceId,
            flowId: fence.conversationId,
            modelId: call.modelId,
            agentId: null,
            activity: 'chat',
            ...usageTokenCounts(usage.tokens),
            providerPicoUsd: usage.providerPicoUsd,
            at: new Date(),
          });
      },
    );
    await recordModelUsage(
      tx,
      known.map(({ call, usage }) => usageRecord(call, usage)),
    );
    await recordTurnPlan(tx, current);
  }

  async function recordTurnPlan(tx: Tx, current: Hold) {
    if (tx.commonVersion < turnPlanSwitchVersion || !current.calls.some(call => call.source.paidBy === 'plan')) return;
    const source = input.planSource?.();
    if (!source?.connectionId) return;
    await tx.client.query(
      `UPDATE ${qualified(tx.schema, 'tf_conversation_turns')} SET plan_connection_used=$3,plan_switched_from=$4,plan_switch_reason=$5 WHERE id=$1 AND generation=$2`,
      [
        fence.turnId,
        fence.generation,
        source.connectionId,
        source.switched?.from ?? null,
        source.switched?.failure ?? null,
      ],
    );
  }

  function usageRecord(call: Call, usage: NonNullable<Call['usage']>): ModelUsageRecord {
    const counts = usageTokenCounts(usage.tokens);
    let modelId = call.modelId;
    let listPicoUsd: string | null = usage.providerPicoUsd;
    if (call.source.paidBy === 'plan') {
      listPicoUsd = usage.listPicoUsd;
      if (call.listed) modelId = call.listed.modelId;
    }
    return {
      id: call.id,
      activity: 'chat',
      flowId: fence.conversationId,
      membershipId: requester?.membershipId ?? null,
      agentId: null,
      modelId,
      modelProvider: call.source.modelProvider,
      paidBy: call.source.paidBy,
      connectionId: call.source.connectionId,
      inputTokens: counts.inputTokens,
      outputTokens: counts.outputTokens,
      cachedTokens: usage.tokens.cacheRead,
      listPicoUsd,
      pricingRevision: call.pricingRevision,
      fallback: call.source.fallback,
    };
  }

  function callSource(model: ConversationModel, attempt: Parameters<ToolModelMeter>[0]): Call['source'] {
    const plan = isPlanProvider(model.route.provider);
    const current = plan ? input.planSource?.() : undefined;
    const switched = input.planSource?.().switched ?? null;
    const onFallback = model === input.fallback && model !== chat;
    const fallback: ModelUsageRecord['fallback'] = onFallback
      ? {
          reason:
            attempt.fallbackReason ??
            (switched ? (modelFallbackReason(`${chat.route.provider}-${switched.failure}`) ?? null) : null),
          fromModel: chat.price.modelId,
          fromConnection: switched?.from ?? null,
        }
      : plan && model === chat && switched
        ? {
            reason: modelFallbackReason(`${chat.route.provider}-${switched.failure}`) ?? null,
            fromModel: chat.price.modelId,
            fromConnection: switched.from,
          }
        : null;
    return {
      modelProvider: model.route.provider,
      providerModel: model.route.model,
      paidBy: plan ? 'plan' : 'credits',
      connectionId: current?.connectionId ?? null,
      fallback,
    };
  }

  async function flushPlanTime(tx: Tx) {
    const pending = unflushed();
    if (plan && pending > 0) await recordCoordinatorReplyTime(tx, plan.attemptId, pending);
    return pending;
  }

  async function openHold(tx: Tx, step: number, model: ConversationModel, need: Worst, bytes: number) {
    const nextPlan = await coordinatorReplyBudget(tx, fence, need.cost);
    let wanted = preferred(bytes);
    if (nextPlan && nextPlan.remainingUnits < wanted) wanted = nextPlan.remainingUnits;
    const id = hold && !hold.calls.length && hold.id === chatId(step) ? `${chatId(step)}:${holds}` : chatId(step);
    const held = await holdReplyCredits(tx, {
      id,
      flowId: fence.conversationId,
      modelId: model.price.modelId,
      activity: 'chat',
      pricingRevision: model.price.pricingRevision,
      minimum: need.units,
      preferred: wanted,
      planAttemptId: nextPlan?.attemptId ?? null,
    });
    if (held === null) throw new CreditAttemptAlreadyDispatched();
    return { hold: { id, held, calls: [] } as Hold, plan: nextPlan };
  }

  function committed(next: { hold: Hold; plan: Plan | null }, flushed: number) {
    if (hold) settledCalls.push(...hold.calls);
    flushedMilliseconds += flushed;
    hold = next.hold;
    plan = next.plan;
    holds++;
  }

  const preread = input.inventory && input.inventoryRead ? await input.inventoryRead.catch(() => null) : null;
  const readsInventory = input.inventory && preread === null;
  const leaseStartedAt = Date.now();
  const started = await runtime.transaction(fence.workspaceId, commonCompatibility, async tx => {
    await lockAuthorization(tx, 'read');
    const slackActor = await requireCurrentConversationSources(tx, fence.conversationId, fence.turnId);
    await renewConversationReplyLease(tx, fence);
    requester =
      input.slack || input.mcp || input.outputs || input.requester
        ? await turnRequester(tx, fence.conversationId, fence.turnId)
        : null;
    const destinations =
      requester && input.slack ? await input.slack(local(tx)).destinations(fence.workspaceId, requester.userId) : null;
    const read = readsInventory
      ? await observeChatDetail('inventory', () => readInventory(tx, slackActor))
      : input.inventory
        ? (preread ?? { inventory: undefined, sources: [], itemSources: undefined })
        : undefined;
    const mcp = await observeChatDetail('catalog', () => readCatalog(tx)).catch((error: unknown) => {
      if (!(error instanceof AccessDenied)) throw error;
      log('warn', 'activity', 'call_failed', {
        operation: 'chat.catalog-skipped',
        outcome: 'blocked',
        'error.type': 'AccessDenied',
      });
      return undefined;
    });
    const matchedSources = resolveInventorySources(read);
    const sources = mergeSources([...(mcp?.sources ?? []), ...matchedSources]);
    const authorized = await observeChatDetail('authorize', () =>
      authorize(tx, slackActor, [...input.retainedSources, ...sources], matchedSources),
    );
    const recorded = await recordModelSources(tx, 0, mergeSources([...input.retainedSources, ...sources]));
    await recoverReplyHolds(tx, fence.conversationId, chatId(0).slice(0, -1));
    await recoverImageHolds(tx);
    const bytes =
      input.contextBytes +
      Buffer.byteLength(JSON.stringify([destinations, read?.inventory ?? null, mcp?.model ?? null]));
    const opened = await openHold(tx, 0, chat, minimum, bytes);
    return { destinations, read, matchedSources, mcp, authorized, recorded, opened };
  });
  inventoryRead = started.read;
  inventory = started.read?.inventory;
  inventorySources = started.matchedSources;
  catalog = started.mcp?.model;
  catalogSources = started.mcp?.sources ?? [];
  authorizedKey = started.authorized;
  modelSourcesKey = started.recorded;
  committed(started.opened, 0);
  input.settle?.(async tx => {
    await flushPlanTime(tx);
    await settleHold(tx, hold);
  });

  const lease = keepReplyLease({
    renew: deadlineAt =>
      runtime.transaction(fence.workspaceId, { ...commonCompatibility, deadlineAt }, async tx => {
        await lockAuthorization(tx);
        await renewConversationReplyLease(tx, fence);
      }),
    leaseMilliseconds: replyLeaseMilliseconds,
    intervalMilliseconds: leaseRenewalMilliseconds,
    renewedAt: leaseStartedAt,
  });
  if (lease.lost !== undefined) throw lease.lost;

  async function topUp(step: number, model: ConversationModel, need: Worst, bytes: number) {
    const startedAt = Date.now();
    const result = await observeChatDetail('credit-top-up', () =>
      runtime.transaction(fence.workspaceId, commonCompatibility, async tx => {
        await lockAuthorization(tx);
        await renewConversationReplyLease(tx, fence);
        const flushed = await flushPlanTime(tx);
        await settleHold(tx, hold);
        return { opened: await openHold(tx, step, model, need, bytes), flushed };
      }),
    );
    lease.renewed(startedAt);
    committed(result.opened, result.flushed);
  }

  let reserving: Promise<unknown> = Promise.resolve();
  const meter: ToolModelMeter = attempt => meterWith(attempt);
  const meterWith = (attempt: Parameters<ToolModelMeter>[0], spent?: (credits: number) => void) => {
    const reserved = reserving.then(() => reserve(attempt, spent));
    reserving = reserved.catch(() => {});
    return reserved;
  };
  const reserve = async (attempt: Parameters<ToolModelMeter>[0], spent?: (credits: number) => void) => {
    if (lease.lost !== undefined) throw lease.lost;
    const model = [chat, input.fallback, input.completionCheck].find(
      candidate => candidate?.route.provider === attempt.provider && candidate.route.model === attempt.model,
    );
    if (!model) throw new Error('conversation-model-unpriced');
    const inputBound = attempt.inputBytes + attempt.imageInputTokens;
    const maxInputTokens = Math.min(promptBound(attempt), model.price.maxInputTokens);
    const worst = worstCase(model, maxInputTokens, attempt.maxOutputTokens);
    const needCost = worst.cost;
    const need = worst.units;
    const overPlan =
      plan !== null && (plan.remainingUnits < consumed() + need || plan.remainingMilliseconds <= unflushed());
    const short = need > 0n && hold !== undefined && hold.held - consumed() < need + 1n;
    if (!hold || short || overPlan) await topUp(attempt.step, model, worst, inputBound);
    const stepId = chatId(attempt.step);
    const ownsHold = !hold!.calls.length && (hold!.id === stepId || hold!.id.startsWith(`${stepId}:`));
    const call: Call = {
      id: ownsHold ? hold!.id : stepId,
      modelId: model.price.modelId,
      pricingRevision: model.price.pricingRevision,
      worst: need,
      listed: listedFor(model),
      worstFee: worst.fee,
      started: performance.now(),
      source: callSource(model, attempt),
    };
    hold!.calls.push(call);
    if (!spent) {
      lastStep = Math.max(lastStep, attempt.step);
      lastInputBytes = inputBound;
    }
    const date = new Date().toISOString().slice(0, 10);
    return async (usage: InferenceUsage, outcome?: { rejected: boolean }) => {
      call.milliseconds = performance.now() - call.started;
      if (usage.kind !== 'known') {
        if (outcome?.rejected) call.rejected = true;
        return;
      }
      const { kind, ...tokens } = usage;
      const cost = pricedUsage(
        {
          modelId: model.price.modelId,
          pricingRevision: model.price.pricingRevision,
          rates: model.price.rates,
          maxInputTokens,
          maxOutputTokens: attempt.maxOutputTokens,
          usage: { kind, tokens },
          date,
        },
        needCost,
        attempt,
      );
      if (cost.kind === 'known') {
        call.usage = {
          providerPicoUsd: cost.providerPicoUsd,
          tokens,
          listPicoUsd: call.listed ? listCost(call, call.listed, tokens) : null,
        };
        spent?.(Number(units(cost.providerPicoUsd) + creditPricing().round(fee(call))) / 1e12);
      }
    };
  };

  return {
    requester: requester as Requester | null,
    destinations: started.destinations,
    meter,
    creditMeter:
      (spent: (credits: number) => void): ToolModelMeter =>
      attempt =>
        meterWith(attempt, spent),
    sources: () => inventorySources,
    addPreloadedSkills(skillIds: readonly string[]) {
      let added = false;
      for (const skillId of skillIds) {
        if (!preloadedSkillIds.has(skillId)) {
          preloadedSkillIds.add(skillId);
          added = true;
        }
      }
      if (added) inventorySources = resolveInventorySources(inventoryRead);
    },
    leaseSignal: lease.signal,
    whileLeased: <T>(reply: Promise<T>) => lease.guard(reply),
    readWorkspaceInventory: input.inventory ? async () => inventory : undefined,
    catalog: withCatalog && requester ? async () => catalog : undefined,
    toolRan(tool: string) {
      ranTools.add(tool);
    },
    async beforeTool() {
      if (!plan || unflushed() <= 0 || plan.remainingMilliseconds > unflushed()) return;
      const flushed = await runtime.transaction(fence.workspaceId, commonCompatibility, async tx => {
        await lockAuthorization(tx);
        return flushPlanTime(tx);
      });
      flushedMilliseconds += flushed;
      if (plan) plan = { ...plan, remainingMilliseconds: plan.remainingMilliseconds - flushed };
    },
    async checkpoint(sources: readonly SourceDependency[]) {
      if (!ranTools.size) return;
      const tools = [...ranTools];
      const step = lastStep + 1;
      const startedAt = Date.now();
      const result = await observeChatDetail('checkpoint', () =>
        runtime.transaction(fence.workspaceId, commonCompatibility, async tx => {
          const refreshInventory =
            input.inventory && tools.some(tool => inventoryTools.some(prefix => tool.startsWith(prefix)));
          await lockAuthorization(tx, 'read');
          const slackActor = await requireCurrentConversationSources(tx, fence.conversationId, fence.turnId);
          await renewConversationReplyLease(tx, fence);
          const read = refreshInventory ? await readInventory(tx, slackActor) : undefined;
          const mcp = tools.some(tool => tool.startsWith('mcp.')) ? await readCatalog(tx) : undefined;
          const nextInventorySources = read ? resolveInventorySources(read) : inventorySources;
          const nextCatalogSources = mcp ? mergeSources([...catalogSources, ...mcp.sources]) : catalogSources;
          const context = mergeSources([...nextCatalogSources, ...nextInventorySources]);
          const authorized = await authorize(tx, slackActor, [...sources, ...context], nextInventorySources);
          const recorded = await recordModelSources(tx, step, mergeSources([...input.retainedSources, ...context]));
          const flushed = await flushPlanTime(tx);
          await settleHold(tx, hold);
          const opened = await openHold(tx, step, chat, minimum, lastInputBytes);
          return { read, nextInventorySources, mcp, nextCatalogSources, authorized, recorded, flushed, opened };
        }),
      );
      lease.renewed(startedAt);
      ranTools.clear();
      if (result.read) {
        inventoryRead = result.read;
        inventory = result.read.inventory;
        inventorySources = result.nextInventorySources;
      }
      if (result.mcp) catalog = result.mcp.model;
      catalogSources = result.nextCatalogSources;
      authorizedKey = result.authorized;
      modelSourcesKey = result.recorded;
      committed(result.opened, result.flushed);
    },
    async authorizeSources(sources: readonly SourceDependency[]) {
      const all = [...sources, ...contextSources()];
      if (keyOf(all) === authorizedKey) return;
      const result = await runtime.transaction(fence.workspaceId, commonCompatibility, async tx => {
        await lockAuthorization(tx);
        const slackActor = await requireCurrentConversationSources(tx, fence.conversationId, fence.turnId);
        const authorized = await authorize(tx, slackActor, all, inventorySources);
        const recorded = await recordModelSources(
          tx,
          lastStep + 1,
          mergeSources([...input.retainedSources, ...contextSources()]),
        );
        return { authorized, recorded };
      });
      authorizedKey = result.authorized;
      modelSourcesKey = result.recorded;
    },
    close() {
      lease.close();
    },
  };
}

export function pricedUsage(
  input: Omit<Parameters<typeof calculateUsageCost>[0], 'usage'> & {
    usage: { kind: 'known'; tokens: Parameters<typeof usageTokenCounts>[0] };
  },
  worstCase: bigint,
  attempt: { provider: string; model: string },
): ReturnType<typeof calculateUsageCost> {
  try {
    return calculateUsageCost(input);
  } catch (error) {
    const { tokens } = input.usage;
    const reported = (() => {
      try {
        const cost = calculateUsageCost({
          ...input,
          maxInputTokens: Number.MAX_SAFE_INTEGER,
          maxOutputTokens: Number.MAX_SAFE_INTEGER,
        });
        return cost.kind === 'known' && BigInt(cost.providerPicoUsd) <= worstCase ? cost : undefined;
      } catch {
        return undefined;
      }
    })();
    log('warn', 'activity', 'call_failed', {
      operation: 'chat.usage-cost',
      outcome: reported ? 'over_limit' : 'estimated',
      'gen_ai.provider.name': attempt.provider,
      'gen_ai.request.model': attempt.model,
      'billing.source': billingSource(attempt.provider),
      'gen_ai.usage.input_tokens': usageTokenCounts(tokens).inputTokens,
      'gen_ai.usage.output_tokens': tokens.output,
      ...(errorSite(error) ? { 'error.site': errorSite(error) } : {}),
    });
    if (reported) return reported;
    return {
      kind: 'known',
      providerPicoUsd: worstCase.toString(),
      pricingRevision: input.pricingRevision,
      modelId: input.modelId,
      date: input.date,
      promptTokensAbove: null,
    };
  }
}
