/* Service Worker：network-first，同源静态资源走缓存兜底，行情接口不缓存（保证实时） */
/* ⚠️ 每次更新代码后，把下面的版本号 +1（如 v2 → v3），强制浏览器重新安装并清理旧缓存 */
const CACHE = 'stock-indicator-v2';

self.addEventListener('install', (e) => {
  self.skipWaiting();
});

self.addEventListener('activate', (e) => {
  e.waitUntil(
    caches.keys().then((keys) => Promise.all(keys.filter((k) => k !== CACHE).map((k) => caches.delete(k)))).then(() => self.clients.claim())
  );
});

self.addEventListener('fetch', (e) => {
  const req = e.request;
  if (req.method !== 'GET') return;
  const url = new URL(req.url);
  // 只处理同源请求（HTML/manifest/图标/JS），跨域行情接口直接走网络不缓存
  if (url.origin !== self.location.origin) return;
  e.respondWith(
    fetch(req)
      .then((resp) => {
        // 仅缓存成功响应，避免把错误页/旧响应存进缓存
        if (resp && resp.ok) {
          const copy = resp.clone();
          caches.open(CACHE).then((c) => c.put(req, copy)).catch(() => {});
        }
        return resp;
      })
      .catch(() => caches.match(req).then((hit) => hit || caches.match('./stock-indicator.html')))
  );
});
