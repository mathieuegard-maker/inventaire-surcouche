// public/sw-push.js
// Gestionnaire Web Push pour la PWA Biblio Collection.

self.addEventListener('push', (event) => {
  let payload = {
    title: 'Biblio Collection — Nouveautés',
    body: 'De nouveaux tomes sont disponibles dans vos séries.',
    url: '/releases'
  };
  if (event.data) {
    try {
      payload = { ...payload, ...event.data.json() };
    } catch {
      payload.body = event.data.text() || payload.body;
    }
  }
  event.waitUntil(
    self.registration.showNotification(payload.title, {
      body: payload.body,
      icon: '/icon-192-v2.png',
      badge: '/icon-192-v2.png',
      data: { url: payload.url || '/releases' }
    })
  );
});

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  const rawUrl = (event.notification.data && event.notification.data.url) || '/releases';
  const targetUrl = new URL(rawUrl, self.location.origin).href;
  event.waitUntil(
    self.clients.matchAll({ type: 'window', includeUncontrolled: true }).then((clientList) => {
      for (const client of clientList) {
        if ('focus' in client) {
          return client.focus().then((focused) => {
            const win = focused || client;
            if ('navigate' in win) {
              return win.navigate(targetUrl).catch(() => self.clients.openWindow(targetUrl));
            }
            return win;
          });
        }
      }
      if (self.clients.openWindow) {
        return self.clients.openWindow(targetUrl);
      }
      return undefined;
    })
  );
});
