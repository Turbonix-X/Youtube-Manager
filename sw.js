// Service worker de YouTube Subscription Tracker :
// - reçoit les notifications push envoyées par ton worker Cloudflare (même site fermé)
// - ouvre la vidéo quand tu touches la notification
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', e => e.waitUntil(self.clients.claim()));

// Toujours prendre la dernière version du site sur Internet (évite de rester bloqué sur une vieille version)
self.addEventListener('fetch', e => {
  if (e.request.mode === 'navigate') e.respondWith(fetch(e.request, { cache: 'no-store' }).catch(() => fetch(e.request)));
});

self.addEventListener('push', e => {
  let d = {};
  try { d = e.data ? e.data.json() : {}; } catch (err) { d = { body: e.data ? e.data.text() : '' }; }
  e.waitUntil(self.registration.showNotification(d.title || 'Sub Tracker', {
    body: d.body || 'Nouvelle vidéo',
    icon: d.icon || 'icon-192.png',
    badge: 'icon-192.png',
    tag: d.tag || undefined,
    silent: !!d.silent,            // filtre pas vérifiable : notification sans son
    data: { url: d.url || self.registration.scope },
  }));
});

self.addEventListener('notificationclick', e => {
  e.notification.close();
  const url = (e.notification.data && e.notification.data.url) || self.registration.scope;
  e.waitUntil(self.clients.openWindow(url));
});
