const CACHE_NAME = 'campus-beam-v29';
const PRECACHE_ASSETS = [
  '/',
  '/app.js?v=27',
  '/beam-codec.js?v=27',
  '/icon.svg',
  '/manifest.webmanifest',
  '/vendor/qrcode.js',
  '/vendor/qrcode_UTF8.js',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => cache.addAll(PRECACHE_ASSETS)).then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) => Promise.all(
      keys.filter((key) => key !== CACHE_NAME).map((key) => caches.delete(key)),
    )).then(() => self.clients.claim()),
  );
});

self.addEventListener('fetch', (event) => {
  const url = new URL(event.request.url);
  if (url.pathname.startsWith('/api/') || url.pathname.startsWith('/d/')) return;
  if (event.request.method !== 'GET' || url.origin !== self.location.origin) return;

  // Cache-first for immutable versioned/vendor assets (0 ms on repeat or slow 2G!)
  if (url.searchParams.has('v') || url.pathname.startsWith('/vendor/') || url.pathname === '/icon.svg' || url.pathname === '/manifest.webmanifest') {
    event.respondWith(
      caches.match(event.request).then((cached) => cached || fetch(event.request).then((res) => {
        if (res.ok) {
          const copy = res.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(event.request, copy));
        }
        return res;
      })),
    );
    return;
  }

  // Stale-while-revalidate for / (instant 0 ms open on low networks + background update)
  event.respondWith(
    caches.match(event.request).then((cached) => {
      const netFetch = fetch(event.request).then((res) => {
        if (res.ok) {
          const copy = res.clone();
          caches.open(CACHE_NAME).then((cache) => cache.put(event.request, copy));
        }
        return res;
      }).catch(() => cached);
      return cached || netFetch;
    }),
  );
});
