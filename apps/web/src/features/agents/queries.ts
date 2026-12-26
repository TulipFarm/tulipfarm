import { useMemo, useRef } from 'react';
import {
  editListed,
  editListedIn,
  useFeatureChanges,
  useFeatureRead,
  useOptimisticUpdate,
  type QueryKey,
} from '@/lib/query';
import { useQueryClient } from '@tanstack/react-query';
import { featureKey, useFeatureScope } from '@/lib/query';
import { agentApi, type AgentCommand, type AgentContext, type AgentDetail } from './api';
import type { ReadState } from '@/features/tables/request-state';
import { TableRequestError } from '@/features/tables/request-state';

type Api = ReturnType<typeof agentApi>;
export const agentKeys = {
  all: ['agents'] as const,
  lists: ['agents', 'list'] as const,
  list: (after?: string, search = '', archived = false) =>
    ['agents', 'list', { after: after ?? null, search, archived }] as const,
  context: ['agents', 'authoring-context'] as const,
  detail: (id: string) => ['agents', 'detail', id] as const,
  policy: (id: string) => ['agents', 'detail', id, 'policy'] as const,
  availability: (id: string) => ['agents', 'detail', id, 'chat-availability'] as const,
  turn: (id: string, turnId: string | null) => ['agents', 'detail', id, 'turn', turnId] as const,
  command: (id: string, commandId: string | null) => ['agents', 'commands', id, commandId] as const,
  slackDestinations: ['agents', 'slack-destinations'] as const,
  slackChannel: (channel: string) => ['agents', 'slack-channels', channel] as const,
};
export const agentReads = {
  list: (api: Api, after?: string, search = '', archived = false) => ({
    key: agentKeys.list(after, search, archived),
    load: (signal: AbortSignal) => api.list(signal, after, search, archived, true),
  }),
  sidebar: (api: Api) => ({
    key: [...agentKeys.list(), 'sidebar'] as const,
    load: (signal: AbortSignal) => api.listAll(signal),
  }),
  context: (api: Api) => ({ key: agentKeys.context, load: (signal: AbortSignal) => api.context(signal) }),
  detail: (api: Api, id: string) => ({
    key: agentKeys.detail(id),
    load: (signal: AbortSignal) => api.detail(id, signal),
  }),
  policy: (api: Api, id: string) => ({
    key: agentKeys.policy(id),
    load: (signal: AbortSignal) => api.policy(id, signal),
  }),
};
export function combineAgentReads<A, B, T>(a: ReadState<A>, b: ReadState<B>, combine: (a: A, b: B) => T): ReadState<T> {
  if (a.kind === 'unavailable') return a;
  if (b.kind === 'unavailable') return b;
  if (a.kind === 'error') return a;
  if (b.kind === 'error') return b;
  if (a.kind === 'loading' || b.kind === 'loading') return { kind: 'loading' };
  return {
    kind: 'ready',
    data: combine(a.data, b.data),
    refreshing: a.refreshing || b.refreshing,
    error: a.error ?? b.error,
  };
}
export function useAgents(api: Api, after?: string, search = '', archived = false) {
  const page = useFeatureRead(agentReads.list(api, after, search, archived));
  const context = useFeatureRead(agentReads.context(api));
  return {
    state: combineAgentReads(page.state, context.state, (page, context) => ({ page, context })),
    refresh: async () => {
      await Promise.all([page.refresh(), context.refresh()]);
    },
  };
}
export function useAgentDetail(api: Api, id: string, enabled = true) {
  return useFeatureRead({ ...agentReads.detail(api, id), enabled });
}
export function useAgentPage(api: Api, id: string, creating: boolean) {
  const context = useFeatureRead(agentReads.context(api));
  const detail = useAgentDetail(api, id, !creating);
  const selected: ReadState<AgentDetail | null> = creating
    ? { kind: 'ready', data: null, refreshing: false, error: null }
    : detail.state;
  const state: ReadState<{ context: AgentContext; detail: AgentDetail | null }> = combineAgentReads(
    context.state,
    selected,
    (context, detail) => ({ context, detail }),
  );
  return {
    state,
    refresh: async () => {
      await Promise.all([context.refresh(), detail.refresh()]);
    },
  };
}
export function useAgentPolicy(api: Api, id: string, enabled = true) {
  return useFeatureRead({ ...agentReads.policy(api, id), enabled });
}
export function useAgentAvailability(api: Api, id: string, enabled = true) {
  return useFeatureRead({ key: agentKeys.availability(id), load: signal => api.chatAvailability(id, signal), enabled });
}
export function agentTurnPending(turn: Awaited<ReturnType<Api['turn']>>) {
  return ['pending', 'selecting', 'tool'].includes(turn.status);
}
export function useAgentTurn(api: Api, id: string, turnId: string | null, enabled: boolean) {
  const client = useQueryClient(),
    scope = useFeatureScope();
  const { change } = useFeatureChanges();
  const key = agentKeys.turn(id, turnId);
  return useFeatureRead({
    key,
    enabled: enabled && !!turnId,
    pollWhile: agentTurnPending,
    interval: 500,
    maxChecks: 120,
    load: async signal => {
      if (!turnId) throw new Error('No turn selected');
      const turn = await api.turn(id, turnId, signal);
      const previous = client.getQueryData<Awaited<ReturnType<Api['turn']>>>(featureKey(scope, key));
      if (
        !signal.aborted &&
        JSON.stringify([previous?.status, previous?.model, previous?.execution]) !==
          JSON.stringify([turn.status, turn.model, turn.execution])
      ) {
        void change({
          keys: [
            ['credits', 'balance'],
            ['credits', 'usage'],
            ...(turn.execution?.status === 'completed' ? [['tables']] : []),
          ],
        });
      }
      return turn;
    },
  });
}
export function useAgentCommand(api: Api, id: string, command: AgentCommand | null, enabled: boolean) {
  const changed = useAgentChanges();
  const client = useQueryClient(),
    scope = useFeatureScope();
  const key = agentKeys.command(id, command?.commandId ?? null);
  return useFeatureRead<AgentCommand>({
    key,
    enabled: enabled && !!command,
    pollWhile: value => value.status === 'preparing',
    load: async signal => {
      if (!command) throw new Error('No save selected');
      const value = await api.command(command.commandId, signal);
      if (
        !signal.aborted &&
        value.status === 'accepted' &&
        client.getQueryData<AgentCommand>(featureKey(scope, key))?.status !== 'accepted'
      )
        void changed(id);
      return value;
    },
  });
}
export function agentChangeKeys(id: string): readonly QueryKey[] {
  return [agentKeys.detail(id), agentKeys.lists, agentKeys.context, ['tasks'], ['conversations', 'list']];
}
export function useAgentChanges() {
  const { change } = useFeatureChanges();
  return useMemo(() => (id: string) => change({ keys: agentChangeKeys(id) }), [change]);
}
export function useAgentAccessChanges() {
  const { change } = useFeatureChanges();
  return useMemo(() => (keys: readonly QueryKey[]) => change({ kind: 'conceal', keys }), [change]);
}
function withoutAgent(data: unknown, key: readonly unknown[], id: string, archived: boolean) {
  const shelf = key[2];
  if (shelf === 'sidebar') return archived ? data : editListed(data, id, () => null);
  if (!shelf || typeof shelf !== 'object' || !('archived' in shelf) || shelf.archived !== archived) return data;
  const next = editListedIn(data, 'agents', id, () => null);
  if (next === data || !next || typeof next !== 'object' || !('count' in next) || typeof next.count !== 'number')
    return next;
  return { ...next, count: next.count - 1 };
}
type SidebarWrite = { id: string; input: Parameters<Api['setSidebarPreference']>[1] };
export function useAgentApi(workspaceId: string) {
  const sidebarWrites = useRef<{ open: SidebarWrite[]; last: Promise<unknown> }>({ open: [], last: Promise.resolve() });
  const changed = useAgentChanges();
  const accessChanged = useAgentAccessChanges();
  const { change } = useFeatureChanges();
  const optimistic = useOptimisticUpdate();
  return useMemo(() => {
    const api = agentApi(workspaceId);
    async function modelCommand<T>(work: Promise<T>) {
      try {
        return await work;
      } catch (error) {
        if (error instanceof TableRequestError && error.code === 'credits-exhausted')
          void change({ keys: [['credits', 'balance']] });
        if (error instanceof TableRequestError && error.code === 'model-family-unavailable')
          void change({ keys: [['models', 'catalog']] });
        throw error;
      }
    }
    async function saved<T>(id: string, work: Promise<T>) {
      const result = await work;
      void changed(id);
      return result;
    }
    async function permissions<T>(id: string, work: Promise<T>) {
      const result = await work;
      void accessChanged(agentChangeKeys(id));
      return result;
    }
    async function leaving<T>(id: string, archived: boolean, send: () => Promise<T>) {
      const undo = await optimistic([agentKeys.lists], (data, key) => withoutAgent(data, key, id, archived));
      try {
        return await send();
      } catch (error) {
        undo();
        void changed(id);
        throw error;
      }
    }
    async function usage<T>(id: string, work: Promise<T>) {
      const result = await modelCommand(work);
      void change({ keys: [agentKeys.detail(id), ['credits', 'balance'], ['credits', 'usage']] });
      return result;
    }
    return {
      ...api,
      save: async (id: string, input: Parameters<Api['save']>[1]) => {
        const result = await modelCommand(api.save(id, input));
        if (result.status === 'accepted') void changed(id);
        return result;
      },
      updatePolicy: (id: string, input: Parameters<Api['updatePolicy']>[1]) =>
        permissions(id, api.updatePolicy(id, input)),
      configure: (id: string, input: Parameters<Api['configure']>[1]) => permissions(id, api.configure(id, input)),
      updateDataScope: (id: string, input: Parameters<Api['updateDataScope']>[1]) =>
        permissions(id, api.updateDataScope(id, input)),
      setSidebarPreference: async (id: string, input: Parameters<Api['setSidebarPreference']>[1]) => {
        const writes = sidebarWrites.current;
        const write: SidebarWrite = { id, input };
        const show = (value: SidebarWrite['input']) =>
          optimistic([agentKeys.lists], data => editListedIn(data, 'agents', id, agent => ({ ...agent, ...value })));
        writes.open.push(write);
        const shown = show(input);
        const sent = writes.last.then(() => shown).then(() => api.setSidebarPreference(id, input));
        writes.last = sent.catch(() => undefined);
        try {
          return await sent;
        } catch (error) {
          const newer = Object.assign(
            {},
            ...writes.open.filter(other => other !== write && other.id === id).map(other => other.input),
          );
          await show({
            ...(input.pinned !== undefined && newer.pinned === undefined ? { pinned: !input.pinned } : {}),
            ...(input.hidden !== undefined && newer.hidden === undefined ? { hidden: !input.hidden } : {}),
          });
          throw error;
        } finally {
          writes.open.splice(writes.open.indexOf(write), 1);
          if (writes.open.length === 0) void change({ keys: [agentKeys.lists] });
        }
      },
      remove: (id: string) => leaving(id, false, () => permissions(id, api.remove(id))),
      archive: (id: string) => leaving(id, false, () => permissions(id, api.archive(id))),
      restore: (id: string) => leaving(id, true, () => saved(id, api.restore(id))),
      activate: (id: string, input: Parameters<Api['activate']>[1]) => saved(id, api.activate(id, input)),
      replaceActivation: (id: string, input: Parameters<Api['replaceActivation']>[1]) =>
        saved(id, api.replaceActivation(id, input)),
      revokeActivation: (id: string, activationId: string) => permissions(id, api.revokeActivation(id, activationId)),
      chat: (id: string, input: Parameters<Api['chat']>[1]) => usage(id, api.chat(id, input)),
      retryModel: (id: string, turnId: string, input: Parameters<Api['retryModel']>[2]) =>
        usage(id, api.retryModel(id, turnId, input)),
    };
  }, [workspaceId, changed, change, accessChanged, optimistic]);
}
