import {
  deleteCodingWarmSnapshotSchema,
  rebuildCodingWarmSnapshotReceiptSchema,
  rebuildCodingWarmSnapshotSchema,
  saveCodingRepoSetupSchema,
  workspaceCodingWarmSnapshotsSchema,
  type DeleteCodingWarmSnapshotCommand,
  type RebuildCodingWarmSnapshotCommand,
  type SaveCodingRepoSetupCommand,
  type WorkspaceCodingWarmSnapshots,
} from '@tulipfarm/workspaces/coding-warm-snapshots-contracts';
import { useFeatureChanges, useFeatureRead } from '@/lib/query';
import { settingsRequest } from './api';

export const codingWarmSnapshotsKeys = {
  all: ['settings', 'coding-warm-snapshots'] as const,
  current: ['settings', 'coding-warm-snapshots', 'current'] as const,
};

export function codingWarmSnapshotsApi(workspaceId: string) {
  const path = `/workspaces/${encodeURIComponent(workspaceId)}/settings/coding-warm-snapshots`;
  return {
    read: async (signal: AbortSignal): Promise<WorkspaceCodingWarmSnapshots> =>
      workspaceCodingWarmSnapshotsSchema.parse(await settingsRequest(path, signal)),
    saveSetup: async (input: SaveCodingRepoSetupCommand): Promise<WorkspaceCodingWarmSnapshots> => {
      const payload = saveCodingRepoSetupSchema.parse(input);
      return workspaceCodingWarmSnapshotsSchema.parse(
        await settingsRequest(`${path}/setup`, AbortSignal.timeout(30000), 'PUT', payload),
      );
    },
    rebuild: async (input: RebuildCodingWarmSnapshotCommand): Promise<{ accepted: boolean }> => {
      const payload = rebuildCodingWarmSnapshotSchema.parse(input);
      return rebuildCodingWarmSnapshotReceiptSchema.parse(
        await settingsRequest(`${path}/rebuild`, AbortSignal.timeout(30000), 'POST', payload),
      );
    },
    remove: async (input: DeleteCodingWarmSnapshotCommand): Promise<WorkspaceCodingWarmSnapshots> => {
      const payload = deleteCodingWarmSnapshotSchema.parse(input);
      return workspaceCodingWarmSnapshotsSchema.parse(
        await settingsRequest(path, AbortSignal.timeout(30000), 'DELETE', payload),
      );
    },
  };
}

export function useWorkspaceCodingWarmSnapshots(workspaceId: string) {
  const read = useFeatureRead({
    key: codingWarmSnapshotsKeys.current,
    load: codingWarmSnapshotsApi(workspaceId).read,
  });
  const { change } = useFeatureChanges();
  return {
    state: read.state,
    refresh: read.refresh,
    saved: () => change({ keys: [codingWarmSnapshotsKeys.all] }),
  };
}
