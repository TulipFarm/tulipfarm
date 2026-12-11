const storagePrefix = 'tulipfarm:sharing:recent:';
const maxStoredTargets = 20;

export function readRecentTargets(workspaceId: string): string[] {
  if (!workspaceId || typeof window === 'undefined') return [];
  try {
    const raw = window.localStorage.getItem(`${storagePrefix}${workspaceId}`);
    if (!raw) return [];
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : [];
  } catch {
    return [];
  }
}

export function recordRecentTarget(workspaceId: string, key: string): string[] {
  const next = [key, ...readRecentTargets(workspaceId).filter(item => item !== key)].slice(0, maxStoredTargets);
  if (workspaceId && typeof window !== 'undefined') {
    try {
      window.localStorage.setItem(`${storagePrefix}${workspaceId}`, JSON.stringify(next));
    } catch {
      return next;
    }
  }
  return next;
}
