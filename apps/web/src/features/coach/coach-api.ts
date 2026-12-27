import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { coachStateSchema, type CoachState, type CoachTopic } from '@tulipfarm/recommendations/coach-contracts';
import { apiOrigin } from '@/lib/auth';
import { jsonResponse, readJson, requestSignal, responseError } from '@/lib/http';
import { featureKey, freshness, useFeatureRead } from '@/lib/query';
import { useFeatureContext } from '@/lib/query/provider';
import { integrationKeys } from '@/features/integrations/queries';
import { browserTimeZone } from '@/lib/time-zone';
import { onReconnect } from '@/lib/online';
import { onWindowReturn } from '@/lib/window-return';
import { createRecommendationStream } from '@/features/chat/recommendation-stream';

export class CoachRequestError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

const coachKey = ['coach'] as const;

async function requestCoach(
  workspaceId: string,
  path: string,
  signal: AbortSignal,
  options?: { method?: 'GET' | 'POST'; body?: Record<string, unknown> },
): Promise<CoachState> {
  const response = await jsonResponse(`${apiOrigin}/v1/workspaces/${workspaceId}/coach${path}`, {
    signal: requestSignal(signal),
    cache: 'no-store',
    ...(options?.method === 'POST' || options?.body ? { method: 'POST' } : {}),
    ...(options?.body ? { body: options.body } : {}),
  });
  const payload = await readJson(response);
  if (!response.ok) throw new CoachRequestError(response.status, responseError(payload, 'coach-unavailable'));
  return coachStateSchema.parse(payload);
}

export function loadCoach(workspaceId: string, signal: AbortSignal): Promise<CoachState> {
  return requestCoach(workspaceId, '', signal);
}

export function useCoach(workspaceId: string) {
  const { runtime, scope, current } = useFeatureContext();
  const key = useMemo(() => [...coachKey], []);
  const read = useFeatureRead({
    key,
    load: signal => loadCoach(workspaceId, signal),
    staleTime: freshness.chat,
  });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const mounted = useRef(true);
  const writing = useRef(false);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  useEffect(() => {
    const stream = createRecommendationStream(
      `${apiOrigin}/v1/workspaces/${workspaceId}/recommendations/events`,
      { workspaceId, membershipId: scope.kind === 'workspace' ? scope.membershipId : '' },
      () => {
        if (!current()) return;
        void runtime.applyChange(scope, { kind: 'change', keys: [key] });
      },
    );
    const sync = () => {
      if (document.visibilityState === 'hidden') stream.stop();
      else if (current()) stream.start();
    };
    sync();
    document.addEventListener('visibilitychange', sync);
    return () => {
      document.removeEventListener('visibilitychange', sync);
      stream.stop();
    };
  }, [workspaceId, scope, current, runtime, key]);

  const refresh = read.refresh;
  useEffect(
    () =>
      onWindowReturn(() => {
        void refresh();
      }),
    [refresh],
  );
  useEffect(
    () =>
      onReconnect(() => {
        void refresh();
      }),
    [refresh],
  );

  const mutate = useCallback(
    async (path: string, body?: Record<string, unknown>): Promise<CoachState | null> => {
      if (writing.current || !current()) return null;
      writing.current = true;
      setBusy(true);
      setError(null);
      try {
        const next = await requestCoach(workspaceId, path, new AbortController().signal, {
          method: 'POST',
          ...(body ? { body } : {}),
        });
        if (!mounted.current || !current()) return null;
        runtime.client.setQueryData(featureKey(scope, key), next);
        return next;
      } catch {
        if (mounted.current && current()) {
          setError('Could not update that suggestion. Try again.');
        }
        return null;
      } finally {
        writing.current = false;
        if (mounted.current) setBusy(false);
      }
    },
    [workspaceId, current, runtime, scope, key],
  );

  const dismiss = useCallback(
    (fingerprint: string, suggestionId: string, options?: { pauseSidebar?: boolean }) =>
      mutate('/dismiss', {
        fingerprint,
        suggestionId,
        ...(options?.pauseSidebar === undefined ? {} : { pauseSidebar: options.pauseSidebar }),
      }),
    [mutate],
  );

  const restore = useCallback((fingerprint: string) => mutate('/restore', { fingerprint }), [mutate]);

  const triggerRefresh = useCallback(() => mutate('/refresh', {}), [mutate]);

  const snooze = useCallback((hours: 0 | 1 | 4 | 24 | 48) => mutate('/snooze', { hours }), [mutate]);

  const answer = useCallback(
    (
      fingerprint: string,
      suggestionId: string,
      topic: CoachTopic,
      value: string,
      options?: { pauseSidebar?: boolean },
    ) =>
      mutate('/answer', {
        fingerprint,
        suggestionId,
        topic,
        value,
        ...(options?.pauseSidebar === undefined ? {} : { pauseSidebar: options.pauseSidebar }),
        ...(topic === 'autonomy' ? { timeZone: browserTimeZone() } : {}),
      }).then(saved => {
        if (saved && topic === 'autonomy')
          void runtime.applyChange(scope, {
            kind: 'change',
            keys: [integrationKeys.messageSettings(), ['inbox', workspaceId]],
          });
        return saved;
      }),
    [mutate, runtime, scope, workspaceId],
  );

  const setStarterCollapsed = useCallback((collapsed: boolean) => mutate('/starter', { collapsed }), [mutate]);

  return {
    state: read.state.kind === 'ready' ? read.state.data : null,
    loading: read.state.kind === 'loading',
    readError: read.state.kind === 'error',
    busy,
    error,
    clearError: () => setError(null),
    refresh: () => {
      setError(null);
      void refresh();
    },
    dismiss,
    restore,
    triggerRefresh,
    snooze,
    answer,
    setStarterCollapsed,
  };
}
