// AirplaneMode Service Worker v9.0
const CACHE_NAME = 'airplanemode-v9';
const ASSETS_TO_CACHE = [
  '/',
  '/index.html',
  '/styles/main.css',
  '/js/app.js',
  '/js/config/firebaseConfig.js',
  '/js/modules/sanitize.js',
  '/js/modules/bcbp.js',
  '/js/modules/recap.js',
  '/js/modules/cloudSync.js',
  '/js/modules/map.js',
  '/js/modules/flights.js',
  '/js/modules/stats.js',
  '/js/modules/storage.js',
  '/js/modules/parser.js',
  '/js/modules/aircraftView.js',
  '/js/modules/smartIngest.js',
  '/js/data/airports.js',
  '/js/data/airportsGlobal.js',
  '/js/data/aircraft.js',
  '/js/data/flightSchedules.js',
  '/js/data/sampleFlights.js',
  '/manifest.json',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/icons/apple-touch-icon.png'
];

self.addEventListener('install', event => {
  event.waitUntil(
    caches.open(CACHE_NAME).then(cache => {
      return cache.addAll(ASSETS_TO_CACHE).catch(err => {
        console.warn('Some cache assets failed to pre-cache:', err);
      });
    })
  );
  self.skipWaiting();
});

self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys().then(keys => {
      return Promise.all(
        keys.filter(key => key !== CACHE_NAME).map(key => caches.delete(key))
      );
    })
  );
  self.clients.claim();
});

self.addEventListener('fetch', event => {
  // Only handle same-origin GET requests; never intercept map tiles, CDNs, or API calls
  if (event.request.method !== 'GET') return;
  const url = new URL(event.request.url);
  if (url.origin !== self.location.origin) return;
  if (url.pathname.startsWith('/api/')) return;

  event.respondWith(
    fetch(event.request, { cache: 'no-cache' })
      .then(response => {
        if (response && response.status === 200 && response.type === 'basic') {
          const cacheCopy = response.clone();
          caches.open(CACHE_NAME).then(cache => cache.put(event.request, cacheCopy));
        }
        return response;
      })
      .catch(() => caches.match(event.request))
  );
});
