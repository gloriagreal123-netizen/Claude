// Держит копию квеста в телефоне. Есть сеть — берём свежее, нет или тормозит — сразу копию.
const CACHE = 'kirov-quest-1';
const FILES = [
  './', 'index.html', 'style.css', 'app.js', 'quest.js', 'map-data.js', 'app.webmanifest',
  'img/1-assol.jpg', 'img/2-derevo.jpg', 'img/3-semya.jpg', 'img/4-vstrecha.jpg', 'img/5-rotonda.jpg',
  'img/icon-192.png', 'img/icon-512.png',
  ...['yeseva-one-cyrillic-400', 'yeseva-one-latin-400', 'golos-text-cyrillic-400', 'golos-text-latin-400',
    'golos-text-cyrillic-600', 'golos-text-latin-600'].map(f => `fonts/${f}-normal.woff2`),
];
let slowUntil = 0;

self.addEventListener('install', e => e.waitUntil(
  caches.open(CACHE).then(c => c.addAll(FILES.map(f => new Request(f, { cache: 'reload' })))).then(() => self.skipWaiting())));
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));

self.addEventListener('fetch', e => {
  const url = new URL(e.request.url);
  if (e.request.method !== 'GET' || url.origin !== location.origin) return;
  e.respondWith((async () => {
    const cache = await caches.open(CACHE);
    const copy = await cache.match(e.request, { ignoreSearch: true });
    if (copy && Date.now() < slowUntil) return copy;
    const net = fetch(url.href, { cache: 'no-cache' }).then(async r => {
      if (r.ok) await cache.put(url.origin + url.pathname, r.clone());
      return r.ok || !copy ? r : copy;
    });
    e.waitUntil(net.catch(() => {}));
    if (!copy) return net;
    let timer;
    const late = new Promise(ok => { timer = setTimeout(() => { slowUntil = Date.now() + 30000; ok(copy); }, 2500); });
    const first = await Promise.race([net.catch(() => copy), late]);
    clearTimeout(timer);
    return first;
  })());
});
