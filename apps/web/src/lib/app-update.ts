import { buildInfoSchema, type BuildInfo } from '@tulipfarm/build-info';
import { clearShellCache } from './asset-recovery.ts';
import { onWindowReturn } from './window-return.ts';

export const shellUpdatedMessage = 'tulipfarm:shell-updated';
export const refreshShellMessage = 'tulipfarm:refresh-shell';
const defaultThrottleMs = 60_000;
const defaultPollIntervalMs = 5 * 60_000;

export type AppUpdateSnapshot = {
  available: boolean;
  nextBuild: BuildInfo | null;
};

export function isNewerBuild(current: BuildInfo, remote: BuildInfo): boolean {
  if (current.version === 'development') return false;
  return remote.app === current.app && (remote.version !== current.version || remote.commit !== current.commit);
}

export async function fetchRemoteBuild(fetchImpl: typeof fetch = fetch): Promise<BuildInfo | null> {
  try {
    const response = await fetchImpl('/version.json', { cache: 'no-store', credentials: 'same-origin' });
    if (!response.ok) return null;
    const parsed = buildInfoSchema.safeParse(await response.json());
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

export async function reloadWithFreshShell() {
  await clearShellCache();
  window.location.reload();
}

type MonitorOptions = {
  currentBuild: BuildInfo;
  fetchBuild?: () => Promise<BuildInfo | null>;
  throttleMs?: number;
  pollIntervalMs?: number;
  now?: () => number;
  isVisible?: () => boolean;
  isOnline?: () => boolean;
  notifyServiceWorker?: () => void;
};

export function createAppUpdateMonitor(options: MonitorOptions) {
  const { currentBuild } = options;
  const fetchBuild = options.fetchBuild ?? (() => fetchRemoteBuild());
  const throttleMs = options.throttleMs ?? defaultThrottleMs;
  const pollIntervalMs = options.pollIntervalMs ?? defaultPollIntervalMs;
  const now = options.now ?? (() => Date.now());
  const isVisible = options.isVisible ?? (() => document.visibilityState === 'visible');
  const isOnline = options.isOnline ?? (() => navigator.onLine);
  const notifyServiceWorker =
    options.notifyServiceWorker ??
    (() => {
      try {
        navigator.serviceWorker?.controller?.postMessage({ type: refreshShellMessage });
      } catch {}
    });

  let snapshot: AppUpdateSnapshot = { available: false, nextBuild: null };
  let lastCheckedAt = -Infinity;
  let pending: Promise<boolean> | null = null;
  const listeners = new Set<() => void>();

  const emit = () => {
    for (const listener of listeners) listener();
  };

  const check = (checkOptions: { force?: boolean } = {}): Promise<boolean> => {
    if (currentBuild.version === 'development' || snapshot.available) return Promise.resolve(snapshot.available);
    if (!isOnline()) return Promise.resolve(false);
    if (!checkOptions.force && !isVisible()) return Promise.resolve(false);
    if (!checkOptions.force && now() - lastCheckedAt < throttleMs) return Promise.resolve(false);
    if (pending) return pending;
    lastCheckedAt = now();
    pending = fetchBuild()
      .then(remote => {
        if (remote && isNewerBuild(currentBuild, remote)) {
          snapshot = { available: true, nextBuild: remote };
          notifyServiceWorker();
          emit();
          return true;
        }
        return false;
      })
      .catch(() => false)
      .finally(() => {
        pending = null;
      });
    return pending;
  };

  const subscribe = (listener: () => void) => {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  };

  const getSnapshot = () => snapshot;

  const start = () => {
    if (currentBuild.version === 'development') return () => {};
    const trigger = () => {
      void check();
    };
    const onMessage = (event: MessageEvent) => {
      if (event.data?.type === shellUpdatedMessage) void check({ force: true });
    };
    const stopReturn = onWindowReturn(trigger);
    const timer = window.setInterval(trigger, pollIntervalMs);
    window.addEventListener('online', trigger);
    navigator.serviceWorker?.addEventListener('message', onMessage);
    return () => {
      stopReturn();
      window.clearInterval(timer);
      window.removeEventListener('online', trigger);
      navigator.serviceWorker?.removeEventListener('message', onMessage);
    };
  };

  return { check, subscribe, getSnapshot, start };
}
