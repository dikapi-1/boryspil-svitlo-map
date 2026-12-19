/* Світло Бориспіль: service worker. Lets the site be installed as an app and open without internet.
 *
 * - The site's own files and data (map, groups, schedule, live data) are fetched from the network
 *   first, so people always see fresh data; the last copy is kept and shown when there is no
 *   connection or the network hangs.
 * - Map library, map styles, fonts and map tiles never change at the same address, so they are
 *   taken from the cache first. Only places the user has looked at are kept (up to MAX_TILES tiles).
 * - Everything else (resident reports, Visicom address search) is not touched: Visicom's terms
 *   do not allow storing its results.
 * - Push messages from the reports worker (worker/src/push.js) become notifications before an
 *   outage, also when the site is closed.
 */
'use strict';

const SHELL = 'svitlo-shell-v1';
const TILES = 'svitlo-tiles-v1';
const MAX_TILES = 1500;
// Without a reply in this time a saved copy is shown instead (weak mobile signal during outages).
const NET_TIMEOUT = 7000;

const PRECACHE = [
  './', 'style.css', 'config.js', 'stats.js', 'app.js', 'manifest.webmanifest', 'icons/icon-192.png', 'icons/icon.svg',
  'data/map.geojson', 'data/zones.geojson', 'data/groups.json', 'data/meta.json', 'data/schedule.json', 'data/history.json',
  'https://raw.githubusercontent.com/dikapi-1/boryspil-svitlo-map/live-data/live.json',
  'https://unpkg.com/maplibre-gl@4.7.1/dist/maplibre-gl.js',
  'https://unpkg.com/maplibre-gl@4.7.1/dist/maplibre-gl.css',
];

const scope = new URL(self.registration.scope);

self.addEventListener('install', (event) => {
  event.waitUntil((async () => {
    const cache = await caches.open(SHELL);
    // One by one: a file that fails to load must not stop the rest.
    await Promise.all(PRECACHE.map(async (p) => {
      const url = new URL(p, scope);
      try {
        const res = await fetch(url, { mode: url.origin === scope.origin ? 'same-origin' : 'cors', cache: 'no-cache' });
        if (res.ok) await cache.put(keyFor(url), res);
      } catch (e) { /* offline during install: cached on first use instead */ }
    }));
    await self.skipWaiting();
  })());
});

self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    for (const k of await caches.keys()) if (k !== SHELL && k !== TILES) await caches.delete(k);
    await self.clients.claim();
  })());
});

/** Cache key: the site's own files and live data ignore ?v= / ?t= so one copy per file is kept. */
function keyFor(url) {
  const u = new URL(url);
  if (u.origin === scope.origin) {
    u.search = '';
    if (u.pathname === scope.pathname + 'index.html') u.pathname = scope.pathname;
  } else if (u.hostname === 'raw.githubusercontent.com') {
    u.search = '';
  }
  u.hash = '';
  return u.href;
}

function kind(req, url) {
  if (req.method !== 'GET') return null;
  if (url.origin === scope.origin) return url.pathname.startsWith(scope.pathname) ? 'fresh' : null;
  if (url.hostname === 'raw.githubusercontent.com') return 'fresh';
  if (url.hostname === 'unpkg.com') return 'static';
  if (url.hostname === 'tiles.openfreemap.org') {
    if (url.pathname.startsWith('/styles/') || /^\/planet\/?$/.test(url.pathname)) return 'fresh'; // style, tile index
    return /\.pbf$/.test(url.pathname) && /\/\d+\/\d+\/\d+\.pbf$/.test(url.pathname) ? 'tile' : 'static'; // tiles; fonts, sprites
  }
  return null;
}

self.addEventListener('fetch', (event) => {
  const req = event.request;
  const url = new URL(req.url);
  const k = kind(req, url);
  if (!k) return;
  if (k === 'fresh') event.respondWith(networkFirst(req));
  else event.respondWith(cacheFirst(req, k === 'tile' ? TILES : SHELL));
});

async function networkFirst(req) {
  const cache = await caches.open(SHELL);
  const key = keyFor(req.url);
  const net = fetch(req).then((res) => {
    if (res.ok && (res.type === 'basic' || res.type === 'cors')) cache.put(key, res.clone()).catch(() => {});
    return res;
  });
  const saved = await cache.match(key);
  if (!saved) return net;
  // Network first, but don't wait forever on a bad connection when there's a saved copy.
  let timer;
  const slow = new Promise((resolve) => { timer = setTimeout(() => resolve(saved), NET_TIMEOUT); });
  try {
    return await Promise.race([net.then((res) => (res.ok ? res : saved)), slow]);
  } catch (e) {
    return saved;
  } finally {
    clearTimeout(timer);
  }
}

async function cacheFirst(req, name) {
  const cache = await caches.open(name);
  const hit = await cache.match(req.url);
  if (hit) return hit;
  const res = await fetch(req);
  if (res.ok && (res.type === 'basic' || res.type === 'cors')) {
    await cache.put(req.url, res.clone()).catch(() => {});
    if (name === TILES) trim(cache);
  }
  return res;
}

let trimming = false;
async function trim(cache) {
  if (trimming) return;
  trimming = true;
  try {
    const keys = await cache.keys();
    // Oldest first: keys come back in the order they were added.
    for (let i = 0; i < keys.length - MAX_TILES; i++) await cache.delete(keys[i]);
  } finally {
    trimming = false;
  }
}

/* ---------- notifications ---------- */

self.addEventListener('push', (event) => {
  let m = {};
  try { m = event.data ? event.data.json() : {}; } catch (e) { m = { body: event.data ? event.data.text() : '' }; }
  event.waitUntil(self.registration.showNotification(m.title || 'Світло Бориспіль', {
    body: m.body || '',
    tag: m.tag || 'svitlo',
    renotify: true,
    icon: new URL('icons/icon-192.png', scope).href,
    badge: new URL('icons/icon-192.png', scope).href,
    lang: 'uk',
    data: { url: new URL(m.url || './', scope).href },
  }));
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const url = event.notification.data?.url || scope.href;
  event.waitUntil((async () => {
    const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const w of wins) {
      if (w.url.startsWith(scope.href) && 'focus' in w) return w.focus();
    }
    return self.clients.openWindow(url);
  })());
});

// The browser replaced the push address (rare): tell the worker the new one.
self.addEventListener('pushsubscriptionchange', (event) => {
  event.waitUntil((async () => {
    const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    for (const w of wins) w.postMessage({ type: 'push-resync' });
  })());
});
