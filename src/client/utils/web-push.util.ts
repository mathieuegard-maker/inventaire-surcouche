// src/client/utils/web-push.util.ts
// Helper DRY unique pour la souscription Web Push VAPID (partagé entre ProfileView et useWebPushPrompt).

import { apiRequest } from '../api/client';

export function urlBase64ToUint8Array(base64String: string): Uint8Array {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const rawData = window.atob(base64);
  const out = new Uint8Array(rawData.length);
  for (let i = 0; i < rawData.length; i++) out[i] = rawData.charCodeAt(i);
  return out;
}

export type WebPushSubscribeResult = 'subscribed' | 'denied' | 'unsupported' | 'failed';

/**
 * Demande l'autorisation navigateur si nécessaire, souscrit au PushManager via la clé VAPID publique
 * et enregistre l'abonnement côté serveur (`POST /api/notifications/push`).
 */
export async function subscribeBrowserWebPush(vapidPublicKey: string): Promise<WebPushSubscribeResult> {
  if (!vapidPublicKey || !('serviceWorker' in navigator) || !('PushManager' in window)) {
    return 'unsupported';
  }

  try {
    if (typeof Notification !== 'undefined') {
      if (Notification.permission === 'denied') return 'denied';
      if (Notification.permission === 'default') {
        const perm = await Notification.requestPermission();
        if (perm !== 'granted') return 'denied';
      }
    }

    const reg = await navigator.serviceWorker.ready;
    const keyBytes = urlBase64ToUint8Array(vapidPublicKey);
    const sub = await reg.pushManager.subscribe({
      userVisibleOnly: true,
      applicationServerKey: keyBytes.buffer as ArrayBuffer
    });
    const json = sub.toJSON();
    if (!json.endpoint || !json.keys?.p256dh || !json.keys?.auth) {
      return 'failed';
    }

    await apiRequest('/api/notifications/push', {
      method: 'POST',
      body: {
        endpoint: json.endpoint,
        keys: { p256dh: json.keys.p256dh, auth: json.keys.auth }
      }
    });
    return 'subscribed';
  } catch {
    return 'unsupported';
  }
}
