const shellCache = 'shell-v2';
const shellUrl = '/';
const shellUpdatedMessage = 'tulipfarm:shell-updated';
const refreshShellMessage = 'tulipfarm:refresh-shell';
const clearShellMessage = 'tulipfarm:clear-shell';

function resolveNotificationUrl(rawUrl) {
  const path = typeof rawUrl === 'string' && rawUrl.startsWith('/') ? rawUrl : '/';
  return { path, url: new URL(path, self.location.origin) };
}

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

self.addEventListener('push', event => {
  event.waitUntil(
    (async () => {
      let data = {};
      try {
        data = event.data ? event.data.json() : {};
      } catch {
        data = { body: event.data ? event.data.text() : '' };
      }
      const title = typeof data.title === 'string' && data.title.trim() ? data.title.trim() : 'TulipFarm Inbox';
      const body = typeof data.body === 'string' ? data.body.trim() : '';
      const { path: rawUrl, url: targetUrl } = resolveNotificationUrl(data.url);
      const tag = typeof data.tag === 'string' && data.tag ? data.tag : undefined;
      const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      let suppressed = false;
      for (const client of clients) {
        try {
          const clientUrl = new URL(client.url);
          if (client.focused && clientUrl.origin === targetUrl.origin && clientUrl.pathname === targetUrl.pathname) {
            suppressed = true;
          }
        } catch {}
      }
      if (suppressed && data.kind !== 'reminder') return;
      await self.registration.showNotification(title, {
        body,
        tag,
        data: { url: rawUrl },
      });
      if (!clients.some(client => client.visibilityState === 'visible')) {
        await new Promise(resolve => setTimeout(resolve, 2000));
      }
    })(),
  );
});

self.addEventListener('notificationclick', event => {
  event.notification.close();
  const targetUrl = resolveNotificationUrl(event.notification.data?.url).url.href;
  event.waitUntil(
    (async () => {
      const clients = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
      for (const client of clients) {
        try {
          if (new URL(client.url).origin === self.location.origin) {
            if ('focus' in client) await client.focus();
            if ('navigate' in client) await client.navigate(targetUrl);
            return;
          }
        } catch {}
      }
      await self.clients.openWindow(targetUrl);
    })(),
  );
});
