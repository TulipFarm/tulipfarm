import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore } from 'react';
import { useFeatureContext } from '@/lib/query/provider';
import type { ConversationApi } from './conversation-api';
import { createConversationStream } from './conversation-stream';
import { conversationKeys } from './queries';

export function useConversationStream(api: ConversationApi, chatId: string, enabled: boolean) {
  const { runtime, scope } = useFeatureContext();
  const keepAlive = useRef(false);
  const stream = useMemo(
    () =>
      createConversationStream(api.eventsUrl(chatId), change => {
        void runtime.applyChange(scope, {
          keys: [
            ...(change.history ? [conversationKeys.histories(chatId)] : []),
            ...(change.plans ? [conversationKeys.plans(chatId)] : []),
          ],
          background: keepAlive.current,
        });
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
