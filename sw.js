// Service worker: приложение открывается без сети (альманах слушается офлайн).
// Стратегия: отдаём из кэша сразу, в фоне обновляем кэш (stale-while-revalidate).
// При выпуске новой версии поменяйте VERSION — старый кэш удалится.
const VERSION = 'v11';
const CACHE = 'almanac-' + VERSION;
const SHELL = [
  './',
  'index.html',
  'manifest.webmanifest',
  'css/app.css',
  'js/app.js',
  'js/db.js',
  'js/packs.js',
  'js/settings.js',
  'js/claude.js',
  'js/tts.js',
  'js/player.js',
  'js/backup.js',
  'js/zip.js',
  'js/id3.js',
  'js/image.js',
  'js/md.js',
  'icons/icon-192.png',
  'icons/icon-512.png',
  'icons/maskable-512.png',
];

self.addEventListener('install', (e) => {
  e.waitUntil(
    caches.open(CACHE)
      .then((c) => c.addAll(SHELL.map((u) => new Request(u, { cache: 'reload' }))))
      .then(() => self.skipWaiting())
  );
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys()
      .then((keys) => Promise.all(keys.filter((k) => k.startsWith('almanac-') && k !== CACHE).map((k) => caches.delete(k))))
      .then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  const url = new URL(req.url);
  // Запросы к API (Claude, ElevenLabs) не трогаем.
  if (req.method !== 'GET' || url.origin !== self.location.origin) return;

  // Готовая озвучка сохраняется в IndexedDB — второй раз в кэше её не держим.
  if (url.pathname.includes('/data/audio/')) return;

  // Наборы вопросов (data/) — сначала из сети, чтобы новые вопросы приходили сразу.
  if (url.pathname.includes('/data/')) {
    e.respondWith((async () => {
      const cache = await caches.open(CACHE);
      try {
        const res = await fetch(req);
        if (res.ok) cache.put(req, res.clone());
        return res;
      } catch {
        return (await cache.match(req, { ignoreSearch: true })) || Response.error();
      }
    })());
    return;
  }

  e.respondWith((async () => {
    const cache = await caches.open(CACHE);
    const cached = await cache.match(req, { ignoreSearch: true });
    const network = fetch(req).then((res) => {
      if (res.ok) cache.put(req, res.clone());
      return res;
    }).catch(() => null);
    if (cached) {
      e.waitUntil(network);
      return cached;
    }
    const res = await network;
    if (res) return res;
    if (req.mode === 'navigate') return (await cache.match('index.html')) || Response.error();
    return Response.error();
  })());
});
