import { readRecentAudiences, recordRecentAudience } from '@tulipfarm/sprout/share';

const storagePrefix = 'tulipfarm:sharing:recent:';

export function recentTargetsStorageKey(workspaceId: string): string {
  return workspaceId ? `${storagePrefix}${workspaceId}` : '';
}

export function readRecentTargets(workspaceId: string): string[] {
  return readRecentAudiences(recentTargetsStorageKey(workspaceId));
}

export function recordRecentTarget(workspaceId: string, key: string): string[] {
  return recordRecentAudience(recentTargetsStorageKey(workspaceId), key);
}
