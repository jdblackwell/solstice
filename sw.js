/* Solstice Chess service worker: offline app shell + Stockfish.
 * Bump CACHE_VERSION whenever a precached file changes so old caches are cleared on activate.
 */
const CACHE_VERSION = 'v14';
const CACHE_PREFIX = 'solstice-';
const CACHE = CACHE_PREFIX + CACHE_VERSION;

// Every runtime asset needed to play and use Coach mode offline.
const PRECACHE = [
  './',
  './index.html',
  './manifest.webmanifest',
  './favicon.ico',
  './css/app.css',
  './css/follow.css',
  './js/app.js',
  './js/ambient.js',
  './js/ai.js',
  './js/chess.js',
  './js/coach.js',
  './js/engine.js',
  './js/follow.js',
  './js/hints.js',
  './js/gamereview.js',
  './js/journal.js',
  './js/multiplayer.js',
  './js/pieces.js',
  './js/review.js',
  './js/worker.js',
  './assets/spring.jpg',
  './assets/summer.jpg',
  './assets/autumn.jpg',
  './assets/winter.jpg',
  './icons/favicon-16.png',
  './icons/favicon-32.png',
  './icons/apple-touch-icon.png',
  './icons/icon-192.png',
  './icons/icon-512.png',
  './vendor/stockfish/stockfish-19-lite-single.js',
  './vendor/stockfish/stockfish-19-lite-single.wasm',
];

// Heavy, effectively immutable files: served cache-first.
const CACHE_FIRST = ['/vendor/stockfish/', '/icons/', '/assets/'];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE)
      // cache: 'reload' bypasses the HTTP cache so a new version always precaches fresh files.
      .then((cache) => cache.addAll(PRECACHE.map((url) => new Request(url, { cache: 'reload' }))))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(
        keys.filter((key) => key.startsWith(CACHE_PREFIX) && key !== CACHE).map((key) => caches.delete(key))
      ))
      .then(() => self.clients.claim())
  );
});

async function cacheFirst(request) {
  const cache = await caches.open(CACHE);
  const hit = await cache.match(request, { ignoreSearch: true });
  if (hit) return hit;
  const response = await fetch(request);
  if (response && response.ok) await cache.put(request, response.clone());
  return response;
}

async function networkFirst(request) {
  const cache = await caches.open(CACHE);
  try {
    const response = await fetch(request);
    if (response && response.ok) await cache.put(request, response.clone());
    return response;
  } catch (error) {
    const hit = await cache.match(request, { ignoreSearch: true });
    if (hit) return hit;
    if (request.mode === 'navigate') {
      const shell = (await cache.match('./index.html')) || (await cache.match('./'));
      if (shell) return shell;
    }
    throw error;
  }
}

self.addEventListener('fetch', (event) => {
  const request = event.request;
  if (request.method !== 'GET') return;            // e.g. POST /api/coach goes straight to the network
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;  // never touch cross-origin requests
  if (url.pathname.startsWith('/api/') || url.pathname === '/api') return; // coach API stays live
  if (request.headers.has('range')) return;        // don't serve partial responses from cache

  if (CACHE_FIRST.some((part) => url.pathname.startsWith(part))) {
    event.respondWith(cacheFirst(request));
  } else {
    event.respondWith(networkFirst(request));
  }
});
