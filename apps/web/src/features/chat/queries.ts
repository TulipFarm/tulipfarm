import { useCallback, useEffect, useMemo, useRef } from 'react';
import { freshness, useFeatureChanges, useFeatureRead, useLoadedWindow, useOptimisticUpdate } from '@/lib/query';
import { useFeatureContext } from '@/lib/query/provider';
import { scopeKey } from '@/lib/query/scope';
import { creditKeys } from '@/lib/credit-keys';
import { modelKeys } from '@/features/models/queries';
import { editChat, editList, type ChatEdit } from './chat-edits';
import type {
  Chat,
  ChatHistoryPage,
  ChatListPage,
  ConversationApi,
  ConversationCommand,
  ConversationHistory,
} from './conversation-api';
import type { AuthoringProposal } from '@tulipfarm/agents/draft-contracts';
import { createPageReuse } from './page-reuse';
import { interactionPending, type InteractionReference } from './interaction-contracts';
import type { ConversationStreamSnapshot } from './conversation-stream';
import { useReplyResync } from './reply-resync';
import { draftRetryDelay, retryDraftRead, scheduleDraftRead } from './draft-reads';

export const conversationKeys = {
  lists: () => ['conversations', 'list'] as const,
  list: (
    archived: boolean,
    search: string,
    pages: number,
    projectId: string | null,
    agentId: string | null = null,
    scope: 'scoped' | 'all' = 'scoped',
  ) => ['conversations', 'list', { archived, search, pages, projectId, agentId, scope }] as const,
  pinned: () => ['conversations', 'list', 'pinned'] as const,
  detail: (id: string) => ['conversations', 'detail', id] as const,
  followUp: (chatId: string, id: string) => ['conversations', 'detail', chatId, 'follow-up', id] as const,
  histories: (id: string) => ['conversations', 'detail', id, 'history'] as const,
  history: (id: string, pages: number) => ['conversations', 'detail', id, 'history', { pages }] as const,
  interaction: (id: string, reference: InteractionReference) =>
    [
      'conversations',
      'detail',
      id,
      'interaction',
      reference.kind === 'request' ? 'request' : 'approval',
      reference.kind === 'request' ? reference.requestId : reference.approvalId,
    ] as const,
  draft: (chatId: string, id: string) => ['conversations', 'detail', chatId, 'draft', id] as const,
  attachment: (chatId: string, id: string) => ['conversations', 'detail', chatId, 'attachment', id] as const,
  ratings: (chatId: string) => ['conversations', 'detail', chatId, 'ratings'] as const,
  maintenance: (chatId: string) => ['conversations', 'detail', chatId, 'maintenance'] as const,
  compaction: (chatId: string, id: string) => ['conversations', 'detail', chatId, 'compaction', id] as const,
  plans: (chatId: string) => ['conversations', 'detail', chatId, 'plans'] as const,
  planList: (chatId: string) => ['conversations', 'detail', chatId, 'plans', 'list'] as const,
  plan: (chatId: string, id: string) => ['conversations', 'detail', chatId, 'plans', id] as const,
};

export function useConversationChanges() {
  const { change } = useFeatureChanges();
  return useMemo(
    () => ({
      created: (chatId: string) => change({ keys: [conversationKeys.detail(chatId), conversationKeys.lists()] }),
      command: (command: ConversationCommand) =>
        change({
          keys: [
            conversationKeys.detail(command.chatId),
            conversationKeys.lists(),
            ...(['rename', 'archive', 'pin', 'create', 'move'].includes(command.kind) ? [] : [creditKeys.balance()]),
          ],
          background: ['send', 'retry', 'layout-action'].includes(command.kind),
        }),
      progress: () => change({ keys: [conversationKeys.lists(), creditKeys.balance()] }),
      interaction: (chatId: string) =>
        change({
          keys: [conversationKeys.detail(chatId), conversationKeys.lists(), creditKeys.balance()],
          background: true,
        }),
      draft: (chatId: string, id: string) => change({ keys: [conversationKeys.draft(chatId, id)] }),
      savedDraft: (chatId: string, kind: AuthoringProposal['kind'] | 'row') =>
        change({
          keys: [
            conversationKeys.detail(chatId),
            conversationKeys.lists(),
            [
              kind === 'agent' || kind.startsWith('agent-')
                ? 'agents'
                : kind === 'skill' || kind.startsWith('skill-')
                  ? 'skills'
                  : kind === 'row' || kind === 'task-comment'
                    ? 'tables'
                    : kind === 'project'
                      ? 'projects'
                      : kind === 'files' || kind === 'file-share'
                        ? 'files'
                        : kind === 'knowledge'
                          ? 'knowledge'
                          : kind === 'memory'
                            ? 'memory'
                            : 'workflows',
            ],
          ],
        }),
      rejected: (code: string) =>
        change({
          keys:
            code === 'credits-exhausted'
              ? [creditKeys.balance()]
              : code.startsWith('model-')
                ? [modelKeys.catalog()]
                : [],
        }),
    }),
    [change],
  );
}

export function useConversationList(
  api: ConversationApi,
  archived: boolean,
  search: string,
  pages: number,
  projectId: string | null = null,
  agentId: string | null = null,
  scope: 'scoped' | 'all' = 'scoped',
  enabled = true,
) {
  const { runtime, scope: queryScope } = useFeatureContext();
  const identity = JSON.stringify(scopeKey(queryScope));
  const reuse = useMemo(
    () => createPageReuse<ChatListPage>(),
    [runtime, identity, api, archived, search, projectId, agentId, scope],
  );
  const read = useFeatureRead({
    key: conversationKeys.list(archived, search, pages, projectId, agentId, scope),
    load: signal => api.list(signal, archived, search, pages, projectId, reuse, agentId, scope),
    pollWhile: list => list.chats.some(chat => chat.working),
    interval: 5000,
    maxChecks: Infinity,
    enabled,
  });
  return {
    ...read,
    state: useLoadedWindow(
      read.state,
      JSON.stringify([archived, search, projectId, agentId, scope]),
      pages,
      conversationKeys.list(archived, search, pages, projectId, agentId, scope),
    ),
  };
}

export function usePinnedChats(api: ConversationApi, enabled = true) {
  return useFeatureRead({ key: conversationKeys.pinned(), load: signal => api.pinned(signal), enabled });
}

export function useChatOptimism() {
  const optimistic = useOptimisticUpdate();
  return useCallback(
    async (chat: Chat, edit: ChatEdit) => {
      const undo = await Promise.all([
        optimistic([conversationKeys.lists()], (data, key) => editList(data, key, chat, edit)),
        optimistic([conversationKeys.histories(chat.id)], data =>
          data && typeof data === 'object' && 'chat' in data && data.chat
            ? { ...data, chat: editChat(data.chat as Chat, edit) }
            : data,
        ),
      ]);
      return () => {
        for (const restore of undo) restore();
      };
    },
    [optimistic],
  );
}

export function listChanges(history: ConversationHistory) {
  return [
    ...history.messages.flatMap(message =>
      message.turn && ['completed', 'failed', 'blocked', 'cancelled'].includes(message.turn.status)
        ? [`${message.turn.id}:${message.turn.generation}:${message.turn.status}`]
        : [],
    ),
    ...(history.chat ? [`title:${history.chat.titleRevision}`] : []),
  ];
}

export function useConversationHistory(
  api: ConversationApi,
  chatId: string,
  pages: number,
  stream: ConversationStreamSnapshot,
) {
  const { runtime, scope } = useFeatureContext();
  const identity = JSON.stringify(scopeKey(scope));
  const reuse = useMemo(() => createPageReuse<ChatHistoryPage>(), [runtime, identity, api, chatId]);
  const read = useFeatureRead({
    key: conversationKeys.history(chatId, pages),
    load: signal => api.history(chatId, signal, pages, reuse),
    staleTime: freshness.chat,
  });
  const state = useLoadedWindow(read.state, chatId, pages, conversationKeys.history(chatId, pages));
  const recovery = useReplyResync(state.kind === 'ready' ? state.data : undefined, stream, read.check);
  const changes = useConversationChanges();
  const observed = useRef<Set<string> | null>(null);
  useEffect(() => {
    if (read.state.kind !== 'ready') return;
    const terminal = listChanges(read.state.data);
    if (!observed.current) {
      observed.current = new Set(terminal);
      return;
    }
    let changed = false;
    for (const token of terminal) {
      if (!observed.current.has(token)) {
        observed.current.add(token);
        changed = true;
      }
    }
    if (changed) void changes.progress();
  }, [read.state, changes]);
  return {
    ...read,
    ...recovery,
    state,
  };
}

export function useConversationInteraction(
  api: ConversationApi,
  chatId: string,
  reference: InteractionReference,
  enabled: boolean,
) {
  return useFeatureRead({
    key: conversationKeys.interaction(chatId, reference),
    load: signal => api.interaction(chatId, reference, signal),
    pollWhile: interactionPending,
    enabled,
  });
}

export const draftPending = (draft: Awaited<ReturnType<ConversationApi['draft']>>) =>
  draft.status === 'pending' || draft.status === 'preparing';

const draftBackoff = (checks: number) => (checks < 30 ? 2000 : 5000);

export function useAuthoringDraft(api: ConversationApi, chatId: string, id: string, enabled = true) {
  const read = useFeatureRead({
    key: conversationKeys.draft(chatId, id),
    load: signal => api.draft(chatId, id, signal),
    pollWhile: draftPending,
    interval: draftBackoff,
    maxChecks: 90,
    schedule: scheduleDraftRead,
    retry: retryDraftRead,
    retryDelay: draftRetryDelay,
    enabled,
  });
  const changes = useConversationChanges();
  const observed = useRef<{ chatId: string; id: string; status: string } | null>(null);
  useEffect(() => {
    if (read.state.kind !== 'ready') return;
    const draft = read.state.data;
    const previous = observed.current;
    observed.current = { chatId, id, status: draft.status };
    if (previous?.chatId === chatId && previous.id === id && previous.status !== draft.status && !draftPending(draft)) {
      const { proposal } = draft;
      void changes.savedDraft(
        chatId,
        proposal.kind === 'decision-receipt'
          ? proposal.input.of
          : proposal.kind === 'knowledge-receipt'
            ? 'knowledge'
            : proposal.kind,
      );
    }
  }, [read.state, changes, chatId, id]);
  return read;
}

export function useConversationAttachment(api: ConversationApi, chatId: string, id: string) {
  return useFeatureRead({
    key: conversationKeys.attachment(chatId, id),
    load: signal => api.attachment(chatId, id, signal),
  });
}
