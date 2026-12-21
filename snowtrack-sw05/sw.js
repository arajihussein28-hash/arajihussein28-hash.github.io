// Offline support: the app itself and OpenFreeMap map data are cached on the phone.
const APP = 'snowtrack-sw05-app-v1';
const MINE = 'snowtrack-sw05-app-'; // only clean up this beat's old caches; other beats share the site
const TILES = 'snowtrack-sw05-tiles-v1';
const SHELL = ['./', 'index.html', 'app.js', 'core.js', 'guides.js', 'beat.js', 'manifest.webmanifest', 'icon-180.png', 'icon-192.png', 'icon-512.png', 'maplibre-gl.js', 'maplibre-gl.css'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(APP).then((c) => c.addAll(SHELL)).then(() => self.skipWaiting()));
});
self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.filter((k) => k.startsWith(MINE) && k !== APP).map((k) => caches.delete(k)))).then(() => self.clients.claim()),
  );
});
self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return; // Overpass street data is POST and stored by the app itself
  const url = new URL(req.url);
  if (url.origin === location.origin) {
    // app files: network first so updates arrive, cache when offline
    e.respondWith(
      fetch(req).then((r) => { const copy = r.clone(); caches.open(APP).then((c) => c.put(req, copy)); return r; }).catch(() => caches.match(req, { ignoreSearch: true })),
    );
    return;
  }
  if (url.hostname === 'tiles.openfreemap.org') {
    // map data: cache first, refresh in the background
    e.respondWith(
      caches.open(TILES).then(async (c) => {
        const hit = await c.match(req);
        const net = fetch(req).then((r) => { if (r.ok) c.put(req, r.clone()); return r; }).catch(() => hit);
        return hit ?? net;
      }),
    );
  }
});
