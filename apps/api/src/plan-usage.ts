import { setTimeout as sleep } from 'node:timers/promises';
import { z } from 'zod';
import type { PlanProvider } from '@tulipfarm/config';
import type { SubscriptionModel, SubscriptionModelPlan } from '@tulipfarm/integrations/subscriptions';
import type { PlanModelChoice, PlanUsage } from './model-catalog.ts';

type PremiumRequests = NonNullable<PlanUsage['premiumRequests']>;

const quotaTtlMs = 5 * 60_000;
const quotaWaitMs = 300;
const maxCached = 1_000;

const copilotUser = z
  .object({
    quota_snapshots: z
      .object({
        premium_interactions: z
          .object({
            entitlement: z.number(),
            remaining: z.number(),
            unlimited: z.boolean().optional(),
            token_based_billing: z.boolean().optional(),
          })
          .loose()
          .nullable()
          .optional(),
      })
      .loose(),
  })
  .loose();

export async function copilotPremiumRequests(
  token: string,
  fetcher: typeof fetch = fetch,
  signal: AbortSignal = AbortSignal.timeout(10_000),
): Promise<PremiumRequests | null> {
  const response = await fetcher('https://api.github.com/copilot_internal/user', {
    headers: { authorization: `token ${token}`, accept: 'application/json' },
    signal,
  });
  if (!response.ok) return null;
  const snapshot = copilotUser.safeParse(await response.json()).data?.quota_snapshots.premium_interactions;
  if (!snapshot || snapshot.unlimited || snapshot.token_based_billing) return null;
  const entitlement = Math.floor(snapshot.entitlement);
  if (entitlement <= 0) return null;
  return { remaining: Math.min(Math.max(Math.floor(snapshot.remaining), 0), entitlement), entitlement };
}

export function createPlanUsage(options: {
  copilotToken?: ((workspaceId: string, connectionId: string) => Promise<string>) | undefined;
  fetcher?: typeof fetch;
}) {
  type QuotaEntry = {
    expires: number;
    value: Promise<PremiumRequests | null>;
    settled: boolean;
    last: PremiumRequests | null;
  };
  const cache = new Map<string, QuotaEntry>();

  function startFetch(
    copilotToken: (workspaceId: string, connectionId: string) => Promise<string>,
    workspaceId: string,
    connectionId: string,
    previous?: QuotaEntry,
  ): QuotaEntry {
    const entry: QuotaEntry = {
      expires: Date.now() + quotaTtlMs,
      value: Promise.resolve(null),
      settled: previous?.settled ?? false,
      last: previous?.last ?? null,
    };
    entry.value = copilotToken(workspaceId, connectionId)
      .then(token => copilotPremiumRequests(token, options.fetcher))
      .catch(() => null)
      .then(result => {
        entry.settled = true;
        if (result !== null) entry.last = result;
        return entry.last;
      });
    return entry;
  }

  async function premiumRequests(
    workspaceId: string,
    plan: Pick<SubscriptionModelPlan, 'connectionId' | 'ownerMembershipId'>,
  ) {
    const { copilotToken } = options;
    if (!copilotToken) return null;
    const key = `${workspaceId}:${plan.connectionId}`;
    const existing = cache.get(key);
    if (!existing) {
      const entry = startFetch(copilotToken, workspaceId, plan.connectionId);
      if (cache.size >= maxCached) cache.clear();
      cache.set(key, entry);
      return Promise.race([entry.value, sleep(quotaWaitMs, null, { ref: false })]);
    }
    if (existing.expires <= Date.now()) {
      const stale = existing.settled ? existing.last : undefined;
      const entry = startFetch(copilotToken, workspaceId, plan.connectionId, existing);
      cache.set(key, entry);
      if (stale !== undefined) return stale;
      return Promise.race([entry.value, sleep(quotaWaitMs, null, { ref: false })]);
    }
    if (existing.settled) return existing.last;
    return Promise.race([existing.value, sleep(quotaWaitMs, null, { ref: false })]);
  }

  const choices = async (
    workspaceId: string,
    provider: PlanProvider,
    models: readonly (SubscriptionModel & { plan: SubscriptionModelPlan })[],
  ): Promise<PlanModelChoice[]> => {
    const counts = new Map<string, Promise<PremiumRequests | null>>();
    return Promise.all(
      models.map(async ({ slug, label, maxInputTokens, maxOutputTokens, imageInput, plan }) => {
        if (provider === 'copilot' && !counts.has(plan.connectionId))
          counts.set(plan.connectionId, premiumRequests(workspaceId, plan));
        return {
          slug,
          label,
          connectionId: plan.connectionId,
          ...(maxInputTokens ? { maxInputTokens } : {}),
          ...(maxOutputTokens ? { maxOutputTokens } : {}),
          ...(imageInput !== undefined ? { imageInput } : {}),
          usage: {
            plan: plan.own ? 'own' : 'shared',
            status: plan.limitedAt ? 'limit-reached' : 'available',
            limitedAt: plan.limitedAt?.toISOString() ?? null,
            premiumRequests: (await counts.get(plan.connectionId)) ?? null,
          },
        } satisfies PlanModelChoice;
      }),
    );
  };
  return Object.assign(choices, { premiumRequests });
}
