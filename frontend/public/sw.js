/*
 * Sencho app-shell service worker.
 *
 * The build replaces the precache list and the cache version below, so a new
 * deploy installs a fresh shell before the old one is removed. Navigations are
 * network-first: an online client always sees the current index.html, while an
 * offline client falls back to the index.html that was cached with this build's
 * assets. The fallback is never overwritten by a later deploy's network
 * response, so it cannot point at hashed assets this cache does not hold.
 */

const PRECACHE_URLS = ['/'];
const CACHE_NAME = 'sencho-shell-__SENCHO_BUILD__';
const CACHE_PREFIX = 'sencho-shell-';

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(CACHE_NAME);
      await cache.addAll(PRECACHE_URLS);
    })(),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      const keys = await caches.keys();
      await Promise.all(
        keys
          .filter((key) => key.startsWith(CACHE_PREFIX) && key !== CACHE_NAME)
          .map((key) => caches.delete(key)),
      );
      await self.clients.claim();
    })(),
  );
});

self.addEventListener('message', (event) => {
  if (event.origin !== self.location.origin) return;
  if (event.data && event.data.type === 'SKIP_WAITING') {
    void self.skipWaiting();
  }
});

function isApiOrSocket(pathname) {
  return (
    pathname === '/api' ||
    pathname.startsWith('/api/') ||
    pathname === '/ws' ||
    pathname.startsWith('/ws/')
  );
}

async function navigationResponse(request) {
  try {
    return await fetch(request);
  } catch {
    const cached = (await caches.match('/index.html')) || (await caches.match('/'));
    if (cached) return cached;
    return new Response('Sencho is offline and the app shell is not cached yet.', {
      status: 503,
      headers: { 'Content-Type': 'text/plain; charset=utf-8' },
    });
  }
}

async function networkFirst(request) {
  try {
    return await fetch(request);
  } catch {
    const cached = await caches.match(request);
    if (cached) return cached;
    return new Response('Sencho is offline and this file is not cached.', {
      status: 503,
      headers: { 'Content-Type': 'text/plain; charset=utf-8' },
    });
  }
}

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;

  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;
  if (isApiOrSocket(url.pathname)) return;

  if (request.mode === 'navigate') {
    event.respondWith(navigationResponse(request));
    return;
  }

  // Hashed assets are immutable for the life of this worker, so the precache
  // is authoritative. Unhashed files (theme-init.js, icons, manifest) must be
  // revalidated online and only fall back to the cache when offline.
  if (url.pathname.startsWith('/assets/')) {
    event.respondWith(
      (async () => {
        const cached = await caches.match(request);
        if (cached) return cached;
        return fetch(request);
      })(),
    );
    return;
  }

  event.respondWith(networkFirst(request));
});
