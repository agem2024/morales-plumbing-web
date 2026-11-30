// Morales Plumbing Service Worker v1.0 (Network-first for HTML/JS, Cache-first for static icons)
const CACHE_NAME = 'morales-plumbing-pwa-v1';
const CORE_ASSETS = [
    '/',
    '/index.html',
    '/style.css',
    '/manifest.json',
    '/favicon.png'
];

self.addEventListener('install', (event) => {
    event.waitUntil(
        caches.open(CACHE_NAME).then((cache) => cache.addAll(CORE_ASSETS)).catch(() => {})
    );
    self.skipWaiting();
});

self.addEventListener('activate', (event) => {
    event.waitUntil(
        caches.keys().then((keys) =>
            Promise.all(keys.filter((k) => k !== CACHE_NAME).map((k) => caches.delete(k)))
        )
    );
    self.clients.claim();
});

self.addEventListener('fetch', (event) => {
    const req = event.request;
    if (req.method !== 'GET') return;
    const url = new URL(req.url);
    if (url.origin !== self.location.origin) return;

    event.respondWith(
        fetch(req)
            .then((resp) => {
                if (resp && resp.status === 200 && (url.pathname.endsWith('.css') || url.pathname.endsWith('.png') || url.pathname.endsWith('.webp'))) {
                    const copy = resp.clone();
                    caches.open(CACHE_NAME).then((cache) => cache.put(req, copy)).catch(() => {});
                }
                return resp;
            })
            .catch(() => caches.match(req))
    );
});
