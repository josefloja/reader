/* Makes the app work with no internet. It keeps a copy of the app's own files on the device,
   opens from that copy, and quietly fetches any newer version for next time.
   Books are not stored here; they live in the library database. */
const CACHE = 'reader-app';
const FILES = ['./', 'style.css', 'jszip.min.js', 'epub.js', 'app.js', 'notes.js', 'stats.js', 'backup.js', 'manifest.webmanifest',
  'icon-180.png', 'icon-192.png', 'icon-512.png', 'sample.epub'];
// Fonts are fetched separately, so one that is missing can't stop the rest of the app working offline.
const FONTS = [
  'font-atkinson-bold.woff2',
  'font-atkinson-bolditalic.woff2',
  'font-atkinson-italic.woff2',
  'font-atkinson-regular.woff2',
  'font-carlito-bold.woff2',
  'font-carlito-bolditalic.woff2',
  'font-carlito-italic.woff2',
  'font-carlito-regular.woff2',
  'font-literata-italic.woff2',
  'font-literata-regular.woff2',
  'font-opendyslexic-bold.woff2',
  'font-opendyslexic-bolditalic.woff2',
  'font-opendyslexic-italic.woff2',
  'font-opendyslexic-regular.woff2'
];
const url = f => new URL(f, self.registration.scope).href;

// All files are replaced together or not at all, so versions never mix.
async function refresh() {
  const got = await Promise.all(FILES.map(f => fetch(url(f), { cache: 'no-cache' })));
  if (got.some(r => !r.ok || r.redirected)) throw new Error('App files incomplete');
  const cache = await caches.open(CACHE);
  await Promise.all(got.map((r, i) => cache.put(url(FILES[i]), r)));
  await Promise.all(FONTS.map(async f => {
    if (await cache.match(url(f))) return;
    const r = await fetch(url(f)).catch(() => null);
    if (r?.ok && !r.redirected) await cache.put(url(f), r);
  }));
}

self.addEventListener('install', e => e.waitUntil(refresh().then(() => self.skipWaiting())));
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));
self.addEventListener('fetch', e => {
  const req = e.request;
  if (req.method !== 'GET' || !req.url.startsWith(self.registration.scope)) return;
  const page = req.mode === 'navigate';
  e.respondWith((async () => {
    const cache = await caches.open(CACHE);
    return await cache.match(page ? url('./') : req, { ignoreSearch: true }) || fetch(req);
  })());
  if (page) e.waitUntil(new Promise(ok => setTimeout(ok, 3000)).then(refresh).catch(() => {})); // offline: keep the copy we have
});
