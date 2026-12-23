import { useFeatureRead } from '@/lib/query';
import { actionReviewApi } from './action-review-api';

export function useAutoReview(workspaceId: string) {
  const read = useFeatureRead({
    key: ['settings', 'action-review', workspaceId],
    load: signal => actionReviewApi(workspaceId).read(signal),
  });
  return {
    loading: read.state.kind === 'loading',
    auto: read.state.kind === 'ready' && read.state.data.mode === 'auto',
  };
}
