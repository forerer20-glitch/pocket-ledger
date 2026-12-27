/* 離線快取：APP 檔案存在手機裡，沒網路也能記帳。改版時把 VERSION 加一。 */
const VERSION = 'pocket-ledger-v5';
const FILES = ['./', './index.html', './app.js', './style.css', './manifest.webmanifest', './vendor/xlsx.full.min.js', './icons/icon-180.png', './icons/icon-192.png', './icons/icon-512.png'];
self.addEventListener('install', (e) => { e.waitUntil(caches.open(VERSION).then((c) => c.addAll(FILES.map((f) => new Request(f, { cache: 'reload' }))))); self.skipWaiting(); });
self.addEventListener('activate', (e) => {
  e.waitUntil(caches.keys().then((ks) => Promise.all(ks.filter((k) => k !== VERSION).map((k) => caches.delete(k)))).then(() => self.clients.claim()));
});
self.addEventListener('fetch', (e) => {
  if (e.request.method !== 'GET' || new URL(e.request.url).origin !== location.origin) return; // 匯率等外部請求不經快取
  // 先用網路拿新版（略過瀏覽器 HTTP 快取，避免改版後還拿到舊檔），失敗才用快取
  e.respondWith(fetch(e.request, { cache: 'no-cache' }).then((r) => { const copy = r.clone(); caches.open(VERSION).then((c) => c.put(e.request, copy)); return r; })
    .catch(() => caches.match(e.request, { ignoreSearch: true })));
});
