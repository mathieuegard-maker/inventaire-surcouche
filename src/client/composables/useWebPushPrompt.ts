// src/client/composables/useWebPushPrompt.ts
// Composable DRY partagé entre Photo IA (`ScanView.vue`) et Dictée IA (`VoiceDictationPanel.vue`)
// pour activer la notification Web Push de fin d'analyse avec demande système directe du navigateur.

import { ref } from 'vue';
import { apiRequest } from '../api/client';
import { useUiStore } from '../stores/ui.store';
import { subscribeBrowserWebPush } from '../utils/web-push.util';
import { t } from '../../shared/locales';

export function useWebPushPrompt() {
  const uiStore = useUiStore();
  const notifyOnComplete = ref(false);
  const enabling = ref(false);

  async function toggleNotify(event: Event): Promise<void> {
    const input = event.target as HTMLInputElement;
    if (!input.checked) {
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

      const outcome = await subscribeBrowserWebPush(res.prefs.vapidPublicKey);
      if (outcome === 'subscribed') {
        notifyOnComplete.value = true;
        uiStore.pushToast(t('profile.notifPushEnabledToast'), 'success');
      } else {
        notifyOnComplete.value = false;
        input.checked = false;
        if (outcome === 'denied') {
          uiStore.pushToast(t('scan.photoNotifyPermissionDenied'), 'warning');
        } else if (outcome === 'unsupported') {
          uiStore.pushToast(t('profile.notifPushNotSupported'), 'warning');
        }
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
