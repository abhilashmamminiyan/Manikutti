/* Service Worker for Manikutti Saving 365 notifications & PWA */

self.addEventListener('install', (event) => {
  self.skipWaiting();
});

self.addEventListener('activate', (event) => {
  event.waitUntil(self.clients.claim());
});

// Handle server-sent Web Push events (ready for VAPID / FCM background push)
self.addEventListener('push', (event) => {
  let payload = {
    title: 'Saving 365 — Time to save!',
    body: "Open Saving 365 to tick today's ₹1–₹365 box and beat December stress.",
    url: '/saving-365',
  };
  if (event.data) {
    try {
      const parsed = event.data.json();
      payload = { ...payload, ...parsed };
    } catch {
      payload.body = event.data.text() || payload.body;
    }
  }

  event.waitUntil(
    self.registration.showNotification(payload.title, {
      body: payload.body,
      icon: '/favicon.png',
      badge: '/favicon.png',
      data: { url: payload.url || '/saving-365' },
    })
  );
});

// Open or focus /saving-365 when the user taps a reminder notification
self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const targetUrl = (event.notification.data && event.notification.data.url) || '/saving-365';

  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clientList) => {
      for (const client of clientList) {
        if ('focus' in client && client.url.includes('/saving-365')) {
          return client.focus();
        }
      }
      if (self.clients.openWindow) {
        return self.clients.openWindow(targetUrl);
      }
      return undefined;
    })
  );
});
