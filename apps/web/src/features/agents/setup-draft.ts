import { useFeatureRead } from '@/lib/query';
import { TableRequestError } from '@/features/tables/request-state';
import type { agentApi } from './api';

export async function savedSetupDraft(api: ReturnType<typeof agentApi>, id: string, signal: AbortSignal) {
  try {
    return await api.setupDraft(id, signal);
  } catch (error) {
    if (error instanceof TableRequestError && error.code === 'setup-draft-not-found') return null;
    throw error;
  }
}

export function useAgentSetupDraft(api: ReturnType<typeof agentApi>, id: string) {
  return useFeatureRead({
    key: ['agents', 'setup-draft', id],
    load: signal => savedSetupDraft(api, id, signal),
  });
}
