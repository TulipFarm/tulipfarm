import { z } from 'zod';
import { actionReviewSettingsSchema } from '@tulipfarm/workspaces/action-review-contracts';
import { settingsRequest } from './api';

export type ReviewSettings = z.infer<typeof actionReviewSettingsSchema>;
export type ReviewMode = Exclude<ReviewSettings['mode'], 'legacy'>;
export type ReviewAction = ReviewSettings['actions'][number];

export function actionReviewApi(workspaceId: string) {
  const path = `/workspaces/${encodeURIComponent(workspaceId)}/settings/action-review`;
  return {
    read: async (signal: AbortSignal) => actionReviewSettingsSchema.parse(await settingsRequest(path, signal)),
    async save(saved: ReviewSettings, mode: ReviewMode, actions: readonly ReviewAction[]) {
      const input = { mode, expectedRevision: saved.revision, ...(mode === 'ask' ? { actions } : {}) };
      return actionReviewSettingsSchema.parse(await settingsRequest(path, AbortSignal.timeout(30000), 'PUT', input));
    },
  };
}
