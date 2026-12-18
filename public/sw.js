'use strict';
/* HomeFix – Service Worker (PWA)
 * אסטרטגיה:
 *  - קבצים סטטיים (HTML/CSS/JS/אייקונים): cache-first עם רענון ברקע.
 *  - קריאות /api/*: network-first תמיד, כדי לא להציג נתונים ישנים;
 *    כשאין רשת מוחזרת שגיאת JSON ברורה בעברית.
 *  - ניווט (פתיחת האפליקציה): network-first, עם fallback לעמוד offline.
 */
const CACHE_NAME = 'homefix-v4';
const PRECACHE_URLS = [
  '/',
  '/index.html',
  '/styles.css',
  '/app.js',
  '/manifest.webmanifest',
  '/offline.html',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/icons/maskable-512.png',
  '/icons/apple-touch-icon.png',
];

self.addEventListener('install', (event) => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then((cache) => cache.addAll(PRECACHE_URLS))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (event) => {
  event.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

function offlineApiResponse() {
  return new Response(
    JSON.stringify({ error: { status: 503, message: 'אין חיבור לשרת. בדקו את החיבור לרשת ונסו שוב.', details: [] } }),
    { status: 503, headers: { 'Content-Type': 'application/json; charset=utf-8' } }
  );
}

self.addEventListener('fetch', (event) => {
  const { request } = event;
  if (request.method !== 'GET') return;
  const url = new URL(request.url);
  if (url.origin !== self.location.origin) return;

  // API: network-first, בלי cache של נתונים
  if (url.pathname.startsWith('/api/')) {
    event.respondWith(fetch(request).catch(() => offlineApiResponse()));
    return;
  }

  // ניווט: network-first, fallback לעמוד offline מה־cache
  if (request.mode === 'navigate') {
    event.respondWith(
      fetch(request).catch(async () => {
        const cache = await caches.open(CACHE_NAME);
        return (await cache.match('/offline.html')) || (await cache.match('/index.html'));
      })
    );
    return;
  }

  // סטטי: cache-first עם רענון ברקע (stale-while-revalidate)
  event.respondWith(
    caches.match(request).then((cached) => {
      const network = fetch(request)
        .then((response) => {
          if (response.ok) {
            const copy = response.clone();
            caches.open(CACHE_NAME).then((cache) => cache.put(request, copy));
          }
          return response;
        })
        .catch(() => cached);
      return cached || network;
    })
  );
});

/* לחיצה על התראת מערכת פותחת/ממקדת את האפליקציה */
self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clients) => {
      for (const client of clients) {
        if ('focus' in client) return client.focus();
      }
      return self.clients.openWindow('/');
    })
  );
});
