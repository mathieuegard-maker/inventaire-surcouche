// src/client/composables/useWebPushPrompt.ts
// Composable DRY partagé entre Photo IA (`ScanView.vue`) et Dictée IA (`VoiceDictationPanel.vue`)
// pour activer la notification Web Push de fin d'analyse avec demande système directe du navigateur.

import { ref } from 'vue';
import { apiRequest } from '../api/client';
import { useUiStore } from '../stores/ui.store';
import { t } from '../../shared/locales';

function urlBase64ToUint8Array(base64String: string): Uint8Array {
  const padding = '='.repeat((4 - (base64String.length % 4)) % 4);
  const base64 = (base64String + padding).replace(/-/g, '+').replace(/_/g, '/');
  const rawData = window.atob(base64);
  const out = new Uint8Array(rawData.length);
  for (let i = 0; i < rawData.length; i++) out[i] = rawData.charCodeAt(i);
  return out;
}

export function useWebPushPrompt() {
  const uiStore = useUiStore();
  const notifyOnComplete = ref(false);
  const enabling = ref(false);

  async function toggleNotify(event: Event): Promise<void> {
    const input = event.target as HTMLInputElement;
    const checked = input.checked;
    if (!checked) {
      notifyOnComplete.value = false;
      return;
    }

    enabling.value = true;
    try {
      const res = await apiRequest<{
        ok: true;
        prefs: { vapidPublicKey: string; hasPushSubscription: boolean };
      }>('/api/notifications/prefs');

      const browserGranted = typeof Notification !== 'undefined' && Notification.permission === 'granted';
      if (browserGranted && res.prefs.hasPushSubscription) {
        notifyOnComplete.value = true;
        return;
      }

      if (!res.prefs.vapidPublicKey || !('serviceWorker' in navigator) || !('PushManager' in window)) {
        notifyOnComplete.value = false;
        input.checked = false;
        uiStore.pushToast(t('profile.notifPushNotSupported'), 'warning');
        return;
      }

      if (typeof Notification !== 'undefined' && Notification.permission === 'denied') {
        notifyOnComplete.value = false;
        input.checked = false;
        uiStore.pushToast(t('scan.photoNotifyPermissionDenied'), 'warning');
        return;
      }

      if (typeof Notification !== 'undefined' && Notification.permission === 'default') {
        const perm = await Notification.requestPermission();
        if (perm !== 'granted') {
          notifyOnComplete.value = false;
          input.checked = false;
          uiStore.pushToast(t('scan.photoNotifyPermissionDenied'), 'warning');
          return;
        }
      }

      const reg = await navigator.serviceWorker.ready;
      const keyBytes = urlBase64ToUint8Array(res.prefs.vapidPublicKey);
      const sub = await reg.pushManager.subscribe({
        userVisibleOnly: true,
        applicationServerKey: keyBytes.buffer as ArrayBuffer
      });
      const json = sub.toJSON();
      if (json.endpoint && json.keys?.p256dh && json.keys?.auth) {
        await apiRequest('/api/notifications/push', {
          method: 'POST',
          body: {
            endpoint: json.endpoint,
            keys: { p256dh: json.keys.p256dh, auth: json.keys.auth }
          }
        });
        notifyOnComplete.value = true;
        uiStore.pushToast(t('profile.notifPushEnabledToast'), 'success');
      } else {
        notifyOnComplete.value = false;
        input.checked = false;
      }
    } catch {
      notifyOnComplete.value = false;
      input.checked = false;
      uiStore.pushToast(t('profile.notifPushNotSupported'), 'warning');
    } finally {
      enabling.value = false;
    }
  }

  return {
    notifyOnComplete,
    enabling,
    toggleNotify
  };
}
