// Keeps Group One working offline once it has been opened.
// Network first (so updates show up), falling back to the saved copy.
const CACHE = 'group-one-v15';
const FILES = ['./', './manifest.webmanifest', './icon-v2-192.png', './icon-v2-512.png', './apple-touch-icon-v2.png'];

self.addEventListener('install', (e) => {
  e.waitUntil(caches.open(CACHE).then((c) => c.addAll(FILES)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (e) => {
  if (e.request.method !== 'GET') return;
  // Client data (Supabase) is never cached on the phone.
  const url = new URL(e.request.url);
  if (url.hostname.endsWith('supabase.co')) return;
  // App files skip the browser's 10-minute cache, so a new version shows up on the next open.
  const fresh = url.origin === self.location.origin ? fetch(e.request, { cache: 'no-cache' }) : fetch(e.request);
  e.respondWith(
    fresh
      .then((res) => {
        if (res.ok) {
          const copy = res.clone();
          caches.open(CACHE).then((c) => c.put(e.request, copy));
        }
        return res;
      })
      .catch(() => caches.match(e.request, { ignoreSearch: true }).then((r) => r || caches.match('./')))
  );
});

// Push notifications from the "notify" function.
self.addEventListener('push', (e) => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch (err) { d = { body: e.data && e.data.text() }; }
  e.waitUntil(self.registration.showNotification(d.title || 'Group One', {
    body: d.body || '',
    icon: './icon-v2-192.png',
    badge: './icon-v2-192.png',
    tag: d.tag,
    renotify: !!d.tag,
    lang: 'he',
    dir: 'rtl',
    data: { url: d.url || './' },
  }));
});

// Tapping a notification opens the app (or brings it forward) on the right client.
self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const url = new URL(e.notification.data && e.notification.data.url || './', self.registration.scope).href;
  const id = new URL(url).searchParams.get('open');
  e.waitUntil((async () => {
    const wins = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
    const win = wins.find((w) => w.url.startsWith(self.registration.scope));
    if (win) {
      await win.focus();
      if (id) win.postMessage({ open: id });
      return;
    }
    await self.clients.openWindow(url);
  })());
});
