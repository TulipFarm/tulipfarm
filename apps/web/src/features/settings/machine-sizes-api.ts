import {
  saveWorkspaceMachineSizesSchema,
  workspaceMachineSizesSchema,
  type SaveWorkspaceMachineSizes,
  type WorkspaceMachineSizes,
} from '@tulipfarm/workspaces/machine-sizes-contracts';
import { useFeatureChanges, useFeatureRead } from '@/lib/query';
import { settingsRequest } from './api';

export const machineSizesKeys = {
  all: ['settings', 'machine-sizes'] as const,
  current: ['settings', 'machine-sizes', 'current'] as const,
};

export function machineSizesApi(workspaceId: string) {
  const path = `/workspaces/${encodeURIComponent(workspaceId)}/settings/machine-sizes`;
  return {
    read: async (signal: AbortSignal): Promise<WorkspaceMachineSizes> =>
      workspaceMachineSizesSchema.parse(await settingsRequest(path, signal)),
    save: async (input: SaveWorkspaceMachineSizes): Promise<WorkspaceMachineSizes> => {
      const payload = saveWorkspaceMachineSizesSchema.parse(input);
      return workspaceMachineSizesSchema.parse(await settingsRequest(path, AbortSignal.timeout(30000), 'PUT', payload));
    },
  };
}

export function useWorkspaceMachineSizes(workspaceId: string) {
  const read = useFeatureRead({
    key: machineSizesKeys.current,
    load: machineSizesApi(workspaceId).read,
  });
  const { change } = useFeatureChanges();
  return {
    state: read.state,
    refresh: read.refresh,
    saved: () => change({ keys: [machineSizesKeys.all] }),
  };
}
