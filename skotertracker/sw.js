/*
 * Service worker: keeps Sledly working without mobile coverage.
 *
 * - The app itself (index.html + built assets) is saved on first visit.
 * - Trail tiles and the place list are saved as you look at them, and refreshed
 *   in the background when there is coverage.
 * - Map images, weather and the realtime server always go to the network.
 */
const VERSION = 'v2';
const APP_CACHE = `sledly-app-${VERSION}`;
const DATA_CACHE = 'sledly-data';

self.addEventListener('install', (event) => {
  event.waitUntil(
    (async () => {
      const cache = await caches.open(APP_CACHE);
      const response = await fetch('./', { cache: 'no-cache' });
      const html = await response.clone().text();
      await cache.put('./', response);
      // Save the hashed JS/CSS files the page refers to.
      const assets = [...html.matchAll(/(?:src|href)="(\.?\/?assets\/[^"]+)"/g)].map((m) => m[1]);
      await cache.addAll(assets);
      await self.skipWaiting();
    })(),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    (async () => {
      for (const key of await caches.keys()) {
        // Also clears caches from before the app was renamed (SkoterTracker).
        const old = key.startsWith('skotertracker-') || (key.startsWith('sledly-app-') && key !== APP_CACHE);
        if (old) await caches.delete(key);
      }
      await self.clients.claim();
    })(),
  );
});

/** Network first (fresh app after updates), cached copy when there is no coverage. */
async function networkFirst(request) {
  const cache = await caches.open(APP_CACHE);
  try {
    const response = await fetch(request);
    if (response.ok) await cache.put('./', response.clone());
    return response;
  } catch {
    return (await cache.match('./')) ?? Response.error();
  }
}

async function cacheFirst(request) {
  const cache = await caches.open(APP_CACHE);
  const cached = await cache.match(request);
  if (cached) return cached;
  const response = await fetch(request);
  if (response.ok) await cache.put(request, response.clone());
  return response;
}

/** Answer from the cache straight away, refresh it in the background. */
async function staleWhileRevalidate(event) {
  const cache = await caches.open(DATA_CACHE);
  const cached = await cache.match(event.request);
  const refresh = fetch(event.request)
    .then(async (response) => {
      if (response.ok) await cache.put(event.request, response.clone());
      return response;
    })
    .catch(() => null);
  if (cached) {
    event.waitUntil(refresh);
    return cached;
  }
  return (await refresh) ?? Response.error();
}

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return; // tiles, weather, SignalR: always network

  if (request.mode === 'navigate') {
    event.respondWith(networkFirst(request));
  } else if (url.pathname.includes('/assets/')) {
    event.respondWith(cacheFirst(request));
  } else if (url.pathname.includes('/data/')) {
    event.respondWith(staleWhileRevalidate(event));
  }
});
