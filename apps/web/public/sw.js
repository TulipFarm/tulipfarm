const shellCache = 'shell-v2';
const shellUrl = '/';
const shellUpdatedMessage = 'tulipfarm:shell-updated';
const refreshShellMessage = 'tulipfarm:refresh-shell';
const clearShellMessage = 'tulipfarm:clear-shell';

function isNetworkOnlyPath(pathname) {
  return pathname.startsWith('/assets/') || pathname.startsWith('/v1/') || pathname.startsWith('/.well-known/');
}

self.addEventListener('install', event => {
  if (event.addRoutes)
    event.waitUntil(
      event.addRoutes([
        { condition: { not: { requestMode: 'navigate' } }, source: 'network' },
        { condition: { urlPattern: { pathname: '/v1/*' } }, source: 'network' },
        { condition: { urlPattern: { pathname: '/.well-known/*' } }, source: 'network' },
      ]),
    );
  event.waitUntil(refreshShell());
  self.skipWaiting();
});

self.addEventListener('activate', event => {
  event.waitUntil(
    caches
      .keys()
      .then(keys => Promise.all(keys.filter(key => key !== shellCache).map(key => caches.delete(key))))
      .then(() => self.clients.claim()),
  );
});

self.addEventListener('message', event => {
  const type = event.data?.type;
  if (type === refreshShellMessage) event.waitUntil(refreshShell());
  if (type === clearShellMessage) event.waitUntil(caches.delete(shellCache));
});

self.addEventListener('fetch', event => {
  const request = event.request;
  const url = new URL(request.url);
  if (request.mode !== 'navigate' || request.method !== 'GET' || url.origin !== location.origin) return;
  if (isNetworkOnlyPath(url.pathname)) return;
  event.respondWith(
    caches.match(shellUrl, { cacheName: shellCache }).then(cached => {
      const fresh = refreshShell();
      if (cached) {
        event.waitUntil(fresh);
        return cached;
      }
      return fresh.then(response => response ?? fetch(request));
    }),
  );
});

async function refreshShell() {
  try {
    const response = await fetch(shellUrl, { cache: 'no-cache', credentials: 'same-origin' });
    if (!response.ok || response.redirected || !response.headers.get('content-type')?.includes('text/html'))
      return null;
    const cache = await caches.open(shellCache);
    const previous = await cache.match(shellUrl);
    const nextHtml = previous ? await response.clone().text() : null;
    const previousHtml = previous ? await previous.text() : null;
    await cache.put(shellUrl, response.clone());
    if (previousHtml !== null && nextHtml !== previousHtml) {
      const clients = await self.clients.matchAll({ type: 'window' });
      for (const client of clients) client.postMessage({ type: shellUpdatedMessage });
    }
    return response;
  } catch {
    return null;
  }
}
