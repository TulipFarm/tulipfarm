import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from 'react';
import { featureKey } from '@/lib/query';
import { useFeatureContext } from '@/lib/query/provider';
import type { ConversationApi } from './conversation-api';
import { createConversationStream } from './conversation-stream';
import { conversationKeys } from './queries';

const freshForMs = 20_000;

export function useConversationStream(api: ConversationApi, chatId: string, enabled: boolean) {
  const { runtime, scope } = useFeatureContext();
  const keepAlive = useRef(false);
  const stream = useMemo(
    () =>
      createConversationStream(api.eventsUrl(chatId), change => {
        const keys = [
          ...(change.history ? [conversationKeys.histories(chatId)] : []),
          ...(change.plans ? [conversationKeys.plans(chatId)] : []),
        ].filter(
          key =>
            !change.unlessFresh ||
            runtime.client
              .getQueryCache()
              .findAll({ queryKey: featureKey(scope, key) })
              .some(
                ({ state }) =>
                  state.fetchStatus !== 'fetching' &&
                  (state.status !== 'success' || state.isInvalidated || Date.now() - state.dataUpdatedAt >= freshForMs),
              ),
        );
        if (keys.length) void runtime.applyChange(scope, { keys, background: keepAlive.current });
      }),
    [api, chatId, runtime, scope],
  );
  useEffect(() => {
    if (!enabled) return;
    const sync = (event?: Event) => {
      if (document.visibilityState === 'hidden') {
        if (!keepAlive.current) stream.stop();
        else stream.start();
      } else if (event) stream.resume();
      else stream.start();
    };
    sync();
    document.addEventListener('visibilitychange', sync);
    return () => {
      document.removeEventListener('visibilitychange', sync);
      stream.stop();
    };
  }, [stream, enabled]);
  const setKeepAlive = useCallback(
    (next: boolean) => {
      keepAlive.current = next;
      if (!enabled || document.visibilityState !== 'hidden') return;
      if (next) stream.start();
      else stream.stop();
    },
    [stream, enabled],
  );
  const snapshot = useSyncExternalStore(stream.subscribe, stream.snapshot, stream.snapshot);
  return {
    ...snapshot,
    status: enabled ? snapshot.status : ('unavailable' as const),
    retry: stream.retry,
    setKeepAlive,
  };
}
