// Service worker INTRA-OBS & PACU — cache aplikasi + CDN agar bisa dibuka offline
// (butuh sekali dibuka saat online agar Tailwind & font tersimpan). Naikkan CACHE saat deploy versi baru.
const CACHE = 'intra-obs-v11';
const CORE = ['./', './index.html', './manifest.webmanifest', './css/tailwind.css', './css/app.css', './js/boot.js', './js/handover.js', './js/home.js', './js/app.js'];
const BYPASS = ['firebaseio.com', 'firebasedatabase.app', 'identitytoolkit.googleapis.com', 'securetoken.googleapis.com'];

self.addEventListener('install', e => {
  e.waitUntil(caches.open(CACHE).then(c => c.addAll(CORE)).then(() => self.skipWaiting()));
});

self.addEventListener('activate', e => {
  e.waitUntil(
    caches.keys()
      .then(keys => Promise.all(keys.filter(k => k !== CACHE).map(k => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  if (BYPASS.some(h => url.hostname.endsWith(h))) return; // data pasien/otentikasi tidak pernah di-cache

  e.respondWith((async () => {
    const cache = await caches.open(CACHE);
    const cached = await cache.match(req);
    const network = fetch(req)
      .then(res => {
        if (res && (res.ok || res.type === 'opaque')) cache.put(req, res.clone());
        return res;
      })
      .catch(() => null);
    if (cached) { e.waitUntil(network); return cached; } // stale-while-revalidate
    const res = await network;
    if (res) return res;
    if (req.mode === 'navigate') return (await cache.match('./index.html')) || Response.error();
    return Response.error();
  })());
});
