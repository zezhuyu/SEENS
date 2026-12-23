// Resolve the app shell against this worker's scope, including /seens/ on the gateway.
const scope = self.registration.scope;
const cachePrefix = 'seens-radio:' + scope + ':';
const cacheName = cachePrefix + 'v48';
const shell = new Set([
  './', 'widget.html', 'index.html', 'base-path.js', 'focus-zoom.js', 'radio-mix.js', 'now-playing.js', 'listening.js', 'app.js', 'styles/main.css', 'styles/mobile-radio.css', 'styles/player.css',
  'components/radio-player.js', 'components/radio-profile.js', 'components/radio-settings.js',
  'manifest.json', 'apple-touch-icon.png', 'icons/icon-192.png', 'icons/icon-512.png',
].map(asset => new URL(asset, scope).href));

self.addEventListener('install', event => {
  event.waitUntil(caches.open(cacheName).then(cache => cache.addAll([...shell])).then(() => self.skipWaiting()));
});

self.addEventListener('activate', event => {
  event.waitUntil((async () => {
    for (const name of await caches.keys()) {
      if ((name.startsWith(cachePrefix) && name !== cacheName) || name === 'seens-radio-v3') {
        await caches.delete(name);
      }
    }
    await self.clients.claim();
  })());
});

// Network first for updates. Audio, API requests and other apps never enter this cache.
self.addEventListener('fetch', event => {
  const request = event.request;
  if (request.method !== 'GET' || !shell.has(request.url)) return;
  event.respondWith(fetch(request).catch(async error => {
    const cached = await (await caches.open(cacheName)).match(request);
    if (cached) return cached;
    throw error;
  }));
});
