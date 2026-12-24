import { useEffect, useState } from 'react';
import { appFailureMessage, type AppDetail } from './api';
import { canEdit } from './labels';
import { useAppApi, useAppChanges, useAppOperation } from './queries';

export function publishableBuild(app: AppDetail): string | null {
  if (!canEdit(app)) return null;
  const { draft } = app;
  if (draft.state === 'live' || draft.state === 'building' || draft.state === 'editing') return null;
  // oxlint-disable-next-line tulipfarm/product-copy -- A draft state identifier, not user-facing copy.
  return draft.state === 'preview-ready' ? draft.buildId : draft.previewBuildId;
}

export function usePublishApp(workspaceId: string, appId: string, onPublished?: () => void) {
  const api = useAppApi(workspaceId);
  const changes = useAppChanges();
  const [publishing, setPublishing] = useState(false);
  const [operationId, setOperationId] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const { state, delayed } = useAppOperation(workspaceId, appId, operationId);

  const finish = (message: string | null) => {
    setOperationId(null);
    setPublishing(false);
    setError(message);
  };

  useEffect(() => {
    if (operationId === null) return;
    if (state.kind === 'ready' && (state.data.status === 'admitted' || state.data.status === 'staging')) {
      if (delayed) finish('Publishing is taking longer than usual. Reload this page in a few minutes to check.');
      else if (state.error) finish(state.error);
      return;
    }
    if (state.kind === 'loading') return;
    if (state.kind === 'error') return finish(state.message);
    if (state.kind === 'unavailable') return finish(appFailureMessage('not-found'));
    const { status, failure } = state.data;
    void changes.app(appId).then(() => {
      if (status === 'switched') {
        finish(null);
        onPublished?.();
      } else finish(appFailureMessage(failure?.code ?? status));
    });
  }, [
    operationId,
    state.kind,
    state.kind === 'ready' ? state.data.status : null,
    state.kind === 'ready' ? state.error : null,
    delayed,
  ]);

  const publish = async (buildId: string) => {
    if (publishing) return;
    setPublishing(true);
    setError(null);
    try {
      setOperationId((await api.publish(appId, buildId)).id);
    } catch (cause) {
      finish(cause instanceof Error ? cause.message : 'Could not publish this app.');
    }
  };

  return { publish, publishing, error };
}
