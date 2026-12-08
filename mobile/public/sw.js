// Minimal service worker: enables install; network-only (live data).
self.addEventListener('install', () => self.skipWaiting());
self.addEventListener('activate', (e) => e.waitUntil(self.clients.claim()));
self.addEventListener('fetch', () => {});
// A tapped system notification (notify.js) brings the app to the front at the agent's terminal.
self.addEventListener('notificationclick', (e) => {
  e.notification.close();
  const go = (e.notification.data || {}).go || '/';
  e.waitUntil(self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((cs) => {
    if (cs.length) { cs[0].postMessage({ go }); return cs[0].focus(); }
    return self.clients.openWindow('/#' + go);
  }));
});
