// Quesy Service Worker with Network-First Strategy for Instant Updates & Offline Fallback
const CACHE_NAME = 'quesy-cache-v2026.29';
const ASSETS_TO_CACHE = [
  '/',
  '/dashboard',
  '/composer',
  '/digitize',
  '/bank',
  '/matrix',
  '/shuffler',
  '/grading',
  '/wallet',
  '/admin',
  '/static/style.css?v=7',
  '/static/app.js?v=2.0.33',
  '/static/grading.js?v=5',
  '/static/wallet.js?v=3',
  '/static/admin.js?v=5',
  '/static/vendor/pdf.min.js',
  '/static/vendor/pdf.worker.min.js',
  '/static/vendor/katex/katex.min.css',
  '/static/vendor/katex/katex.min.js',
  '/static/vendor/katex/contrib/auto-render.min.js',
  '/manifest.json'
];
const PUBLIC_RESOURCES = [
  'https://cdn.tailwindcss.com/',
  'https://unpkg.com/lucide@latest',
  'https://cdnjs.cloudflare.com/ajax/libs/jszip/3.10.1/jszip.min.js'
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME).then((cache) => Promise.allSettled([
      cache.addAll(ASSETS_TO_CACHE),
      ...PUBLIC_RESOURCES.map(async (url) => {
        const response = await fetch(url, { mode: 'no-cors', credentials: 'omit' });
        if (response.ok || response.type === 'opaque') await cache.put(url, response);
      })
    ]))
  );
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys().then((keys) => {
      return Promise.all(
        keys.filter((key) => key.startsWith('quesy-cache-') && key !== CACHE_NAME).map((key) => caches.delete(key))
      );
    })
  );
  self.clients.claim();
});

self.addEventListener('fetch', (event) => {
  // Only handle GET requests and skip API calls
  const url = new URL(event.request.url);
  const localAsset = url.origin === self.location.origin &&
    (ASSETS_TO_CACHE.includes(url.pathname + url.search) || url.pathname.startsWith('/static/fonts/') || url.pathname.startsWith('/static/vendor/katex/fonts/'));
  const publicAsset = PUBLIC_RESOURCES.includes(url.href);
  if (event.request.method !== 'GET' || (!localAsset && !publicAsset)) {
    return;
  }

  // Network-first with cache fallback for instant UI updates
  event.respondWith(
    fetch(event.request)
      .then((networkResponse) => {
        if (networkResponse.ok || (publicAsset && networkResponse.type === 'opaque')) {
          const responseToCache = networkResponse.clone();
          caches.open(CACHE_NAME).then((cache) => {
            return cache.put(event.request, responseToCache);
          }).catch(() => {});
        }
        return networkResponse;
      })
      .catch(() => {
        return caches.match(event.request).then((cached) => {
          if (cached) return cached;
          if (event.request.mode === 'navigate') {
            return caches.match('/');
          }
          return Response.error();
        });
      })
  );
});
