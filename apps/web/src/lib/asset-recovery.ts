const reloadedAtKey = 'tulipfarm:asset-reload-at';
const reloadWindowMs = 60_000;
const shellCacheName = 'shell-v1';
const assetLoadErrors = new WeakSet<object>();
let leaving = false;

export async function clearShellCache() {
  if (typeof window === 'undefined' || !('caches' in window)) return;
  try {
    await window.caches.delete(shellCacheName);
  } catch {}
}

export function trackAssetLoadErrors() {
  window.addEventListener('beforeunload', () => {
    leaving = true;
  });
  window.addEventListener('pageshow', () => {
    leaving = false;
  });
  window.addEventListener('vite:preloadError', event => {
    const { payload } = event as Event & { payload?: unknown };
    if (typeof payload === 'object' && payload !== null) assetLoadErrors.add(payload);
  });
}

export function isAssetLoadError(error: unknown): boolean {
  return typeof error === 'object' && error !== null && assetLoadErrors.has(error);
}

export function reloadOnceForAssetError() {
  if (leaving || !navigator.onLine) return;
  try {
    const now = Date.now();
    if (Math.abs(now - Number(sessionStorage.getItem(reloadedAtKey))) < reloadWindowMs) return;
    sessionStorage.setItem(reloadedAtKey, String(now));
  } catch {
    return;
  }
  void clearShellCache().finally(() => {
    window.location.reload();
  });
}
