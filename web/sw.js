const CACHE_NAME = 'ai-studio-mobile-shell-v1.0.0';
const STATIC_SHELL_PATHS = new Set([
  '/mobile',
  '/mobile.css',
  '/mobile.js',
  '/manifest.webmanifest',
  '/icons/apple-touch-icon.png',
  '/icons/apple-touch-icon.svg',
]);

self.addEventListener('install', event => {
  event.waitUntil(
    caches.open(CACHE_NAME)
      .then(cache => cache.addAll([...STATIC_SHELL_PATHS]))
      .catch(() => undefined)
      .then(() => self.skipWaiting()),
  );
});

self.addEventListener('activate', event => {
  event.waitUntil(
    caches.keys()
      .then(keys => Promise.all(
        keys
          .filter(key => key !== CACHE_NAME)
          .map(key => caches.delete(key)),
      ))
      .then(() => self.clients.claim()),
  );
});

function isCacheableStaticRequest(request) {
  if (request.method !== 'GET') return false;
  let url;
  try {
    url = new URL(request.url);
  } catch {
    return false;
  }
  if (url.origin !== self.location.origin) return false;
  if (url.pathname.startsWith('/api/')) return false;
  return STATIC_SHELL_PATHS.has(url.pathname);
}

self.addEventListener('fetch', event => {
  const { request } = event;
  if (!isCacheableStaticRequest(request)) {
    return;
  }

  event.respondWith(
    fetch(request)
      .then(response => {
        const cacheControl = (response.headers.get('cache-control') || '').toLowerCase();
        const hasSetCookie = response.headers.has('set-cookie');
        if (response.ok && response.type === 'basic' && !hasSetCookie && !cacheControl.includes('private')) {
          const copy = response.clone();
          void caches.open(CACHE_NAME).then(cache => cache.put(request, copy)).catch(() => undefined);
        }
        return response;
      })
      .catch(async () => {
        const cached = await caches.match(request);
        if (cached) return cached;
        return new Response('当前离线，请检查局域网连接后重试。', {
          status: 503,
          headers: { 'Content-Type': 'text/plain; charset=utf-8' },
        });
      }),
  );
});
