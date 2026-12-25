import { useEffect, useRef, useState } from 'react';
import { useFeatureRead } from '@/lib/query';
import { actionReviewApi } from './action-review-api';

export function useAutoReview(workspaceId: string, enabled = true) {
  const read = useFeatureRead({
    key: ['settings', 'action-review', workspaceId],
    enabled,
    load: signal => actionReviewApi(workspaceId).read(signal),
  });
  return {
    loading: read.state.kind === 'loading',
    auto: read.state.kind === 'ready' && !read.state.error && read.state.data.mode === 'auto',
  };
}

export function useAutoConfirm(auto: boolean, run: () => void, failed: boolean, ready = true) {
  const [open, setOpen] = useState(!auto);
  const started = useRef(open);
  useEffect(() => {
    if (started.current || !ready) return;
    started.current = true;
    run();
  });
  if (failed && !open) setOpen(true);
  return open;
}
