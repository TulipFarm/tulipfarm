import { useCallback } from 'react';
import type { QueryKey } from '@tanstack/react-query';
import { useFeatureContext } from './provider';
import { featureKey, scopeKey } from './scope';

export type UndoOptimistic = () => void;

export function useOptimisticUpdate() {
  const { runtime, scope } = useFeatureContext();
  return useCallback(
    async (keys: readonly QueryKey[], update: (data: unknown, key: readonly unknown[]) => unknown) => {
      const prefixes = keys.map(key => featureKey(scope, key));
      const scoped = scopeKey(scope).length;
      await Promise.all(prefixes.map(queryKey => runtime.client.cancelQueries({ queryKey })));
      const snapshots = prefixes.flatMap(queryKey => runtime.client.getQueriesData({ queryKey }));
      const changed: (typeof snapshots)[number][] = [];
      for (const snapshot of snapshots) {
        const [queryKey, data] = snapshot;
        if (data === undefined || changed.some(([key]) => key === queryKey)) continue;
        const next = update(data, queryKey.slice(scoped));
        if (next === data) continue;
        runtime.client.setQueryData(queryKey, next);
        changed.push(snapshot);
      }
      return () => {
        for (const [queryKey, data] of changed) runtime.client.setQueryData(queryKey, data);
      };
    },
    [runtime, scope],
  );
}

export function editListed(
  list: unknown,
  id: string,
  edit: (item: Record<string, unknown>) => Record<string, unknown> | null,
): unknown {
  const matches = (item: unknown): item is Record<string, unknown> =>
    !!item && typeof item === 'object' && 'id' in item && item.id === id;
  if (!Array.isArray(list) || !list.some(matches)) return list;
  return list.flatMap((item: unknown) => (matches(item) ? (edit(item) ?? []) : [item]));
}

export function editListedIn(
  data: unknown,
  field: string,
  id: string,
  edit: (item: Record<string, unknown>) => Record<string, unknown> | null,
): unknown {
  if (!data || typeof data !== 'object' || !(field in data)) return data;
  const list = (data as Record<string, unknown>)[field];
  const next = editListed(list, id, edit);
  return next === list ? data : { ...data, [field]: next };
}
