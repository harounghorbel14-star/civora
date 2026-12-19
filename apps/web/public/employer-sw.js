/*
 * Phase 9 week 7 (P9-AC2; docs/phase-9/10): lets the employer's page open with no network. Registered by the page with
 * the scope /{lang}/employer. It keeps that page and this site's own scripts and styles (/_next/static/), nothing else:
 * no other page, no answer of the core, no personal data. The trust list is kept by the page itself (localStorage).
 * The page is fetched from the network first and the kept copy is used only when there is no network.
 */
const CACHE = 'civora-employer-v1';
const PAGE = /^\/(ar|fr|en)\/employer\/?$/;

self.addEventListener('install', () => { self.skipWaiting(); });
self.addEventListener('activate', (event) => {
  event.waitUntil((async () => {
    for (const k of await caches.keys()) if (k.startsWith('civora-employer-') && k !== CACHE) await caches.delete(k);
    await self.clients.claim();
  })());
});

self.addEventListener('fetch', (event) => {
  const req = event.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (url.origin !== self.location.origin) return;
  const page = req.mode === 'navigate' && PAGE.test(url.pathname) && url.search === '';
  const asset = url.pathname.startsWith('/_next/static/');
  if (!page && !asset) return;
  event.respondWith((async () => {
    const cache = await caches.open(CACHE);
    if (asset) {
      const kept = await cache.match(req);
      if (kept) return kept;
      const res = await fetch(req);
      if (res.ok) await cache.put(req, res.clone());
      return res;
    }
    try {
      const res = await fetch(req);
      if (res.ok) await cache.put(url.pathname, res.clone());
      return res;
    } catch {
      return (await cache.match(url.pathname)) || Response.error();
    }
  })());
});
