import { useMemo } from 'react';
import {
  editListedIn,
  featureKey,
  featureReadOptions,
  useFeatureChanges,
  useFeatureRead,
  useOptimisticUpdate,
} from '@/lib/query';
import { useFeatureContext } from '@/lib/query/provider';
import { skillApi, type SkillLifecycleCommand, type SkillListView } from './api';
import { useAgentAccessChanges } from '@/features/agents/queries';

type Api = ReturnType<typeof skillApi>;
export const skillKeys = {
  all: ['skills'] as const,
  lists: ['skills', 'list'] as const,
  list: (after?: string, search = '', view: SkillListView = 'visible') =>
    ['skills', 'list', { after: after ?? null, search, view }] as const,
  reviewed: (after?: string, search = '') =>
    ['skills', 'list', { after: after ?? null, search, view: 'reviewed' }] as const,
  suggestions: (search: string, limit: number) =>
    ['skills', 'list', { after: null, search, view: 'reviewed', limit }] as const,
  detail: (id: string) => ['skills', 'detail', id] as const,
  deletion: (id: string) => ['skills', 'deletion', id] as const,
};
export const skillReads = {
  list: (api: Api, after?: string, search = '', view: SkillListView = 'visible') => ({
    key: skillKeys.list(after, search, view),
    load: (signal: AbortSignal) => api.list(signal, after, search, view),
  }),
  reviewed: (api: Api, after?: string, search = '') => ({
    key: skillKeys.reviewed(after, search),
    load: (signal: AbortSignal) => api.reviewed(signal, after, search),
  }),
  detail: (api: Api, id: string) => ({
    key: skillKeys.detail(id),
    load: (signal: AbortSignal) => api.read(id, signal),
  }),
};
export function useSkills(api: Api, after?: string, search = '', view: SkillListView = 'visible') {
  return useFeatureRead(skillReads.list(api, after, search, view));
}
export function useReviewedSkills(api: Api, after?: string, search = '') {
  return useFeatureRead(skillReads.reviewed(api, after, search));
}
export function useSkillSuggestions(api: Api, limit: number) {
  const { runtime, scope, current } = useFeatureContext();
  return useMemo(() => {
    const read = (search: string) =>
      current()
        ? runtime.client.getQueryData<Awaited<ReturnType<Api['reviewed']>>>(
            featureKey(scope, skillKeys.suggestions(search, limit)),
          )?.workspace
        : undefined;
    return {
      remembered: (search: string) =>
        read(search) ?? read('')?.filter(skill => skill.name.toLowerCase().includes(search.toLowerCase())) ?? [],
      load: async (search: string) => {
        const page = await runtime.client.fetchQuery(
          featureReadOptions(
            runtime,
            scope,
            {
              key: skillKeys.suggestions(search, limit),
              load: signal => api.reviewed(signal, undefined, search, limit),
              staleTime: 0,
              retry: () => false,
            },
            current,
          ),
        );
        return page.workspace;
      },
    };
  }, [runtime, scope, current, api, limit]);
}
export function useSkillDetail(api: Api, id: string, enabled = true) {
  return useFeatureRead({ ...skillReads.detail(api, id), enabled });
}
export function useSkillDeletion(api: Api, id: string) {
  return useFeatureRead({ key: skillKeys.deletion(id), staleTime: 0, load: signal => api.deletion(id, signal) });
}
const affected = (id: string) => [skillKeys.lists, skillKeys.detail(id), skillKeys.deletion(id), ['agents'], ['tasks']];
export function useSkillChanges() {
  const { change } = useFeatureChanges();
  return useMemo(() => (id: string) => change({ keys: affected(id) }), [change]);
}
function afterLifecycle(
  data: unknown,
  key: readonly unknown[],
  id: string,
  lifecycle: SkillLifecycleCommand['lifecycle'],
) {
  if (key[1] === 'detail')
    return lifecycle !== 'deleted' && data && typeof data === 'object' && 'lifecycle' in data
      ? { ...data, lifecycle }
      : data;
  const query = key[2];
  if (!query || typeof query !== 'object' || !('view' in query)) return data;
  if (lifecycle !== 'deleted' && (query.view === 'archived') !== (lifecycle === 'active')) return data;
  return editListedIn(data, 'workspace', id, () => null);
}
export function useSkillApi(workspaceId: string) {
  const { change } = useFeatureChanges();
  const changed = useSkillChanges();
  const accessChanged = useAgentAccessChanges();
  const optimistic = useOptimisticUpdate();
  return useMemo(() => {
    const api = skillApi(workspaceId);
    return {
      ...api,
      send: async (...args: Parameters<Api['send']>) => {
        const [id, command] = args;
        const undo =
          command.kind === 'lifecycle'
            ? await optimistic([skillKeys.lists, skillKeys.detail(id)], (data, key) =>
                afterLifecycle(data, key, id, command.lifecycle),
              )
            : () => {};
        let result: Awaited<ReturnType<Api['send']>>;
        try {
          result = await api.send(...args);
        } catch (error) {
          undo();
          if (command.kind === 'lifecycle' && command.lifecycle === 'deleted') void change({ keys: [skillKeys.lists] });
          else void changed(id);
          throw error;
        }
        if (command.kind === 'enable' && !command.enabled) void accessChanged(affected(id));
        else void changed(id);
        return result;
      },
    };
  }, [workspaceId, change, changed, accessChanged, optimistic]);
}
