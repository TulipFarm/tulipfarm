import { creditSummarySchema, type CreditSummary } from '@tulipfarm/workspace-storage/credits-contracts';
import { settingsRequest } from '@/features/settings/api';
import { useFeatureRead } from '@/lib/query';
import { creditKeys } from './credit-keys';

export type CreditStanding = { available: number | null; granted: number | null; grace?: number | null | undefined };

export type CreditLevel = 'unlimited' | 'ok' | 'low' | 'grace' | 'stopped';

export function creditLevel(balance: CreditStanding): CreditLevel {
  if (balance.available === null) return 'unlimited';
  const grace = balance.grace ?? 0;
  if (balance.available + grace <= 0) return 'stopped';
  if (balance.available <= 0) return 'grace';
  if (balance.granted !== null && balance.granted > 0 && balance.available <= balance.granted / 10) return 'low';
  return 'ok';
}

export function useCreditBalance(workspaceId: string) {
  return useFeatureRead<CreditSummary>({
    key: creditKeys.balance(),
    load: async signal =>
      creditSummarySchema.parse(
        await settingsRequest(`/workspaces/${encodeURIComponent(workspaceId)}/credits`, signal),
      ),
    pollWhile: balance => balance.available !== null,
    interval: 60_000,
    maxChecks: Infinity,
  });
}
