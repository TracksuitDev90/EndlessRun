// The game's files kept on the device (see src/core/offline.js), so a second
// visit starts without waiting on the network - on a slow connection the
// difference between seconds of loading and none - and with no network at
// all, the game still starts.
//
// Every file the game fetches carries a hash of what's in it in its URL
// (`?v=`, written by tools/preload.py): a URL that names a version names
// those exact bytes, for good. So those are answered from what's kept, and
// fetched (and kept) only the first time; when a file changes its URL
// changes with it, and the copy of the old version is let go once the new
// one's kept. The typeface's files (another server's, versioned by their
// own URLs) are kept the same way.
//
// The page itself (index.html - it's what names the versions) is asked of
// the network first, so an update shows on the very next visit. If the
// network can't answer, or hasn't within SLOW, the copy kept from last time
// is used, and the network's answer, when it comes, kept for the next.
//
// Anything else is left to the browser as usual.

const CACHE = 'er-1';
const SLOW = 3000; // ms the page waits on the network before using its kept copy

self.addEventListener('install', () => self.skipWaiting());

self.addEventListener('activate', (e) => {
  e.waitUntil(
    (async () => {
      for (const k of await caches.keys()) if (k.startsWith('er-') && k !== CACHE) await caches.delete(k);
      await self.clients.claim();
    })()
  );
});

const scope = () => new URL(self.registration.scope);
// (the game's own page - not any other page under the same folder)
const isPage = (url) => {
  const s = scope();
  return url.origin === s.origin && (url.pathname === s.pathname || url.pathname === s.pathname + 'index.html');
};
const keepable = (url) => (url.origin === location.origin && url.searchParams.has('v')) || url.hostname === 'fonts.gstatic.com';

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET' || req.headers.has('range')) return;
  const url = new URL(req.url);
  if (req.mode === 'navigate') {
    if (isPage(url)) e.respondWith(page(req, e));
    return;
  }
  if (keepable(url)) e.respondWith(kept(req, e));
});

// A versioned file: the kept copy, or fetched and kept.
async function kept(req, e) {
  const cache = await caches.open(CACHE);
  const hit = await cache.match(req);
  if (hit) return hit;
  const res = await fetch(req);
  if (good(res)) e.waitUntil(keep(cache, req.url, res.clone()).catch(() => {}));
  return res;
}

// The page: the network's, unless it's slow to answer or can't.
async function page(req, e) {
  const cache = await caches.open(CACHE);
  const key = scope().href;
  const net = fetch(req).then((res) => {
    if (good(res) && res.type === 'basic') e.waitUntil(cache.put(key, res.clone()).catch(() => {}));
    return res;
  });
  const hit = await cache.match(key);
  if (!hit) return net;
  e.waitUntil(net.catch(() => {}));
  return Promise.race([net.catch(() => hit), new Promise((r) => setTimeout(() => r(hit), SLOW))]);
}

const good = (res) => res && res.ok && res.status === 200 && (res.type === 'basic' || res.type === 'cors');

// Keep a file, and let go of the other versions of it.
async function keep(cache, href, res) {
  await cache.put(href, res);
  const url = new URL(href);
  if (url.origin !== location.origin) return;
  for (const k of await cache.keys()) {
    const u = new URL(k.url);
    if (u.origin === url.origin && u.pathname === url.pathname && u.search !== url.search) await cache.delete(k);
  }
}

// On the first visit the page has fetched most of what it needs before this
// worker was there to see it: the page sends the list, and whatever of it is
// keepable is kept - from the browser's own cache, where it's just been put,
// not from the network again.
self.addEventListener('message', (e) => {
  const d = e.data;
  if (!d || d.type !== 'keep' || !Array.isArray(d.urls)) return;
  e.waitUntil(
    (async () => {
      const cache = await caches.open(CACHE);
      for (const u of d.urls) {
        let url;
        try {
          url = new URL(u, self.registration.scope);
        } catch {
          continue;
        }
        if (!keepable(url) || (await cache.match(url.href))) continue;
        try {
          const res = await fetch(url.href, { cache: 'force-cache', mode: url.origin === location.origin ? 'same-origin' : 'cors' });
          if (good(res)) await keep(cache, url.href, res);
        } catch {
          /* it'll be kept the next time it's fetched */
        }
      }
      const key = scope().href;
      if (!(await cache.match(key))) {
        try {
          const res = await fetch(key, { cache: 'force-cache' });
          if (good(res) && res.type === 'basic') await cache.put(key, res);
        } catch {
          /* next visit */
        }
      }
    })()
  );
});
